// Cotización antes de la llamada y límite de confirmación, de punta a punta: las rutas de pago, las
// de cotizar y el conector en /mcp, con la autenticación real, contra servicios de prueba que
// cotizan y cobran como los reales. Solo la cadena está fuera.
//
// Los casos salen de lo que promete el entregable: se cobra lo cotizado, una cotización vencida no
// se paga, por encima del límite la persona contesta antes de pagar, y por debajo no se le pregunta.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';
import './_dia-utc';
import './_setup-limits-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { Keypair } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { db, initDb, pool } from '../src/db';
import { signJwt } from '../src/auth';
import { createApiKey } from '../src/api-keys';
import { loadSession } from '../src/http-auth';
import { mountCallRoutes } from '../src/calls-http';
import { mountLimitRoutes } from '../src/limits-http';
import { mountQuoteRoutes } from '../src/quotes-http';
import { handleMcpRequest } from '../src/mcp';
import { mcpTokenVerifier, protectedResourceMetadataUrl } from '../src/mcp-oauth';
import { registerExternal } from '../src/external';
import { setDailyLimit } from '../src/limits';
import { isServiceFault } from '../src/reputation';
import { setChannelChain } from '../src/channel';
import {
  ConfirmationRequiredError,
  QuoteError,
  defaultConfirmLimitLamports,
  payloadHash,
  quoteConfigProblems,
  quoteTtlSeconds,
} from '../src/quotes';
import { startPaidServices, type PaidServices } from './_paid-services';

const USD = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);
type Json = Record<string, any>;

let paid: PaidServices;
let server: Server;
let base: string;

before(async () => {
  await initDb();
  paid = await startPaidServices();
  setChannelChain({} as never);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(loadSession);
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PUBLIC_URL = base;
  const mcpBearer = requireBearerAuth({ verifier: mcpTokenVerifier, resourceMetadataUrl: protectedResourceMetadataUrl(base) });
  app.all('/mcp', mcpBearer, (req, res) => {
    void handleMcpRequest(req, res);
  });
  mountLimitRoutes(app);
  mountQuoteRoutes(app);
  mountCallRoutes(app);
});

after(async () => {
  setChannelChain(null);
  await paid.stop();
  await new Promise<void>((r) => server.close(() => r()));
  await db.exec(TRUNCATE_SQL);
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  paid.reset();
  delete process.env.CONFIRM_LIMIT_DEFAULT_USD; // el valor por defecto: 0,10 USD
  delete process.env.QUOTE_TTL_SECONDS;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
  paid.services.set('reloj', { amount: String(USD(0.005)) }); // barato
  paid.services.set('modelo-3d', { amount: String(USD(0.35)) }); // caro
});

// ─── Cuentas, conexiones y llamadas ──────────────────────────────────────────────────────────

interface Account {
  id: number;
  email: string;
}
let seq = 0;
async function account(credits = USD(5)): Promise<Account> {
  const email = `persona${++seq}-${Date.now()}@ejemplo.com`;
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', ?, ?) RETURNING id`)
    .run(email, credits, nowS());
  return { id: Number(r.lastInsertRowid), email };
}
const session = (u: Account) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });
interface Conn {
  secret: string;
  headers: Record<string, string>;
}
async function connection(u: Account): Promise<Conn> {
  const k = await createApiKey(u.id, 'asistente');
  return { secret: k.secret, headers: { authorization: `Bearer ${k.secret}` } };
}
async function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; data: Json }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as Json };
}
const quote = (c: Conn, service: string, payload: unknown = {}) => send('POST', '/v1/quotes', c.headers, { service, payload });
const call = (c: Conn, service: string, extra: Json = {}, payload: unknown = {}) => send('POST', '/v1/call', c.headers, { service, payload, ...extra });
/** Lo que hace Claude: conectarse a /mcp con su token y llamar una herramienta del conector. */
async function tool(c: Conn, name: string, args: Json): Promise<{ isError: boolean; text: string; data: Json }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: c.headers } });
  const client = new Client({ name: 'claude', version: '1' });
  await client.connect(transport);
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content[0].text;
    return { text, isError: Boolean(r.isError), data: text.startsWith('{') ? (JSON.parse(text) as Json) : {} };
  } finally {
    await client.close();
  }
}

