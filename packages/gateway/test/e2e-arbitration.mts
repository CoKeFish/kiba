/**
 * E2E del arbitraje de reclamos, de punta a punta, contra Stellar TESTNET.
 * No corre en `npm test`.
 *
 * El caso: una persona pagó cuatro llamadas a dos servicios. La ganancia de cada servicio queda
 * retenida en un escrow de Trustless Work. La persona reclama tres de esas llamadas desde el
 * panel, y cada reclamo sigue un camino distinto de las reglas publicadas
 * (docs/reglas-de-arbitraje.md):
 *
 *   1. El publicador propone devolver una parte; una cuenta administradora decide el 50 %.
 *   2. El publicador acepta la devolución total: queda decidida en el momento.
 *   3. El publicador no responde en 48 horas: queda anotado y Kiba rechaza el reclamo.
 *
 * Todo pasa por las rutas reales del gateway, con la sesión de cada cuenta. Comprueba que cada
 * decisión deja su transacción propia en Stellar con la huella de sus datos públicos, que el
 * registro público se lee sin sesión y no identifica a nadie, y que al vencer la retención el
 * escrow se reparte: el publicador cobra lo suyo menos lo devuelto.
 *
 * Dos cosas no se pueden esperar de verdad en una prueba y se adelantan en la base de datos,
 * diciéndolo en la salida: el cierre del período de la retención (las llamadas se anotan como
 * de anteayer) y las 48 horas del publicador en el tercer reclamo.
 *
 *   DATABASE_URL             un Postgres vacío cuyo nombre tenga `test` o `e2e` (la prueba vacía tablas)
 *   TRUSTLESS_WORK_API_KEY   clave de la API de Trustless Work. Sin ella la prueba corre como
 *                            ENSAYO: el escrow es de mentira y esa parte no vale como evidencia.
 *   E2E_TREASURY_SECRET      opcional: clave S... de una cuenta de testnet con USDC de Circle.
 *                            Sin ella se crea una cuenta nueva y cambia XLM de testnet por USDC.
 *   KIBA_LOG_FILE            opcional: archivo donde queda la salida.
 */
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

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

const REAL_ESCROW = Boolean(process.env.TRUSTLESS_WORK_API_KEY);
const CIRCLE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const HORIZON = 'https://horizon-testnet.stellar.org';
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const usdc = new Asset('USDC', CIRCLE);
const hz = new Horizon.Server(HORIZON);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const HOUR = 3600;
const USDC = (n: number) => Math.round(n * 1e7);

// ─── Salida ─────────────────────────────────────────────────────────────────

const lines: string[] = [];
const say = (s = '') => {
  console.log(s);
  lines.push(s);
};
let pass = 0;
let fail = 0;
let skipped = 0;
const check = (name: string, ok: boolean, extra = '') => {
  ok ? pass++ : fail++;
  say(`${ok ? 'PASA ' : 'FALLA'}  ${name}${extra ? '  — ' + extra : ''}`);
};
/** Una comprobación que solo vale con el escrow real. */
const checkEscrow = (name: string, ok: () => boolean, extra: () => string = () => '') => {
  if (REAL_ESCROW) return check(name, ok(), extra());
  skipped++;
  say(`SIN COMPROBAR  ${name}  — ensayo sin Trustless Work`);
};
const near = (a: number, b: number) => Math.abs(a - b) < 0.0001;
const finish = async (code: number) => {
  if (process.env.KIBA_LOG_FILE) writeFileSync(process.env.KIBA_LOG_FILE, lines.join('\n') + '\n', 'utf8');
  process.exit(code);
};

// ─── Cuentas de testnet ─────────────────────────────────────────────────────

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
const usdcOf = async (a: string) => {
  const b = (await hz.loadAccount(a)).balances.find((x) => 'asset_code' in x && x.asset_code === 'USDC' && x.asset_issuer === CIRCLE);
  return b ? Number(b.balance) : 0;
};

