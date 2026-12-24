/**
 * E2E del límite diario pagando desde el depósito retirable, contra Stellar TESTNET.
 * No corre en `npm test`.
 *
 * Un asistente en bucle, con una API key, llama por la ruta real `POST /v1/call` a un servicio de
 * 0,01 USDC. La cuenta paga desde un depósito abierto de verdad en testnet y tiene un límite diario
 * de 0,05 USD. Comprueba que pasan 5 llamadas, que las demás reciben 429 sin cobro, y que lo que
 * Kiba le cobra al canal en la red es exactamente lo que el límite permitió. Después repite con 20
 * llamadas simultáneas contra un límite que solo deja pasar 5.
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
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Keypair as SolKeypair } from '@solana/web3.js';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';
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

const PRICE = 100_000; // 0,01 USDC por llamada
const ALLOWED = 5; // llamadas que caben en el límite de la prueba
const LIMIT_USD = (PRICE * ALLOWED) / 1e7; // 0,05 USD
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

// ─── Servicio de prueba: descubrimiento, cotización (402) y llamada firmada ──────────────────
const publisher = Keypair.random().publicKey();
const PRICES: Record<string, string> = { 'reloj-e2e': String(PRICE), 'gratis-e2e': '0' };
/** Llamadas firmadas que llegaron al servicio: las que Kiba de verdad mandó a servir. */
const servedBy: Record<string, number> = {};
let agentBase = '';
const agent = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && url === '/agents') return send(200, []);
    const found = /^\/agents\/([^/]+)$/.exec(url);
    if (req.method === 'GET' && found) {
      const name = decodeURIComponent(found[1]);
      if (!(name in PRICES)) return send(404, { error: 'not found' });
      return send(200, {
        service: name,
        pricePerCall: Number(PRICES[name]) / 1e7,
        description: 'servicio de prueba del límite diario',
        endpoint: `${agentBase}/svc/${name}`,
        ownerWallet: publisher,
        acceptedToken: 'USDC',
      });
    }
    const call = /^\/svc\/([^/]+)\/service$/.exec(url);
    if (req.method === 'POST' && call) {
      const name = decodeURIComponent(call[1]);
      if (!(name in PRICES)) return send(404, { error: 'not found' });
      if (!req.headers[PLATFORM_CERT_HEADER.toLowerCase()]) {
        // Sin certificado de llamada es la pregunta del precio: responde 402 con la cotización.
        return send(402, { amount: PRICES[name], payTo: publisher, asset: 'USDC', service: name, nonce: randomBytes(8).toString('hex'), expiresAt: Math.floor(Date.now() / 1000) + 300 });
      }
      servedBy[name] = (servedBy[name] ?? 0) + 1;
      return send(200, { ok: true, service: name, hora: new Date().toISOString() });
    }
    send(404, { error: 'not found' });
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
process.env.CHANNEL_SETTLE_THRESHOLD = String(PRICE * ALLOWED); // Kiba le cobra al canal cada 5 llamadas
// El cobro por reloj no corre durante la prueba; cuando la prueba pide una pasada (runChannelJob),
// cobra todo lo que lleve más de un segundo sin cobrar. Así lo que hay en la red es todo lo consumido.
process.env.CHANNEL_JOB_INTERVAL_MS = '3600000';
process.env.CHANNEL_SETTLE_MAX_AGE_S = '1';
process.env.PER_CALL_FUND = '0';
process.env.RETENTION = '0';
process.env.RESULT_FILES = '0';
process.env.RESULT_FILES_DIR = path.join(os.tmpdir(), 'kiba-e2e-limit-files');
process.env.KIBA_ENTRY_PROBE = 'off';
for (const k of [
  'DAILY_LIMIT_MODE',
  'DAILY_LIMIT_DEFAULT_USD',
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
const { createApiKey } = await import('../src/api-keys');
const { signJwt } = await import('../src/auth');
const { utcDay } = await import('../src/limits');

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
  'TRUNCATE spend_reservations, pay_channel_holds, pay_channel_moves, pay_channels, spend_prepared, call_results, api_keys, agent_earnings, transactions, users RESTART IDENTITY CASCADE',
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
const email = 'e2e-limite@kiba.test';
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

/** El asistente: una API key de la cuenta. */
const assistant = { authorization: `Bearer ${(await createApiKey(uid, 'asistente en bucle')).secret}` };
/** La persona en el panel: la cookie que deja /login. */
const person = { cookie: `session=${signJwt({ id: uid, email })}` };

async function api(method: string, route: string, headers: Record<string, string>, body?: unknown) {
  const r = await fetch(`${GATEWAY}${route}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any = {};
  try {
    data = await r.json();
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data };
}
/** Llamadas de pago que Kiba mandó a servir. */
const served = () => servedBy['reloj-e2e'] ?? 0;
const callOnce = (service = 'reloj-e2e', n = 0) => api('POST', '/v1/call', assistant, { service, payload: { n } });
const daily = async () => (await api('GET', '/v1/limits', assistant)).data.daily ?? {};
const spentOnChannel = async () => (await channel.getChannelStatus(uid)).channel?.spentBaseUnits ?? -1;
const settledOnChannel = async () => (await channel.getChannelStatus(uid)).channel?.settledBaseUnits ?? -1;
const reservations = async () =>
  (await db
    .prepare(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::bigint AS total FROM spend_reservations WHERE user_id = ? AND day = ? GROUP BY status`)
    .all(uid, utcDay())) as { status: string; n: number; total: string }[];
const confirmedToday = async () => {
  const row = (await reservations()).find((r) => r.status === 'confirmed');
  return { n: row?.n ?? 0, total: Number(row?.total ?? 0) };
};
const heldToday = async () => (await reservations()).find((r) => r.status === 'held')?.n ?? 0;
const moveLinks = async () =>
  (await channel.getChannelStatus(uid)).moves
    .filter((m) => m.txHash)
    .reverse()
    .map((m) => `${m.kind} ${m.amount / 1e7} USDC  ${EXPLORER}/tx/${m.txHash}`);

// 1. El asistente no puede cambiar el límite; la persona sí.
let r = await api('PUT', '/v1/limits', assistant, { daily_limit_usd: LIMIT_USD });
let d = await daily();
check('1. con la API key del asistente no se puede cambiar el límite', r.status === 403 && r.data.code === 'session_required' && d.is_default === true, `HTTP ${r.status} ${r.data.code}; sigue en ${d.limit_usd} USD`);
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: LIMIT_USD });
d = await daily();
check(
  `   la persona, con su sesión, lo deja en ${LIMIT_USD} USD`,
  r.status === 200 && d.limit_base_units === PRICE * ALLOWED && d.spent_base_units === 0 && d.is_default === false,
  `HTTP ${r.status}; límite ${d.limit_usd} USD, gastado ${d.spent_usd}`,
);

