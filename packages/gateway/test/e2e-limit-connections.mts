/**
 * E2E del límite por conexión y del botón de detener, contra Stellar TESTNET.
 * No corre en `npm test`.
 *
 * El caso: una persona tiene una sola cuenta de Kiba, con un depósito abierto de verdad en
 * testnet, y tres conexiones que gastan de ella: dos API keys («script de precios» y «tablero de
 * ventas») y un asistente («Claude») conectado por el flujo real de autorización. Cada conexión
 * tiene su propio límite diario, distinto, y todas llaman por la ruta real `POST /v1/call` a un
 * servicio de 0,01 USDC.
 *
 * Comprueba que cada conexión se detiene en su límite sin frenar a las otras, que el rechazo dice
 * qué conexión y cuánto, que una conexión no puede cambiar ningún límite, que el límite de la
 * cuenta manda sobre el de la conexión, que el botón de detener frena a todas a la vez y solo la
 * persona lo reanuda, y que lo que Kiba le cobra al depósito en la red es exactamente lo que los
 * límites dejaron pasar.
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
const usd = (calls: number) => (PRICE * calls) / 1e7;
/** Límite de la cuenta y límite propio de cada conexión, en llamadas de 0,01 USD. */
const ACCOUNT_CALLS = 20;
const SCRIPT_CALLS = 3;
const BOARD_CALLS = 5;
const CLAUDE_CALLS = 2;
const EXPLORER = 'https://stellar.expert/explorer/testnet';

const hz = new Horizon.Server('https://horizon-testnet.stellar.org');
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// El gasto del día vuelve a cero a las 00:00 UTC. La prueba da por hecho que todo cae en el mismo
// día: si faltan menos de diez minutos para el cambio, espera a que cambie antes de empezar.
{
  const left = 86_400 - (Math.floor(Date.now() / 1000) % 86_400);
  if (left <= 600) {
    console.log(`Faltan ${left} s para las 00:00 UTC: se espera al cambio de día antes de empezar.`);
    await sleep((left + 2) * 1000);
  }
}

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
        description: 'servicio de prueba del límite por conexión',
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
process.env.CHANNEL_SETTLE_THRESHOLD = String(PRICE * 5); // Kiba le cobra al canal cada 5 llamadas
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
  'TRUNCATE connection_limits, spend_reservations, pay_channel_holds, pay_channel_moves, pay_channels, spend_prepared, call_results, oauth_refresh_tokens, oauth_tokens, oauth_sessions, oauth_clients, api_keys, agent_earnings, transactions, users RESTART IDENTITY CASCADE',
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
const email = 'e2e-conexiones@kiba.test';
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

/** Una API key creada como la crea la persona: por la ruta real, con su sesión. */
async function newApiKey(name: string): Promise<{ id: string; headers: Headers }> {
  const r = await api('POST', '/v1/api-keys', person, { name });
  if (r.status !== 200 || !r.data.secret) throw new Error(`no se pudo crear la API key «${name}»: HTTP ${r.status}`);
  return { id: `key:${r.data.id}`, headers: bearer(r.data.secret) };
}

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

/** Llamadas de pago que Kiba mandó a servir. */
const served = () => servedBy['reloj-e2e'] ?? 0;
let seq = 0;
const call = (who: Headers, service = 'reloj-e2e') => api('POST', '/v1/call', who, { service, payload: { n: seq++ } });
/** Lo que ve la persona en su panel: la cuenta y todas sus conexiones. */
const view = async () => (await api('GET', '/v1/limits', person)).data;
const conn = (v: any, id: string) => (v.connections ?? []).find((c: any) => c.id === id) ?? {};
const setOwn = (who: Headers, id: string, value: number | null) => api('PUT', `/v1/limits/connections/${encodeURIComponent(id)}`, who, { daily_limit_usd: value });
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
const statuses = (rs: Reply[]) => rs.map((x) => x.status).join(' ');
/** El rechazo es por el límite propio de esa conexión, y trae su nombre y sus números. */
const byConnection = (x: Reply, id: string, name: string, calls: number) =>
  x.status === 429 &&
  x.data.code === 'daily_limit_reached' &&
  x.data.limitedBy === 'connection' &&
  x.data.connection?.id === id &&
  x.data.connection?.name === name &&
  x.data.limitUsd === usd(calls) &&
  x.data.spentUsd === usd(calls) &&
  x.data.remainingUsd === 0 &&
  x.data.priceUsd === usd(1) &&
  String(x.data.error ?? '').includes(name);

