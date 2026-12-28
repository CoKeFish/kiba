// Límite diario de punta a punta: llamadas de verdad por las 4 formas de pagar, contra servicios
// de prueba que cotizan y responden como los reales. Solo la cadena está fuera: el depósito es una
// fila en la base y los pagos a APIs externas los firma un esquema simulado.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';
// Si faltan menos de diez minutos para las 00:00 UTC, espera al cambio de día antes de empezar.
import './_dia-utc';
import './_setup-limits-env';

// Los servidores de prueba escuchan en 127.0.0.1 por http: hay que abrir el guardián de URLs.
process.env.X402_ALLOW_HTTP = '1';
process.env.X402_ALLOW_PRIVATE = '1';
// Nada de cadena: ni pago por llamada ni retención de ganancias.
process.env.PER_CALL_FUND = '0';
process.env.RETENTION = '0';

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements, SchemeNetworkClient } from '@x402/core/types';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { MppxServer, Receipt, Store, stellarServerCharge } from '@kiba/mpp';
import { PLATFORM_CERT_HEADER } from 'kiba-sdk';
import { db, initDb, pool } from '../src/db';
import { callAndStore } from '../src/results';
import { callX402Url, setX402Scheme, X402_NETWORK } from '../src/x402';
import { callExternal, externalFee, registerExternal } from '../src/external';
import { MPP_NETWORK, mppCurrency, setMppPayer } from '../src/mpp';
import type { MppCharger } from '../src/mpp-sell';
import { setChannelChain } from '../src/channel';
import { buildMcpServer } from '../src/mcp';
import { SpendLimitError, limitErrorBody, limitStatus, setDailyLimit, utcDay, type SpendLimitCode } from '../src/limits';

const USD = (n: number) => Math.round(n * 1e7);
const PAY_TO = 'GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVPEQOTDN64VJBDQBYX';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);

// ─── Servicio de Kiba de prueba: descubrimiento, cotización (402) y llamada firmada ──────────

interface FakeService {
  /** Lo que cotiza, tal cual viaja en `amount` (los servicios reales mandan un entero en texto). */
  amount: unknown;
  behave?: 'ok' | 'fail';
  /** El servicio no responde cuando se le pregunta el precio. */
  quoteDown?: boolean;
  delayMs?: number;
  /** Lo que el servicio hace mientras sirve (por ejemplo, pagarle a otro servicio). */
  serve?: (callId: string | undefined) => Promise<unknown>;
}
const services = new Map<string, FakeService>();
/** Llamadas firmadas que llegaron al servicio: las que Kiba de verdad mandó a servir. */
let served: Array<{ service: string; callId?: string }> = [];
let quoted: string[] = [];
let agent: Server;
let agentBase: string;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });
}

async function agentHandler(req: IncomingMessage, res: ServerResponse) {
  await readBody(req);
  const url = req.url ?? '';
  const discover = /^\/agents\/([^/]+)$/.exec(url);
  if (req.method === 'GET' && discover) {
    const name = decodeURIComponent(discover[1]);
    if (!services.has(name)) return json(res, 404, { error: 'not found' });
    return json(res, 200, {
      service: name,
      pricePerCall: 0.01,
      description: 'servicio de prueba',
      endpoint: `${agentBase}/svc/${name}`,
      ownerWallet: PAY_TO,
      acceptedToken: 'USDC',
    });
  }
  const call = /^\/svc\/([^/]+)\/service$/.exec(url);
  if (req.method === 'POST' && call) {
    const name = decodeURIComponent(call[1]);
    const svc = services.get(name);
    if (!svc) return json(res, 404, { error: 'not found' });
    if (!req.headers[PLATFORM_CERT_HEADER.toLowerCase()]) {
      // Sin certificado de llamada es la pregunta del precio: responde 402 con la cotización.
      if (svc.quoteDown) return json(res, 503, { error: 'servicio no disponible' });
      quoted.push(name);
      return json(res, 402, { amount: svc.amount, payTo: PAY_TO, asset: 'USDC', service: name, nonce: String(quoted.length), expiresAt: nowS() + 300 });
    }
    const callId = typeof req.headers['x-kiba-call-id'] === 'string' ? req.headers['x-kiba-call-id'] : undefined;
    served.push({ service: name, callId });
    if (svc.delayMs) await sleep(svc.delayMs);
    if (svc.behave === 'fail') return json(res, 500, { error: 'el servicio falló' });
    try {
      return json(res, 200, svc.serve ? await svc.serve(callId) : { ok: true, service: name });
    } catch (err) {
      return json(res, 500, { error: (err as Error).message });
    }
  }
  json(res, 404, { error: 'not found' });
}

// ─── API externa de prueba que cobra con x402 ────────────────────────────────────────────────

/** Esquema de pago simulado: firma "algo" sin tocar la cadena y anota cada firma que se le pide. */
const signedPayments: PaymentRequirements[] = [];
const fakeScheme: SchemeNetworkClient = {
  scheme: 'exact',
  async createPaymentPayload(x402Version, requirements) {
    signedPayments.push(requirements);
    return { x402Version, payload: { transaction: 'AAAA-fake-xdr' } };
  },
};
let seller: Server;
let sellerBase: string;
/** Precio de la API en unidades base y qué hace al recibir el pago. */
let sellerPrice: unknown = '100000';
let sellerOnPaid: 'settle' | 'fail' | 'drop' | 'settle-then-error' | 'garbage-receipt' | 'garbage-receipt-error' = 'settle';
let sellerFree = false;
let sellerPaid = 0;

async function sellerHandler(req: IncomingMessage, res: ServerResponse) {
  await readBody(req);
  if (sellerFree) return json(res, 200, { free: true });
  const sig = req.headers['payment-signature'];
  if (!sig) {
    const accepts = [
      {
        scheme: 'exact',
        network: X402_NETWORK,
        asset: USDC_TESTNET_ADDRESS,
        amount: sellerPrice,
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
        extra: {},
      },
    ] as unknown as PaymentRequirements[];
    const required = { x402Version: 2, resource: { url: `${sellerBase}${req.url}`, description: 'test' }, accepts };
    return json(res, 402, { error: 'payment required' }, { 'payment-required': encodePaymentRequiredHeader(required) });
  }
  sellerPaid++;
  if (sellerOnPaid === 'fail') return json(res, 500, { error: 'boom' });
  // Recibe el pago y corta la conexión sin responder.
  if (sellerOnPaid === 'drop') return void req.socket.destroy();
  // Un recibo que no se puede leer: ni base64 ni JSON.
  if (sellerOnPaid === 'garbage-receipt') return json(res, 200, { ok: true }, { 'payment-response': '%%% esto no es un recibo %%%' });
  if (sellerOnPaid === 'garbage-receipt-error') return json(res, 500, { error: 'boom' }, { 'payment-response': '%%% esto no es un recibo %%%' });
  const payload = decodePaymentSignatureHeader(String(sig));
  const settled = {
    'payment-response': encodePaymentResponseHeader({ success: true, transaction: 'deadbeef'.repeat(8), network: payload.accepted.network, payer: 'GPAYER' }),
  };
  if (sellerOnPaid === 'settle-then-error') return json(res, 500, { error: 'cobré y fallé' }, settled);
  json(res, 200, { ok: true, paidFor: req.url }, settled);
}

// ─── API externa de prueba que cobra con MPP ─────────────────────────────────────────────────

const MPP_SELLER = Keypair.random().publicKey();
let mppSeller: Server;
let mppBase: string;
let mppPaid = 0;
/** Precio de la API de MPP, en USDC. */
let mppPrice = '0.3';
let mppOnPaid: 'settle' | 'fail' = 'settle';