say(`E2E del arbitraje de reclamos · ${new Date().toISOString()}`);
say(
  REAL_ESCROW
    ? 'Escrow: Trustless Work, API de testnet (real).'
    : 'ENSAYO: no hay TRUSTLESS_WORK_API_KEY. El escrow es de mentira; las transacciones de las decisiones sí son reales en testnet.',
);

const ownTreasury = !process.env.E2E_TREASURY_SECRET;
const treasury = ownTreasury ? Keypair.random() : Keypair.fromSecret(process.env.E2E_TREASURY_SECRET!);
const pubA = Keypair.random();
const pubB = Keypair.random();
/** Lo retenido: 5 USDC del primer servicio y 3 del segundo. */
const NEEDED = REAL_ESCROW ? 9 : 0.5;

await Promise.all([ownTreasury ? fund(treasury.publicKey()) : Promise.resolve(), fund(pubA.publicKey()), fund(pubB.publicKey())]);
await Promise.all([pubA, pubB].map((k) => classic(k, [Operation.changeTrust({ asset: usdc })])));
if (ownTreasury) await classic(treasury, [Operation.changeTrust({ asset: usdc })]);
if ((await usdcOf(treasury.publicKey())) < NEEDED) {
  try {
    await classic(treasury, [
      Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '3000', destination: treasury.publicKey(), destAsset: usdc, destAmount: String(NEEDED + 1), path: [] }),
    ]);
  } catch (err) {
    const codes = (err as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data?.extras?.result_codes;
    say(`No se pudo cambiar XLM por USDC en el mercado de testnet (${JSON.stringify(codes ?? String((err as Error).message).slice(0, 120))}).`);
    say('Pasa en E2E_TREASURY_SECRET una cuenta de testnet que ya tenga USDC de Circle.');
    await finish(2);
  }
}
say(`Tesorería de prueba: ${treasury.publicKey()}${ownTreasury ? ' (creada para esta corrida)' : ''}`);
say(`Publicador A: ${pubA.publicKey()}`);
say(`Publicador B: ${pubB.publicKey()}`);

// ─── Entorno del gateway: todo de prueba ────────────────────────────────────

process.env.CHAIN = 'stellar';
process.env.STELLAR_NETWORK = 'testnet';
// La tesorería del gateway es un par de 64 bytes (semilla + clave pública).
process.env.MASTER_WALLET_SECRET = JSON.stringify([...treasury.rawSecretKey(), ...treasury.rawPublicKey()]);
process.env.TRUSTLESS_WORK_PLATFORM_ADDRESS = treasury.publicKey();
process.env.RETENTION_MIN_HOLD = '10000000';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_EMAILS = 'decide@ejemplo.com, publicador-a@ejemplo.com';
delete process.env.TRUSTLESS_WORK_TRUSTLINE_ADDRESS;
delete process.env.RETENTION;
delete process.env.CLAIM_ANCHOR;
delete process.env.RETENTION_PERIOD_DAYS;

const express = (await import('express')).default;
const cookieParser = (await import('cookie-parser')).default;
const { db, initDb, pool } = await import('../src/db');
const { signJwt } = await import('../src/auth');
const { createApiKey } = await import('../src/api-keys');
const { loadSession } = await import('../src/http-auth');
const { mountAdminRoutes } = await import('../src/admin-http');
const { mountArbitrationRoutes } = await import('../src/arbitration-http');
const { guardAsyncRoutes, routeErrors } = await import('../src/async-routes');
const { recordEarning } = await import('../src/settlement');
const retention = await import('../src/retention');
const arbitration = await import('../src/arbitration');
const { runTreasuryPayments } = await import('../src/treasury-pay');

if (!REAL_ESCROW) {
  // Ensayo: un escrow en memoria, con la misma forma que el de Trustless Work.
  let n = 0;
  retention.setHoldBackend({
    async ready() {},
    async open() {
      return { escrowId: `CENSAYO${String(++n).padStart(49, 'A')}#0` };
    },
    async release() {},
    async resolve() {},
  });
}