// ─── Las tres conexiones ─────────────────────────────────────────────────────────────────────
const script = await newApiKey('script de precios');
const board = await newApiKey('tablero de ventas');
const claude = await connectAssistant('Claude');
let v = await view();
const claudeId: string = (v.connections ?? []).find((c: any) => c.kind === 'assistant' && c.name === 'Claude')?.id ?? '';
check(
  '0. la cuenta tiene tres conexiones: dos API keys y un asistente conectado por la pantalla «Autorizar»',
  (v.connections ?? []).length === 3 && conn(v, script.id).kind === 'api_key' && conn(v, board.id).kind === 'api_key' && claudeId.startsWith('oauth:') && (v.connections ?? []).every((c: any) => c.active && c.limit_usd === null),
  `${(v.connections ?? []).map((c: any) => `${c.name} (${c.kind})`).join(', ')}; todas nacen sin límite propio`,
);

// 1. Solo la persona pone los límites.
let r = await api('PUT', '/v1/limits', person, { daily_limit_usd: usd(ACCOUNT_CALLS) });
const byKey = await setOwn(script.headers, script.id, 100);
const byAssistant = await setOwn(claude, script.id, 100);
v = await view();
check(
  '1. una conexión no puede poner un límite, ni el suyo ni el de otra: 403 y nada cambia',
  r.status === 200 && byKey.status === 403 && byKey.data.code === 'session_required' && byAssistant.status === 403 && byAssistant.data.code === 'session_required' && conn(v, script.id).limit_usd === null,
  `con la API key HTTP ${byKey.status} ${byKey.data.code}; con el token del asistente HTTP ${byAssistant.status} ${byAssistant.data.code}`,
);
const tooHigh = await setOwn(person, board.id, usd(ACCOUNT_CALLS) + 1);
const unknown = await setOwn(person, 'key:no-es-de-esta-cuenta', usd(1));
check(
  '   la persona no puede darle a una conexión más que el límite de la cuenta, ni tocar una conexión que no es suya',
  tooHigh.status === 400 && tooHigh.data.code === 'connection_limit_over_account' && unknown.status === 404 && unknown.data.code === 'connection_not_found',
  `más que la cuenta: HTTP ${tooHigh.status} ${tooHigh.data.code}; conexión ajena: HTTP ${unknown.status} ${unknown.data.code}`,
);
const own = [await setOwn(person, script.id, usd(SCRIPT_CALLS)), await setOwn(person, board.id, usd(BOARD_CALLS)), await setOwn(person, claudeId, usd(CLAUDE_CALLS))];
v = await view();
check(
  `   la persona, con su sesión: cuenta ${usd(ACCOUNT_CALLS)} USD; «script de precios» ${usd(SCRIPT_CALLS)}, «tablero de ventas» ${usd(BOARD_CALLS)}, «Claude» ${usd(CLAUDE_CALLS)}`,
  own.every((x) => x.status === 200) &&
    v.daily.limit_base_units === PRICE * ACCOUNT_CALLS &&
    conn(v, script.id).limit_base_units === PRICE * SCRIPT_CALLS &&
    conn(v, board.id).limit_base_units === PRICE * BOARD_CALLS &&
    conn(v, claudeId).limit_base_units === PRICE * CLAUDE_CALLS,
  `HTTP ${statuses(own)}`,
);

// 2. Cada conexión se detiene en su límite, y eso no frena a las otras.
const scriptLoop: Reply[] = [];
for (let i = 0; i < SCRIPT_CALLS + 2; i++) scriptLoop.push(await call(script.headers));
check(
  `2. «script de precios» en bucle, ${scriptLoop.length} llamadas: pasan ${SCRIPT_CALLS} y las otras se rechazan por SU límite`,
  scriptLoop.slice(0, SCRIPT_CALLS).every((x) => x.status === 200 && x.data.cost?.lamports === PRICE) && scriptLoop.slice(SCRIPT_CALLS).every((x) => byConnection(x, script.id, 'script de precios', SCRIPT_CALLS)),
  `respuestas: ${statuses(scriptLoop)}`,
);
check('   el rechazo dice qué conexión es, cuánto lleva y cuándo se renueva', scriptLoop[SCRIPT_CALLS]?.data.retryAt === scriptLoop[SCRIPT_CALLS]?.data.resetsAt && scriptLoop[SCRIPT_CALLS]?.data.resetsAt > Date.now() / 1000, String(scriptLoop[SCRIPT_CALLS]?.data.error ?? '').slice(0, 150));
const boardLoop: Reply[] = [];
for (let i = 0; i < BOARD_CALLS + 1; i++) boardLoop.push(await call(board.headers));
check(
  `   con el script ya detenido, «tablero de ventas» sigue pagando: pasan ${BOARD_CALLS} y la siguiente se rechaza por su límite`,
  boardLoop.slice(0, BOARD_CALLS).every((x) => x.status === 200) && byConnection(boardLoop[BOARD_CALLS], board.id, 'tablero de ventas', BOARD_CALLS),
  `respuestas: ${statuses(boardLoop)}`,
);
const claudeLoop: Reply[] = [];
for (let i = 0; i < CLAUDE_CALLS + 1; i++) claudeLoop.push(await call(claude));
check(
  `   y «Claude», el asistente: pasan ${CLAUDE_CALLS} y la siguiente se rechaza por su límite`,
  claudeLoop.slice(0, CLAUDE_CALLS).every((x) => x.status === 200) && byConnection(claudeLoop[CLAUDE_CALLS], claudeId, 'Claude', CLAUDE_CALLS),
  `respuestas: ${statuses(claudeLoop)}`,
);