// ─── Mirar lo que quedó ──────────────────────────────────────────────────────────────────────

/** Lo que de verdad se le cobró a la cuenta: cobros menos devoluciones. */
async function charged(u: Account): Promise<number> {
  const r = await db
    .prepare(`SELECT COALESCE(SUM(amount_lamports), 0)::bigint AS net FROM transactions WHERE user_id = ? AND type IN ('call', 'refund')`)
    .get<{ net: number }>(u.id);
  return 0 - Number(r!.net);
}
const history = (u: Account) => db.prepare('SELECT id, service, status FROM call_results WHERE user_id = ? ORDER BY created_at').all<Json>(u.id);
/** No se cobró nada, no se apartó cupo del día y el servicio no recibió la llamada. */
async function nothingHappened(u: Account): Promise<void> {
  assert.equal(await charged(u), 0, 'no se cobró nada');
  const held = await db.prepare(`SELECT COUNT(*) AS n FROM spend_reservations WHERE user_id = ? AND status <> 'released'`).get<{ n: number }>(u.id);
  assert.equal(Number(held!.n), 0, 'no quedó cupo apartado');
  assert.equal(paid.served.length, 0, 'el servicio no recibió la llamada');
}
const expire = (quoteId: string) => db.prepare('UPDATE call_quotes SET expires_at = ? WHERE id = ?').run(nowS() - 1, quoteId);

// ─── Se cobra lo cotizado ────────────────────────────────────────────────────────────────────