await initDb();
await db.exec(
  'TRUNCATE claim_events, claims, treasury_payments, earning_holds, publisher_escrows, agent_earnings, settlements, call_results, transactions, api_keys, user_agents, users RESTART IDENTITY CASCADE',
);

const app = express();
guardAsyncRoutes(app);
app.use(express.json());
app.use(cookieParser());
app.use(loadSession);
mountArbitrationRoutes(app);
mountAdminRoutes(app);
app.use(routeErrors);
const server = await new Promise<import('node:http').Server>((r) => {
  const s = app.listen(0, '127.0.0.1', () => r(s));
});
const GATEWAY = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
say(`Gateway local: ${GATEWAY} (base ${dbName})`);
say('');

interface Reply {
  status: number;
  data: Record<string, any>;
  text: string;
}
async function http(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
  const r = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data, text };
}

// ─── Las cuentas de Kiba y las llamadas ─────────────────────────────────────

interface Account {
  id: number;
  email: string;
}
const account = async (email: string): Promise<Account> => ({
  id: Number((await db.prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`).run(email, now())).lastInsertRowid),
  email,
});
/** La persona en el panel: la cookie que deja /login. */
const session = (u: Account) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });

const buyer = await account('comprador@ejemplo.com');
const ownerA = await account('publicador-a@ejemplo.com'); // además está en la lista de administradoras
const ownerB = await account('publicador-b@ejemplo.com');
const admin = await account('decide@ejemplo.com');
await db.prepare('INSERT INTO user_agents (user_id, service, created_at) VALUES (?, ?, ?)').run(ownerA.id, 'traductor-e2e', now() - 400 * 86_400);
await db.prepare('INSERT INTO user_agents (user_id, service, created_at) VALUES (?, ?, ?)').run(ownerB.id, 'resumidor-e2e', now() - 400 * 86_400);
// Cada publicador publicó su servicio desde el panel: tiene vinculada su wallet, que es la que el
// registro anota como dueña del servicio y la que cobra sus llamadas.
await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(pubA.publicKey(), ownerA.id);
await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(pubB.publicKey(), ownerB.id);

let seq = 0;
/** Una llamada pagada con créditos anteayer: su período de retención ya cerró. */
async function paidCall(service: string, payTo: string, usd: number, request: string, response: string) {
  const at = now() - (retention.RETENTION_PERIOD_DAYS + 1) * DAY;
  const callId = `call_e2e_arb_${++seq}`;
  await db
    .prepare(`INSERT INTO call_results (id, user_id, service, payload, status, result, cost_lamports, created_at, completed_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)`)
    .run(callId, buyer.id, service, request, response, USDC(usd), at, at);
  const tx = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, ?, '{}', ?) RETURNING id`)
    .run(buyer.id, -USDC(usd), service, at);
  const transactionId = Number(tx.lastInsertRowid);
  // Como lo deja el proxy: con el cobro queda anotada la wallet dueña del servicio en ese momento.
  const earningId = await recordEarning({
    service,
    payTo,
    ownerAddress: payTo,
    lamports: USDC(usd),
    paidBy: { userId: buyer.id, transactionId, paidWith: 'credit' },
    callId,
  });
  await db.prepare('UPDATE agent_earnings SET created_at = ? WHERE id = ?').run(at, earningId);
  return { transactionId, callId };
}
const callA1 = await paidCall('traductor-e2e', pubA.publicKey(), 3, '{"texto":"diez párrafos","idioma":"en"}', '{"traduccion":"solo cinco párrafos"}');
const callA2 = await paidCall('traductor-e2e', pubA.publicKey(), 2, '{"texto":"hola","idioma":"en"}', '{"traduccion":"hello"}');
const callB1 = await paidCall('resumidor-e2e', pubB.publicKey(), 2, '{"url":"https://ejemplo.com/informe"}', '{"resumen":""}');
await paidCall('resumidor-e2e', pubB.publicKey(), 1, '{"url":"https://ejemplo.com/nota"}', '{"resumen":"tres líneas"}');

const holds = async () => (await db.prepare('SELECT * FROM earning_holds ORDER BY service DESC').all()) as Array<Record<string, any>>;
const credits = async () => Number(((await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(buyer.id)) as { balance_lamports: number }).balance_lamports);
const publicRecord = () => http('GET', '/v1/arbitration/decisions');
const decisionOf = async (claimId: number) => (await publicRecord()).data.decisions.find((d: any) => d.number === claimId) as Record<string, any> | undefined;

/** Espera a que la decisión tenga su transacción en la red y la comprueba contra Horizon. */
async function anchored(claimId: number, label: string) {
  let d: Record<string, any> | undefined;
  for (let i = 0; i < 40; i++) {
    d = await decisionOf(claimId);
    if (d?.decisionTx?.status === 'anchored') break;
    // Lo mismo que hace el trabajo periódico del gateway con los pagos que no entraron a la primera.
    if (i > 0 && i % 5 === 0) await runTreasuryPayments().catch(() => undefined);
    await sleep(3000);
  }
  const hash: string | undefined = d?.decisionTx?.hash;
  check(`   ${label}: la decisión tiene su transacción propia en Stellar`, d?.decisionTx?.status === 'anchored' && /^[0-9a-f]{64}$/.test(hash ?? ''), hash ? `${EXPLORER}/tx/${hash}` : `estado ${d?.decisionTx?.status}`);
  if (!hash || !d) return;
  check(`   ${label}: la huella publicada es el SHA-256 de los datos públicos de la decisión`, createHash('sha256').update(String(d.record), 'utf8').digest('hex') === d.recordHash, `huella ${String(d.recordHash).slice(0, 16)}…`);
  const tx = (await (await fetch(`${HORIZON}/transactions/${hash}`)).json()) as Record<string, any>;
  const memoHex = tx.memo_type === 'hash' ? Buffer.from(String(tx.memo), 'base64').toString('hex') : '';
  check(`   ${label}: esa transacción entró en testnet y su memo es la huella`, tx.successful === true && memoHex === d.recordHash, `ledger ${tx.ledger}, memo ${memoHex.slice(0, 16)}…`);
  const ops = (await (await fetch(`${HORIZON}/transactions/${hash}/operations`)).json()) as Record<string, any>;
  const op = ops._embedded?.records?.[0] ?? {};
  check(
    `   ${label}: es un pago mínimo de la cuenta de Kiba a sí misma`,
    ops._embedded?.records?.length === 1 && op.type === 'payment' && op.from === treasury.publicKey() && op.to === treasury.publicKey() && op.asset_code === 'USDC' && op.amount === '0.0000001',
    `${op.amount} ${op.asset_code}`,
  );
}

// ─── 0. La retención ────────────────────────────────────────────────────────

const t0 = await usdcOf(treasury.publicKey());
say(`USDC de la tesorería al empezar: ${t0}`);
say('Nota: las cuatro llamadas se anotaron como de anteayer para que su período de retención ya esté cerrado.');
// El publicador del resumidor es «de confianza»: lo marca la cuenta administradora, por su ruta.
const trust = await http('POST', '/v1/admin/publishers/trust', session(admin), { email: ownerB.email, trust: 'trusted' });
check('0. la cuenta administradora marca «de confianza» al publicador del resumidor', trust.status === 200, `HTTP ${trust.status}`);
let t = Date.now();
await retention.runRetentionJob();
let [hA, hB] = await holds();
check(
  '   al cerrar el período, la ganancia de cada servicio queda retenida en su escrow',
  hA?.status === 'held' && hB?.status === 'held' && Number(hA.amount) === USDC(5) && Number(hB.amount) === USDC(3) && String(hA.escrow_id).startsWith('C') && String(hB.escrow_id).startsWith('C'),
  `${((Date.now() - t) / 1000).toFixed(0)} s; traductor ${hA?.status} ${Number(hA?.amount) / 1e7} USDC, resumidor ${hB?.status} ${Number(hB?.amount) / 1e7} USDC${hA?.error ? ' error: ' + hA.error : ''}${hB?.error ? ' error: ' + hB.error : ''}`,
);
if (hA?.status !== 'held' || hB?.status !== 'held') {
  say('Sin la retención en su escrow no hay nada que reclamar: la prueba termina aquí.');
  await pool.end();
  await finish(1);
}
const contractA = String(hA.escrow_id).split('#')[0];
const contractB = String(hB.escrow_id).split('#')[0];
say(`   escrow del traductor: ${EXPLORER}/contract/${contractA}`);
say(`   escrow del resumidor: ${EXPLORER}/contract/${contractB}`);
const afterFunding = await usdcOf(treasury.publicKey());
checkEscrow('   el dinero salió de la tesorería a los escrows', () => near(t0 - afterFunding, 8), () => `tesorería: −${(t0 - afterFunding).toFixed(4)} USDC`);
check('   el plazo sigue la confianza: publicador nuevo 14 días, de confianza 1 día', Number(hA.retention_days) === 14 && Number(hB.retention_days) === 1, `traductor ${hA.retention_days} días, resumidor ${hB.retention_days} día`);

// ─── 1. El publicador propone una parte; Kiba decide ────────────────────────

say('');
say('RECLAMO 1 · el traductor devolvió la mitad del texto');
const TEXT_1 = 'Pedí traducir diez párrafos y llegaron solo cinco.';
const key = await createApiKey(buyer.id, 'script');
const viaKey = await http('POST', '/v1/claims', { authorization: `Bearer ${key.secret}` }, { transactionId: callA1.transactionId, category: 'incomplete_or_damaged', reason: TEXT_1 });
check('1. una API key de la cuenta no puede presentar el reclamo', viaKey.status === 403 && viaKey.data.code === 'session_required', `HTTP ${viaKey.status} ${viaKey.data.code}`);
const c1 = await http('POST', '/v1/claims', session(buyer), { transactionId: callA1.transactionId, category: 'incomplete_or_damaged', reason: TEXT_1 });
const left1 = (Number(c1.data.publisherDueAt) - now()) / HOUR;
check(
  '   la persona lo presenta desde el panel: queda esperando al publicador, con 48 horas',
  c1.status === 200 && c1.data.status === 'open' && c1.data.rulesVersion === arbitration.RULES_VERSION && left1 > 47.9 && left1 <= 48,
  `HTTP ${c1.status}; reclamo ${c1.data.id}; al publicador le quedan ${left1.toFixed(2)} h`,
);
const claim1 = Number(c1.data.id);
const inbox = await http('GET', '/v1/publisher/claims', session(ownerA));
const mine = inbox.data[0] ?? {};
check(
  '   el publicador lo ve en su bandeja con el motivo y la llamada, sin saber quién reclama',
  inbox.status === 200 && mine.id === claim1 && mine.category === 'incomplete_or_damaged' && mine.reason === TEXT_1 && mine.canRespond === true && String(mine.call?.response).includes('cinco párrafos') && !inbox.text.includes(buyer.email),
  `motivo ${mine.category}; respuesta guardada: ${String(mine.call?.response).slice(0, 40)}`,
);
const early = await http('POST', `/v1/admin/claims/${claim1}/resolve`, session(admin), { decision: 'refund', note: 'Se devuelve todo.' });
check('   mientras corre el plazo del publicador, Kiba no decide', early.status === 409 && early.data.code === 'publisher_deadline_running', `HTTP ${early.status} ${early.data.code}`);
const answer1 = await http('POST', `/v1/publisher/claims/${claim1}/respond`, session(ownerA), { response: 'partial', amount: '1', note: 'Se tradujeron cinco de diez párrafos; propongo devolver 1 USDC.' });
check(
  '   el publicador propone devolver una parte: queda guardado y empieza el plazo de Kiba (72 horas)',
  answer1.status === 200 && answer1.data.publisherResponse === 'partial' && answer1.data.publisherAmountBaseUnits === USDC(1) && Math.abs((Number(answer1.data.kibaDueAt) - now()) / HOUR - 72) < 0.1,
  `HTTP ${answer1.status}; propone ${Number(answer1.data.publisherAmountBaseUnits) / 1e7} USDC`,
);
const twice = await http('POST', `/v1/publisher/claims/${claim1}/respond`, session(ownerA), { response: 'accept' });
check('   el publicador responde una sola vez', twice.status === 409 && twice.data.code === 'already_responded', `HTTP ${twice.status} ${twice.data.code}`);
const party = await http('POST', `/v1/admin/claims/${claim1}/resolve`, session(ownerA), { decision: 'reject', note: 'La traducción se entregó completa.' });
check('   el publicador, aunque sea cuenta administradora, no decide su propio caso', party.status === 403 && party.data.code === 'party_cannot_decide', `HTTP ${party.status} ${party.data.code}`);
const noNote = await http('POST', `/v1/admin/claims/${claim1}/resolve`, session(admin), { decision: 'refund', percent: 50 });
check('   sin explicación no hay decisión', noNote.status === 400 && noNote.data.code === 'invalid_text', `HTTP ${noNote.status} ${noNote.data.code}`);
const d1 = await http('POST', `/v1/admin/claims/${claim1}/resolve`, session(admin), { decision: 'refund', percent: 50, note: 'Llegó la mitad del texto pedido: se devuelve el 50 %.' });
check(
  '   una cuenta administradora que no es parte decide el 50 %: la devolución llega en el momento',
  d1.status === 200 && d1.data.status === 'refunded' && d1.data.refundedBaseUnits === USDC(1.5) && (await credits()) === USDC(1.5),
  `HTTP ${d1.status}; devuelto ${Number(d1.data.refundedBaseUnits) / 1e7} USDC; créditos de la persona ${(await credits()) / 1e7}`,
);
await anchored(claim1, 'reclamo 1');

// ─── 2. El publicador acepta la devolución total ────────────────────────────

say('');
say('RECLAMO 2 · el resumidor respondió vacío');
const c2 = await http('POST', '/v1/claims', session(buyer), { transactionId: callB1.transactionId, category: 'not_delivered', reason: 'El resumen llegó vacío y la llamada se cobró.' });
const claim2 = Number(c2.data.id);
const a2 = await http('POST', `/v1/publisher/claims/${claim2}/respond`, session(ownerB), { response: 'accept' });
check(
  '2. el publicador acepta la devolución total: queda decidida y devuelta sin más trámite',
  c2.status === 200 && a2.status === 200 && a2.data.status === 'refunded' && a2.data.refundedBaseUnits === USDC(2) && a2.data.decidedBy === 'publisher' && (await credits()) === USDC(3.5),
  `HTTP ${a2.status}; devuelto ${Number(a2.data.refundedBaseUnits) / 1e7} USDC; créditos de la persona ${(await credits()) / 1e7}`,
);
await anchored(claim2, 'reclamo 2');

// ─── 3. El publicador no responde ───────────────────────────────────────────

say('');
say('RECLAMO 3 · el publicador no responde');
const c3 = await http('POST', '/v1/claims', session(buyer), { transactionId: callA2.transactionId, category: 'not_as_described', reason: 'Esperaba otra traducción para «hola».' });
const claim3 = Number(c3.data.id);
say('Nota: se adelantan 49 horas en la base de datos (la fecha del reclamo y su plazo) en vez de esperarlas.');
await db.prepare('UPDATE claims SET created_at = created_at - ?, publisher_due_at = publisher_due_at - ? WHERE id = ?').run(49 * HOUR, 49 * HOUR, claim3);
const marked = await arbitration.runClaimDeadlines();
const row3 = (await db.prepare('SELECT * FROM claims WHERE id = ?').get(claim3)) as Record<string, any>;
check(
  '3. pasadas las 48 horas, el trabajo periódico anota «no respondió» y pone a correr el plazo de Kiba',
  c3.status === 200 && marked === 1 && row3.publisher_response === 'none' && Number(row3.kiba_due_at) === Number(row3.publisher_due_at) + 72 * HOUR,
  `marcados ${marked}; respuesta ${row3.publisher_response}`,
);
const late = await http('POST', `/v1/publisher/claims/${claim3}/respond`, session(ownerA), { response: 'reject', note: 'La traducción de «hola» es correcta.' });
check('   el publicador ya no puede responder', late.status === 409, `HTTP ${late.status} ${late.data.code}`);
const d3 = await http('POST', `/v1/admin/claims/${claim3}/resolve`, session(admin), { decision: 'reject', note: 'Lo que Kiba guardó de la llamada muestra la traducción correcta.' });
check('   Kiba rechaza con su explicación: no se devuelve nada', d3.status === 200 && d3.data.status === 'rejected' && (await credits()) === USDC(3.5), `HTTP ${d3.status}; créditos de la persona ${(await credits()) / 1e7}`);
await anchored(claim3, 'reclamo 3');

// ─── 4. El registro público ─────────────────────────────────────────────────

say('');
say('REGISTRO PÚBLICO');
let record = await publicRecord();
const today = new Date().toISOString().slice(0, 10);
const byNumber = (n: number) => record.data.decisions.find((d: any) => d.number === n) ?? {};
check(
  '4. se lee sin sesión y trae las tres decisiones con sus datos',
  record.status === 200 &&
    record.data.total === 3 &&
    [byNumber(claim1).service, byNumber(claim1).category, byNumber(claim1).publisher, byNumber(claim1).decision, byNumber(claim1).claimed, byNumber(claim1).refunded].join('|') === 'traductor-e2e|incomplete_or_damaged|partial|refund_partial|3.0000000|1.5000000' &&
    [byNumber(claim2).service, byNumber(claim2).category, byNumber(claim2).publisher, byNumber(claim2).decision, byNumber(claim2).refunded].join('|') === 'resumidor-e2e|not_delivered|accepted|refund_full|2.0000000' &&
    [byNumber(claim3).service, byNumber(claim3).category, byNumber(claim3).publisher, byNumber(claim3).decision, byNumber(claim3).refunded].join('|') === 'traductor-e2e|not_as_described|none|rejected|0.0000000' &&
    record.data.decisions.every((d: any) => d.decided === today && d.rules === arbitration.RULES_VERSION),
  `${record.data.total} decisiones; reglas ${record.data.rulesVersion}`,
);
const forbidden: Array<[string, string]> = [
  ['el correo de quien reclama', buyer.email],
  ['el correo de un publicador', ownerA.email],
  ['el correo del otro publicador', ownerB.email],
  ['el correo de quien decide', admin.email],
  ['la wallet de un publicador', pubA.publicKey()],
  ['la wallet del otro publicador', pubB.publicKey()],
  ['el identificador de una llamada', 'call_e2e_arb_'],
  ['lo que escribió quien reclama', 'diez párrafos'],
  ['lo que escribió el publicador', 'propongo devolver'],
  ['la explicación de la decisión', 'mitad del texto'],
];
const leaked = forbidden.filter(([, v]) => record.text.includes(v)).map(([k]) => k);
check('   no trae correos, wallets, identificadores de llamada ni textos de nadie', leaked.length === 0 && !/\d{4}-\d{2}-\d{2}T\d{2}/.test(record.text), leaked.length ? `aparece: ${leaked.join(', ')}` : 'días sin hora');
check(
  '   cada fila enlaza el contrato de su escrow y dice que la ganancia sigue retenida',
  [claim1, claim3].every((n) => byNumber(n).escrow?.status === 'held' && byNumber(n).escrow?.contract === contractA) &&
    byNumber(claim2).escrow?.status === 'held' &&
    byNumber(claim2).escrow?.contract === contractB &&
    String(byNumber(claim1).escrow?.url) === `${EXPLORER}/contract/${contractA}`,
  `${byNumber(claim1).escrow?.url}`,
);

// ─── 5. Vence la retención: el escrow se reparte ────────────────────────────

say('');
say('LA RETENCIÓN VENCE');
say('Nota: se adelanta el vencimiento de las dos retenciones en la base de datos en vez de esperar 14 días y 1 día.');
await db.prepare('UPDATE earning_holds SET release_at = ?').run(now() - 1);
const before = await usdcOf(treasury.publicKey());
t = Date.now();
await retention.runRetentionJob();
[hA, hB] = await holds();
const gotA = await usdcOf(pubA.publicKey());
const gotB = await usdcOf(pubB.publicKey());
check(
  '5. con devoluciones decididas, cada retención se cierra repartiendo',
  hA.status === 'resolved' && hB.status === 'resolved',
  `${((Date.now() - t) / 1000).toFixed(0)} s; traductor ${hA.status}, resumidor ${hB.status}${hA.error ? ' error: ' + hA.error : ''}${hB.error ? ' error: ' + hB.error : ''}`,
);
checkEscrow('   el publicador del traductor cobra lo suyo menos lo devuelto', () => near(gotA, (5 - 1.5) * 0.947), () => `publicador A: +${gotA} USDC (de 5 retenidos, 1,5 devueltos)`);
checkEscrow('   el publicador del resumidor cobra lo suyo menos lo devuelto', () => near(gotB, (3 - 2) * 0.947), () => `publicador B: +${gotB} USDC (de 3 retenidos, 2 devueltos)`);
const back = (await usdcOf(treasury.publicKey())) - before;
checkEscrow('   la tesorería recupera lo que adelantó en las devoluciones y recibe su comisión', () => near(back, 3.5 * 0.997 + 3.5 * 0.05 + 1 * 0.05), () => `tesorería: +${back.toFixed(4)} USDC`);
record = await publicRecord();
check(
  '   el registro público dice que cada escrow se repartió, y el día',
  [claim1, claim2, claim3].every((n) => byNumber(n).escrow?.status === 'split' && byNumber(n).escrow?.day === today),
  `reclamo 1: ${byNumber(claim1).escrow?.status} ${byNumber(claim1).escrow?.day}`,
);
await retention.runRetentionJob();
const again = [await usdcOf(pubA.publicKey()), await usdcOf(pubB.publicKey())];
checkEscrow('   repetir el trabajo no vuelve a pagar', () => near(again[0], gotA) && near(again[1], gotB), () => `A ${again[0]}, B ${again[1]}`);
const stuck = (await db.prepare(`SELECT COUNT(*)::int AS n FROM treasury_payments WHERE kind = 'claim-decision' AND status <> 'done'`).get()) as { n: number };
check('   ninguna transacción de decisión quedó a medias', Number(stuck.n) === 0, `${stuck.n} pendientes`);

say('');
say(`${pass}/${pass + fail} comprobaciones pasaron${skipped ? `; ${skipped} sin comprobar por ser un ensayo sin Trustless Work` : ''}`);
if (!REAL_ESCROW) say('ENSAYO: esta corrida no vale como evidencia del escrow. Para la evidencia, corre con TRUSTLESS_WORK_API_KEY.');
await new Promise<void>((r) => server.close(() => r()));
await pool.end();
await finish(fail ? 1 : 0);
