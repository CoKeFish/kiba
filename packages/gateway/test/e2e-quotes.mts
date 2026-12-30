/**
 * E2E de la cotización y del límite de confirmación, contra Stellar TESTNET. No corre en `npm test`.
 *
 * El caso: una persona tiene un depósito abierto de verdad en testnet y un asistente («Claude»)
 * conectado por el flujo real de autorización. El asistente usa el conector de Kiba (/mcp): pide el
 * precio con `quote_agent` y paga con `call_agent`.
 *
 * Comprueba lo que promete el entregable: 10 llamadas cobradas a lo cotizado aunque el servicio
 * suba su precio después; una cotización vencida que se rechaza sin cobrar; con un límite general y
 * otro distinto para un servicio, 3 llamadas por encima que esperan la respuesta de la persona (una
 * la rechaza) y una por debajo que se paga sin preguntar. Al final, lo que Kiba le cobró al depósito
 * en la red es exactamente la suma de lo cotizado y aceptado.
 *
 * No usa ninguna cuenta ni clave que ya exista: la tesorería, el emisor del USDC de prueba, la
 * wallet del usuario y la del publicador se crean al correr, y friendbot las fondea. El gateway
 * (src/index.ts) y el servicio corren en este mismo proceso.
 *
 *   DATABASE_URL   un Postgres vacío cuyo nombre tenga `test` o `e2e` (la prueba vacía tablas)
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Keypair as SolKeypair } from '@solana/web3.js';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PLATFORM_CERT_HEADER } from 'kiba-sdk';

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
  } catch {
    return '';
  }
})();
if (!/test|e2e/i.test(dbName)) {
  throw new Error('DATABASE_URL tiene que apuntar a una base de pruebas (con "test" o "e2e" en el nombre): esta prueba vacía tablas');
}

const USD = (n: number) => Math.round(n * 1e7);
const EXPLORER = 'https://stellar.expert/explorer/testnet';

const hz = new Horizon.Server('https://horizon-testnet.stellar.org');
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fund = async (addr: string) => {
  const r = await fetch(`https://friendbot.stellar.org?addr=${addr}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`); // 400 = ya fondeada
};
async function classic(signer: Keypair, ops: ReturnType<typeof Operation.payment>[]) {
  const b = new TransactionBuilder(await hz.loadAccount(signer.publicKey()), { fee: '1000', networkPassphrase: Networks.TESTNET }).setTimeout(60);
  ops.forEach((o) => b.addOperation(o));
  const tx = b.build();
  tx.sign(signer);
  await hz.submitTransaction(tx);
}
const listening = (s: http.Server, port = 0) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

// ─── Servicios de prueba: descubrimiento, cotización (402) y llamada firmada ─────────────────
const publisher = Keypair.random().publicKey();
/** El traductor cobra por letra; los otros, un precio fijo. `raise` es lo que sube el precio tras cotizar. */
let raise = 1;
const PRICES: Record<string, (payload: any) => number> = {
  'traductor-e2e': (p) => (50_000 + String(p?.texto ?? '').length * 1_003) * raise,
  'informe-e2e': () => USD(0.15),
  'modelo-3d-e2e': () => USD(0.2),
  'musica-e2e': () => USD(0.12),
};
/** Llamadas firmadas que llegaron a los servicios: las que Kiba de verdad mandó a servir. */
let served = 0;
let agentBase = '';
const agent = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && url === '/agents') return send(200, []);
    const found = /^\/agents\/([^/]+)$/.exec(url);
    const call = /^\/svc\/([^/]+)\/service$/.exec(url);
    const name = decodeURIComponent((found ?? call)?.[1] ?? '');
    if (!(name in PRICES)) return send(404, { error: 'not found' });
    if (req.method === 'GET' && found) {
      return send(200, { service: name, pricePerCall: PRICES[name]({}) / 1e7, description: 'servicio de prueba de la cotización', endpoint: `${agentBase}/svc/${name}`, ownerWallet: publisher, acceptedToken: 'USDC' });
    }
    if (!req.headers[PLATFORM_CERT_HEADER.toLowerCase()]) {
      // Sin certificado de llamada es la pregunta del precio: responde 402 con la cotización.
      return send(402, { amount: String(PRICES[name](JSON.parse(raw || '{}'))), payTo: publisher, asset: 'USDC', service: name, nonce: randomBytes(8).toString('hex'), expiresAt: Math.floor(Date.now() / 1000) + 300 });
    }
    served++;
    return send(200, { ok: true, service: name });
  });
});
agentBase = `http://127.0.0.1:${await listening(agent)}`;