// 2. El bucle: 8 llamadas seguidas de 0,01 USDC contra un límite de 0,05 USD.
const loop: { status: number; data: any }[] = [];
for (let i = 0; i < ALLOWED + 3; i++) loop.push(await callOnce('reloj-e2e', i));
const okCalls = loop.filter((x) => x.status === 200);
const stopped = loop.filter((x) => x.status === 429);
check(
  `2. bucle de ${loop.length} llamadas: pasan ${ALLOWED} y las otras ${loop.length - ALLOWED} reciben 429`,
  loop.slice(0, ALLOWED).every((x) => x.status === 200) && loop.slice(ALLOWED).every((x) => x.status === 429),
  `respuestas: ${loop.map((x) => x.status).join(' ')}`,
);
check(
  '   las que pasan se pagan del depósito, 0,01 USDC cada una',
  okCalls.length === ALLOWED && okCalls.every((x) => x.data.mode === 'deposit' && x.data.paidWith === 'wallet' && x.data.cost?.lamports === PRICE),
);
check(
  '   el rechazo dice que es el límite diario, cuánto queda y cuándo se renueva',
  stopped.length === 3 &&
    stopped.every((x) => x.data.code === 'daily_limit_reached' && x.data.limitUsd === LIMIT_USD && x.data.remainingUsd === 0 && x.data.priceUsd === PRICE / 1e7 && x.data.retryAt === x.data.resetsAt && x.data.resetsAt > Date.now() / 1000),
  String(stopped[0]?.data.error ?? '').slice(0, 110),
);