test('10 llamadas cotizadas: se cobra exactamente lo cotizado, aunque el servicio cambie su precio entre medias', async () => {
  const u = await account();
  const c = await connection(u);
  let total = 0;
  for (let i = 1; i <= 10; i++) {
    const price = USD(0.001) * i + i; // precios distintos, con decimales finos
    paid.services.set('traductor', { amount: String(price) });
    const q = await quote(c, 'traductor', { texto: 'x'.repeat(i) });
    assert.equal(q.status, 200, JSON.stringify(q.data));
    assert.equal(q.data.price.baseUnits, price);
    assert.equal(q.data.confirmationRequired, false);
    // El servicio sube el precio después de cotizar: la persona paga el que vio.
    paid.services.set('traductor', { amount: String(price * 3) });
    const r = await call(c, 'traductor', { quoteId: q.data.quoteId }, { texto: 'x'.repeat(i) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.cost.lamports, price, `llamada ${i}`);
    total += price;
    assert.equal(await charged(u), total);
  }
  // El historial de la evidencia: lo cotizado y lo cobrado de cada una.
  const list = (await send('GET', '/v1/quotes', session(u))).data as unknown as Json[];
  assert.equal(list.length, 10);
  for (const x of list) {
    assert.equal(x.status, 'used');
    assert.equal(x.quotedUsd, x.chargedUsd);
    assert.match(x.resultId, /^res_/);
  }
});

test('con el depósito de la wallet también se cobra lo cotizado', async () => {
  const u = await account(0);
  const c = await connection(u);
  await db
    .prepare(
      `INSERT INTO pay_channels (user_id, address, kind, salt, channel, wait_ledgers, deposited, status, created_at)
       VALUES (?, ?, 'external', ?, ?, 100, ?, 'open', ?)`,
    )
    .run(u.id, Keypair.random().publicKey(), `salt-${u.id}`, `C-CANAL-${u.id}`, USD(1), nowS());
  const q = await quote(c, 'reloj');
  paid.services.set('reloj', { amount: String(USD(0.09)) });
  const r = await call(c, 'reloj', { quoteId: q.data.quoteId });
  assert.equal(r.data.mode, 'deposit');
  const ch = await db.prepare('SELECT spent FROM pay_channels WHERE user_id = ?').get<{ spent: number }>(u.id);
  assert.equal(Number(ch!.spent), USD(0.005));
});

test('una cotización vencida se rechaza sin cobrar y no queda como un fallo en el historial', async () => {
  const u = await account();
  const c = await connection(u);
  const q = await quote(c, 'reloj');
  assert.ok(q.data.expiresInSeconds > 290 && q.data.expiresInSeconds <= 300);
  await expire(q.data.quoteId);
  const r = await call(c, 'reloj', { quoteId: q.data.quoteId });
  assert.equal(r.status, 410);
  assert.equal(r.data.code, 'quote_expired');
  await nothingHappened(u);
  assert.deepEqual(await history(u), []);
  // Vencida no se salva con un sí.
  assert.equal((await call(c, 'reloj', { quoteId: q.data.quoteId, confirmed: true })).status, 410);
  await nothingHappened(u);
});

test('una cotización sirve una sola vez, también si llegan dos llamadas a la vez', async () => {
  const u = await account();
  const c = await connection(u);
  const q = await quote(c, 'reloj');
  const all = await Promise.all(Array.from({ length: 8 }, () => call(c, 'reloj', { quoteId: q.data.quoteId })));
  assert.equal(all.filter((r) => r.status === 200).length, 1);
  for (const r of all.filter((x) => x.status !== 200)) assert.deepEqual([r.status, r.data.code], [409, 'quote_used']);
  assert.equal(await charged(u), USD(0.005));
  assert.equal(paid.served.length, 1);
});

test('la cotización es de ese pedido, esa conexión y esa cuenta', async () => {
  const u = await account();
  const c = await connection(u);
  const other = await connection(u);
  const stranger = await connection(await account());
  paid.services.set('caro', { amount: String(USD(0.09)) });
  const q = (await quote(c, 'reloj', { a: 1, b: { x: 1, y: 2 } })).data.quoteId as string;

  const differs = await call(c, 'reloj', { quoteId: q }, { a: 2, b: { x: 1, y: 2 } });
  assert.deepEqual([differs.status, differs.data.code], [409, 'quote_mismatch']);
  const otherService = await call(c, 'caro', { quoteId: q }, { a: 1, b: { x: 1, y: 2 } });
  assert.deepEqual([otherService.status, otherService.data.code], [409, 'quote_mismatch']);
  for (const who of [other, stranger]) {
    const r = await call(who, 'reloj', { quoteId: q }, { a: 1, b: { x: 1, y: 2 } });
    assert.deepEqual([r.status, r.data.code], [404, 'quote_not_found']);
    assert.equal((await call(who, 'reloj', { quoteId: q, confirmed: false })).status, 404, 'tampoco la puede rechazar');
  }
  assert.equal((await call(c, 'reloj', { quoteId: 'quo_inventada' })).status, 404);
  await nothingHappened(u);
  // Los intentos de arriba no la gastaron, y el orden de las claves no importa.
  assert.equal((await call(c, 'reloj', { quoteId: q }, { b: { y: 2, x: 1 }, a: 1 })).status, 200);
});

test('la huella del pedido distingue lo que el servicio distingue', () => {
  assert.equal(payloadHash({ a: 1, b: 2 }), payloadHash({ b: 2, a: 1 }));
  assert.equal(payloadHash(undefined), payloadHash({}));
  assert.equal(payloadHash({ a: undefined }), payloadHash({}));
  const distinct = [{}, [], { a: 1 }, { a: '1' }, { a: [1, 2] }, { a: [2, 1] }, { a: null }, { a: { b: 1 } }, [['a', 1]], { a: [['b', 1]] }];
  assert.equal(new Set(distinct.map(payloadHash)).size, distinct.length);
});

// ─── El límite de confirmación ───────────────────────────────────────────────────────────────

test('por encima del límite: se para, la persona dice que sí y se paga lo cotizado', async () => {
  const u = await account();
  const c = await connection(u);
  const q = await quote(c, 'modelo-3d');
  assert.equal(q.data.confirmationRequired, true);
  assert.equal(q.data.confirmLimitUsd, 0.1);
  assert.equal(q.data.confirmLimitScope, 'default');

  const stopped = await call(c, 'modelo-3d', { quoteId: q.data.quoteId });
  assert.equal(stopped.status, 409);
  assert.equal(stopped.data.code, 'confirmation_required');
  assert.equal(stopped.data.quoteId, q.data.quoteId, 'es la misma cotización: no se gastó');
  assert.equal(stopped.data.price.usd, 0.35);
  assert.match(stopped.data.error, /0\.35 USD.*0\.10 USD.*No se cobró nada/);
  await nothingHappened(u);
  assert.deepEqual(await history(u), []);

  const yes = await call(c, 'modelo-3d', { quoteId: q.data.quoteId, confirmed: true });
  assert.equal(yes.status, 200, JSON.stringify(yes.data));
  assert.equal(await charged(u), USD(0.35));
  const [x] = (await send('GET', '/v1/quotes', session(u))).data as unknown as Json[];
  assert.ok(x.confirmedAt >= x.quotedAt, 'queda anotado cuándo llegó el sí');
  assert.equal(x.confirmLimitUsd, 0.1);
});

test('la persona dice que no: no se cobra nada y esa cotización ya no se puede pagar', async () => {
  const u = await account();
  const c = await connection(u);
  const q = (await quote(c, 'modelo-3d')).data.quoteId as string;
  const no = await call(c, 'modelo-3d', { quoteId: q, confirmed: false });
  assert.equal(no.status, 200);
  assert.equal(no.data.status, 'declined');
  const after = await call(c, 'modelo-3d', { quoteId: q, confirmed: true });
  assert.deepEqual([after.status, after.data.code], [409, 'quote_declined']);
  await nothingHappened(u);
  const [x] = (await send('GET', '/v1/quotes', session(u))).data as unknown as Json[];
  assert.deepEqual([x.status, x.quotedUsd, x.chargedUsd], ['declined', 0.35, 0]);
});

test('por debajo del límite, o justo en él, se paga sin preguntar', async () => {
  const u = await account();
  const c = await connection(u);
  paid.services.set('justo', { amount: String(USD(0.1)) });
  paid.services.set('apenas-mas', { amount: String(USD(0.1) + 1) });
  for (const s of ['reloj', 'justo']) {
    const q = await quote(c, s);
    assert.equal(q.data.confirmationRequired, false, s);
    assert.equal((await call(c, s, { quoteId: q.data.quoteId })).status, 200, s);
  }
  assert.equal((await quote(c, 'apenas-mas')).data.confirmationRequired, true);
});

test('el límite de un servicio manda sobre el general, para arriba y para abajo', async () => {
  const u = await account();
  const c = await connection(u);
  const put = (service: string, usd: number | null) =>
    send('PUT', `/v1/confirm-limits/services/${encodeURIComponent(service)}`, session(u), { confirm_limit_usd: usd });
  assert.equal((await put('modelo-3d', 0.5)).status, 200);
  assert.equal((await put('reloj', 0.001)).status, 200);

  const big = await quote(c, 'modelo-3d');
  assert.deepEqual([big.data.confirmationRequired, big.data.confirmLimitScope], [false, 'service']);
  assert.equal((await call(c, 'modelo-3d', { quoteId: big.data.quoteId })).status, 200);

  const small = await quote(c, 'reloj');
  assert.equal(small.data.confirmationRequired, true);
  const stopped = await call(c, 'reloj', { quoteId: small.data.quoteId });
  assert.deepEqual([stopped.status, stopped.data.confirmLimitScope], [409, 'service']);

  // Sin el suyo, vuelve al general.
  await put('reloj', null);
  assert.equal((await call(c, 'reloj', { quoteId: small.data.quoteId })).status, 200);
});

test('vale el límite que la cuenta tiene al llamar, no el que tenía al cotizar', async () => {
  const u = await account();
  const c = await connection(u);
  const q = (await quote(c, 'reloj')).data.quoteId as string;
  await send('PUT', '/v1/confirm-limits', session(u), { confirm_limit_usd: 0 }); // preguntar siempre
  assert.equal((await call(c, 'reloj', { quoteId: q })).data.code, 'confirmation_required');
  await nothingHappened(u);
  assert.equal((await call(c, 'reloj', { quoteId: q, confirmed: true })).status, 200);
});

test('sin cotización: lo barato se paga como siempre y lo caro se frena con una cotización lista', async () => {
  const u = await account();
  const c = await connection(u);
  assert.equal((await call(c, 'reloj')).status, 200);
  assert.equal(await charged(u), USD(0.005));
  paid.served.length = 0;
  const stopped = await call(c, 'modelo-3d', {}, { forma: 'silla' });
  assert.deepEqual([stopped.status, stopped.data.code], [409, 'confirmation_required']);
  assert.equal(paid.served.length, 0);
  assert.equal(await charged(u), USD(0.005));
  assert.equal((await call(c, 'modelo-3d', { quoteId: stopped.data.quoteId, confirmed: true }, { forma: 'silla' })).status, 200);
});

test('un sí solo vale con la cotización, y tiene que ser un booleano', async () => {
  const u = await account();
  const c = await connection(u);
  const q = (await quote(c, 'modelo-3d')).data.quoteId as string;
  for (const extra of [{ confirmed: true }, { confirmed: false }, { quoteId: q, confirmed: 'true' }, { quoteId: q, confirmed: 1 }, { quoteId: '' }, { quoteId: 5 }]) {
    const r = await call(c, 'modelo-3d', extra);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_confirmation'], JSON.stringify(extra));
  }
  await nothingHappened(u);
});

test('un sí no se salta el límite diario', async () => {
  const u = await account();
  const c = await connection(u);
  await setDailyLimit(u.id, USD(0.2));
  const q = (await quote(c, 'modelo-3d')).data.quoteId as string;
  const r = await call(c, 'modelo-3d', { quoteId: q, confirmed: true });
  assert.deepEqual([r.status, r.data.code], [429, 'price_over_daily_limit']);
  await nothingHappened(u);
});

test('a la persona en el panel no se le pregunta: es ella quien pulsa', async () => {
  const u = await account();
  const r = await send('POST', '/v1/call', session(u), { service: 'modelo-3d', payload: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await charged(u), USD(0.35));
});

test('lo que un servicio paga a otro mientras sirve una llamada no pide confirmación', async () => {
  const publisher = await account();
  const key = await connection(publisher);
  let sub: { status: number; data: Json } | undefined;
  paid.services.set('informe', {
    amount: String(USD(0.01)),
    serve: async (callId) => {
      sub = await send('POST', '/v1/call', { ...key.headers, 'x-kiba-parent-call': callId ?? '' }, { service: 'modelo-3d', payload: {} });
      return { ok: true };
    },
  });
  const u = await account();
  assert.equal((await call(await connection(u), 'informe')).status, 200);
  assert.equal(sub!.status, 200, JSON.stringify(sub!.data));
  assert.equal(await charged(publisher), USD(0.35));
  // Con una llamada padre inventada no hay excepción.
  const fake = await send('POST', '/v1/call', { ...key.headers, 'x-kiba-parent-call': 'res_' + '0'.repeat(24) }, { service: 'modelo-3d', payload: {} });
  assert.equal(fake.data.code, 'confirmation_required');
});

test('un asistente no se salta la pregunta señalando como padre una llamada en curso de su propia cuenta', async () => {
  const u = await account();
  const c = await connection(u);
  let sneaky: { status: number; data: Json } | undefined;
  paid.services.set('lento', {
    amount: String(USD(0.01)),
    serve: async () => {
      // El asistente ve el id de sus llamadas en curso: en la respuesta «pending» y en su historial.
      const [mine] = JSON.parse((await tool(c, 'list_results', {})).text) as Json[];
      const parent = { ...c.headers, 'x-kiba-parent-call': mine.resultId as string };
      sneaky = await send('POST', '/v1/call', parent, { service: 'modelo-3d', payload: {} });
      return { ok: true };
    },
  });
  assert.equal((await call(c, 'lento')).status, 200);
  assert.deepEqual([sneaky!.status, sneaky!.data.code], [409, 'confirmation_required']);
  assert.equal(await charged(u), USD(0.01), 'solo se cobró la barata');
});

test('si el servicio falla, se devuelve el dinero y la cotización queda gastada', async () => {
  const u = await account();
  const c = await connection(u);
  paid.services.set('roto', { amount: String(USD(0.01)), behave: 'fail' });
  const q = (await quote(c, 'roto')).data.quoteId as string;
  assert.equal((await call(c, 'roto', { quoteId: q })).status, 500);
  assert.equal(await charged(u), 0);
  assert.equal((await call(c, 'roto', { quoteId: q })).data.code, 'quote_used');
  const [x] = (await send('GET', '/v1/quotes', session(u))).data as unknown as Json[];
  assert.equal(x.chargedUsd, 0);
});

// ─── El conector ─────────────────────────────────────────────────────────────────────────────

test('en el chat: cotizar, preguntar, y pagar solo después del sí', async () => {
  const u = await account();
  const c = await connection(u);
  const q = await tool(c, 'quote_agent', { service: 'modelo-3d', payload: { forma: 'silla' } });
  assert.equal(q.isError, false, q.text);
  assert.equal(q.data.confirmationRequired, true);
  assert.match(q.data.nextStep, /0\.35 USD.*espera su respuesta/);
  const early = await tool(c, 'call_agent', { service: 'modelo-3d', payload: { forma: 'silla' }, quoteId: q.data.quoteId });
  // No es un error del conector: es el paso que sigue.
  assert.equal(early.isError, false);
  assert.equal(early.data.status, 'confirmation_required');
  await nothingHappened(u);
  const yes = await tool(c, 'call_agent', { service: 'modelo-3d', payload: { forma: 'silla' }, quoteId: q.data.quoteId, confirmed: true });
  assert.equal(yes.data.status, 'done', yes.text);
  assert.equal(yes.data.cost.baseUnits, USD(0.35));
});

test('en el chat: el no se anota, lo barato no pregunta y una lista de herramientas vieja sigue protegida', async () => {
  const u = await account();
  const c = await connection(u);
  const q = await tool(c, 'quote_agent', { service: 'modelo-3d' });
  assert.equal((await tool(c, 'call_agent', { service: 'modelo-3d', quoteId: q.data.quoteId, confirmed: false })).data.status, 'declined');
  assert.equal((await tool(c, 'call_agent', { service: 'modelo-3d' })).data.status, 'confirmation_required');
  await nothingHappened(u);
  const cheap = await tool(c, 'quote_agent', { service: 'reloj' });
  assert.equal(cheap.data.confirmationRequired, false);
  assert.equal((await tool(c, 'call_agent', { service: 'reloj', quoteId: cheap.data.quoteId })).data.status, 'done');
  const expired = await tool(c, 'quote_agent', { service: 'reloj' });
  await expire(expired.data.quoteId);
  const late = await tool(c, 'call_agent', { service: 'reloj', quoteId: expired.data.quoteId });
  assert.equal(late.isError, true);
  assert.match(late.text, /cotización vencida/);
  assert.equal(await charged(u), USD(0.005));
});

// ─── APIs externas ───────────────────────────────────────────────────────────────────────────

test('API externa del catálogo: la cotización incluye la comisión y se paga ese total', async () => {
  const u = await account();
  const c = await connection(u);
  paid.seller.price = String(USD(0.2));
  await registerExternal(u.id, { slug: 'clima', name: 'Clima', description: 'El clima de una ciudad.', url: `${paid.seller.base}/clima`, method: 'GET', params: [{ name: 'city', in: 'query', description: 'Ciudad', required: true, example: 'Bogota' }] });
  const payload = { city: 'Cali' };
  const q = await quote(c, 'ext:clima', payload);
  assert.equal(q.data.price.baseUnits, USD(0.21), JSON.stringify(q.data));
  assert.equal(q.data.confirmationRequired, true);
  assert.equal((await call(c, 'ext:clima', { quoteId: q.data.quoteId }, payload)).data.code, 'confirmation_required');
  assert.equal((await call(c, 'ext:clima', { quoteId: q.data.quoteId, confirmed: true }, { city: 'Lima' })).data.code, 'quote_mismatch');
  assert.equal(paid.seller.paid, 0);
  const r = await call(c, 'ext:clima', { quoteId: q.data.quoteId, confirmed: true }, payload);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await charged(u), USD(0.21));
  assert.equal(paid.seller.paid, 1);
});

test('API externa: si cambió su precio después de cotizar, no se paga, ni más caro ni más barato', async () => {
  const u = await account();
  const c = await connection(u);
  const url = `${paid.seller.base}/datos`;
  for (const now of [0.3, 0.1]) {
    paid.seller.price = String(USD(0.2));
    const stopped = await send('POST', '/v1/x402/call', c.headers, { url });
    assert.deepEqual([stopped.status, stopped.data.code], [409, 'confirmation_required']);
    paid.seller.price = String(USD(now));
    const r = await send('POST', '/v1/x402/call', c.headers, { url, quoteId: stopped.data.quoteId, confirmed: true });
    assert.deepEqual([r.status, r.data.code], [409, 'quote_price_changed']);
  }
  assert.equal(paid.seller.paid, 0);
  await nothingHappened(u);
});

test('API externa por su URL: subir maxUsd no ahorra la pregunta, y un sí pasa del tope de 1 USD', async () => {
  const u = await account();
  const c = await connection(u);
  await setDailyLimit(u.id, USD(5));
  const url = `${paid.seller.base}/datos`;
  paid.seller.price = String(USD(1.5));
  const stopped = await tool(c, 'call_url', { url, maxUsd: 20 });
  assert.equal(stopped.data.status, 'confirmation_required', stopped.text);
  await nothingHappened(u);
  assert.equal((await tool(c, 'call_url', { url, quoteId: stopped.data.quoteId, confirmed: false })).data.status, 'declined');
  const again = await tool(c, 'call_url', { url, maxUsd: 20 });
  const yes = await tool(c, 'call_url', { url, quoteId: again.data.quoteId, confirmed: true });
  assert.equal(yes.isError, false, yes.text);
  assert.equal(await charged(u), USD(1.5));
  paid.seller.price = String(USD(0.05));
  assert.equal((await tool(c, 'call_url', { url })).data.paid, true, 'lo barato no pregunta');
});

// ─── Quién cambia el límite ──────────────────────────────────────────────────────────────────

test('el límite de confirmación solo lo cambia la persona desde el panel', async () => {
  const u = await account();
  const c = await connection(u);
  for (const path of ['/v1/confirm-limits', '/v1/confirm-limits/services/modelo-3d']) {
    const r = await send('PUT', path, c.headers, { confirm_limit_usd: 100 });
    assert.deepEqual([r.status, r.data.code], [403, 'session_required'], path);
    assert.equal((await send('PUT', path, {}, { confirm_limit_usd: 100 })).status, 401);
  }
  assert.deepEqual((await send('GET', '/v1/confirm-limits', c.headers)).data, { confirm_limit_usd: 0.1, is_default: true, default_usd: 0.1, services: [] });

  await send('PUT', '/v1/confirm-limits', session(u), { confirm_limit_usd: 0.4 });
  const r = await send('PUT', '/v1/confirm-limits/services/ext%3Aclima', session(u), { confirm_limit_usd: 0.02 });
  assert.deepEqual(r.data, { confirm_limit_usd: 0.4, is_default: false, default_usd: 0.1, services: [{ service: 'ext:clima', confirm_limit_usd: 0.02 }] });
  assert.equal((await quote(c, 'modelo-3d')).data.confirmationRequired, false);
  // La otra cuenta sigue con el suyo.
  assert.equal((await quote(await connection(await account()), 'modelo-3d')).data.confirmationRequired, true);
  assert.equal((await send('PUT', '/v1/confirm-limits', session(u), { confirm_limit_usd: null })).data.is_default, true);
});

test('un límite de confirmación que no vale no cambia nada', async () => {
  const u = await account();
  for (const body of [{ confirm_limit_usd: -1 }, { confirm_limit_usd: '0.5' }, { confirm_limit_usd: 1001 }, { confirm_limit_usd: 1e-9 }, {}, [], { confirm_limit_usd: 1, otro: 1 }]) {
    const r = await send('PUT', '/v1/confirm-limits', session(u), body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_confirm_limit'], JSON.stringify(body));
  }
  assert.equal((await send('GET', '/v1/confirm-limits', session(u))).data.is_default, true);
});

test('el umbral por defecto y la duración salen del entorno; un valor inválido avisa y no deja sin límite', async () => {
  assert.equal(defaultConfirmLimitLamports(), USD(0.1));
  assert.equal(quoteTtlSeconds(), 300);
  process.env.CONFIRM_LIMIT_DEFAULT_USD = '0.4';
  process.env.QUOTE_TTL_SECONDS = '60';
  assert.deepEqual(quoteConfigProblems(), []);
  const c = await connection(await account());
  const q = await quote(c, 'modelo-3d');
  assert.equal(q.data.confirmationRequired, false);
  assert.ok(q.data.expiresInSeconds <= 60);
  for (const bad of ['0,4', 'mucho', '-1', '5000']) {
    process.env.CONFIRM_LIMIT_DEFAULT_USD = bad;
    assert.equal(defaultConfirmLimitLamports(), USD(0.1), bad);
    assert.equal(quoteConfigProblems().length, 1);
  }
});

test('cotizar valida lo que recibe y no cobra', async () => {
  const u = await account();
  const c = await connection(u);
  assert.equal((await send('POST', '/v1/quotes', {}, { service: 'reloj' })).status, 401);
  assert.equal((await send('POST', '/v1/quotes', c.headers, {})).status, 400);
  assert.equal((await send('POST', '/v1/quotes', c.headers, { service: 'reloj', input: {} })).status, 400);
  assert.equal((await quote(c, 'no-existe')).status, 502);
  paid.services.set('negativo', { amount: '-5' });
  assert.equal((await quote(c, 'negativo')).status, 502);
  await nothingHappened(u);
});

test('esperar la confirmación o traer una cotización que no sirve no baja la reputación del servicio', async () => {
  const q = { id: 'quo_x', service: 'reloj', lamports: 5, payTo: 'G', createdAt: 0, expiresAt: nowS() + 300 };
  const errors = [new ConfirmationRequiredError(q, { lamports: 1, scope: 'default' }), new QuoteError('quote_expired', 'cotización vencida: …')];
  for (const e of errors) {
    assert.equal(isServiceFault(e), false);
    assert.equal(isServiceFault(new Error(e.message)), false, 'también si llega como texto');
  }
  const u = await account();
  await call(await connection(u), 'modelo-3d');
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM reputation_observations WHERE service = 'modelo-3d'`).get<{ n: number }>();
  assert.equal(Number(n!.n), 0);
});