function mppChallenge(amount: string, currency: string) {
  const mppx = MppxServer.create({
    secretKey: 'k'.repeat(40),
    realm: 'vendedor.test',
    methods: [stellarServerCharge({ recipient: MPP_SELLER, currency, network: MPP_NETWORK, store: Store.memory() })],
  }) as unknown as MppCharger;
  return mppx.charge({ amount, description: 'prueba' });
}
async function mppHandler(req: IncomingMessage, res: ServerResponse) {
  await readBody(req);
  if (!req.headers.authorization) {
    const r = await mppChallenge(mppPrice, mppCurrency())(new Request(`${mppBase}${req.url}`));
    if (r.status !== 402) return json(res, 500, { error: 'el vendedor de prueba no pudo emitir el reto' });
    res.writeHead(402, { 'www-authenticate': r.challenge.headers.get('www-authenticate')!, 'content-type': 'application/json' });
    return void res.end(await r.challenge.text());
  }
  mppPaid++;
  if (mppOnPaid === 'fail') return json(res, 500, { error: 'la API no aceptó el pago' });
  const receipt = Receipt.serialize(
    Receipt.from({ method: 'stellar', reference: 'feedbeef'.repeat(8), status: 'success', timestamp: new Date().toISOString() } as never),
  );
  json(res, 200, { ok: true }, { 'payment-receipt': receipt });
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>): Promise<[Server, string]> {
  const server = createServer((req, res) => void handler(req, res).catch((err) => json(res, 500, { error: (err as Error).message })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

before(async () => {
  await initDb();
  [agent, agentBase] = await listen(agentHandler);
  [seller, sellerBase] = await listen(sellerHandler);
  [mppSeller, mppBase] = await listen(mppHandler);
  // El gateway pregunta por cada servicio a esta dirección (no hay registro on-chain en pruebas).
  process.env.KIBA_DISCOVERY_URL = agentBase;
  setX402Scheme(() => fakeScheme);
  // Depósito: se enciende sin contrato detrás (ver _setup-limits-env.ts).
  setChannelChain({} as never);
});

after(async () => {
  setX402Scheme(null);
  setMppPayer(null);
  setChannelChain(null);
  for (const s of [agent, seller, mppSeller]) await new Promise<void>((r) => s.close(() => r()));
  await pool.end();
});

/** Las pruebas que cambian el modo del límite apagan la revisión de las cuentas al final. */
let checkBooks = true;

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  services.clear();
  served = [];
  quoted = [];
  signedPayments.length = 0;
  sellerPrice = '100000';
  sellerOnPaid = 'settle';
  sellerFree = false;
  sellerPaid = 0;
  mppPaid = 0;
  mppPrice = '0.3';
  mppOnPaid = 'settle';
  setMppPayer(async () => 'Payment credencial-de-prueba');
  delete process.env.DAILY_LIMIT_MODE;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
  checkBooks = true;
});

/**
 * Después de CADA prueba, para todas las cuentas: lo que quedó contado en el día es exactamente
 * lo que se cobró (ni una llamada cobrada sin contar, ni una contada sin cobrar), no queda nada
 * a medias, y lo cobrado no pasa del límite. La única excepción a «contado = cobrado» son los
 * pagos que salieron hacia una API externa y se devolvieron: cuentan y no costaron nada.
 */
afterEach(async () => {
  delete process.env.DAILY_LIMIT_MODE;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
  if (!checkBooks) return;
  const users = (await db.prepare('SELECT id FROM users').all()) as Array<{ id: number }>;
  for (const { id } of users) {
    const charged = await chargedTo(id);
    const rows = await reservations(id);
    const confirmed = rows.filter((r) => r.status === 'confirmed').reduce((a, r) => a + r.amount, 0);
    assert.equal(confirmed, charged, `cuenta ${id}: lo contado en el día (${confirmed}) no es lo cobrado (${charged})`);
    assert.equal(rows.filter((r) => r.status === 'held').length, 0, `cuenta ${id}: quedó cupo apartado de una llamada que ya terminó`);
    const returned = rows.filter((r) => r.status === 'returned').reduce((a, r) => a + r.amount, 0);
    const st = await limitStatus(id);
    assert.equal(st.spentLamports, charged + returned, `cuenta ${id}: el gasto de hoy no es lo cobrado más lo pagado y devuelto`);
    assert.equal(st.returnedLamports, returned, `cuenta ${id}: lo pagado y devuelto`);
    assert.ok(st.spentLamports <= st.limitLamports, `cuenta ${id}: se contaron ${st.spentLamports} con un límite de ${st.limitLamports}`);
  }
  const dep = (await db.prepare('SELECT COALESCE(SUM(held), 0)::bigint AS held FROM pay_channels').get()) as { held: number };
  assert.equal(Number(dep.held), 0, 'quedó dinero apartado en un depósito');
  const holds = (await db.prepare('SELECT COUNT(*)::int AS n FROM pay_channel_holds').get()) as { n: number };
  assert.equal(Number(holds.n), 0, 'quedaron apartados sin resolver en un depósito');
});

// ─── Ayudas ──────────────────────────────────────────────────────────────────────────────────

let seq = 0;
async function user(credits = 0): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', ?, ?) RETURNING id`)
    .run(`u${++seq}-${Date.now()}@x.com`, credits, nowS());
  return Number(r.lastInsertRowid);
}
/** Abre un depósito desde la wallet con `lamports` disponibles. */
async function deposit(userId: number, lamports: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pay_channels (user_id, address, kind, salt, channel, wait_ledgers, deposited, status, created_at)
       VALUES (?, ?, 'external', ?, ?, 100, ?, 'open', ?)`,
    )
    .run(userId, Keypair.random().publicKey(), `salt-${userId}`, `C-CANAL-${userId}`, lamports, nowS());
}
async function credits(userId: number): Promise<number> {
  const r = (await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(userId)) as { balance_lamports: number };
  return Number(r.balance_lamports);
}
async function depositSpent(userId: number): Promise<number> {
  const r = (await db.prepare('SELECT spent FROM pay_channels WHERE user_id = ?').get(userId)) as { spent: number } | undefined;
  return Number(r?.spent ?? 0);
}
/** Lo que de verdad se le cobró a la cuenta: cobros menos devoluciones, por créditos y por depósito. */
async function chargedTo(userId: number): Promise<number> {
  const r = (await db
    .prepare(`SELECT COALESCE(SUM(amount_lamports), 0)::bigint AS net FROM transactions WHERE user_id = ? AND type IN ('call', 'refund')`)
    .get(userId)) as { net: number };
  return 0 - Number(r.net);
}
async function reservations(userId: number): Promise<Array<{ status: string; amount: number; paid_with: string | null; service: string | null; call_id: string | null }>> {
  const rows = (await db
    .prepare('SELECT status, amount, paid_with, service, call_id FROM spend_reservations WHERE user_id = ? ORDER BY id')
    .all(userId)) as Array<{ status: string; amount: number; paid_with: string | null; service: string | null; call_id: string | null }>;
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}
const servedBy = (service: string) => served.filter((s) => s.service === service).length;

/** Una llamada a un servicio de Kiba, como la hace la ruta /v1/call o el conector. */
const call = (userId: number, service: string, parentId?: string) =>
  callAndStore({ userId, connectionId: null, service, payload: {}, waitMs: 20_000, parentId });

/** La promesa tiene que acabar en el rechazo por límite diario; devuelve el error para mirarlo. */
async function stoppedAtLimit(p: Promise<unknown>, code: SpendLimitCode = 'daily_limit_reached'): Promise<SpendLimitError> {
  let out: unknown;
  try {
    out = await p;
  } catch (err) {
    assert.ok(err instanceof SpendLimitError, `se esperaba el rechazo por límite y llegó: ${(err as Error).message}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`la llamada pasó y tenía que quedarse en el límite: ${JSON.stringify(out).slice(0, 200)}`);
}
/** La promesa tiene que fallar con un mensaje que cumpla `re` (se mira el mensaje, sin el prefijo "Error:"). */
async function failsWith(p: Promise<unknown>, re: RegExp, note?: string): Promise<Error> {
  let out: unknown;
  try {
    out = await p;
  } catch (err) {
    assert.match((err as Error).message, re, note);
    return err as Error;
  }
  assert.fail(`${note ?? 'la llamada'}: pasó y tenía que fallar con ${re}: ${JSON.stringify(out).slice(0, 200)}`);
}
async function settle<T>(ps: Array<Promise<T>>): Promise<{ ok: T[]; limit: SpendLimitError[]; other: Error[] }> {
  const res = await Promise.allSettled(ps);
  const ok: T[] = [];
  const limit: SpendLimitError[] = [];
  const other: Error[] = [];
  for (const r of res) {
    if (r.status === 'fulfilled') ok.push(r.value);
    else if (r.reason instanceof SpendLimitError) limit.push(r.reason);
    else other.push(r.reason as Error);
  }
  return { ok, limit, other };
}