// 3. Sin cobro extra, en los libros de Kiba.
let conf = await confirmedToday();
const callRows = (await db.prepare(`SELECT COUNT(*)::int AS n FROM transactions WHERE user_id = ? AND type = 'call'`).get(uid)) as { n: number };
const earned = (await db.prepare(`SELECT COALESCE(SUM(amount_lamports), 0)::bigint AS total FROM agent_earnings`).get()) as { total: string };
d = await daily();
check(
  '3. sin cobro extra: al servicio solo le llegaron las 5 llamadas pagadas',
  served() === ALLOWED && callRows.n === ALLOWED,
  `servidas ${served()}, en el historial ${callRows.n}`,
);
check(
  '   el depósito bajó 0,05 USDC exactos y el publicador ganó lo mismo',
  (await spentOnChannel()) === PRICE * ALLOWED && Number(earned.total) === PRICE * ALLOWED,
  `consumido ${(await spentOnChannel()) / 1e7} USDC, ganancia anotada ${Number(earned.total) / 1e7} USDC`,
);
check(
  '   el día quedó con 5 cobros confirmados y nada apartado a medias',
  conf.n === ALLOWED && conf.total === PRICE * ALLOWED && (await heldToday()) === 0 && d.spent_base_units === PRICE * ALLOWED && d.remaining_base_units === 0,
  `gastado hoy ${d.spent_usd} USD de ${d.limit_usd}`,
);

// 4. Sin cobro extra, en la red: Kiba le cobra al canal todo lo consumido, y es lo que el límite dejó.
let settled = await until(async () => (await settledOnChannel()) === PRICE * ALLOWED);
let inTreasury = await usdcOf(treasury.publicKey());
check('4. en testnet: Kiba le cobró al depósito 0,05 USDC', settled && inTreasury === 0.05, `la tesorería tiene ${inTreasury} USDC`);
const again = await callOnce('reloj-e2e', 99);
await sleep(2500);
await channel.runChannelJob(); // cobra cualquier consumo que hubiera quedado sin cobrar
inTreasury = await usdcOf(treasury.publicKey());
check(
  '   otra llamada y otra pasada del cobro: no queda nada por cobrar y la tesorería sigue en 0,05 USDC',
  again.status === 429 && inTreasury === 0.05 && (await settledOnChannel()) === PRICE * ALLOWED && (await spentOnChannel()) === PRICE * ALLOWED && served() === ALLOWED,
  `consumido ${(await spentOnChannel()) / 1e7}, cobrado ${(await settledOnChannel()) / 1e7}, tesorería ${inTreasury} USDC`,
);

// 5. 20 llamadas a la vez contra un límite que solo deja pasar 5.
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: LIMIT_USD * 2 });
const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => callOnce('reloj-e2e', 100 + i)));
const burstOk = burst.filter((x) => x.status === 200).length;
const burstStopped = burst.filter((x) => x.status === 429 && x.data.code === 'daily_limit_reached').length;
conf = await confirmedToday();
check(
  '5. 20 llamadas simultáneas con cupo para 5: pasan 5 exactas y 15 reciben 429',
  r.status === 200 && burstOk === ALLOWED && burstStopped === 20 - ALLOWED,
  `pasaron ${burstOk}, detenidas ${burstStopped}, otras ${20 - burstOk - burstStopped}`,
);
check(
  '   el total del día es exactamente el límite: 0,10 USD',
  conf.n === ALLOWED * 2 && conf.total === PRICE * ALLOWED * 2 && (await heldToday()) === 0 && served() === ALLOWED * 2 && (await spentOnChannel()) === PRICE * ALLOWED * 2,
  `cobros confirmados ${conf.n}, servidas ${served()}, consumido ${(await spentOnChannel()) / 1e7} USDC`,
);
await sleep(2500);
await channel.runChannelJob();
settled = await until(async () => (await settledOnChannel()) === (await spentOnChannel()));
inTreasury = await usdcOf(treasury.publicKey());
check('   en testnet: la tesorería recibió 0,10 USDC en total, ni una unidad más', settled && inTreasury === 0.1, `la tesorería tiene ${inTreasury} USDC`);