// 3. Sin cobro extra, en los libros de Kiba.
let paid = SCRIPT_CALLS + BOARD_CALLS + CLAUDE_CALLS;
v = await view();
const earned = (await db.prepare(`SELECT COALESCE(SUM(amount_lamports), 0)::bigint AS total FROM agent_earnings`).get()) as { total: string };
check(
  `3. sin cobro extra: al servicio solo le llegaron las ${paid} llamadas pagadas, y el depósito bajó ${usd(paid)} USDC exactos`,
  served() === paid && (await spentOnChannel()) === PRICE * paid && Number(earned.total) === PRICE * paid,
  `servidas ${served()}, consumido ${(await spentOnChannel()) / 1e7} USDC, ganancia del publicador ${Number(earned.total) / 1e7} USDC`,
);
check(
  '   el panel cuenta a cada conexión lo suyo, y a la cuenta la suma',
  conn(v, script.id).spent_base_units === PRICE * SCRIPT_CALLS && conn(v, board.id).spent_base_units === PRICE * BOARD_CALLS && conn(v, claudeId).spent_base_units === PRICE * CLAUDE_CALLS && v.daily.spent_base_units === PRICE * paid,
  `script ${conn(v, script.id).spent_usd}, tablero ${conn(v, board.id).spent_usd}, Claude ${conn(v, claudeId).spent_usd}; cuenta ${v.daily.spent_usd} de ${v.daily.limit_usd} USD`,
);

// 4. Sin cobro extra, en la red.
let settled = await settleAll(PRICE * paid);
let inTreasury = await treasuryAt(PRICE * paid);
check(`4. en testnet: Kiba le cobró al depósito ${usd(paid)} USDC`, settled && inTreasury === PRICE * paid, `la tesorería tiene ${inTreasury / 1e7} USDC`);
const again = [await call(script.headers), await call(board.headers), await call(claude)];
await sleep(2500);
await channel.runChannelJob(); // cobra cualquier consumo que hubiera quedado sin cobrar
await sleep(6000); // un ledger de sobra: si algo se hubiera cobrado de más, ya se vería en la red
inTreasury = Math.round((await usdcOf(treasury.publicKey())) * 1e7);
check(
  '   otra llamada de cada conexión y otra pasada del cobro: las tres se rechazan y la tesorería no recibe nada más',
  again.every((x) => x.status === 429 && x.data.limitedBy === 'connection') && inTreasury === PRICE * paid && (await spentOnChannel()) === PRICE * paid && (await settledOnChannel()) === PRICE * paid && served() === paid,
  `respuestas: ${statuses(again)}; consumido ${(await spentOnChannel()) / 1e7}, tesorería ${inTreasury / 1e7} USDC`,
);

// 5. 20 llamadas a la vez desde una conexión a la que le caben 3.
r = await setOwn(person, board.id, usd(BOARD_CALLS + 3));
const burst = await Promise.all(Array.from({ length: 20 }, () => call(board.headers)));
const burstOk = burst.filter((x) => x.status === 200).length;
const burstStopped = burst.filter((x) => x.status === 429 && x.data.limitedBy === 'connection' && x.data.connection?.id === board.id).length;
paid += 3;
v = await view();
check(
  '5. la persona le sube el límite al tablero (caben 3 más) y llegan 20 llamadas a la vez: pasan 3 exactas',
  r.status === 200 && burstOk === 3 && burstStopped === 17 && served() === paid && conn(v, board.id).spent_base_units === PRICE * (BOARD_CALLS + 3),
  `pasaron ${burstOk}, rechazadas por su límite ${burstStopped}, otras ${20 - burstOk - burstStopped}; el tablero lleva ${conn(v, board.id).spent_usd} de ${conn(v, board.id).limit_usd} USD`,
);