// Un puerto libre para el gateway.
const probe = http.createServer();
const PORT = await listening(probe);
await new Promise<void>((r) => probe.close(() => r()));
const GATEWAY = `http://127.0.0.1:${PORT}`;

// ─── Entorno del gateway: todo de prueba, nada heredado de quien corre el script ──────────────
const sol = SolKeypair.generate();
const treasury = Keypair.fromRawEd25519Seed(Buffer.from(sol.secretKey.slice(0, 32)));
const issuer = Keypair.random();
const user = Keypair.random();
process.env.MASTER_WALLET_SECRET = JSON.stringify(Array.from(sol.secretKey));
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PORT = String(PORT);
process.env.PUBLIC_URL = GATEWAY;
process.env.CHAIN = 'stellar';
process.env.STELLAR_NETWORK = 'testnet';
process.env.TRUSTLESS_WORK_TRUSTLINE_ADDRESS = issuer.publicKey();
process.env.KIBA_DISCOVERY_URL = agentBase;
process.env.BACKEND_URL = agentBase;
process.env.CHANNEL_REFUND_WAIT_LEDGERS = '6';
process.env.CHANNEL_SETTLE_THRESHOLD = String(USD(50)); // sin cobros por umbral: uno solo al final
// El cobro por reloj no corre durante la prueba; cuando la prueba pide una pasada (runChannelJob),
// cobra todo lo que lleve más de un segundo sin cobrar. Así lo que hay en la red es todo lo consumido.
process.env.CHANNEL_JOB_INTERVAL_MS = '3600000';
process.env.CHANNEL_SETTLE_MAX_AGE_S = '1';
process.env.PER_CALL_FUND = '0';
process.env.RETENTION = '0';
process.env.RESULT_FILES = '0';
process.env.RESULT_FILES_DIR = path.join(os.tmpdir(), 'kiba-e2e-cotizacion-files');
process.env.KIBA_ENTRY_PROBE = 'off';
for (const k of [
  'DAILY_LIMIT_MODE',
  'DAILY_LIMIT_DEFAULT_USD',
  'CONFIRM_LIMIT_DEFAULT_USD',
  'QUOTE_TTL_SECONDS',
  'TRUSTLESS_WORK_API_KEY',
  'KIBA_CHANNEL_FACTORY_ID',
  'STELLAR_CONTRACT_ID',
  'KIBA_USAGE_CONTRACT_ID',
  'KIBA_8004_IDENTITY_ID',
  'KIBA_8004_REPUTATION_ID',
  'SETTLEMENT_INTERVAL_MS',
]) {
  delete process.env[k];
}

const { db, initDb, pool } = await import('../src/db');
const spend = await import('../src/spend');
const channel = await import('../src/channel');
const { signJwt } = await import('../src/auth');

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASA ' : 'FALLA'}  ${name}${extra ? '  — ' + extra : ''}`);
};
const usdc = new Asset('USDC', issuer.publicKey());
const usdcOf = async (a: string) => {
  const b = (await hz.loadAccount(a)).balances.find((x) => 'asset_code' in x && x.asset_code === 'USDC');
  return b ? Number(b.balance) : 0;
};
const until = async (cond: () => Promise<boolean>, secs = 90) => {
  for (let i = 0; i < secs; i++) {
    if (await cond()) return true;
    await sleep(1000);
  }
  return false;
};
async function userSends(uid: number, p: { xdr: string }) {
  const tx = TransactionBuilder.fromXDR(p.xdr, Networks.TESTNET) as Transaction;
  tx.sign(user);
  return spend.submitPrepared(uid, { signedXdr: tx.toXDR() });
}