// 6. Con el límite ya gastado, el asistente intenta subirlo.
r = await api('PUT', '/v1/limits', assistant, { daily_limit_usd: 1000 });
d = await daily();
const after = await callOnce('reloj-e2e', 200);
check(
  '6. el asistente pide subir el límite a 1000 USD: 403, el límite no cambia y sigue detenido',
  r.status === 403 && d.limit_base_units === PRICE * ALLOWED * 2 && after.status === 429,
  `HTTP ${r.status}; límite ${d.limit_usd} USD; la llamada siguiente responde ${after.status}`,
);

// 7. Una llamada que cuesta más que el límite entero, y una gratis.
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: PRICE / 2 / 1e7 });
const over = await callOnce('reloj-e2e', 300);
const free = await callOnce('gratis-e2e', 301);
check(
  '7. un servicio que cuesta más que el límite entero se rechaza sin fecha de reintento',
  r.status === 200 && over.status === 429 && over.data.code === 'price_over_daily_limit' && over.data.retryAt === undefined,
  `HTTP ${over.status} ${over.data.code}`,
);
check('   una llamada gratis pasa aunque el límite esté gastado', free.status === 200 && free.data.cost?.lamports === 0, `HTTP ${free.status}`);

// 8. Al día siguiente vuelve a pagar. El cambio de día se simula: lo gastado hoy se pasa a ayer en
//    la base. (En producción se comprueba esperando a las 00:00 UTC.)
await api('PUT', '/v1/limits', person, { daily_limit_usd: LIMIT_USD });
const before = await callOnce('reloj-e2e', 400);
await db.prepare('UPDATE spend_reservations SET day = day - 1 WHERE user_id = ?').run(uid);
d = await daily();
const next = await callOnce('reloj-e2e', 401);
check(
  '8. al día siguiente (simulado en la base) el gasto vuelve a cero y la llamada pasa',
  before.status === 429 && d.spent_base_units === 0 && next.status === 200 && next.data.cost?.lamports === PRICE,
  `antes ${before.status}; gastado tras el cambio de día ${d.spent_usd} USD; después ${next.status}`,
);

// 9. Cierre: todo lo consumido queda cobrado en la red, y es una por una lo que el límite dejó pasar.
await sleep(2500);
await channel.runChannelJob();
const paidCalls = served();
settled = await until(async () => (await settledOnChannel()) === paidCalls * PRICE);
inTreasury = await usdcOf(treasury.publicKey());
check(
  `9. al final, en testnet: ${paidCalls} llamadas pagadas y ${(paidCalls * PRICE) / 1e7} USDC en la tesorería, nada pendiente`,
  settled && paidCalls === ALLOWED * 2 + 1 && (await spentOnChannel()) === paidCalls * PRICE && Math.round(inTreasury * 1e7) === paidCalls * PRICE,
  `consumido ${(await spentOnChannel()) / 1e7}, cobrado ${(await settledOnChannel()) / 1e7}, tesorería ${inTreasury} USDC`,
);

console.log('\nEn la red (testnet):');
console.log(`  depósito del usuario  ${EXPLORER}/contract/${opened.channel}`);
console.log(`  tesorería             ${EXPLORER}/account/${treasury.publicKey()}`);
for (const line of await moveLinks()) console.log(`  ${line}`);

console.log(`\n${pass}/${pass + fail} comprobaciones pasaron`);
agent.close();
await pool.end();
process.exit(fail ? 1 : 0);