/**
 * Mientras dure `fn`, la base de datos falla en las consultas cuyo SQL cumpla `match` (las que van
 * fuera de una transacción). No se sustituye ninguna función del gateway: falla la base.
 */
async function withDbFailure<T>(match: (sql: string) => boolean, fn: () => Promise<T>): Promise<T> {
  const real = db.prepare;
  let hits = 0;
  const boom = async () => {
    throw new Error('la base de datos no respondió (fallo inyectado por la prueba)');
  };
  db.prepare = ((sql: string) => {
    if (!match(sql)) return real(sql);
    hits++;
    return { get: boom, all: boom, run: boom };
  }) as typeof db.prepare;
  try {
    return await fn();
  } finally {
    db.prepare = real;
    assert.ok(hits > 0, 'el fallo inyectado nunca se usó: la prueba no probó nada');
  }
}
const READS_BALANCE = (sql: string) => sql.startsWith('SELECT balance_lamports FROM users WHERE id = ?');

/** Lo que hace Claude: llamar una herramienta del conector de Kiba. */
async function tool(userId: number, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const server = buildMcpServer(userId, null);
  const client = new Client({ name: 'claude', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0].text, isError: Boolean(r.isError) };
  } finally {
    await client.close();
  }
}

// ═══ Forma 1: créditos ═══════════════════════════════════════════════════════════════════════

test('créditos: un asistente en bucle se detiene en el límite y no se le cobra de más', async () => {
  const u = await user(USD(5)); // 5 USD de créditos y el límite por defecto, 1 USD al día
  services.set('reloj', { amount: String(USD(0.3)) });

  for (let i = 0; i < 3; i++) {
    const out = await call(u, 'reloj');
    assert.equal(out.status, 'done');
  }
  assert.equal(await credits(u), USD(5) - USD(0.9));

  // La cuarta ya no cabe (0,9 + 0,3 > 1): se rechaza antes de cobrar y el servicio no la recibe.
  const err = await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(err.limitLamports, USD(1));
  assert.equal(err.spentLamports, USD(0.9));
  assert.equal(err.priceLamports, USD(0.3));
  assert.match(err.message, /^límite diario alcanzado/);
  assert.match(err.message, /No se cobró nada/);

  // El bucle sigue insistiendo: nada cambia.
  for (let i = 0; i < 25; i++) await stoppedAtLimit(call(u, 'reloj'));

  assert.equal(await credits(u), USD(5) - USD(0.9), 'el saldo es el de las 3 llamadas que cupieron');
  assert.equal(servedBy('reloj'), 3, 'el servicio solo recibió las 3 llamadas pagadas');
  assert.equal(await chargedTo(u), USD(0.9));
  const txs = (await db.prepare(`SELECT type FROM transactions WHERE user_id = ?`).all(u)) as Array<{ type: string }>;
  assert.deepEqual(txs.map((t) => t.type), ['call', 'call', 'call'], 'ni un cobro de más, ni una devolución');
  const rows = await reservations(u);
  assert.deepEqual(rows.map((r) => [r.status, r.amount, r.paid_with]), Array(3).fill(['confirmed', USD(0.3), 'credit']));
});

test('créditos: el límite se puede gastar exacto, hasta la última unidad', async () => {
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.25)) });
  for (let i = 0; i < 4; i++) await call(u, 'reloj');
  assert.equal((await limitStatus(u)).remainingLamports, 0);
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await credits(u), USD(4));
  assert.equal(servedBy('reloj'), 4);
});

test('créditos: una llamada más barata todavía pasa cuando la cara ya no cabe', async () => {
  const u = await user(USD(5));
  services.set('caro', { amount: String(USD(0.6)) });
  services.set('barato', { amount: String(USD(0.1)) });
  await call(u, 'caro');
  const err = await stoppedAtLimit(call(u, 'caro'));
  assert.equal(err.remainingLamports, USD(0.4));
  await call(u, 'barato');
  assert.equal(await chargedTo(u), USD(0.7));
});

test('créditos: si el servicio falla, se devuelve el dinero y también el cupo del día', async () => {
  const u = await user(USD(5));
  services.set('roto', { amount: String(USD(0.4)), behave: 'fail' });
  // Un bucle contra un servicio caído no se come el límite.
  for (let i = 0; i < 10; i++) await failsWith(call(u, 'roto'), /el servicio falló/);
  assert.equal(await credits(u), USD(5));
  assert.equal((await limitStatus(u)).spentLamports, 0);
  assert.equal(servedBy('roto'), 10);
  assert.deepEqual([...new Set((await reservations(u)).map((r) => r.status))], ['released']);

  // Y cuando vuelve a funcionar, el límite está entero.
  services.set('roto', { amount: String(USD(0.4)) });
  await call(u, 'roto');
  await call(u, 'roto');
  await stoppedAtLimit(call(u, 'roto'));
  assert.equal(await chargedTo(u), USD(0.8));
});

test('créditos: sin saldo y con límite de sobra, el error es de saldo y no queda cupo apartado', async () => {
  const u = await user(USD(0.1));
  services.set('reloj', { amount: String(USD(0.3)) });
  await failsWith(call(u, 'reloj'), /^saldo insuficiente/);
  assert.equal((await limitStatus(u)).spentLamports, 0);
  assert.equal(servedBy('reloj'), 0);
  assert.equal(await credits(u), USD(0.1));
});

test('el límite se revisa antes que el saldo: con el límite en 0 nadie llega a mirar el dinero', async () => {
  const u = await user(USD(5));
  await setDailyLimit(u, 0);
  services.set('reloj', { amount: String(USD(0.3)) });
  const err = await stoppedAtLimit(call(u, 'reloj'), 'price_over_daily_limit');
  assert.match(err.message, /^límite diario en 0 USD/);
  assert.equal(await credits(u), USD(5));
  assert.equal(servedBy('reloj'), 0);
});

test('una llamada que cuesta más que el límite entero se rechaza con su propio código', async () => {
  const u = await user(USD(50));
  services.set('carísimo', { amount: String(USD(3)) });
  const err = await stoppedAtLimit(call(u, 'carísimo'), 'price_over_daily_limit');
  assert.match(err.message, /^límite diario insuficiente/);
  assert.equal(await credits(u), USD(50));
  assert.equal(servedBy('carísimo'), 0);
  assert.equal((await reservations(u)).length, 0);
});

test('un servicio gratis pasa siempre, incluso con el límite en 0, y no cuenta', async () => {
  const u = await user(0);
  await setDailyLimit(u, 0);
  services.set('gratis', { amount: '0' });
  for (let i = 0; i < 5; i++) assert.equal((await call(u, 'gratis')).status, 'done');
  assert.equal(servedBy('gratis'), 5);
  assert.equal((await reservations(u)).length, 0);
});

test('cotización inválida: no se cobra, no se llama al servicio y el saldo no cambia', async () => {
  const u = await user(USD(5));
  const bad: unknown[] = [String(-USD(1)), -USD(1), '0.5', 0.5, '1e7', 'abc', '', ' 5', null, {}, [5], true, '99999999999999999999', Number.MAX_SAFE_INTEGER + 2];
  for (const amount of bad) {
    services.set('raro', { amount });
    await failsWith(call(u, 'raro'), /^precio inválido/, `cotización ${JSON.stringify(amount)}`);
  }
  // Sin `amount` en la cotización.
  services.set('raro', { amount: undefined });
  await failsWith(call(u, 'raro'), /^precio inválido/);

  assert.equal(await credits(u), USD(5), 'una cotización negativa no suma saldo ni lo resta');
  assert.equal(servedBy('raro'), 0);
  assert.equal((await reservations(u)).length, 0);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM transactions WHERE user_id = ?').get(u) as { n: number }).n, 0);
});