await initDb();
await db.exec(
  'TRUNCATE call_quotes, confirm_limits, connection_limits, spend_reservations, pay_channel_holds, pay_channel_moves, pay_channels, spend_prepared, call_results, oauth_refresh_tokens, oauth_tokens, oauth_sessions, oauth_clients, api_keys, agent_earnings, transactions, users RESTART IDENTITY CASCADE',
);

console.log('Montando en testnet el USDC de prueba, la tesorería, la wallet del usuario y su depósito...');
await Promise.all([issuer, treasury].map((k) => fund(k.publicKey())));
await classic(treasury, [Operation.changeTrust({ asset: usdc })]);
{
  let tx = new TransactionBuilder(await server.getAccount(issuer.publicKey()), { fee: '100000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.createStellarAssetContract({ asset: usdc }))
    .setTimeout(60)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(issuer);
  const sent = await server.sendTransaction(tx);
  await server.pollTransaction(sent.hash, { attempts: 60 });
}
const email = 'e2e-cotizacion@kiba.test';
const uid = Number(
  (
    await db
      .prepare(
        `INSERT INTO users (email, password_hash, balance_lamports, created_at)
         VALUES (?, 'x', 0, ?) RETURNING id`,
      )
      .run(email, Math.floor(Date.now() / 1000))
  ).lastInsertRowid,
);
await userSends(uid, (await spend.prepareActivation(uid, user.publicKey()))!);
await classic(issuer, [Operation.payment({ destination: user.publicKey(), asset: usdc, amount: '5' })]);
await userSends(uid, await channel.prepareChannelOpen(uid, { address: user.publicKey(), amount: 2e7 }));
const opened = (await channel.getChannelStatus(uid)).channel!;
console.log(`  tesorería  ${treasury.publicKey()}`);
console.log(`  usuario    ${user.publicKey()}`);
console.log(`  depósito   ${opened.channel}  (${opened.depositedBaseUnits / 1e7} USDC)`);

// ─── El gateway de verdad, con sus rutas ─────────────────────────────────────────────────────
await import('../src/index');
const up = await until(async () => {
  try {
    return (await fetch(`${GATEWAY}/health`)).ok;
  } catch {
    return false;
  }
}, 30);
if (!up) throw new Error('el gateway no arrancó');

type Headers = Record<string, string>;
type Reply = { status: number; data: any; location: string };
async function api(method: string, route: string, headers: Headers, body?: unknown, form = false): Promise<Reply> {
  const r = await fetch(`${GATEWAY}${route}`, {
    method,
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
  });
  let data: any = {};
  try {
    data = await r.json();
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data, location: r.headers.get('location') ?? '' };
}

/** La persona en el panel: la cookie que deja /login. */
const person: Headers = { cookie: `session=${signJwt({ id: uid, email })}` };
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });

/**
 * Un asistente conectado por el flujo real: se registra, pide autorización, la persona la concede
 * en la pantalla «Autorizar» con su sesión, y el asistente cambia el código por su token.
 */
async function connectAssistant(name: string): Promise<Headers> {
  const redirect = 'http://127.0.0.1:65010/callback';
  const reg = await api('POST', '/register', {}, { client_name: name, redirect_uris: [redirect] });
  if (reg.status !== 201) throw new Error(`registro del asistente: HTTP ${reg.status}`);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(8).toString('hex');
  const query = new URLSearchParams({ response_type: 'code', client_id: reg.data.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state });
  const asked = await api('GET', `/authorize?${query}`, person);
  const session = /session=([A-Za-z0-9_-]+)/.exec(asked.location)?.[1];
  if (!session) throw new Error(`la autorización no llevó a la pantalla de consentimiento: HTTP ${asked.status} ${asked.location}`);
  const granted = await api('POST', '/auth/authorize', person, { session_id: session }, true);
  const back = granted.location ? new URL(granted.location) : null;
  const code = back?.searchParams.get('code');
  if (granted.status !== 302 || !code || back?.searchParams.get('state') !== state) throw new Error(`la persona no pudo autorizar: HTTP ${granted.status}`);
  const token = await api('POST', '/token', {}, { grant_type: 'authorization_code', code, code_verifier: verifier });
  if (token.status !== 200 || !token.data.access_token) throw new Error(`el asistente no recibió su token: HTTP ${token.status}`);
  return bearer(token.data.access_token);
}

