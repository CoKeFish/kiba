/**
 * E2E del límite diario cuando Kiba paga una API externa, contra Stellar TESTNET y con pagos reales
 * en USDC. No corre en `npm test`.
 *
 * Un asistente en bucle, con una API key, llama por la ruta real `POST /v1/x402/call` a una API que
 * cobra 0,01 USDC con MPP (el vendedor es el paquete oficial de Stellar, como en e2e-mpp.mts). La
 * cuenta tiene créditos y un límite diario de 0,025 USD. Comprueba que pasan 2 llamadas, que las
 * demás reciben 429, y que la tesorería no le paga al vendedor ni una vez de más: ni en los libros
 * de Kiba ni en la red.
 *
 * No usa ninguna cuenta ni clave que ya exista: la tesorería y el vendedor se crean al correr,
 * friendbot los fondea y la tesorería consigue su USDC cambiando XLM en el mercado de testnet.
 *
 *   DATABASE_URL   un Postgres vacío cuyo nombre tenga `test` o `e2e` (la prueba vacía tablas)
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Keypair as SolKeypair } from '@solana/web3.js';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { MppxServer, Store, stellarServerCharge as serverCharge } from '@kiba/mpp';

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
const CREDITS = 5_000_000; // 0,5 USD de créditos: el saldo no es lo que detiene al asistente
const LIMIT_USD = 0.025; // caben 2 llamadas; la tercera ya no
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const CIRCLE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

const usdc = new Asset('USDC', CIRCLE);
const hz = new Horizon.Server('https://horizon-testnet.stellar.org');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const near = (a: number, b: number) => Math.abs(a - b) < 0.00001;
const fund = async (a: string) => {
  const r = await fetch(`https://friendbot.stellar.org?addr=${a}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`); // 400 = ya fondeada
};
async function classic(signer: Keypair, op: ReturnType<typeof Operation.payment>) {
  const tx = new TransactionBuilder(await hz.loadAccount(signer.publicKey()), { fee: '1000', networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(op)
    .build();
  tx.sign(signer);
  await hz.submitTransaction(tx);
}
const usdcOf = async (a: string) => {
  const b = (await hz.loadAccount(a)).balances.find((x) => 'asset_code' in x && x.asset_code === 'USDC');
  return b ? Number(b.balance) : 0;
};
const listening = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

// Un puerto libre para el gateway, y un catálogo vacío para que no busque el backend.
const probe = http.createServer();
const PORT = await listening(probe);
await new Promise<void>((r) => probe.close(() => r()));
const GATEWAY = `http://127.0.0.1:${PORT}`;
const backend = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('[]');
});
const backendBase = `http://127.0.0.1:${await listening(backend)}`;

// ─── Entorno del gateway: todo de prueba, nada heredado de quien corre el script ──────────────
const sol = SolKeypair.generate();
const treasury = Keypair.fromRawEd25519Seed(Buffer.from(sol.secretKey.slice(0, 32)));
const seller = Keypair.random(); // la API externa
process.env.MASTER_WALLET_SECRET = JSON.stringify(Array.from(sol.secretKey));
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PORT = String(PORT);
process.env.PUBLIC_URL = GATEWAY;
process.env.CHAIN = 'stellar';
process.env.STELLAR_NETWORK = 'testnet';
process.env.X402_ALLOW_HTTP = '1';
process.env.X402_ALLOW_PRIVATE = '1';
process.env.BACKEND_URL = backendBase;
process.env.KIBA_DISCOVERY_URL = backendBase;
process.env.PER_CALL_FUND = '0';
process.env.RETENTION = '0';
process.env.RESULT_FILES = '0';
process.env.RESULT_FILES_DIR = path.join(os.tmpdir(), 'kiba-e2e-limit-files');
process.env.KIBA_ENTRY_PROBE = 'off';
for (const k of [
  'DAILY_LIMIT_MODE',
  'DAILY_LIMIT_DEFAULT_USD',
  'TRUSTLESS_WORK_API_KEY',
  'TRUSTLESS_WORK_TRUSTLINE_ADDRESS',
  'STELLAR_CONTRACT_ID',
  'KIBA_USAGE_CONTRACT_ID',
  'KIBA_8004_IDENTITY_ID',
  'KIBA_8004_REPUTATION_ID',
  'SETTLEMENT_INTERVAL_MS',
]) {
  delete process.env[k];
}

const { db, initDb, pool } = await import('../src/db');
const { MPP_NETWORK, mppCurrency } = await import('../src/mpp');
const { createApiKey } = await import('../src/api-keys');
const { signJwt } = await import('../src/auth');
const { utcDay } = await import('../src/limits');

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASA ' : 'FALLA'}  ${name}${extra ? '  — ' + extra : ''}`);
};
const until = async (cond: () => Promise<boolean>, secs = 60) => {
  for (let i = 0; i < secs; i++) {
    if (await cond()) return true;
    await sleep(1000);
  }
  return false;
};

await initDb();
await db.exec(
  'TRUNCATE spend_reservations, mpp_store, mpp_payments, treasury_payments, agent_earnings, transactions, call_results, api_keys, users RESTART IDENTITY CASCADE',
);

console.log('Montando en testnet la tesorería y el vendedor...');
await Promise.all([treasury, seller].map((k) => fund(k.publicKey())));
await Promise.all([treasury, seller].map((k) => classic(k, Operation.changeTrust({ asset: usdc }))));
// La tesorería consigue 1 USDC cambiando XLM en el mercado de testnet.
await classic(
  treasury,
  Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '100', destination: treasury.publicKey(), destAsset: usdc, destAmount: '1', path: [] }),
);
console.log(`  tesorería  ${treasury.publicKey()}`);
console.log(`  vendedor   ${seller.publicKey()}`);

// ─── La API externa: el vendedor oficial de MPP, que cobra 0,01 USDC por petición ─────────────
/** Peticiones que llegaron sin pago (la pregunta del precio) y con pago firmado por la tesorería. */
let asked = 0;
let paidRequests = 0;
const official = MppxServer.create({
  secretKey: randomBytes(24).toString('hex'),
  methods: [serverCharge({ recipient: seller.publicKey(), currency: mppCurrency(), network: MPP_NETWORK, store: Store.memory() })],
}) as any;
const sellerServer = http.createServer((req, res) => {
  void (async () => {
    const headers = new Headers();
    if (req.headers.authorization) {
      paidRequests++;
      headers.set('authorization', req.headers.authorization);
    } else {
      asked++;
    }
    const result = await official.charge({ amount: '0.01', description: 'API de prueba del límite diario' })(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers }));
    const out: Response = result.status === 402 ? result.challenge : result.withReceipt(Response.json({ message: 'contenido de pago' }));
    res.statusCode = out.status;
    out.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(await out.text());
  })();
});
const sellerUrl = `http://127.0.0.1:${await listening(sellerServer)}/`;