test('cotización como número entero (no texto) también vale', async () => {
  const u = await user(USD(5));
  services.set('num', { amount: USD(0.2) });
  await call(u, 'num');
  assert.equal(await credits(u), USD(4.8));
});

test('créditos: 20 llamadas a la vez con un límite que alcanza para 5 → pasan 5 exactas', async () => {
  const u = await user(USD(50));
  services.set('reloj', { amount: String(USD(0.2)), delayMs: 30 });
  const r = await settle(Array.from({ length: 20 }, () => call(u, 'reloj')));
  assert.equal(r.other.length, 0, r.other.map((e) => e.message).join(' | '));
  assert.equal(r.ok.length, 5);
  assert.equal(r.limit.length, 15);
  assert.equal(await credits(u), USD(49));
  assert.equal(servedBy('reloj'), 5, 'el servicio solo sirvió 5');
  assert.equal(await chargedTo(u), USD(1));
});

test('créditos: 20 a la vez contra un servicio caído → todo devuelto y el límite entero', async () => {
  const u = await user(USD(50));
  services.set('roto', { amount: String(USD(0.2)), behave: 'fail', delayMs: 20 });
  const r = await settle(Array.from({ length: 20 }, () => call(u, 'roto')));
  assert.equal(r.ok.length, 0);
  assert.equal(await credits(u), USD(50));
  assert.equal((await limitStatus(u)).spentLamports, 0);
  // Mientras fallaban, las que no cabían a la vez se rechazaron por límite; ninguna cobró.
  assert.equal(r.limit.length + r.other.length, 20);
});

test('una llamada en curso ya ocupa su parte del límite; si falla, la devuelve', async () => {
  const u = await user(USD(5));
  services.set('lento', { amount: String(USD(0.6)), delayMs: 400 });
  const first = call(u, 'lento');
  await sleep(150); // la primera ya cobró y está esperando al servicio
  assert.equal((await limitStatus(u)).spentLamports, USD(0.6), 'lo que está en curso cuenta');
  await stoppedAtLimit(call(u, 'lento'));
  assert.equal((await first).status, 'done');
  assert.equal(await chargedTo(u), USD(0.6));

  // Ahora una lenta que falla: mientras corre ocupa cupo; al fallar lo suelta.
  const v = await user(USD(5));
  services.set('lento-roto', { amount: String(USD(0.6)), delayMs: 400, behave: 'fail' });
  const failing = call(v, 'lento-roto');
  await sleep(150);
  await stoppedAtLimit(call(v, 'lento-roto'));
  await failsWith(failing, /el servicio falló/);
  services.set('lento-roto', { amount: String(USD(0.6)) });
  assert.equal((await call(v, 'lento-roto')).status, 'done');
});

// ═══ Forma 2: depósito desde la wallet ═══════════════════════════════════════════════════════

test('depósito: un asistente en bucle se detiene en el límite y no se le cobra de más', async () => {
  const u = await user(0); // sin créditos: todo sale del depósito
  await deposit(u, USD(5));
  services.set('reloj', { amount: String(USD(0.3)) });

  for (let i = 0; i < 3; i++) {
    const out = await call(u, 'reloj');
    assert.equal(out.status === 'done' && out.paidWith, 'wallet');
  }
  await stoppedAtLimit(call(u, 'reloj'));
  for (let i = 0; i < 25; i++) await stoppedAtLimit(call(u, 'reloj'));

  assert.equal(await depositSpent(u), USD(0.9), 'del depósito solo salieron las 3 llamadas que cupieron');
  assert.equal(servedBy('reloj'), 3);
  assert.deepEqual((await reservations(u)).map((r) => [r.status, r.paid_with]), Array(3).fill(['confirmed', 'deposit']));
});

test('depósito: 20 llamadas a la vez con un límite que alcanza para 5 → pasan 5 exactas', async () => {
  const u = await user(0);
  await deposit(u, USD(50));
  services.set('reloj', { amount: String(USD(0.2)), delayMs: 30 });
  const r = await settle(Array.from({ length: 20 }, () => call(u, 'reloj')));
  assert.equal(r.other.length, 0, r.other.map((e) => e.message).join(' | '));
  assert.equal(r.ok.length, 5);
  assert.equal(r.limit.length, 15);
  assert.equal(await depositSpent(u), USD(1));
  assert.equal(servedBy('reloj'), 5);
});

test('depósito: si el servicio falla, lo apartado vuelve al depósito y el cupo al día', async () => {
  const u = await user(0);
  await deposit(u, USD(5));
  services.set('roto', { amount: String(USD(0.4)), behave: 'fail' });
  for (let i = 0; i < 10; i++) await failsWith(call(u, 'roto'), /el servicio falló/);
  assert.equal(await depositSpent(u), 0);
  assert.equal((await limitStatus(u)).spentLamports, 0);
  services.set('roto', { amount: String(USD(0.4)) });
  await call(u, 'roto');
  assert.equal(await depositSpent(u), USD(0.4));
});

test('depósito: sin fondos suficientes y con límite de sobra, el error es del depósito', async () => {
  const u = await user(0);
  await deposit(u, USD(0.1));
  services.set('reloj', { amount: String(USD(0.3)) });
  await failsWith(call(u, 'reloj'), /^depósito insuficiente/);
  assert.equal((await limitStatus(u)).spentLamports, 0);
  assert.equal(servedBy('reloj'), 0);
});

test('créditos y depósito comparten un solo límite: no hay 1 USD por cada bolsillo', async () => {
  const u = await user(USD(0.5));
  await deposit(u, USD(5));
  services.set('reloj', { amount: String(USD(0.3)) });
  const paid: string[] = [];
  for (let i = 0; i < 3; i++) {
    const out = await call(u, 'reloj');
    if (out.status === 'done') paid.push(out.paidWith);
  }
  assert.deepEqual(paid, ['credit', 'wallet', 'wallet'], 'la primera sale de créditos y las otras del depósito');
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await credits(u), USD(0.2));
  assert.equal(await depositSpent(u), USD(0.6));
  assert.equal(await chargedTo(u), USD(0.9));
});

test('créditos y depósito, 20 a la vez: entre los dos bolsillos nunca se cobra más que el límite', async () => {
  const u = await user(USD(0.4)); // créditos para 2 llamadas
  await deposit(u, USD(50));
  services.set('reloj', { amount: String(USD(0.2)), delayMs: 30 });
  const r = await settle(Array.from({ length: 20 }, () => call(u, 'reloj')));
  const charged = await chargedTo(u);
  assert.equal(charged, r.ok.length * USD(0.2), 'se cobró exactamente lo que se sirvió');
  assert.ok(charged <= USD(1), `se cobró ${charged}`);
  assert.equal(servedBy('reloj'), r.ok.length);
  assert.ok(r.ok.length >= 1 && r.ok.length <= 5);
  // Las que no pasaron fueron por el límite o por perder la carrera del saldo; ninguna cobró.
  for (const e of r.other) assert.match(e.message, /^debit failed: insufficient balance/);
  // Con el límite ya libre de carreras, lo que quede del día se puede gastar.
  while ((await limitStatus(u)).remainingLamports >= USD(0.2)) await call(u, 'reloj');
  assert.equal(await chargedTo(u), USD(1));
  await stoppedAtLimit(call(u, 'reloj'));
});

// ═══ Forma 3: API externa de pago (x402 y MPP) ═══════════════════════════════════════════════