// 6. Con su límite gastado, el asistente intenta subirlo.
const raiseOwn = await setOwn(claude, claudeId, 1000);
const raiseAccount = await api('PUT', '/v1/limits', claude, { daily_limit_usd: 1000 });
const afterRaise = await call(claude);
v = await view();
check(
  '6. «Claude» pide subir su límite y el de la cuenta a 1000 USD: 403, nada cambia y sigue detenido en el suyo',
  raiseOwn.status === 403 && raiseAccount.status === 403 && conn(v, claudeId).limit_base_units === PRICE * CLAUDE_CALLS && v.daily.limit_base_units === PRICE * ACCOUNT_CALLS && byConnection(afterRaise, claudeId, 'Claude', CLAUDE_CALLS),
  `HTTP ${raiseOwn.status} y ${raiseAccount.status}; su límite sigue en ${conn(v, claudeId).limit_usd} USD; la llamada siguiente responde ${afterRaise.status}`,
);

// 7. El límite de la cuenta manda sobre el de la conexión.
const integration = await newApiKey('integración'); // sin límite propio: solo la frena el de la cuenta
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: usd(paid + 2) }); // a la cuenta le quedan 2 llamadas
const integrationLoop = [await call(integration.headers), await call(integration.headers), await call(integration.headers)];
paid += 2;
check(
  '7. una conexión sin límite propio gasta hasta el límite de la cuenta, y ahí el rechazo dice que es el de la cuenta',
  r.status === 200 && integrationLoop[0].status === 200 && integrationLoop[1].status === 200 && integrationLoop[2].status === 429 && integrationLoop[2].data.limitedBy === 'account' && integrationLoop[2].data.connection === undefined && integrationLoop[2].data.limitUsd === usd(paid),
  `respuestas: ${statuses(integrationLoop)}; la tercera: frenó ${integrationLoop[2].data.limitedBy}`,
);
r = await setOwn(person, claudeId, usd(CLAUDE_CALLS + 3)); // a Claude le caben 3 más en lo suyo, pero la cuenta ya no tiene
const noRoom = await call(claude);
check(
  '   a «Claude» le suben su límite, pero la cuenta ya gastó el suyo: no paga, y el rechazo dice que es el de la cuenta',
  r.status === 200 && noRoom.status === 429 && noRoom.data.limitedBy === 'account' && served() === paid,
  `HTTP ${noRoom.status}, frenó ${noRoom.data.limitedBy}; servidas ${served()}`,
);

// 8. El botón de detener: frena a todas las conexiones a la vez, y solo la persona lo reanuda.
r = await api('PUT', '/v1/limits', person, { daily_limit_usd: usd(paid + 10) });
const beforeStop = await call(integration.headers);
paid += 1;
const stopByKey = await api('POST', '/v1/limits/stop', integration.headers);
const stopByAssistant = await api('POST', '/v1/limits/stop', claude);
v = await view();
check(
  '8. con cupo de sobra la integración paga; una conexión no puede pulsar «detener»: 403 y la cuenta sigue andando',
  r.status === 200 && beforeStop.status === 200 && stopByKey.status === 403 && stopByKey.data.code === 'session_required' && stopByAssistant.status === 403 && v.spending.stopped === false,
  `HTTP ${stopByKey.status} y ${stopByAssistant.status}`,
);
const stop = await api('POST', '/v1/limits/stop', person);
const stoppedCalls = [await call(integration.headers), await call(claude), await call(board.headers), await call(person)];
const freeWhileStopped = await call(integration.headers, 'gratis-e2e');
check(
  '   la persona detiene el gasto: ninguna conexión paga, tenga cupo o no, y tampoco el panel',
  stop.status === 200 && stop.data.spending?.stopped === true && stoppedCalls.every((x) => x.status === 403 && x.data.code === 'spending_stopped') && served() === paid,
  `integración, Claude, tablero y panel: ${statuses(stoppedCalls)} ${stoppedCalls[0].data.code}; servidas ${served()}`,
);
check('   una llamada gratis sigue pasando con el gasto detenido', freeWhileStopped.status === 200 && freeWhileStopped.data.cost?.lamports === 0, `HTTP ${freeWhileStopped.status}`);
const resumeByKey = await api('POST', '/v1/limits/resume', integration.headers);
const resumeByAssistant = await api('POST', '/v1/limits/resume', claude);
const raiseWhileStopped = await api('PUT', '/v1/limits', person, { daily_limit_usd: usd(paid + 20) });
const stillStopped = await call(integration.headers);
v = await view();
check(
  '   una conexión no puede reanudarlo, y subir el límite tampoco lo reanuda',
  resumeByKey.status === 403 && resumeByAssistant.status === 403 && raiseWhileStopped.status === 200 && v.spending.stopped === true && stillStopped.status === 403 && stillStopped.data.code === 'spending_stopped' && served() === paid,
  `reanudar con la API key HTTP ${resumeByKey.status}, con el asistente HTTP ${resumeByAssistant.status}; la llamada siguiente ${stillStopped.status}`,
);
const resume = await api('POST', '/v1/limits/resume', person);
const afterResume = [await call(integration.headers), await call(claude)];
paid += 2;
const boardAfterResume = await call(board.headers);
check(
  '   la persona lo reanuda: las conexiones con cupo vuelven a pagar, y la que ya había gastado su límite sigue detenida en el suyo',
  resume.status === 200 && resume.data.spending?.stopped === false && afterResume.every((x) => x.status === 200) && byConnection(boardAfterResume, board.id, 'tablero de ventas', BOARD_CALLS + 3) && served() === paid,
  `integración y Claude: ${statuses(afterResume)}; tablero: ${boardAfterResume.status} (frenó ${boardAfterResume.data.limitedBy})`,
);