const email = 'e2e-limite-externa@kiba.test';
const uid = Number(
  (
    await db
      .prepare(
        `INSERT INTO users (email, password_hash, balance_lamports, created_at)
         VALUES (?, 'x', ?, ?) RETURNING id`,
      )
      .run(email, CREDITS, Math.floor(Date.now() / 1000))
  ).lastInsertRowid,
);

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
const callOnce = () => api('POST', '/v1/x402/call', assistant, { url: sellerUrl });
const daily = async () => (await api('GET', '/v1/limits', assistant)).data.daily ?? {};
const credits = async () => Number(((await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(uid)) as { balance_lamports: number }).balance_lamports);
const reservations = async () =>
  (await db
    .prepare(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::bigint AS total FROM spend_reservations WHERE user_id = ? AND day = ? GROUP BY status`)
    .all(uid, utcDay())) as { status: string; n: number; total: string }[];
const confirmedToday = async () => {
  const row = (await reservations()).find((r) => r.status === 'confirmed');
  return { n: row?.n ?? 0, total: Number(row?.total ?? 0) };
};
const heldToday = async () => (await reservations()).find((r) => r.status === 'held')?.n ?? 0;

const sellerStart = await usdcOf(seller.publicKey());
const treasuryStart = await usdcOf(treasury.publicKey());
const hashes: string[] = [];

// 1. El asistente no puede cambiar el límite; la persona sí.
let r = await api('PUT', '/v1/limits', assistant, { daily_limit_usd: LIMIT_USD });
check('1. con la API key del asistente no se puede cambiar el límite', r.status === 403 && r.data.code === 'session_required', `HTTP ${r.status} ${r.data.code}`);
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: LIMIT_USD });
let d = await daily();
check(`   la persona, con su sesión, lo deja en ${LIMIT_USD} USD`, r.status === 200 && d.limit_base_units === 250_000 && d.spent_base_units === 0, `límite ${d.limit_usd} USD`);

// 2. El bucle: 5 llamadas seguidas de 0,01 USDC contra un límite de 0,025 USD.
const loop: { status: number; data: any }[] = [];
for (let i = 0; i < 5; i++) loop.push(await callOnce());
for (const x of loop) if (x.status === 200 && x.data.txHash) hashes.push(x.data.txHash);
check(
  '2. bucle de 5 llamadas: pasan 2 y las otras 3 reciben 429',
  loop.slice(0, 2).every((x) => x.status === 200) && loop.slice(2).every((x) => x.status === 429),
  `respuestas: ${loop.map((x) => x.status).join(' ')}${loop.some((x) => x.status !== 200 && x.status !== 429) ? '  ' + JSON.stringify(loop.find((x) => x.status !== 200 && x.status !== 429)?.data).slice(0, 200) : ''}`,
);
check(
  '   las que pasan las paga la tesorería con MPP, 0,01 USDC cada una',
  loop.slice(0, 2).every((x) => x.data.paid === true && x.data.protocol === 'mpp' && x.data.cost?.lamports === PRICE && /^[0-9a-f]{64}$/.test(x.data.txHash ?? '')),
);
check(
  '   el rechazo dice que es el límite diario, cuánto queda y cuándo se renueva',
  loop.slice(2).every((x) => x.data.code === 'daily_limit_reached' && x.data.limitUsd === LIMIT_USD && near(x.data.remainingUsd, 0.005) && x.data.priceUsd === PRICE / 1e7 && x.data.retryAt === x.data.resetsAt),
  String(loop[2]?.data.error ?? '').slice(0, 110),
);

// 3. Sin pago extra, en los libros de Kiba y en el vendedor.
let conf = await confirmedToday();
check(
  '3. sin pago extra: el vendedor recibió 2 pagos firmados y 5 preguntas de precio',
  paidRequests === 2 && asked === 5,
  `con pago ${paidRequests}, sin pago ${asked}`,
);
check(
  '   al usuario se le descontaron 0,02 USD de créditos y el día quedó con 2 cobros confirmados',
  (await credits()) === CREDITS - PRICE * 2 && conf.n === 2 && conf.total === PRICE * 2 && (await heldToday()) === 0,
  `créditos ${(await credits()) / 1e7} USD; cobros confirmados ${conf.n}`,
);

// 4. Sin pago extra, en la red.
await sleep(4000);
let sellerGot = (await usdcOf(seller.publicKey())) - sellerStart;
let treasuryPaid = treasuryStart - (await usdcOf(treasury.publicKey()));
check('4. en testnet: el vendedor recibió 0,02 USDC y la tesorería pagó 0,02 USDC', near(sellerGot, 0.02) && near(treasuryPaid, 0.02), `vendedor +${sellerGot.toFixed(7)}, tesorería −${treasuryPaid.toFixed(7)}`);

// 5. 10 llamadas a la vez con cupo para 2.
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: 0.045 });
const paidBefore = paidRequests;
const burst = await Promise.all(Array.from({ length: 10 }, () => callOnce()));
for (const x of burst) if (x.status === 200 && x.data.txHash) hashes.push(x.data.txHash);
const burstOk = burst.filter((x) => x.status === 200).length;
const burstStopped = burst.filter((x) => x.status === 429 && x.data.code === 'daily_limit_reached').length;
conf = await confirmedToday();
check(
  '5. 10 llamadas simultáneas con cupo para 2: pasan 2 exactas y 8 reciben 429',
  r.status === 200 && burstOk === 2 && burstStopped === 8,
  `pasaron ${burstOk}, detenidas ${burstStopped}, otras ${10 - burstOk - burstStopped}${10 - burstOk - burstStopped ? '  ' + JSON.stringify(burst.find((x) => x.status !== 200 && x.status !== 429)?.data).slice(0, 200) : ''}`,
);
check(
  '   la tesorería firmó 2 pagos más, no 10',
  paidRequests - paidBefore === 2 && conf.n === 4 && conf.total === PRICE * 4 && (await heldToday()) === 0 && (await credits()) === CREDITS - PRICE * 4,
  `pagos firmados en la ráfaga ${paidRequests - paidBefore}; cobros confirmados hoy ${conf.n}`,
);
await sleep(4000);
sellerGot = (await usdcOf(seller.publicKey())) - sellerStart;
treasuryPaid = treasuryStart - (await usdcOf(treasury.publicKey()));
check('   en testnet: el vendedor lleva 0,04 USDC en total, ni una unidad más', near(sellerGot, 0.04) && near(treasuryPaid, 0.04), `vendedor +${sellerGot.toFixed(7)}, tesorería −${treasuryPaid.toFixed(7)}`);

// 6. Una API que cuesta más que el límite entero: la tesorería no firma nada.
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: 0.005 });
const paidBeforeOver = paidRequests;
const over = await callOnce();
check(
  '6. una API que cuesta más que el límite entero se rechaza y la tesorería no firma',
  r.status === 200 && over.status === 429 && over.data.code === 'price_over_daily_limit' && over.data.retryAt === undefined && paidRequests === paidBeforeOver,
  `HTTP ${over.status} ${over.data.code}`,
);
await sleep(3000);
sellerGot = (await usdcOf(seller.publicKey())) - sellerStart;
check('   en testnet: el vendedor sigue en 0,04 USDC', near(sellerGot, 0.04), `vendedor +${sellerGot.toFixed(7)}`);

console.log('\nEn la red (testnet):');
console.log(`  tesorería  ${EXPLORER}/account/${treasury.publicKey()}`);
console.log(`  vendedor   ${EXPLORER}/account/${seller.publicKey()}`);
for (const h of hashes) console.log(`  pago de 0.01 USDC  ${EXPLORER}/tx/${h}`);

console.log(`\n${pass}/${pass + fail} comprobaciones pasaron`);
sellerServer.close();
backend.close();
await pool.end();
process.exit(fail ? 1 : 0);