test('API externa (x402): un asistente en bucle se detiene en el límite y la tesorería no firma ni un pago de más', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.3));
  const url = `${sellerBase}/datos`;
  for (let i = 0; i < 3; i++) assert.equal((await callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 })).paid, true);
  const err = await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 }));
  assert.equal(err.spentLamports, USD(0.9));
  for (let i = 0; i < 25; i++) await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 }));

  assert.equal(await credits(u), USD(5) - USD(0.9));
  assert.equal(signedPayments.length, 3, 'la tesorería firmó solo 3 pagos');
  assert.equal(sellerPaid, 3, 'a la API solo le llegaron 3 llamadas pagadas');
  assert.deepEqual((await reservations(u)).map((r) => [r.status, r.amount, r.paid_with]), Array(3).fill(['confirmed', USD(0.3), 'credit']));
  // Cada intento rechazado queda guardado como llamada con error, con el motivo.
  const saved = (await db.prepare(`SELECT status, error FROM call_results WHERE user_id = ?`).all(u)) as Array<{ status: string; error: string | null }>;
  assert.equal(saved.filter((r) => r.status === 'done').length, 3);
  const rejected = saved.filter((r) => r.status === 'error');
  assert.equal(rejected.length, 26);
  for (const r of rejected) assert.match(r.error ?? '', /^límite diario alcanzado/);
  assert.equal(saved.length, 29, 'ninguna llamada quedó pendiente');
});

test('API externa (x402) pagada del depósito: mismo límite', async () => {
  const u = await user(0);
  await deposit(u, USD(5));
  sellerPrice = String(USD(0.3));
  const url = `${sellerBase}/datos`;
  for (let i = 0; i < 3; i++) assert.equal((await callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 })).paidWith, 'wallet');
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 }));
  assert.equal(await depositSpent(u), USD(0.9));
  assert.equal(signedPayments.length, 3);
  assert.deepEqual((await reservations(u)).map((r) => r.paid_with), ['deposit', 'deposit', 'deposit']);
});

test('API externa (x402): 20 a la vez con un límite que alcanza para 5 → se pagan 5 exactas', async () => {
  const u = await user(USD(50));
  sellerPrice = String(USD(0.2));
  const r = await settle(Array.from({ length: 20 }, () => callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })));
  assert.equal(r.other.length, 0, r.other.map((e) => e.message).join(' | '));
  assert.equal(r.ok.length, 5);
  assert.equal(r.limit.length, 15);
  assert.equal(signedPayments.length, 5);
  assert.equal(sellerPaid, 5);
  assert.equal(await credits(u), USD(49));
});

test('API externa (x402): la API recibe el pago y falla en bucle → el dinero se devuelve, cada pago entregado cuenta y el bucle se detiene en el límite', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.4));
  sellerOnPaid = 'fail';
  // Dos pagos entregados y devueltos: 0,8 del día sin que cueste nada.
  for (let i = 0; i < 2; i++) await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /rechazó la llamada pagada \(500\)/);
  assert.equal(await credits(u), USD(5), 'el dinero volvió');
  const st = await limitStatus(u);
  assert.deepEqual([st.spentLamports, st.returnedLamports, st.remainingLamports], [USD(0.8), USD(0.8), USD(0.2)]);
  assert.deepEqual((await reservations(u)).map((r) => [r.status, r.paid_with]), [['returned', null], ['returned', null]]);
  // El tercero ya no cabe: el bucle se detiene, y la tesorería no firma ni entrega otro pago.
  for (let i = 0; i < 4; i++) await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }));
  assert.equal(sellerPaid, 2);
  assert.equal(signedPayments.length, 2);
  assert.equal(await credits(u), USD(5));
  // Lo que todavía cabe sigue pasando, y eso sí se cobra.
  sellerOnPaid = 'settle';
  sellerPrice = String(USD(0.2));
  await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 });
  assert.equal(await chargedTo(u), USD(0.2));
  assert.equal((await limitStatus(u)).spentLamports, USD(1));
});

test('API externa (x402): si la API corta la conexión al recibir el pago, el dinero se devuelve y el pago cuenta', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.4));
  sellerOnPaid = 'drop';
  await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /la llamada pagada a 127\.0\.0\.1:\d+ falló/);
  assert.equal(sellerPaid, 1, 'el pago firmado llegó a la API');
  assert.equal(await credits(u), USD(5));
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['returned']);
  assert.equal((await limitStatus(u)).spentLamports, USD(0.4));
});

test('API externa (x402): si el pago no se pudo firmar, no salió: se devuelve el dinero y no cuenta', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.4));
  // La tesorería no puede firmar (por ejemplo, la red no responde): el pago nunca sale.
  setX402Scheme(() => ({
    scheme: 'exact',
    async createPaymentPayload() {
      throw new Error('la red no responde');
    },
  }));
  try {
    for (let i = 0; i < 6; i++) await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /no se pudo firmar el pago: la red no responde/);
  } finally {
    setX402Scheme(() => fakeScheme);
  }
  assert.equal(sellerPaid, 0, 'a la API no le llegó ningún pago');
  assert.equal(await credits(u), USD(5));
  const st = await limitStatus(u);
  assert.deepEqual([st.spentLamports, st.returnedLamports], [0, 0]);
  assert.deepEqual([...new Set((await reservations(u)).map((r) => r.status))], ['released']);
  // El día sigue entero.
  await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 });
  await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 });
  assert.equal(await chargedTo(u), USD(0.8));
});

test('API externa (x402): si la API cobró y luego respondió error, no hay devolución y sí cuenta', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.6));
  sellerOnPaid = 'settle-then-error';
  const out = await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 });
  assert.equal(out.paid, true);
  assert.match(out.warning ?? '', /la API cobró/);
  assert.equal(await credits(u), USD(4.4));
  assert.equal((await limitStatus(u)).spentLamports, USD(0.6));
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }));
});