const spentOnChannel = async () => (await channel.getChannelStatus(uid)).channel?.spentBaseUnits ?? -1;
const settledOnChannel = async () => (await channel.getChannelStatus(uid)).channel?.settledBaseUnits ?? -1;
const moveLinks = async () =>
  (await channel.getChannelStatus(uid)).moves
    .filter((m) => m.txHash)
    .reverse()
    .map((m) => `${m.kind} ${m.amount / 1e7} USDC  ${EXPLORER}/tx/${m.txHash}`);
/**
 * Deja cobrado en la red todo lo consumido. El cobro por reloj no corre solo durante la prueba, y
 * una pasada que coincide con un cobro por umbral todavía en vuelo no cobra lo que entró después:
 * se repite la pasada hasta que lo cobrado llega a `target`.
 */
async function settleAll(target: number): Promise<boolean> {
  await sleep(2500); // que lo último consumido lleve más de un segundo sin cobrar
  return until(async () => {
    if ((await settledOnChannel()) === target) return true;
    await channel.runChannelJob();
    return (await settledOnChannel()) === target;
  }, 40);
}
/**
 * Lo que la tesorería tiene en la red, en unidades base. Horizon puede ir un par de ledgers por
 * detrás de la transacción que Kiba acaba de confirmar: se espera a que muestre `target`.
 */
async function treasuryAt(target: number): Promise<number> {
  let have = -1;
  await until(async () => {
    have = Math.round((await usdcOf(treasury.publicKey())) * 1e7);
    return have === target;
  }, 30);
  return have;
}

// ─── El asistente ────────────────────────────────────────────────────────────────────────────
const claude = new Client({ name: 'claude', version: '1' });
await claude.connect(new StreamableHTTPClientTransport(new URL(`${GATEWAY}/mcp`), { requestInit: { headers: await connectAssistant('Claude') } }));
/** Una herramienta del conector: el JSON que recibe el asistente, o el texto si fue un error. */
async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const r = (await claude.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
}
const quote = (service: string, payload = {}) => tool('quote_agent', { service, payload });
const pay = (service: string, quoteId: string, extra = {}, payload = {}) => tool('call_agent', { service, payload, quoteId, ...extra });

// 0. Los límites de confirmación, puestos por la persona: 0,10 en general y 0,25 para el modelo 3D.
const general = await api('PUT', '/v1/confirm-limits', person, { confirm_limit_usd: 0.1 });
const own = await api('PUT', '/v1/confirm-limits/services/modelo-3d-e2e', person, { confirm_limit_usd: 0.25 });
check('0. la persona pone un límite de confirmación general (0,10 USD) y otro para un servicio (0,25 USD)', general.status === 200 && own.data.confirm_limit_usd === 0.1 && own.data.services?.[0]?.confirm_limit_usd === 0.25, JSON.stringify(own.data));

// Una cotización corta, para dejarla vencer de verdad mientras corren las demás.
process.env.QUOTE_TTL_SECONDS = '10';
const short = await quote('traductor-e2e', { texto: 'se vence' });
delete process.env.QUOTE_TTL_SECONDS;

// 1. Diez llamadas cotizadas, cada una con su precio.
let expected = 0;
const rows: Array<{ quoted: number; charged: number }> = [];
for (let i = 1; i <= 10; i++) {
  const payload = { texto: 'palabra '.repeat(i * 3) };
  raise = 1;
  const q = await quote('traductor-e2e', payload);
  raise = 4; // el servicio sube su precio después de cotizar
  const r = await pay('traductor-e2e', q.quoteId, {}, payload);
  rows.push({ quoted: q.price?.baseUnits, charged: r.cost?.baseUnits ?? -1 });
  expected += q.price?.baseUnits;
}
raise = 1;
for (const [i, x] of rows.entries()) console.log(`       llamada ${String(i + 1).padStart(2)}  cotizado ${(x.quoted / 1e7).toFixed(7)}  cobrado ${(x.charged / 1e7).toFixed(7)} USDC`);
check(
  '1. 10 llamadas cotizadas: a cada una se le cobró exactamente lo cotizado, aunque el servicio subió su precio',
  rows.every((x) => x.quoted > 0 && x.quoted === x.charged) && new Set(rows.map((x) => x.quoted)).size === 10 && served === 10 && (await spentOnChannel()) === expected,
  `el depósito bajó ${(await spentOnChannel()) / 1e7} USDC`,
);