// 9. Una API key revocada.
const revoke = await api('DELETE', `/v1/api-keys/${script.id.slice('key:'.length)}`, person);
const revokedCall = await call(script.headers);
v = await view();
check(
  '9. la persona revoca «script de precios»: esa clave ya no entra, y sigue en la lista con lo que gastó hoy',
  revoke.status === 204 && revokedCall.status === 401 && conn(v, script.id).active === false && conn(v, script.id).spent_base_units === PRICE * SCRIPT_CALLS && served() === paid,
  `revocar HTTP ${revoke.status}; la llamada con la clave revocada HTTP ${revokedCall.status}; en la lista: ${conn(v, script.id).active === false ? 'inactiva' : 'activa'}, ${conn(v, script.id).spent_usd} USD`,
);

// 10. Al día siguiente lo gastado por cada conexión vuelve a cero; los límites siguen. El cambio de
//     día se simula: lo gastado hoy se pasa a ayer en la base.
await db.prepare('UPDATE spend_reservations SET day = day - 1 WHERE user_id = ?').run(uid);
v = await view();
const zeroed = v.daily.spent_base_units === 0 && (v.connections ?? []).every((c: any) => c.spent_base_units === 0);
const nextDay = await call(board.headers);
paid += 1;
v = await view();
check(
  '10. al día siguiente (simulado en la base) lo gastado vuelve a cero, los límites siguen, y el tablero paga otra vez',
  zeroed && nextDay.status === 200 && conn(v, board.id).spent_base_units === PRICE && conn(v, board.id).limit_base_units === PRICE * (BOARD_CALLS + 3) && conn(v, claudeId).limit_base_units === PRICE * (CLAUDE_CALLS + 3),
  `la llamada del tablero ${nextDay.status}; lleva ${conn(v, board.id).spent_usd} de ${conn(v, board.id).limit_usd} USD`,
);

// 11. Cierre: todo lo consumido queda cobrado en la red, y es una por una lo que los límites dejaron pasar.
settled = await settleAll(paid * PRICE);
inTreasury = await treasuryAt(paid * PRICE);
check(
  `11. al final, en testnet: ${paid} llamadas pagadas y ${usd(paid)} USDC en la tesorería, nada pendiente`,
  settled && served() === paid && (await spentOnChannel()) === paid * PRICE && inTreasury === paid * PRICE,
  `servidas ${served()}, consumido ${(await spentOnChannel()) / 1e7}, cobrado ${(await settledOnChannel()) / 1e7}, tesorería ${inTreasury / 1e7} USDC`,
);

console.log('\nEn la red (testnet):');
console.log(`  depósito del usuario  ${EXPLORER}/contract/${opened.channel}`);
console.log(`  tesorería             ${EXPLORER}/account/${treasury.publicKey()}`);
for (const line of await moveLinks()) console.log(`  ${line}`);

console.log(`\n${pass}/${pass + fail} comprobaciones pasaron`);
agent.close();
await pool.end();
process.exit(fail ? 1 : 0);