test('API externa: una API gratis no cuenta; una que pasa del tope por llamada no aparta cupo', async () => {
  const u = await user(USD(5));
  sellerFree = true;
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/libre` })).paid, false);
  sellerFree = false;
  sellerPrice = String(USD(0.8));
  await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 0.5 }), /repite con maxUsd/);
  assert.equal((await reservations(u)).length, 0);
  assert.equal(await credits(u), USD(5));
});

test('API externa (x402): cotización inválida no se paga', async () => {
  const u = await user(USD(5));
  for (const amount of [String(-USD(1)), '0.5', 'abc']) {
    sellerPrice = amount;
    await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /^precio inválido/, `cotización ${amount}`);
  }
  assert.equal(await credits(u), USD(5));
  assert.equal(signedPayments.length, 0);
  assert.equal((await reservations(u)).length, 0);
});

test('API externa listada en Kiba: la comisión de Kiba también cuenta contra el límite', async () => {
  const pub = await user(0);
  const u = await user(USD(5));
  sellerPrice = String(USD(0.48));
  await registerExternal(pub, {
    slug: 'clima',
    name: 'Clima por ciudad',
    description: 'Devuelve el clima actual de una ciudad.',
    url: `${sellerBase}/clima`,
    method: 'GET',
    params: [{ name: 'city', in: 'query', description: 'Nombre de la ciudad', required: true, example: 'Bogota' }],
  });
  const total = USD(0.48) + externalFee(USD(0.48)); // 0,48 + 5 % = 0,504 USD
  assert.equal(total, USD(0.504));
  const out = await callExternal({ userId: u, connectionId: null, service: 'ext:clima', payload: { city: 'Cali' } });
  assert.equal(out.cost.lamports, total);
  assert.equal((await limitStatus(u)).spentLamports, total);
  // Dos llamadas de 0,48 cabrían en 1 USD; con la comisión (1,008) la segunda ya no.
  const err = await stoppedAtLimit(callExternal({ userId: u, connectionId: null, service: 'ext:clima', payload: { city: 'Cali' } }));
  assert.equal(err.priceLamports, total);
  assert.equal(await credits(u), USD(5) - total);
  assert.equal((await limitStatus(pub)).spentLamports, 0, 'al que publicó el servicio no se le cuenta nada');
});

test('API externa (MPP): un asistente en bucle se detiene en el límite', async () => {
  const u = await user(USD(5));
  mppPrice = '0.3';
  const url = `${mppBase}/datos`;
  for (let i = 0; i < 3; i++) {
    const out = await callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 });
    assert.equal(out.protocol, 'mpp');
  }
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 }));
  for (let i = 0; i < 10; i++) await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url, maxUsd: 1 }));
  assert.equal(mppPaid, 3, 'a la API solo le llegaron 3 pagos');
  assert.equal(await credits(u), USD(5) - USD(0.9));
});

// ═══ Forma 4: un servicio que paga a otro ════════════════════════════════════════════════════

test('servicio que paga a otro: lo que paga cuenta contra el límite de SU cuenta, no la del usuario', async () => {
  const u = await user(USD(5)); // el usuario
  const pub = await user(USD(5)); // la cuenta del publicador con la que el servicio madre paga
  services.set('hija', { amount: String(USD(0.4)) });
  services.set('madre', {
    amount: String(USD(0.2)),
    // Mientras sirve, el servicio madre le paga a otro servicio con su propia cuenta.
    serve: async (callId) => {
      const sub = await call(pub, 'hija', callId).catch((err) => {
        lastSubError = err;
        throw err;
      });
      return { ok: true, sub: sub.status };
    },
  });
  let lastSubError: unknown;

  // Dos llamadas del usuario: el publicador paga dos hijas (0,8 de su 1 USD).
  await call(u, 'madre');
  await call(u, 'madre');
  assert.equal((await limitStatus(u)).spentLamports, USD(0.4), 'al usuario solo le cuenta el precio de la madre');
  assert.equal((await limitStatus(pub)).spentLamports, USD(0.8), 'al publicador le cuentan las hijas');

  // Tercera: la hija ya no cabe en el límite del publicador. La madre falla y al usuario se le devuelve.
  // Lo que lee el usuario (y su asistente) dice de quién es el límite y no trae las cifras de la
  // cuenta del publicador: ni su límite, ni lo que lleva gastado, ni lo que le queda.
  const seen = await failsWith(call(u, 'madre'), /límite diario del publicador/);
  assert.equal(
    seen.message,
    "platform-signed call to 'madre' failed: límite diario del publicador: este servicio no pudo pagar a otro servicio que necesita, porque la cuenta de su publicador llegó a su límite diario de gasto, que vuelve a cero a las 00:00 UTC. Esa llamada entre servicios no se cobró. No es el límite de la cuenta de quien pidió la llamada. Solo el publicador del servicio puede cambiarlo, desde el panel de Kiba.",
  );
  assert.doesNotMatch(seen.message, /0\.80|0\.20|1\.00|0\.40|app\/billing/);
  assert.ok(!(seen instanceof SpendLimitError), 'al usuario no le llega un rechazo por SU límite: por HTTP es un error del servicio, no un 429');
  // El servicio del publicador sí recibió el rechazo con sus cifras, en el cuerpo de la respuesta.
  assert.ok(lastSubError instanceof SpendLimitError);
  assert.equal(lastSubError.subCall, true);
  assert.deepEqual(
    [limitErrorBody(lastSubError).code, limitErrorBody(lastSubError).limitUsd, limitErrorBody(lastSubError).spentUsd, limitErrorBody(lastSubError).priceUsd],
    ['daily_limit_reached', 1, 0.8, 0.4],
  );
  assert.equal(servedBy('hija'), 2, 'la tercera hija nunca se sirvió ni se cobró');
  assert.equal(await credits(pub), USD(5) - USD(0.8));
  assert.equal(await credits(u), USD(5) - USD(0.4), 'al usuario no se le cobró la llamada que falló');
  assert.equal((await limitStatus(u)).spentLamports, USD(0.4));

  // La hija quedó ligada a la llamada madre.
  const linked = (await db.prepare(`SELECT COUNT(*)::int AS n FROM call_results WHERE service = 'hija' AND parent_id IS NOT NULL`).get()) as { n: number };
  assert.equal(linked.n, 3);
  // Y el rechazo no le baja la reputación a la hija.
  const bad = (await db.prepare(`SELECT COUNT(*)::int AS n FROM reputation_observations WHERE service = 'hija' AND outcome = 0`).get()) as { n: number };
  assert.equal(bad.n, 0);
  // A la madre sí se le anota el fallo: el usuario pidió un servicio y no lo recibió. Mantener el
  // límite de su cuenta a la altura de lo que sus servicios pagan es cosa del publicador.
  await sleep(150);
  const madre = (await db.prepare(`SELECT COUNT(*)::int AS n FROM reputation_observations WHERE service = 'madre' AND outcome = 0`).get()) as { n: number };
  assert.equal(madre.n, 1);
  // En la cuenta del publicador, la llamada hija rechazada queda guardada con el mismo texto.
  const row = (await db.prepare(`SELECT error FROM call_results WHERE service = 'hija' AND status = 'error'`).get()) as { error: string };
  assert.match(row.error, /^límite diario del publicador: /);

  // La misma cuenta del publicador, cuando llama ella (su dueño o su asistente, sin llamada madre),
  // ve el rechazo de siempre, con sus cifras.
  const own = await stoppedAtLimit(call(pub, 'hija'));
  assert.equal(own.subCall, false);
  assert.match(own.message, /^límite diario alcanzado: esta llamada cuesta 0\.40 USD y hoy quedan 0\.20 USD del límite de 1\.00 USD/);
});

test('servicio que paga a una API externa: también cuenta contra la cuenta del servicio', async () => {
  const u = await user(USD(5));
  const pub = await user(USD(5));
  sellerPrice = String(USD(0.45));
  services.set('madre', {
    amount: String(USD(0.1)),
    serve: async (callId) => {
      const out = await callX402Url({ userId: pub, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1, parentId: callId });
      return { ok: true, paid: out.paid };
    },
  });
  await call(u, 'madre');
  await call(u, 'madre');
  const seen = await failsWith(call(u, 'madre'), /límite diario del publicador: este servicio no pudo pagar/);
  assert.doesNotMatch(seen.message, /0\.90|0\.10|1\.00|0\.45/);
  assert.equal((await limitStatus(pub)).spentLamports, USD(0.9));
  assert.equal((await limitStatus(u)).spentLamports, USD(0.2));
  assert.equal(sellerPaid, 2);
  assert.equal(signedPayments.length, 2);
});

// ═══ Cuentas, días y cambios de límite ═══════════════════════════════════════════════════════

test('dos cuentas con límites distintos: cada una se detiene en el suyo', async () => {
  const a = await user(USD(20));
  const b = await user(USD(20));
  await setDailyLimit(a, USD(0.5));
  await setDailyLimit(b, USD(2));
  services.set('reloj', { amount: String(USD(0.25)) });
  let na = 0;
  let nb = 0;
  for (let i = 0; i < 12; i++) {
    await call(a, 'reloj').then(() => na++, (e) => assert.ok(e instanceof SpendLimitError));
    await call(b, 'reloj').then(() => nb++, (e) => assert.ok(e instanceof SpendLimitError));
  }
  assert.equal(na, 2);
  assert.equal(nb, 8);
  assert.equal(await credits(a), USD(19.5));
  assert.equal(await credits(b), USD(18));
});

test('al día siguiente puede pagar otra vez', async () => {
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.5)) });
  await call(u, 'reloj');
  await call(u, 'reloj');
  await stoppedAtLimit(call(u, 'reloj'));
  // Pasa la medianoche UTC: lo gastado queda en el día anterior.
  await db.prepare('UPDATE spend_reservations SET day = day - 1 WHERE user_id = ?').run(u);
  const st = await limitStatus(u);
  assert.equal(st.spentLamports, 0);
  assert.equal(st.resetsAt, (utcDay(nowS()) + 1) * 86_400);
  await call(u, 'reloj');
  await call(u, 'reloj');
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await credits(u), USD(3));
  checkBooks = false; // lo cobrado suma dos días; la revisión general compara un solo día
});

test('el dueño sube el límite y el asistente puede seguir; lo baja y se detiene', async () => {
  const u = await user(USD(10));
  services.set('reloj', { amount: String(USD(0.5)) });
  await call(u, 'reloj');
  await call(u, 'reloj');
  await stoppedAtLimit(call(u, 'reloj'));
  await setDailyLimit(u, USD(2));
  await call(u, 'reloj');
  assert.equal((await limitStatus(u)).remainingLamports, USD(0.5));
  await setDailyLimit(u, USD(1.5));
  const err = await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(err.limitLamports, USD(1.5));
  // Volver al valor por defecto (1 USD) con 1,5 ya gastado: sigue detenido, y no se rompe nada.
  await setDailyLimit(u, USD(2));
  assert.equal((await call(u, 'reloj')).status, 'done');
  assert.equal(await chargedTo(u), USD(2));
});

// ═══ Lo que ve el asistente y lo que no le pasa al servicio ══════════════════════════════════

test('por el conector, el asistente recibe un error claro y el servicio no pierde reputación', async () => {
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  const ok = await tool(u, 'call_agent', { service: 'reloj', payload: {} });
  assert.equal(ok.isError, false, ok.text);
  const stopped = await tool(u, 'call_agent', { service: 'reloj', payload: {} });
  assert.equal(stopped.isError, true);
  assert.match(stopped.text, /^Error: límite diario alcanzado: esta llamada cuesta 0\.60 USD y hoy quedan 0\.40 USD del límite de 1\.00 USD/);
  assert.match(stopped.text, /No se cobró nada/);
  assert.match(stopped.text, /Solo el dueño de la cuenta puede cambiarlo/);
  assert.match(stopped.text, /No repitas la llamada/);

  // Lo mismo con una API externa.
  sellerPrice = String(USD(0.6));
  const url = await tool(u, 'call_url', { url: `${sellerBase}/datos`, maxUsd: 1 });
  assert.equal(url.isError, true);
  assert.match(url.text, /^Error: límite diario alcanzado/);

  // La llamada rechazada queda guardada con su motivo, y no cuenta como fallo del servicio.
  const row = (await db.prepare(`SELECT status, error FROM call_results WHERE user_id = ? AND service = 'reloj' ORDER BY created_at DESC, id DESC`).all(u)) as Array<{ status: string; error: string | null }>;
  assert.equal(row.filter((r) => r.status === 'error' && /^límite diario/.test(r.error ?? '')).length, 1);
  await sleep(50); // las observaciones se anotan sin esperar
  const obs = (await db.prepare(`SELECT outcome FROM reputation_observations WHERE service = 'reloj'`).all()) as Array<{ outcome: number }>;
  assert.deepEqual(obs.map((o) => Number(o.outcome)), [1], 'solo la llamada que se sirvió dejó observación, y buena');
  assert.equal(await credits(u), USD(4.4));
});

test('un fallo de verdad del servicio sí deja su observación (control de la prueba anterior)', async () => {
  const u = await user(USD(5));
  services.set('roto', { amount: String(USD(0.1)), behave: 'fail' });
  await assert.rejects(() => call(u, 'roto'));
  await sleep(50);
  const obs = (await db.prepare(`SELECT outcome FROM reputation_observations WHERE service = 'roto'`).all()) as Array<{ outcome: number }>;
  assert.deepEqual(obs.map((o) => Number(o.outcome)), [0]);
});

// ═══ Interruptor ═════════════════════════════════════════════════════════════════════════════

test('modo observe: no rechaza, pero lo cobrado queda anotado en el día', async () => {
  process.env.DAILY_LIMIT_MODE = 'observe';
  checkBooks = false; // en este modo se cobra por encima del límite a propósito
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  for (let i = 0; i < 3; i++) assert.equal((await call(u, 'reloj')).status, 'done');
  assert.equal(await credits(u), USD(3.2));
  assert.equal((await limitStatus(u)).spentLamports, USD(1.8));
  assert.equal((await reservations(u)).filter((r) => r.status === 'confirmed').length, 3);
});

test('modo off: el cobro funciona como antes del límite y no se anota nada', async () => {
  process.env.DAILY_LIMIT_MODE = 'off';
  checkBooks = false;
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  for (let i = 0; i < 3; i++) assert.equal((await call(u, 'reloj')).status, 'done');
  sellerPrice = String(USD(0.6));
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })).paid, true);
  assert.equal(await credits(u), USD(2.6));
  assert.equal((await reservations(u)).length, 0);
});

test('con otro valor por defecto (variable de entorno) las cuentas sin límite propio lo usan', async () => {
  process.env.DAILY_LIMIT_DEFAULT_USD = '0.5';
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.3)) });
  await call(u, 'reloj');
  const err = await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(err.limitLamports, USD(0.5));
  assert.equal(await credits(u), USD(4.7));
});

// ═══ Hallazgos de la revisión del 2026-12-22 ═════════════════════════════════════════════════

test('API externa (x402) pagada del depósito: si la API rechaza el pago, lo apartado vuelve al depósito y el pago entregado cuenta', async () => {
  const u = await user(0);
  await deposit(u, USD(5));
  sellerPrice = String(USD(0.4));
  sellerOnPaid = 'fail';
  for (let i = 0; i < 2; i++) await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /rechazó la llamada pagada \(500\)/);
  assert.equal(await depositSpent(u), 0, 'del depósito no salió nada');
  assert.equal((await limitStatus(u)).spentLamports, USD(0.8));
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['returned', 'returned']);
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }));
  assert.equal(sellerPaid, 2);
  sellerOnPaid = 'settle';
  sellerPrice = String(USD(0.2));
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })).paidWith, 'wallet');
  assert.equal(await depositSpent(u), USD(0.2));
});

test('API externa (x402): un recibo que no se puede leer no deja la llamada a medias', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.4));
  // La API respondió bien y mandó un recibo corrupto: se cobra y cuenta, como cualquier respuesta buena.
  sellerOnPaid = 'garbage-receipt';
  const out = await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 });
  assert.equal(out.paid, true);
  assert.equal(await credits(u), USD(4.6));
  assert.equal((await limitStatus(u)).spentLamports, USD(0.4));
  // La API respondió con error y un recibo corrupto: no hay prueba de cobro, se devuelve el
  // dinero. El pago salió, así que cuenta contra el día.
  sellerOnPaid = 'garbage-receipt-error';
  await failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /rechazó la llamada pagada \(500\)/);
  assert.equal(await credits(u), USD(4.6));
  const st = await limitStatus(u);
  assert.deepEqual([st.spentLamports, st.returnedLamports], [USD(0.8), USD(0.4)]);
  const pending = (await db.prepare(`SELECT COUNT(*)::int AS n FROM call_results WHERE user_id = ? AND status = 'pending'`).get(u)) as { n: number };
  assert.equal(pending.n, 0, 'no queda ninguna llamada sin cerrar');
});

test('API externa (MPP): la API recibe el pago y falla en bucle → el dinero se devuelve, cada pago entregado cuenta y el bucle se detiene', async () => {
  const u = await user(USD(5));
  mppPrice = '0.4';
  mppOnPaid = 'fail';
  for (let i = 0; i < 2; i++) await failsWith(callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 }), /rechazó la llamada pagada \(500\)/);
  assert.equal(await credits(u), USD(5));
  assert.equal((await limitStatus(u)).spentLamports, USD(0.8));
  for (let i = 0; i < 3; i++) await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 }));
  assert.equal(mppPaid, 2);
  mppOnPaid = 'settle';
  mppPrice = '0.2';
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 })).paid, true);
  assert.equal(await chargedTo(u), USD(0.2));
});

test('API externa (MPP): si el pago no se pudo firmar, no salió y no cuenta', async () => {
  const u = await user(USD(5));
  mppPrice = '0.4';
  setMppPayer(async () => {
    throw new Error('la tesorería no pudo firmar');
  });
  for (let i = 0; i < 4; i++) await failsWith(callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 }), /no se pudo firmar el pago: la tesorería no pudo firmar/);
  assert.equal(mppPaid, 0);
  assert.equal(await credits(u), USD(5));
  assert.equal((await limitStatus(u)).spentLamports, 0);
  assert.deepEqual([...new Set((await reservations(u)).map((r) => r.status))], ['released']);
});

test('API externa (MPP) pagada del depósito: mismo límite', async () => {
  const u = await user(0);
  await deposit(u, USD(5));
  mppPrice = '0.3';
  for (let i = 0; i < 3; i++) assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 })).paidWith, 'wallet');
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${mppBase}/datos`, maxUsd: 1 }));
  assert.equal(await depositSpent(u), USD(0.9));
  assert.equal(mppPaid, 3);
  assert.deepEqual((await reservations(u)).map((r) => r.paid_with), ['deposit', 'deposit', 'deposit']);
});