// 2. La cotización vencida.
await sleep(Math.max(0, short.expiresAt * 1000 - Date.now()) + 1000);
const late = await pay('traductor-e2e', short.quoteId, {}, { texto: 'se vence' });
check('2. una cotización vencida se rechaza sin cobrar', /cotización vencida/.test(late.error ?? '') && served === 10 && (await spentOnChannel()) === expected, String(late.error).slice(0, 110));

// 3. Por encima del límite: el asistente recibe el precio y se detiene hasta que la persona contesta.
const above: Array<[service: string, answer: boolean, price: number]> = [
  ['informe-e2e', true, USD(0.15)],
  ['musica-e2e', true, USD(0.12)],
  ['informe-e2e', false, USD(0.15)],
];
for (const [service, answer, price] of above) {
  const before = { served, spent: await spentOnChannel() };
  const q = await quote(service);
  const wait = await pay(service, q.quoteId);
  const stopped = served === before.served && (await spentOnChannel()) === before.spent;
  const r = await pay(service, q.quoteId, { confirmed: answer });
  if (answer) expected += price;
  const paid = served - before.served;
  check(
    `3. ${service} (${price / 1e7} USD): espera a la persona, que ${answer ? 'acepta: se cobra lo cotizado' : 'no acepta: no se cobra nada'}`,
    q.confirmationRequired === true && wait.status === 'confirmation_required' && wait.price?.baseUnits === price && stopped && (answer ? r.cost?.baseUnits === price && paid === 1 : r.status === 'declined' && paid === 0) && (await spentOnChannel()) === expected,
    `antes de contestar: ${wait.status}, sin cobro; después: ${r.status}`,
  );
}

// 4. Por debajo del límite de SU servicio, aunque pase del general.
const q4 = await quote('modelo-3d-e2e');
const r4 = await pay('modelo-3d-e2e', q4.quoteId);
expected += USD(0.2);
check('4. modelo-3d-e2e (0,2 USD) pasa del límite general pero no del suyo: se paga sin preguntar', q4.confirmationRequired === false && q4.confirmLimitScope === 'service' && r4.cost?.baseUnits === USD(0.2) && (await spentOnChannel()) === expected);

// 5. El historial que ve la persona.
const list = (await api('GET', '/v1/quotes?limit=100', person)).data as any[];
const used = list.filter((x) => x.status === 'used');
check(
  '5. el historial da lo cotizado y lo cobrado de cada una: 13 pagadas, iguales, y 1 rechazada en 0',
  used.length === 13 && used.every((x) => x.quotedUsd === x.chargedUsd) && used.filter((x) => x.confirmedAt).length === 2 && list.filter((x) => x.status === 'declined' && x.chargedUsd === 0).length === 1,
  `${used.length} pagadas, ${used.filter((x) => x.confirmedAt).length} con confirmación`,
);

// 6. En la red.
const settled = await settleAll(expected);
const inTreasury = await treasuryAt(expected);
check(`6. en testnet: Kiba le cobró al depósito ${expected / 1e7} USDC, la suma exacta de lo cotizado y aceptado`, settled && inTreasury === expected && served === 13, `la tesorería tiene ${inTreasury / 1e7} USDC`);

console.log('\nEn la red (testnet):');
console.log(`  depósito del usuario  ${EXPLORER}/contract/${opened.channel}`);
console.log(`  tesorería             ${EXPLORER}/account/${treasury.publicKey()}`);
for (const line of await moveLinks()) console.log(`  ${line}`);

console.log(`\n${pass}/${pass + fail} comprobaciones pasaron`);
await claude.close();
agent.close();
await pool.end();
process.exit(fail ? 1 : 0);