test('modo observe con depósito y con API externa: tampoco rechaza y lo cobrado queda anotado', async () => {
  process.env.DAILY_LIMIT_MODE = 'observe';
  checkBooks = false; // en este modo se cobra por encima del límite a propósito
  const u = await user(0);
  await deposit(u, USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  for (let i = 0; i < 2; i++) assert.equal((await call(u, 'reloj')).status, 'done');
  sellerPrice = String(USD(0.6));
  for (let i = 0; i < 2; i++) assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })).paidWith, 'wallet');
  assert.equal(await depositSpent(u), USD(2.4));
  assert.equal((await limitStatus(u)).spentLamports, USD(2.4));
  assert.deepEqual((await reservations(u)).map((r) => [r.status, r.paid_with]), Array(4).fill(['confirmed', 'deposit']));
});

// ─── La base de datos falla a mitad de una llamada ───────────────────────────────────────────

test('si la base falla justo después de apartar el cupo, antes de cobrar, el cupo se suelta (servicio de Kiba)', async () => {
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  await withDbFailure(READS_BALANCE, () => failsWith(call(u, 'reloj'), /fallo inyectado/));
  assert.equal(servedBy('reloj'), 0, 'el servicio no llegó a recibir la llamada');
  assert.equal(await credits(u), USD(5));
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['released']);
  assert.equal((await limitStatus(u)).spentLamports, 0);
  // La cuenta puede pagar esa misma llamada el mismo día: no se quedó sin cupo por el fallo.
  assert.equal((await call(u, 'reloj')).status, 'done');
});

test('si la base falla justo después de apartar el cupo, antes de cobrar, el cupo se suelta (API externa)', async () => {
  const u = await user(USD(5));
  sellerPrice = String(USD(0.6));
  await withDbFailure(READS_BALANCE, () => failsWith(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }), /fallo inyectado/));
  assert.equal(signedPayments.length, 0, 'la tesorería no firmó nada');
  assert.equal(await credits(u), USD(5));
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['released']);
  const row = (await db.prepare(`SELECT status FROM call_results WHERE user_id = ?`).get(u)) as { status: string };
  assert.equal(row.status, 'error', 'la llamada queda cerrada, no pendiente');
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })).paid, true);
});

test('si no se puede anotar que el cupo se soltó, la llamada falla con su error de verdad y el cupo sigue contando (de más, nunca de menos)', async () => {
  checkBooks = false; // aquí lo contado queda, a propósito, por encima de lo cobrado
  const u = await user(USD(5));
  services.set('roto', { amount: String(USD(0.6)), behave: 'fail' });
  services.set('reloj', { amount: String(USD(0.6)) });
  await withDbFailure(
    (sql) => sql.includes('UPDATE spend_reservations') && sql.includes(`'released'`),
    () => failsWith(call(u, 'roto'), /el servicio falló/),
  );
  assert.equal(await credits(u), USD(5), 'el dinero sí se devolvió');
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['held']);
  assert.equal((await limitStatus(u)).spentLamports, USD(0.6));
  // Con 0,60 contados de más, otra de 0,60 ya no cabe hoy: el fallo nunca abre el límite.
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await credits(u), USD(5));
});

test('si no se puede anotar que la llamada quedó cobrada, la llamada sale bien y su precio sigue contando', async () => {
  checkBooks = false; // la fila queda apartada en vez de confirmada; cuenta igual
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  const out = await withDbFailure(
    (sql) => sql.includes('UPDATE spend_reservations') && sql.includes(`'confirmed'`),
    () => call(u, 'reloj'),
  );
  assert.equal(out.status, 'done');
  assert.equal(await credits(u), USD(4.4));
  assert.deepEqual((await reservations(u)).map((r) => r.status), ['held']);
  assert.equal((await limitStatus(u)).spentLamports, USD(0.6), 'lo cobrado cuenta aunque no se pudo confirmar');
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await credits(u), USD(4.4));
});

// ─── Escenarios del plan que faltaban por probar (17, 57, 61 y 62) ───────────────────────────

test('el mismo día con créditos, con depósito y con una API externa: todo suma a un solo límite', async () => {
  const u = await user(USD(0.3)); // créditos para una sola llamada
  await deposit(u, USD(5));
  services.set('reloj', { amount: String(USD(0.3)) });
  sellerPrice = String(USD(0.3));
  const a = await call(u, 'reloj');
  assert.equal(a.status === 'done' && a.paidWith, 'credit');
  const b = await call(u, 'reloj');
  assert.equal(b.status === 'done' && b.paidWith, 'wallet');
  assert.equal((await callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 })).paidWith, 'wallet');
  // 0,90 gastados entre las tres formas: ni otro servicio ni otra API externa de 0,30 caben ya.
  await stoppedAtLimit(call(u, 'reloj'));
  await stoppedAtLimit(callX402Url({ userId: u, connectionId: null, url: `${sellerBase}/datos`, maxUsd: 1 }));
  assert.equal(await chargedTo(u), USD(0.9));
  assert.deepEqual((await reservations(u)).filter((r) => r.status === 'confirmed').map((r) => r.paid_with), ['credit', 'deposit', 'deposit']);
});

test('una llamada rechazada por límite no deja ganancia para el publicador ni pregunta de calificar', async () => {
  const u = await user(USD(5));
  services.set('reloj', { amount: String(USD(0.6)) });
  assert.equal((await call(u, 'reloj')).status, 'done');
  for (let i = 0; i < 5; i++) await stoppedAtLimit(call(u, 'reloj'));
  const stopped = await tool(u, 'call_agent', { service: 'reloj', payload: {} });
  assert.equal(stopped.isError, true);
  assert.doesNotMatch(stopped.text, /ratingPrompt/);
  const earned = (await db.prepare(`SELECT COUNT(*)::int AS n FROM agent_earnings WHERE service = 'reloj'`).get()) as { n: number };
  assert.equal(earned.n, 1, 'el publicador solo gana por la llamada que se sirvió');
  const holds = (await db.prepare(`SELECT COUNT(*)::int AS n FROM earning_holds`).get()) as { n: number };
  assert.equal(holds.n, 0);
  assert.equal(servedBy('reloj'), 1);
  // Cada intento rechazado sí le pregunta el precio al servicio (no es un cobro; está declarado).
  assert.equal(quoted.filter((q) => q === 'reloj').length, 7);
});

test('si el servicio cambia de precio entre una llamada y otra, cada una se mide con su precio de ese momento', async () => {
  const u = await user(USD(5));
  const svc: FakeService = { amount: String(USD(0.3)) };
  services.set('reloj', svc);
  await call(u, 'reloj');
  svc.amount = String(USD(0.8)); // ahora cuesta 0,80: con 0,30 gastados ya no cabe
  const err = await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(err.priceLamports, USD(0.8));
  svc.amount = String(USD(0.7)); // 0,70 sí cabe exacto
  await call(u, 'reloj');
  svc.amount = String(USD(0.0000001)); // y ya no cabe ni la unidad más pequeña
  await stoppedAtLimit(call(u, 'reloj'));
  assert.equal(await chargedTo(u), USD(1));
});

test('si el servicio no responde cuando se le pregunta el precio, no se aparta cupo ni se cobra', async () => {
  const u = await user(USD(5));
  services.set('caido', { amount: String(USD(0.3)), quoteDown: true });
  for (let i = 0; i < 3; i++) {
    const err = await failsWith(call(u, 'caido'), /./);
    assert.ok(!(err instanceof SpendLimitError));
  }
  await failsWith(call(u, 'no-existe'), /./);
  assert.equal((await reservations(u)).length, 0);
  assert.equal(await credits(u), USD(5));
  assert.equal(servedBy('caido'), 0);
});
