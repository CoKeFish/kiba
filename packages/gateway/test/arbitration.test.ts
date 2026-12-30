// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { backfillWalletLinks, db, initDb, pool } from '../src/db';
import { recordEarning } from '../src/settlement';
import { linkWallet, setSpendChain, type SpendChain } from '../src/spend';
import { runTreasuryPayments, treasuryAddress } from '../src/treasury-pay';
import { chainQueuePending } from '../src/treasury-queue';
import {
  ClaimError,
  RETENTION_PERIOD_DAYS,
  closePeriods,
  createClaim,
  fundHolds,
  releaseDue,
  resolveClaim,
  setHoldBackend,
  type HoldBackend,
} from '../src/retention';
import {
  CLAIM_CATEGORIES,
  KIBA_DECISION_HOURS,
  MAX_OPEN_CLAIMS,
  PUBLISHER_ACCEPTED_NOTE,
  PUBLISHER_RESPONSE_HOURS,
  RULES_VERSION,
  SUMMARY_MIN_OTHER_CLAIMS,
  claimInfo,
  decideClaim,
  decisionAnchorsIdle,
  fileClaim,
  listClaimsForAdmin,
  listClaimsForPublisher,
  listClaimsOfUser,
  mendDecisionAnchors,
  publicDecisions,
  recordHashOf,
  respondToClaim,
  runArbitrationJob,
  runClaimDeadlines,
} from '../src/arbitration';

const USDC = (n: number) => Math.round(n * 1e7);
const DAY = 86_400;
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
const PUB_H = PUBLISHER_RESPONSE_HOURS * HOUR;
const KIBA_H = KIBA_DECISION_HOURS * HOUR;

// Correos de las cuentas de prueba.
const BUYER = 'comprador@ejemplo.com';
const PUBLISHER = 'publicador@ejemplo.com';
const DECIDER = 'quien-decide@ejemplo.com';

// ─── Escrow y red de mentira ────────────────────────────────────────────────

/** Escrow en memoria con las reglas de Trustless Work que importan aquí (igual que en retention.test.ts). */
class FakeEscrows implements HoldBackend {
  escrows = new Map<string, { receiver: string; balance: number; state: 'held' | 'released' | 'resolved' }>();
  byEngagement = new Map<string, string>();
  paidToReceiver = new Map<string, number>();
  backToTreasury = 0;
  async ready() {}
  async open(a: { engagementId: string; service: string; receiver: string; amount: number }) {
    let escrowId = this.byEngagement.get(a.engagementId);
    if (!escrowId) {
      escrowId = `CESCROW${this.escrows.size + 1}${a.service.toUpperCase()}#0`;
      this.byEngagement.set(a.engagementId, escrowId);
      this.escrows.set(escrowId, { receiver: a.receiver, balance: a.amount, state: 'held' });
    }
    return { escrowId };
  }
  async release(escrowId: string) {
    const e = this.escrows.get(escrowId)!;
    if (e.state !== 'held') return;
    this.paidToReceiver.set(e.receiver, (this.paidToReceiver.get(e.receiver) ?? 0) + e.balance);
    e.balance = 0;
    e.state = 'released';
  }
  async resolve(escrowId: string, a: { receiver: string; toReceiver: number; toTreasury: number }) {
    const e = this.escrows.get(escrowId)!;
    if (e.state !== 'held') return;
    assert.equal(a.toReceiver + a.toTreasury, e.balance, 'el reparto debe sumar el saldo del escrow');
    this.paidToReceiver.set(e.receiver, (this.paidToReceiver.get(e.receiver) ?? 0) + a.toReceiver);
    this.backToTreasury += a.toTreasury;
    e.balance = 0;
    e.state = 'resolved';
  }
}
let escrows: FakeEscrows;

const USDC_ASSET = new Asset('USDC', Keypair.random().publicKey());
/**
 * Red simulada. `mode` dice qué pasa al enviar:
 *   ok            entra y responde.
 *   lost-landed   entra, pero la respuesta se pierde (o el gateway se cae antes de guardarla).
 *   down          ni siquiera se puede armar la transacción.
 */
let mode: 'ok' | 'lost-landed' | 'down' = 'ok';
/** Transacciones que entraron a la red, por el hash de la de dentro. */
const landed = new Map<string, { from: string; to: string; amount: string; memo: string | null }>();
let sends = 0;
let seq = 0;
const fake = {
  passphrase: () => Networks.TESTNET,
  buildPayment: async (from: string, to: string, amount: bigint, memoHashHex?: string) => {
    if (mode === 'down') throw new Error('la red no responde');
    const units = amount.toString().padStart(8, '0');
    const b = new TransactionBuilder(new Account(from, String(++seq)), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(
      Operation.payment({ destination: to, asset: USDC_ASSET, amount: `${units.slice(0, -7)}.${units.slice(-7)}` }),
    );
    if (memoHashHex) b.addMemo(Memo.hash(memoHashHex));
    return b.setTimeout(600).build().toXDR();
  },
  submitSponsored: async (signedXdr: string) => {
    sends++;
    const tx = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET) as Transaction;
    const op = tx.operations[0] as { destination: string; amount: string };
    const inner = tx.hash().toString('hex');
    const memo = tx.memo.type === 'hash' ? Buffer.from(tx.memo.value as Buffer).toString('hex') : null;
    landed.set(inner, { from: tx.source, to: op.destination, amount: op.amount, memo });
    if (mode !== 'ok') throw new Error('se cortó la conexión');
    return `fuera-${inner.slice(0, 24)}`;
  },
  txStatus: async (hash: string) =>
    landed.has(hash) ? { status: 'success' as const, hash: `fuera-${hash.slice(0, 24)}` } : { status: 'not_found' as const },
} as unknown as SpendChain;

const DROP_FAILING_REFUND = 'DROP TRIGGER IF EXISTS prueba_falla_devolucion ON transactions; DROP FUNCTION IF EXISTS prueba_falla_devolucion()';
/** La base de datos rechaza la anotación de una devolución, como si fallara a mitad de camino. */
const makeRefundsFail = () =>
  db.exec(`
    CREATE FUNCTION prueba_falla_devolucion() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fallo simulado al devolver'; END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER prueba_falla_devolucion BEFORE INSERT ON transactions FOR EACH ROW WHEN (NEW.type = 'refund') EXECUTE FUNCTION prueba_falla_devolucion();
  `);

before(async () => {
  await initDb();
});
after(async () => {
  setHoldBackend(null);
  setSpendChain(null);
  await db.exec(DROP_FAILING_REFUND);
  await pool.end();
});
beforeEach(async () => {
  await decisionAnchorsIdle();
  await db.exec(DROP_FAILING_REFUND);
  await db.exec(TRUNCATE_SQL);
  registry.clear();
  escrows = new FakeEscrows();
  setHoldBackend(escrows);
  setSpendChain(fake);
  // Aquí sí: cada decisión deja su transacción (en la red de mentira).
  process.env.CLAIM_ANCHOR = '1';
  mode = 'ok';
  sends = 0;
  landed.clear();
});

// ─── Datos ──────────────────────────────────────────────────────────────────

async function createUser(email: string, credits = 0): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', ?, ?) RETURNING id`)
    .run(email, credits, now());
  return Number(r.lastInsertRowid);
}
/** La wallet que cada cuenta vincula en estas pruebas, si no se le pone otra. */
const walletOf = (userId: number) => `GWALLET${userId}`;
/** El registro de servicios de estas pruebas: la wallet dueña de cada nombre, ahora. */
const registry = new Map<string, string>();
/**
 * Un servicio publicado desde el panel por `ownerId`: la cuenta tiene su wallet vinculada, el
 * registro la anota como dueña del nombre y el servicio queda en la lista de la cuenta.
 */
async function publish(ownerId: number, service: string, daysAgo = 400): Promise<void> {
  await db.prepare('UPDATE users SET spend_address = COALESCE(spend_address, ?) WHERE id = ?').run(walletOf(ownerId), ownerId);
  const u = (await db.prepare('SELECT spend_address FROM users WHERE id = ?').get(ownerId)) as { spend_address: string };
  registry.set(service, u.spend_address);
  await db
    .prepare(
      `INSERT INTO user_agents (user_id, service, created_at) VALUES (?, ?, ?)
       ON CONFLICT (service) DO UPDATE SET user_id = EXCLUDED.user_id, created_at = EXCLUDED.created_at`,
    )
    .run(ownerId, service, now() - daysAgo * DAY);
}
/** Un servicio registrado por fuera del panel con una wallet: el registro cambia y ninguna lista se entera. */
const registerOutside = (service: string, wallet: string) => registry.set(service, wallet);
/** Quién quedó anotado en un cobro: la wallet dueña del servicio y la cuenta que la tenía vinculada. */
const stampOf = async (earningId: number) => {
  const e = (await db.prepare('SELECT owner_address, publisher_id FROM agent_earnings WHERE id = ?').get(earningId)) as Record<string, any>;
  return [e.owner_address, e.publisher_id == null ? null : Number(e.publisher_id)];
};

let callSeq = 0;
/** Una llamada pagada con créditos: su fila en el historial, lo que Kiba guardó de ella y la ganancia del publicador. */
async function paidCall(
  userId: number,
  service: string,
  usdc: number,
  // `owner`: la wallet dueña que anota el cobro. Sin decirlo, la del registro; `null` es una ganancia de antes, sin anotar.
  opts: { daysAgo?: number; payTo?: string; units?: number; owner?: string | null } = {},
) {
  const at = now() - (opts.daysAgo ?? 0) * DAY;
  const lamports = opts.units ?? USDC(usdc);
  const callId = `call_prueba_${++callSeq}`;
  await db
    .prepare(
      `INSERT INTO call_results (id, user_id, service, payload, status, result, cost_lamports, created_at, completed_at)
       VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
    )
    .run(callId, userId, service, JSON.stringify({ text: 'hola mundo', to: 'en' }), JSON.stringify({ output: '' }), lamports, at, at);
  const tx = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, ?, '{}', ?) RETURNING id`)
    .run(userId, -lamports, service, at);
  const transactionId = Number(tx.lastInsertRowid);
  const earningId = await recordEarning({
    service,
    payTo: opts.payTo ?? 'GPUB',
    ownerAddress: opts.owner === undefined ? registry.get(service) : (opts.owner ?? undefined),
    lamports,
    paidBy: { userId, transactionId, paidWith: 'credit' },
    callId,
  });
  await db.prepare('UPDATE agent_earnings SET created_at = ? WHERE id = ?').run(at, earningId);
  return { transactionId, earningId, callId };
}
/** Una llamada pagada con el depósito de la wallet. */
async function depositCall(userId: number, service: string, usdc: number) {
  const ch = await db
    .prepare(
      `INSERT INTO pay_channels (user_id, address, kind, salt, wait_ledgers, deposited, spent, status, created_at)
       VALUES (?, 'GWALLET', 'privy', 'sal', 100, ?, ?, 'open', ?) RETURNING id`,
    )
    .run(userId, USDC(10), USDC(usdc), now());
  const channelId = Number(ch.lastInsertRowid);
  const tx = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, ?, ?, ?) RETURNING id`)
    .run(userId, -USDC(usdc), service, JSON.stringify({ mode: 'deposit' }), now());
  const transactionId = Number(tx.lastInsertRowid);
  await recordEarning({
    service,
    payTo: 'GPUB',
    ownerAddress: registry.get(service),
    lamports: USDC(usdc),
    paidBy: { userId, transactionId, paidWith: 'deposit', channelId },
  });
  return { transactionId, channelId };
}

const lastPeriod = RETENTION_PERIOD_DAYS + 1; // días atrás: seguro dentro de un período ya cerrado
const TEXT = 'El servicio devolvió un texto vacío.';
const WHY = 'Revisado: la respuesta guardada llegó vacía.';
const PUB_SAYS = 'La traducción se entregó completa.';
const HALF = 'Se entregó la mitad del texto.';
const count = async (sql: string) => Number(((await db.prepare(sql).get()) as { n: number }).n);
const claimRow = async (id: number) => (await db.prepare('SELECT * FROM claims WHERE id = ?').get(id)) as Record<string, any>;
/** Por qué a un reclamo no se le preguntó a ningún publicador, como quedó anotado en su historia. */
const whyNoPublisher = async (id: number) => {
  const row = (await db.prepare(`SELECT data FROM claim_events WHERE claim_id = ? AND kind = 'publisher_none'`).get(id)) as { data: unknown };
  return (typeof row.data === 'string' ? JSON.parse(row.data) : row.data).why as string;
};
/** Un texto escrito con los caracteres «tag» de Unicode: una persona no lo ve, un programa sí. */
const tagged = (s: string) => [...s].map((ch) => String.fromCodePoint(0xe0000 + ch.codePointAt(0)!)).join('');
const eventsOf = async (id: number) =>
  ((await db.prepare('SELECT kind FROM claim_events WHERE claim_id = ? ORDER BY id').all(id)) as Array<{ kind: string }>).map((e) => e.kind);
const credits = async (userId: number) =>
  Number(((await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(userId)) as { balance_lamports: number }).balance_lamports);
const refundsOf = async (userId: number) =>
  (await db.prepare(`SELECT amount_lamports, metadata FROM transactions WHERE user_id = ? AND type = 'refund' ORDER BY id`).all(userId)) as Array<{
    amount_lamports: number;
    metadata: string;
  }>;
const holdsOf = async (service: string) =>
  (await db.prepare('SELECT * FROM earning_holds WHERE service = ? ORDER BY id').all(service)) as Array<Record<string, any>>;
const age = (holdId: number, days: number) => db.prepare('UPDATE earning_holds SET release_at = release_at - ? WHERE id = ?').run(days * DAY, holdId);

/** El error de arbitraje que se espera: su estado HTTP y su código. */
const fails = (status: number, code: string) => (err: unknown) => {
  assert.ok(err instanceof ClaimError, `se esperaba un ClaimError y llegó: ${(err as Error)?.message}`);
  assert.deepEqual([err.status, err.code], [status, code], err.message);
  return true;
};

/** El caso base: un comprador, un publicador con su servicio, una cuenta que decide y una llamada de 3 USDC. */
async function scene(usdc = 3) {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', usdc);
  return { buyer, publisher, admin, ...call };
}
/** El caso base con el reclamo ya presentado en `at`. */
async function filed(usdc = 3, at = now()) {
  const s = await scene(usdc);
  const claim = await fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: TEXT }, at);
  return { ...s, claim, at };
}

// ─── Grupo 7 · Presentar un reclamo ─────────────────────────────────────────

test('181 · la persona reclama con un motivo y un texto: queda esperando al publicador, con 48 horas', async () => {
  const s = await scene();
  const at = now();
  const c = await fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: `  ${TEXT}  ` }, at);
  assert.equal(c.status, 'open');
  assert.deepEqual([c.category, c.rulesVersion, c.reason, c.amountBaseUnits], ['not_delivered', RULES_VERSION, TEXT, USDC(3)]);
  assert.equal(c.publisherDueAt, at + PUB_H, 'el plazo del publicador son 48 horas desde que se presenta');
  assert.deepEqual([c.publisherResponse, c.kibaDueAt, c.decidedBy], [null, null, null]);
  const row = await claimRow(c.id);
  assert.equal(Number(row.publisher_id), s.publisher, 'queda anotado quién publicaba el servicio ese día');
  assert.deepEqual(await eventsOf(c.id), ['filed']);
  const [mine] = await listClaimsOfUser(s.buyer, 50, at);
  assert.deepEqual([mine.id, mine.stage, mine.decisionTx.status], [c.id, 'publisher', 'none']);
});

test('182 · los cuatro motivos de las reglas se guardan tal cual', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  await publish(publisher, 'traductor');
  assert.deepEqual([...CLAIM_CATEGORIES], ['not_delivered', 'not_as_described', 'incomplete_or_damaged', 'instructs_assistant']);
  for (const category of CLAIM_CATEGORIES) {
    const call = await paidCall(buyer, 'traductor', 1);
    const c = await fileClaim(buyer, { transactionId: call.transactionId, category, reason: TEXT });
    assert.equal((await claimRow(c.id)).category, category);
  }
});

test('183 · sin motivo, o con uno que no existe: no se crea', async () => {
  const s = await scene();
  for (const category of [undefined, null, '', 'otro', 'NOT_DELIVERED', 0, ['not_delivered'], { a: 1 }]) {
    await assert.rejects(fileClaim(s.buyer, { transactionId: s.transactionId, category, reason: TEXT }), fails(400, 'invalid_category'));
  }
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims'), 0);
});

test('184 · el texto va de 10 a 2.000 caracteres: 9 y 2.001 se rechazan, 10 y 2.000 entran', async () => {
  const buyer = await createUser(BUYER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const file = async (reason: unknown) =>
    fileClaim(buyer, { transactionId: (await paidCall(buyer, 'traductor', 1)).transactionId, category: 'not_delivered', reason });
  for (const bad of ['123456789', 'a'.repeat(2001), '', '          ', '   corto   ', undefined, null, 12345678901, ['un texto largo de verdad']]) {
    await assert.rejects(file(bad), fails(400, 'invalid_text'), `debía rechazar: ${String(bad).slice(0, 20)}`);
  }
  assert.equal((await file('1234567890')).reason, '1234567890');
  assert.equal((await file('a'.repeat(2000))).reason.length, 2000);
  // Se cuentan caracteres, no unidades de código: una letra y 1.999 emojis son 2.000 caracteres.
  assert.equal([...(await file(`a${'🙂'.repeat(1999)}`)).reason].length, 2000);
  await assert.rejects(file(`a${'🙂'.repeat(2000)}`), fails(400, 'invalid_text'));
  // Nueve emojis no son diez caracteres, aunque ocupen dieciocho unidades.
  await assert.rejects(file('🙂'.repeat(9)), fails(400, 'invalid_text'));
  // Un carácter nulo (la base de datos no lo admite) y otros de control se quitan; el salto de línea se queda.
  assert.equal((await file('No llegó\u0000 nada.\nSolo un error.\u0007')).reason, 'No llegó nada.\nSolo un error.');
  // Lo que no se ve tampoco se guarda: marcas que invierten el sentido de lectura, espacios sin anchura y controles.
  assert.equal((await file('No lleg\u202eó nada\u200b\u200b, solo un error\u0085.\ufeff')).reason, 'No llegó nada, solo un error.');
  // Y un texto sin nada que leer no es un reclamo, por largo que sea.
  for (const empty of ['\u200b'.repeat(40), `\u202e${'\u200f'.repeat(30)}`, 'corto\u200b\u200b\u200b\u200b\u200b\u200b', '🙂'.repeat(30), '.'.repeat(30)]) {
    await assert.rejects(file(empty), fails(400, 'invalid_text'), `debía rechazar un texto sin nada que leer (${empty.length} unidades)`);
  }
});

test('186 · segundo reclamo por la misma llamada: rechazado, y el primero queda como estaba', async () => {
  const s = await filed();
  await assert.rejects(
    fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_as_described', reason: 'Otra vez la misma llamada.' }),
    fails(409, 'already_claimed'),
  );
  // Tampoco después de decidido: una llamada se reclama una sola vez.
  await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60);
  await assert.rejects(
    fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: 'Insisto en la misma llamada.' }),
    fails(409, 'already_claimed'),
  );
  const rows = (await db.prepare('SELECT category FROM claims').all()) as Array<{ category: string }>;
  assert.deepEqual(rows.map((r) => r.category), ['not_delivered']);
});

test('186 · cuatro reclamos a la vez por la misma llamada: entra uno solo', async () => {
  const s = await scene();
  const tries = await Promise.allSettled(
    [1, 2, 3, 4].map(() => fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: TEXT })),
  );
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims'), 1);
});

test('187 · reclamo después del plazo: la ganancia ya se liberó y se rechaza', async () => {
  const buyer = await createUser(BUYER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const [h] = await holdsOf('traductor');
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 1);
  await assert.rejects(fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }), fails(409, 'too_late'));
  assert.deepEqual((await claimInfo(buyer, [call.transactionId]))[call.transactionId], { claimable: false, until: null, claim: null });
});

test('188 · un pago a una API externa no se puede reclamar, y dice por qué', async () => {
  const buyer = await createUser(BUYER);
  for (const m of ['x402', 'mpp']) {
    const tx = await db
      .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, ?, ?, ?) RETURNING id`)
      .run(buyer, -USDC(0.5), 'api.externa.com', JSON.stringify({ mode: m, url: 'https://api.externa.com/v1' }), now());
    await assert.rejects(
      fileClaim(buyer, { transactionId: Number(tx.lastInsertRowid), category: 'not_delivered', reason: TEXT }),
      (err: unknown) => fails(422, 'external_api')(err) && /API externa/.test((err as Error).message) && /no retiene/.test((err as Error).message),
    );
  }
});

test('189 · una compra con licencia no se puede reclamar, ni antes ni después de liquidarse', async () => {
  const buyer = await createUser(BUYER);
  await publish(await createUser(PUBLISHER), 'fotos');
  const call = await paidCall(buyer, 'fotos', 2);
  await db
    .prepare(
      `INSERT INTO licenses (id, call_id, user_id, service, asset_sha256, terms, doc, doc_sha256, created_at)
       VALUES ('lic_prueba', ?, ?, 'fotos', 'aa', 'uso comercial', '{}', 'bb', ?)`,
    )
    .run(call.callId, buyer, now());
  const file = () => fileClaim(buyer, { transactionId: call.transactionId, category: 'not_as_described', reason: TEXT });
  // Antes de liquidarse: la ganancia sigue sin liberar, y aun así no se puede.
  await assert.rejects(file(), (err: unknown) => fails(422, 'license_purchase')(err) && /licencia/.test((err as Error).message));
  assert.deepEqual((await claimInfo(buyer, [call.transactionId]))[call.transactionId], {
    claimable: false,
    until: null,
    claim: null,
    why: 'license_purchase',
  });
  // Después de liquidarse: el mismo rechazo, con el mismo porqué (no «el plazo ya pasó»).
  await db.prepare('UPDATE agent_earnings SET settled_at = ? WHERE id = ?').run(now(), call.earningId);
  await assert.rejects(file(), fails(422, 'license_purchase'));
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims'), 0);
});

test('190 · llamada gratis, llamada ya devuelta y llamada de otra cuenta: rechazadas, cada una con su porqué', async () => {
  const buyer = await createUser(BUYER);
  const other = await createUser('otra@ejemplo.com');
  await publish(await createUser(PUBLISHER), 'traductor');
  // Gratis: sin ganancia y con monto cero.
  const free = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', 0, 'eco', '{}', ?) RETURNING id`)
    .run(buyer, now());
  await assert.rejects(fileClaim(buyer, { transactionId: Number(free.lastInsertRowid), category: 'not_delivered', reason: TEXT }), fails(422, 'free_call'));
  // Ya devuelta: la llamada falló y Kiba la devolvió sola (no dejó ganancia).
  const failed = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, 'traductor', '{}', ?) RETURNING id`)
    .run(buyer, -USDC(1), now());
  await assert.rejects(fileClaim(buyer, { transactionId: Number(failed.lastInsertRowid), category: 'not_delivered', reason: TEXT }), fails(422, 'nothing_held'));
  // Ya devuelta del todo por una decisión anterior.
  const paid = await paidCall(buyer, 'traductor', 2);
  await db.prepare('UPDATE agent_earnings SET refunded = amount_lamports WHERE id = ?').run(paid.earningId);
  await assert.rejects(fileClaim(buyer, { transactionId: paid.transactionId, category: 'not_delivered', reason: TEXT }), fails(409, 'already_refunded'));
  // De otra cuenta: para quien pregunta, esa llamada no existe.
  const theirs = await paidCall(other, 'traductor', 2);
  await assert.rejects(fileClaim(buyer, { transactionId: theirs.transactionId, category: 'not_delivered', reason: TEXT }), fails(404, 'not_found'));
  // Algo que no es una llamada (una recarga), un número que no existe y lo que no es un número.
  const topup = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, created_at) VALUES (?, 'topup', ?, ?) RETURNING id`)
    .run(buyer, USDC(5), now());
  await assert.rejects(fileClaim(buyer, { transactionId: Number(topup.lastInsertRowid), category: 'not_delivered', reason: TEXT }), fails(422, 'not_a_call'));
  await assert.rejects(fileClaim(buyer, { transactionId: 999_999, category: 'not_delivered', reason: TEXT }), fails(404, 'not_found'));
  for (const bad of [undefined, null, '', 'abc', -1, 0, 1.5, '1; DROP TABLE claims', {}, [1]]) {
    await assert.rejects(fileClaim(buyer, { transactionId: bad, category: 'not_delivered', reason: TEXT }), fails(400, 'invalid_transaction'));
  }
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims'), 0);
});

test('191 · servicio sin cuenta de publicador: no se le pregunta a nadie y el reclamo pasa directo a Kiba', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  const call = await paidCall(buyer, 'demo-de-kiba', 2);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'incomplete_or_damaged', reason: TEXT }, at);
  // A quien lo lee no se le dice «no respondió»: no había a quién preguntarle.
  assert.deepEqual([c.publisherResponse, c.publisherDueAt, c.kibaDueAt], ['not_asked', null, at + KIBA_H]);
  assert.deepEqual(await eventsOf(c.id), ['filed', 'publisher_none']);
  assert.equal(await whyNoPublisher(c.id), 'no_publisher_account');
  const [q] = await listClaimsForAdmin(admin, 100, at);
  assert.equal(q.publisherResponse, 'not_asked');
  assert.deepEqual([q.stage, q.canDecide, q.publisherEmail], ['kiba', true, null]);
  // Y se puede decidir sin esperar a nadie.
  assert.equal((await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, at + 60)).status, 'refunded');
});

test('192 · un reclamo abierto desde antes del despliegue sigue abierto, sin categoría, y se puede decidir', async () => {
  const s = await scene();
  // Como los creaba el gateway antes del arbitraje: sin motivo, sin publicador y sin plazos.
  const old = await createClaim(s.buyer, s.transactionId, TEXT);
  assert.deepEqual([old.status, old.category, old.rulesVersion, old.publisherDueAt, old.publisherResponse, old.kibaDueAt], ['open', null, null, null, null, null]);
  const [q] = await listClaimsForAdmin(s.admin);
  assert.deepEqual([q.id, q.stage, q.canDecide, q.kibaOverdue, q.category], [old.id, 'kiba', true, false, null]);
  const [mine] = await listClaimsOfUser(s.buyer);
  assert.deepEqual([mine.id, mine.stage], [old.id, 'kiba']);
  // El trabajo de plazos no lo toca.
  assert.equal(await runClaimDeadlines(now() + 400 * DAY), 0);
  assert.equal((await claimRow(old.id)).publisher_response, null);
  // El publicador de hoy no lo tiene en su bandeja ni puede responderlo: no hubo etapa del publicador.
  assert.deepEqual(await listClaimsForPublisher(s.publisher), []);
  await assert.rejects(respondToClaim(s.publisher, old.id, { response: 'accept' }), fails(404, 'not_found'));
  // Se decide, y sigue valiendo que quien decide no sea parte: ni quien reclama ni quien publica hoy.
  await assert.rejects(decideClaim(s.publisher, old.id, { decision: 'reject', note: WHY }), fails(403, 'party_cannot_decide'));
  const done = await decideClaim(s.admin, old.id, { decision: 'refund', note: WHY });
  assert.deepEqual([done.status, done.refundedBaseUnits], ['refunded', USDC(3)]);
  assert.equal(await credits(s.buyer), USDC(3));
});

test('193 · un reclamo abierto frena la liberación de su retención, en cualquiera de sus etapas', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const [h] = await holdsOf('traductor');
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 0, 'esperando al publicador');
  await respondToClaim(publisher, c.id, { response: 'reject', note: PUB_SAYS }, at + HOUR);
  assert.equal(await releaseDue(), 0, 'esperando a Kiba');
  await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + 2 * HOUR);
  assert.equal(await releaseDue(), 1, 'decidido: ya se libera');
  assert.equal(escrows.paidToReceiver.get('GPUB'), USDC(3));
});

// ─── Grupo 8 · Respuesta del publicador y plazos ────────────────────────────

test('194 · la bandeja del publicador trae el motivo, el texto y la llamada, y nada de quien reclama', async () => {
  const s = await filed();
  const inbox = await listClaimsForPublisher(s.publisher, 100, s.at);
  assert.equal(inbox.length, 1);
  const [c] = inbox;
  assert.deepEqual([c.id, c.service, c.category, c.reason, c.amountBaseUnits], [s.claim.id, 'traductor', 'not_delivered', TEXT, USDC(3)]);
  assert.deepEqual([c.stage, c.canRespond, c.publisherDueAt], ['publisher', true, s.at + PUB_H]);
  assert.ok(c.call, 'trae lo que Kiba guardó de la llamada');
  assert.deepEqual([c.call!.request, c.call!.response, c.call!.status], ['{"text":"hola mundo","to":"en"}', '{"output":""}', 'done']);
  // Nada que diga quién reclama: ni el correo, ni el id de la cuenta, ni el número de la llamada.
  const text = JSON.stringify(inbox);
  assert.ok(!text.includes(BUYER), 'no sale el correo');
  assert.ok(!text.includes(s.callId), 'no sale el identificador de la llamada');
  const keys = Object.keys(c);
  for (const k of ['userId', 'user_id', 'userEmail', 'email', 'transactionId', 'tx_id', 'earning_id', 'resolved_by']) {
    assert.ok(!keys.includes(k), `la bandeja no debe traer «${k}»`);
  }
  // Otra cuenta, aunque también publique, no ve este reclamo.
  const otherPub = await createUser('otro-publicador@ejemplo.com');
  await publish(otherPub, 'resumidor');
  assert.deepEqual(await listClaimsForPublisher(otherPub), []);
  assert.deepEqual(await listClaimsForPublisher(s.buyer), []);
});

test('195 · el publicador acepta la devolución total: queda decidida así, en el momento', async () => {
  const s = await filed();
  const r = await respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR);
  assert.deepEqual([r.status, r.stage, r.publisherResponse, r.refundedBaseUnits, r.decidedBy], ['refunded', 'decided', 'accepted', USDC(3), 'publisher']);
  assert.equal(r.note, PUBLISHER_ACCEPTED_NOTE);
  assert.equal(await credits(s.buyer), USDC(3), 'la devolución vuelve en el momento');
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.resolved_by, Number(row.resolved_at), Number(row.publisher_responded_at)], [null, s.at + HOUR, s.at + HOUR]);
  await decisionAnchorsIdle();
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_accepted', 'decided_refund', 'anchored']);
  // Ya no hay nada que decidir.
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + 2 * HOUR), fails(409, 'not_open'));
  await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: 'Me arrepentí, sí se entregó.' }, s.at + 2 * HOUR), fails(409, 'not_open'));
  assert.equal(await credits(s.buyer), USDC(3));
  assert.equal((await refundsOf(s.buyer)).length, 1);
});

test('196 · el publicador propone una parte, con monto y explicación: queda respondido y corre el plazo de Kiba', async () => {
  const s = await filed();
  const r = await respondToClaim(s.publisher, s.claim.id, { response: 'partial', amount: USDC(1), note: HALF }, s.at + 5 * HOUR);
  assert.deepEqual([r.status, r.stage, r.publisherResponse, r.publisherAmountBaseUnits, r.publisherNote], ['open', 'kiba', 'partial', USDC(1), HALF]);
  assert.equal(r.kibaDueAt, s.at + 5 * HOUR + KIBA_H, '72 horas desde la respuesta');
  assert.equal(r.canRespond, false);
  assert.equal(await credits(s.buyer), 0, 'una propuesta no mueve dinero');
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_partial']);
  const [q] = await listClaimsForAdmin(s.admin, 100, s.at + 6 * HOUR);
  assert.deepEqual([q.stage, q.canDecide, q.publisherResponse, q.publisherAmountBaseUnits], ['kiba', true, 'partial', USDC(1)]);
  // Kiba decide lo que corresponda: no queda atada a la propuesta.
  const done = await decideClaim(s.admin, s.claim.id, { decision: 'refund', amount: USDC(2), note: WHY }, s.at + 6 * HOUR);
  assert.deepEqual([done.status, done.refundedBaseUnits, done.decidedBy], ['refunded', USDC(2), 'kiba']);
});

test('197 · el publicador no acepta, y explica: queda respondido y corre el plazo de Kiba', async () => {
  const s = await filed();
  const r = await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  assert.deepEqual([r.status, r.stage, r.publisherResponse, r.publisherAmountBaseUnits, r.kibaDueAt], ['open', 'kiba', 'rejected', null, s.at + HOUR + KIBA_H]);
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_rejected']);
  const [mine] = await listClaimsOfUser(s.buyer, 50, s.at + 2 * HOUR);
  assert.deepEqual([mine.stage, mine.publisherResponse, mine.publisherNote], ['kiba', 'rejected', PUB_SAYS]);
});

test('198 · parcial sin monto, con monto 0, o mayor o igual al total; rechazo o parcial sin explicación: no se guardan', async () => {
  const s = await filed();
  const respond = (input: Record<string, unknown>) => respondToClaim(s.publisher, s.claim.id, input as never, s.at + HOUR);
  for (const amount of [undefined, 0, -1, USDC(3), USDC(4), 1.5, NaN]) {
    await assert.rejects(respond({ response: 'partial', amount, note: HALF }), fails(400, 'invalid_amount'), `monto ${amount}`);
  }
  for (const bad of [undefined, '', '   ', 'corto', 'a'.repeat(2001)]) {
    await assert.rejects(respond({ response: 'reject', note: bad }), fails(400, 'invalid_text'));
    await assert.rejects(respond({ response: 'partial', amount: USDC(1), note: bad }), fails(400, 'invalid_text'));
  }
  for (const response of [undefined, '', 'acepto', 'ACCEPT', 'refund', 1]) {
    await assert.rejects(respond({ response, note: HALF }), fails(400, 'invalid_response'));
  }
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.publisher_response, row.kiba_due_at], ['open', null, null], 'ningún intento fallido cuenta como respuesta');
  // La máxima parte que vale: una unidad menos que el total.
  assert.equal((await respond({ response: 'partial', amount: USDC(3) - 1, note: HALF })).publisherAmountBaseUnits, USDC(3) - 1);
});

test('199 · responde una cuenta que no es la del publicador de ese servicio: para ella ese reclamo no existe', async () => {
  const s = await filed();
  const otherPub = await createUser('otro-publicador@ejemplo.com');
  await publish(otherPub, 'resumidor');
  for (const who of [otherPub, s.buyer, s.admin]) {
    await assert.rejects(respondToClaim(who, s.claim.id, { response: 'accept' }, s.at + HOUR), fails(404, 'not_found'));
  }
  // El mismo 404 que un reclamo que de verdad no existe: no se puede tantear cuáles hay.
  await assert.rejects(respondToClaim(otherPub, 999_999, { response: 'accept' }, s.at + HOUR), fails(404, 'not_found'));
  for (const bad of [0, -1, 1.5, NaN]) await assert.rejects(respondToClaim(s.publisher, bad, { response: 'accept' }), fails(404, 'not_found'));
  assert.equal((await claimRow(s.claim.id)).publisher_response, null);
  assert.equal(await credits(s.buyer), 0);
});

test('201 · responde dos veces: vale la primera', async () => {
  const s = await filed();
  await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  for (const second of [{ response: 'accept' }, { response: 'partial', amount: USDC(1), note: 'Pensándolo mejor, la mitad.' }, { response: 'reject', note: 'Lo mismo, otra vez.' }]) {
    await assert.rejects(respondToClaim(s.publisher, s.claim.id, second, s.at + 2 * HOUR), fails(409, 'already_responded'));
  }
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.publisher_response, row.publisher_note, Number(row.publisher_responded_at)], ['open', 'rejected', PUB_SAYS, s.at + HOUR]);
  assert.equal(await credits(s.buyer), 0, 'la aceptación tardía no devolvió nada');
});

test('201 · cuatro respuestas a la vez (doble clic, dos pestañas): entra una sola', async () => {
  const s = await filed();
  const tries = await Promise.allSettled([
    respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR),
    respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR),
    respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR),
    respondToClaim(s.publisher, s.claim.id, { response: 'partial', amount: USDC(1), note: HALF }, s.at + HOUR),
  ]);
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1, 'solo una respuesta entra');
  const row = await claimRow(s.claim.id);
  const refunded = await credits(s.buyer);
  // O ganó una aceptación (una sola devolución total) o ganó otra respuesta (ninguna devolución).
  if (row.publisher_response === 'accepted') assert.deepEqual([row.status, refunded, (await refundsOf(s.buyer)).length], ['refunded', USDC(3), 1]);
  else assert.deepEqual([row.status, refunded], ['open', 0]);
});

test('202 · pasan 48 horas sin respuesta: queda «no respondió», se anota y corre el plazo de Kiba', async () => {
  const s = await filed();
  assert.equal(await runClaimDeadlines(s.at + PUB_H - 1), 0, 'un segundo antes todavía no');
  assert.equal((await claimRow(s.claim.id)).publisher_response, null);
  assert.equal(await runClaimDeadlines(s.at + PUB_H), 1);
  assert.equal(await runClaimDeadlines(s.at + PUB_H + 60), 0, 'no se marca dos veces');
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.publisher_response, Number(row.kiba_due_at)], ['open', 'none', s.at + PUB_H + KIBA_H]);
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_none']);
  const [q] = await listClaimsForAdmin(s.admin, 100, s.at + PUB_H + 60);
  assert.deepEqual([q.stage, q.canDecide, q.publisherResponse, q.kibaOverdue], ['kiba', true, 'none', false]);
  const [inbox] = await listClaimsForPublisher(s.publisher, 100, s.at + PUB_H + 60);
  assert.deepEqual([inbox.stage, inbox.canRespond, inbox.publisherResponse], ['kiba', false, 'none']);
});

test('203 · el publicador responde a las 48 horas y un minuto: rechazado, y queda «no respondió»', async () => {
  const s = await filed();
  // El trabajo periódico todavía no había pasado: la respuesta tardía no entra y el reclamo queda marcado.
  await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + PUB_H + 60), fails(409, 'deadline_passed'));
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.publisher_response, Number(row.kiba_due_at)], ['open', 'none', s.at + PUB_H + KIBA_H]);
  assert.equal(await credits(s.buyer), 0);
  // Y ya marcado, cualquier otro intento recibe lo mismo.
  await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + PUB_H + 120), fails(409, 'deadline_passed'));
});

test('203 · el borde del plazo: un segundo antes entra, en el segundo exacto ya no', async () => {
  const a = await filed();
  await assert.rejects(respondToClaim(a.publisher, a.claim.id, { response: 'accept' }, a.at + PUB_H), fails(409, 'deadline_passed'));
  await db.exec(TRUNCATE_SQL);
  const b = await filed();
  assert.equal((await respondToClaim(b.publisher, b.claim.id, { response: 'accept' }, b.at + PUB_H - 1)).status, 'refunded');
});

test('204 · el gateway estaba caído cuando venció el plazo: al volver lo marca, y el plazo de Kiba cuenta desde el vencimiento', async () => {
  const s = await filed();
  const back = s.at + PUB_H + 10 * HOUR; // volvió diez horas después del vencimiento
  assert.equal(await runClaimDeadlines(back), 1);
  const row = await claimRow(s.claim.id);
  assert.equal(Number(row.kiba_due_at), s.at + PUB_H + KIBA_H, 'cuenta desde el vencimiento, no desde que volvió');
  assert.equal(Number(row.publisher_responded_at), s.at + PUB_H);
  const [q] = await listClaimsForAdmin(s.admin, 100, back);
  assert.deepEqual([q.kibaDueAt, q.kibaOverdue], [s.at + PUB_H + KIBA_H, false]);
});

test('205 · Kiba se pasa de sus 72 horas: el reclamo sigue abierto, la retención sigue frenada y la cola lo marca vencido', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const [h] = await holdsOf('traductor');
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await respondToClaim(publisher, c.id, { response: 'reject', note: PUB_SAYS }, at + HOUR);
  const late = at + HOUR + KIBA_H + 5 * DAY;
  assert.equal(await runClaimDeadlines(late), 0, 'el trabajo de plazos no decide nada por Kiba');
  const [q] = await listClaimsForAdmin(admin, 100, late);
  assert.deepEqual([q.status, q.stage, q.kibaOverdue, q.canDecide], ['open', 'kiba', true, true]);
  // Justo en el límite todavía no está vencido.
  assert.equal((await listClaimsForAdmin(admin, 100, at + HOUR + KIBA_H))[0].kibaOverdue, false);
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 0, 'la ganancia sigue retenida mientras el reclamo esté abierto');
  // Y se puede decidir tarde.
  assert.equal((await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, late)).status, 'refunded');
});

test('206 · el servicio cambia de dueño o se da de baja con un reclamo abierto: el reclamo conserva al publicador de ese día', async () => {
  const s = await filed();
  const newOwner = await createUser('nuevo-dueno@ejemplo.com');
  await db.prepare('UPDATE user_agents SET user_id = ? WHERE service = ?').run(newOwner, 'traductor');
  assert.equal(Number((await claimRow(s.claim.id)).publisher_id), s.publisher);
  assert.deepEqual(await listClaimsForPublisher(newOwner), [], 'el dueño nuevo no lo tiene en su bandeja');
  await assert.rejects(respondToClaim(newOwner, s.claim.id, { response: 'accept' }, s.at + HOUR), fails(404, 'not_found'));
  assert.equal((await listClaimsForPublisher(s.publisher, 100, s.at)).length, 1);
  // Ninguno de los dos puede decidirlo: los dos son parte.
  await assert.rejects(decideClaim(newOwner, s.claim.id, { decision: 'reject', note: WHY, summary: true }, s.at + HOUR), fails(403, 'party_cannot_decide'));
  await assert.rejects(decideClaim(s.publisher, s.claim.id, { decision: 'reject', note: WHY, summary: true }, s.at + HOUR), fails(403, 'party_cannot_decide'));
  // Dado de baja: el de ese día sigue pudiendo responder.
  await db.prepare('DELETE FROM user_agents WHERE service = ?').run('traductor');
  const r = await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + 2 * HOUR);
  assert.equal(r.publisherResponse, 'rejected');
});

test('207 · el publicador reclama una llamada suya a su propio servicio: se acepta y queda señalado en la cola', async () => {
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  const buyer = await createUser(BUYER);
  await publish(publisher, 'traductor');
  const own = await paidCall(publisher, 'traductor', 2);
  const normal = await paidCall(buyer, 'traductor', 2);
  const at = now();
  const c = await fileClaim(publisher, { transactionId: own.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const n = await fileClaim(buyer, { transactionId: normal.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const queue = await listClaimsForAdmin(admin, 100, at);
  assert.deepEqual(queue.map((q) => [q.id, q.selfClaim]), [[c.id, true], [n.id, false]]);
  // Quien es las dos partes no puede decidirlo, aunque sea administrador.
  await assert.rejects(decideClaim(publisher, c.id, { decision: 'refund', note: WHY }, at + PUB_H + 1), fails(403, 'party_cannot_decide'));
  assert.equal((await listClaimsForAdmin(publisher, 100, at)).find((q) => q.id === c.id)!.youAreParty, true);
});

// ─── Grupo 9 · La decisión ──────────────────────────────────────────────────

test('208 · decide una cuenta administradora que no es parte, con explicación: se ejecuta', async () => {
  const s = await filed();
  await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'refund', note: `  ${WHY}  ` }, s.at + 2 * HOUR);
  assert.deepEqual([d.status, d.refundedBaseUnits, d.note, d.decidedBy, d.resolvedAt], ['refunded', USDC(3), WHY, 'kiba', s.at + 2 * HOUR]);
  assert.equal(Number((await claimRow(s.claim.id)).resolved_by), s.admin);
  assert.equal(await credits(s.buyer), USDC(3));
  await decisionAnchorsIdle();
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_rejected', 'decided_refund', 'anchored']);
  const [mine] = await listClaimsOfUser(s.buyer, 50, s.at + 3 * HOUR);
  assert.deepEqual([mine.stage, mine.note, mine.decisionTx.status], ['decided', WHY, 'anchored']);
});

test('209 · decide sin explicación, o con menos de 10 caracteres: no se decide nada', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  for (const note of [undefined, null, '', '         ', 'corto', '123456789', 'a'.repeat(2001), 42]) {
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', note }, at), fails(400, 'invalid_text'));
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'reject', note }, at), fails(400, 'invalid_text'));
  }
  for (const decision of [undefined, '', 'aprobar', 'REFUND', 1]) {
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision, note: WHY }, at), fails(400, 'invalid_decision'));
  }
  assert.equal((await claimRow(s.claim.id)).status, 'open');
  assert.equal(await credits(s.buyer), 0);
});

test('210 · la cuenta que decide es la que reclama: 403, y el reclamo queda como estaba', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  for (const decision of ['refund', 'reject']) {
    await assert.rejects(decideClaim(s.buyer, s.claim.id, { decision, note: WHY }, at), fails(403, 'party_cannot_decide'));
  }
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.resolved_by, row.resolved_at, row.note, row.decided_by], ['open', null, null, null, null]);
  assert.equal(await credits(s.buyer), 0, 'no se devolvió nada a sí misma');
  assert.deepEqual(await refundsOf(s.buyer), []);
  await decisionAnchorsIdle();
  assert.equal(sends, 0, 'ninguna transacción salió a la red');
});

test('211 · la cuenta que decide es la del publicador de ese servicio: 403, y el reclamo queda como estaba', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  for (const input of [{ decision: 'reject', note: WHY }, { decision: 'reject', note: WHY, summary: true }, { decision: 'refund', amount: 1, note: WHY }]) {
    await assert.rejects(decideClaim(s.publisher, s.claim.id, input, at), fails(403, 'party_cannot_decide'));
  }
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.resolved_by, row.summary_rejection], ['open', null, false]);
  // Otra cuenta administradora sí puede.
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, at)).status, 'rejected');
});

test('212 · mientras corre el plazo del publicador no se decide; solo cabe el rechazo sin más trámite', async () => {
  const s = await filed();
  const during = s.at + 10 * HOUR;
  for (const input of [
    { decision: 'refund', note: WHY },
    { decision: 'refund', amount: 1, note: WHY },
    { decision: 'reject', note: WHY },
    { decision: 'reject', note: WHY, summary: false },
    { decision: 'reject', note: WHY, summary: 'true' },
  ]) {
    await assert.rejects(decideClaim(s.admin, s.claim.id, input, during), fails(409, 'publisher_deadline_running'));
  }
  // «Sin más trámite» es solo para rechazar: no hay devolución que se salte al publicador.
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY, summary: true }, during), fails(400, 'invalid_decision'));
  const before = await claimRow(s.claim.id);
  assert.deepEqual([before.status, before.resolved_by, before.note], ['open', null, null], 'los intentos no dejaron rastro');
  const [q] = await listClaimsForAdmin(s.admin, 100, during);
  assert.deepEqual([q.stage, q.canDecide], ['publisher', false]);

  // Sin más trámite es para reclamos repetidos de una misma cuenta: con uno o dos reclamos no cabe.
  const summary = { decision: 'reject', note: 'Tercer reclamo sin fundamento de esta cuenta este mes.', summary: true } as const;
  await assert.rejects(decideClaim(s.admin, s.claim.id, summary, during), fails(409, 'summary_not_allowed'));
  const one = await paidCall(s.buyer, 'traductor', 1);
  await fileClaim(s.buyer, { transactionId: one.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  await assert.rejects(decideClaim(s.admin, s.claim.id, summary, during), fails(409, 'summary_not_allowed'));
  assert.deepEqual([(await claimRow(s.claim.id)).status, (await claimRow(s.claim.id)).summary_rejection], ['open', false], 'y el reclamo sigue abierto');
  const two = await paidCall(s.buyer, 'traductor', 1);
  await fileClaim(s.buyer, { transactionId: two.transactionId, category: 'not_delivered', reason: TEXT }, s.at);

  const d = await decideClaim(s.admin, s.claim.id, summary, during);
  // Se decidió sin esperar su respuesta: el reclamo dice lo mismo que el registro público, «no se le preguntó».
  assert.deepEqual([d.status, d.summaryRejection, d.decidedBy, d.publisherResponse], ['rejected', true, 'kiba', 'not_asked']);
  await decisionAnchorsIdle();
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'decided_reject', 'anchored']);
  // El publicador ya no tiene nada que responder.
  await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, during + 60), fails(409, 'not_open'));
});

test('212 · con el plazo del publicador vencido y sin marcar todavía, la decisión entra y deja anotado «no respondió»', async () => {
  const s = await filed();
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 5);
  assert.deepEqual([d.status, d.summaryRejection], ['rejected', false]);
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.publisher_response, Number(row.kiba_due_at)], ['none', s.at + PUB_H + KIBA_H]);
  await decisionAnchorsIdle();
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_none', 'decided_reject', 'anchored']);
  assert.equal(JSON.parse(row.record_json).publisher, 'none');
});

test('213 · devolución total: lo pagado con créditos vuelve a los créditos y lo pagado con el depósito vuelve al depósito', async () => {
  const buyer = await createUser(BUYER, USDC(1));
  const admin = await createUser(DECIDER);
  const credit = await paidCall(buyer, 'demo', 3);
  const deposit = await depositCall(buyer, 'demo', 4);
  const at = now();
  const c1 = await fileClaim(buyer, { transactionId: credit.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const c2 = await fileClaim(buyer, { transactionId: deposit.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await decideClaim(admin, c1.id, { decision: 'refund', note: WHY }, at + 60);
  assert.equal(await credits(buyer), USDC(4), 'créditos: 1 que tenía + 3 devueltos');
  await decideClaim(admin, c2.id, { decision: 'refund', note: WHY }, at + 60);
  assert.equal(await credits(buyer), USDC(4), 'lo del depósito no se convierte en créditos');
  const ch = (await db.prepare('SELECT spent, owed FROM pay_channels WHERE id = ?').get(deposit.channelId)) as { spent: number; owed: number };
  assert.deepEqual([Number(ch.spent), Number(ch.owed)], [0, 0], 'el depósito recupera lo consumido');
  assert.deepEqual(
    (await refundsOf(buyer)).map((r) => [Number(r.amount_lamports), JSON.parse(r.metadata).to, JSON.parse(r.metadata).claimId]),
    [[USDC(3), 'credit', c1.id], [USDC(4), 'deposit', c2.id]],
  );
});

test('213 · devolución de una llamada pagada con un depósito que ya se cerró: Kiba queda debiendo ese monto a la wallet', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  const deposit = await depositCall(buyer, 'demo', 4);
  const c = await fileClaim(buyer, { transactionId: deposit.transactionId, category: 'not_delivered', reason: TEXT });
  await db.prepare(`UPDATE pay_channels SET status = 'closed' WHERE id = ?`).run(deposit.channelId);
  await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, now() + 60);
  const ch = (await db.prepare('SELECT spent, owed FROM pay_channels WHERE id = ?').get(deposit.channelId)) as { spent: number; owed: number };
  assert.deepEqual([Number(ch.spent), Number(ch.owed)], [USDC(4), USDC(4)]);
  assert.equal(await credits(buyer), 0);
});

test('214 · una parte que no da un número exacto de unidades se redondea a favor del usuario', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  process.env.CLAIM_ANCHOR = '0';
  const cases: Array<[number, unknown, number]> = [
    // [unidades de la llamada, porcentaje, unidades devueltas]
    [3, 50, 2], // 1,5 → 2
    [1, 1, 1], // 0,01 → 1: nunca menos de una unidad
    [1_000_001, 33.33, 333_301], // 333.300,3333 → 333.301
    [10_000_000, 33.33, 3_333_000], // exacto: no se redondea de más
    [10_000_000, '12.5', 1_250_000], // llega como texto
    [7, 100, 7], // el 100 % es todo
    [9_999_999, 99.99, 9_999_000], // 9.998.999,0001 → 9.999.000
  ];
  let total = 0;
  for (const [units, percent, expected] of cases) {
    const call = await paidCall(buyer, 'demo', 0, { units });
    const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'incomplete_or_damaged', reason: TEXT });
    const d = await decideClaim(admin, c.id, { decision: 'refund', percent, note: WHY }, now() + 60);
    assert.equal(d.refundedBaseUnits, expected, `${percent} % de ${units}`);
    assert.ok(d.refundedBaseUnits * 10000 >= units * Math.round(Number(percent) * 100), 'nunca menos que la parte exacta');
    assert.ok((d.refundedBaseUnits - 1) * 10000 < units * Math.round(Number(percent) * 100), 'y nunca una unidad de más');
    total += expected;
  }
  assert.equal(await credits(buyer), total);
});

test('214 · porcentajes que no valen: cero, negativos, más de 100, con tres decimales o que no son números', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  for (const percent of [0, -5, 100.01, 150, 33.333, 'abc', 'NaN', Infinity, true, {}]) {
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', percent, note: WHY }, at), fails(400, 'invalid_percent'), `porcentaje ${String(percent)}`);
  }
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', percent: 50, amount: USDC(1), note: WHY }, at), fails(400, 'invalid_amount'));
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'reject', percent: 50, note: WHY }, at), fails(400, 'invalid_decision'));
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'reject', amount: USDC(1), note: WHY }, at), fails(400, 'invalid_decision'));
  assert.equal((await claimRow(s.claim.id)).status, 'open');
});

test('215 · una parte mayor que lo que queda de la llamada, o un monto que no es un monto: no se decide nada', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', amount: USDC(3) + 1, note: WHY }, at), fails(400, 'amount_over'));
  for (const amount of [0, -1, 1.5, NaN]) {
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', amount, note: WHY }, at), fails(400, 'invalid_amount'), `monto ${amount}`);
  }
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.resolved_by, Number(row.refund_amount)], ['open', null, 0]);
  assert.equal(await credits(s.buyer), 0);
  // El tope exacto sí entra.
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'refund', amount: USDC(3), note: WHY }, at)).refundedBaseUnits, USDC(3));
});

test('216 · dos administradores deciden a la vez: una sola decisión, una sola devolución y una sola transacción', async () => {
  const s = await filed();
  const admin2 = await createUser('otra-que-decide@ejemplo.com');
  const at = s.at + PUB_H + 60;
  const tries = await Promise.allSettled([
    decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, at),
    decideClaim(admin2, s.claim.id, { decision: 'refund', amount: USDC(1), note: WHY }, at),
    decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, at),
    decideClaim(admin2, s.claim.id, { decision: 'refund', percent: 50, note: WHY }, at),
  ]);
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1);
  for (const t of tries) if (t.status === 'rejected') fails(409, 'not_open')(t.reason);
  const row = await claimRow(s.claim.id);
  assert.equal((await refundsOf(s.buyer)).length, row.status === 'refunded' ? 1 : 0);
  assert.equal(await credits(s.buyer), Number(row.refund_amount));
  await decisionAnchorsIdle();
  assert.equal(landed.size, 1, 'una sola transacción de decisión');
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM claim_events WHERE kind LIKE 'decided_%'`), 1);
});

test('217 · el escrow todavía no está fondeado al decidir: la retención baja, y si todo se devolvió queda anulada', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const a = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  const b = await paidCall(buyer, 'resumidor', 2, { daysAgo: lastPeriod, payTo: 'GPUB2' });
  const at = now();
  const c1 = await fileClaim(buyer, { transactionId: a.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const c2 = await fileClaim(buyer, { transactionId: b.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await closePeriods();
  // Parcial antes de fondear: al escrow entra solo lo que queda.
  await decideClaim(admin, c1.id, { decision: 'refund', amount: USDC(1), note: WHY }, at + PUB_H + 60);
  // Total antes de fondear: no queda nada que guardar.
  await decideClaim(admin, c2.id, { decision: 'refund', note: WHY }, at + 60);
  await fundHolds();
  const [h1] = await holdsOf('traductor');
  const [h2] = await holdsOf('resumidor');
  assert.deepEqual([h1.status, Number(h1.amount), Number(h1.refund_due)], ['held', USDC(2), 0]);
  assert.deepEqual([h2.status, Number(h2.amount)], ['void', 0]);
  assert.equal(escrows.escrows.size, 1, 'no se abrió escrow para lo que se devolvió entero');
  const pub = await publicDecisions();
  const row = (n: number) => pub.decisions.find((d) => d.number === n)!;
  assert.deepEqual([row(c1.id).decision, row(c1.id).escrow.status], ['refund_partial', 'held']);
  assert.deepEqual(row(c2.id).escrow, { status: 'void' }, 'no hay escrow que enlazar');
});

test('217 · devuelta entera antes de que cierre el período: el registro dice que no hubo escrow, no que está por entrar', async () => {
  const s = await filed();
  await respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR);
  assert.deepEqual((await publicDecisions()).decisions[0].escrow, { status: 'void' });
  // Y una rechazada cuya ganancia todavía no entra a un escrow: está por entrar.
  const b = await paidCall(s.buyer, 'traductor', 1);
  const c2 = await fileClaim(s.buyer, { transactionId: b.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  const extra = await paidCall(s.buyer, 'traductor', 1);
  await fileClaim(s.buyer, { transactionId: extra.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  await decideClaim(s.admin, c2.id, { decision: 'reject', note: WHY, summary: true }, s.at + 2 * HOUR);
  assert.deepEqual((await publicDecisions()).decisions.find((d) => d.number === c2.id)!.escrow, { status: 'pending' });
});

test('218 · el escrow ya está fondeado al decidir: lo devuelto se recupera del escrow cuando se reparte', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await paidCall(buyer, 'traductor', 2, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'incomplete_or_damaged', reason: TEXT }, at);
  await decideClaim(admin, c.id, { decision: 'refund', percent: 50, note: WHY }, at + PUB_H + 60);
  assert.equal(await credits(buyer), USDC(1.5), 'el usuario recibe ya, no cuando se reparta');
  let [h] = await holdsOf('traductor');
  assert.deepEqual([h.status, Number(h.amount), Number(h.refund_due)], ['held', USDC(5), USDC(1.5)]);
  assert.equal((await publicDecisions()).decisions[0].escrow.status, 'held');
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 1);
  [h] = await holdsOf('traductor');
  assert.equal(h.status, 'resolved');
  assert.deepEqual([escrows.paidToReceiver.get('GPUB'), escrows.backToTreasury], [USDC(3.5), USDC(1.5)]);
});

test('219 · rechazo: el reclamo se cierra, no se devuelve nada y la retención se libera entera a su vencimiento', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_as_described', reason: TEXT }, at);
  await respondToClaim(publisher, c.id, { response: 'reject', note: PUB_SAYS }, at + HOUR);
  const d = await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + 2 * HOUR);
  assert.deepEqual([d.status, d.refundedBaseUnits, d.note], ['rejected', 0, WHY]);
  assert.equal(await credits(buyer), 0);
  assert.deepEqual(await refundsOf(buyer), []);
  const [h] = await holdsOf('traductor');
  assert.equal(await releaseDue(), 0, 'todavía no vence');
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 1);
  assert.equal(escrows.paidToReceiver.get('GPUB'), USDC(3));
  assert.equal(escrows.backToTreasury, 0);
});

test('220 · la ganancia ya se liberó: error claro, el reclamo sigue abierto y no se devuelve dos veces', async () => {
  const s = await filed();
  // No debería pasar (un reclamo abierto frena la liberación), pero si pasa no se devuelve de la nada.
  await db.prepare('UPDATE agent_earnings SET settled_at = ? WHERE id = ?').run(now(), s.earningId);
  const at = s.at + PUB_H + 60;
  await assert.rejects(
    decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, at),
    (err: unknown) => fails(409, 'already_released')(err) && /ya se liberó/.test((err as Error).message),
  );
  assert.equal((await claimRow(s.claim.id)).status, 'open');
  assert.equal(await credits(s.buyer), 0);
  // Rechazarlo sí se puede: no mueve dinero.
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, at)).status, 'rejected');
  // Y una vez decidido no se decide otra vez.
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, at), fails(409, 'not_open'));
});

test('221 · si la devolución falla, el reclamo no queda «devuelto»: todo se deshace y se puede decidir otra vez', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  await makeRefundsFail();
  await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, at), /fallo simulado al devolver/);
  await decisionAnchorsIdle();
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.resolved_by, Number(row.refund_amount), row.record_hash], ['open', null, 0, null], 'el reclamo sigue abierto');
  const e = (await db.prepare('SELECT refunded FROM agent_earnings WHERE id = ?').get(s.earningId)) as { refunded: number };
  assert.equal(Number(e.refunded), 0, 'la ganancia del publicador no bajó');
  assert.equal(await credits(s.buyer), 0);
  assert.equal(sends, 0, 'no salió ninguna transacción de una decisión que no ocurrió');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM treasury_payments'), 0);
  assert.deepEqual(await eventsOf(s.claim.id), ['filed']);

  // Arreglado el fallo, la misma decisión entra una sola vez.
  await db.exec(DROP_FAILING_REFUND);
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, at)).status, 'refunded');
  assert.equal(await credits(s.buyer), USDC(3));
  assert.equal((await refundsOf(s.buyer)).length, 1);
});

test('221 · lo mismo cuando acepta el publicador: si la devolución falla, su respuesta no queda anotada', async () => {
  const s = await filed();
  await makeRefundsFail();
  await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR), /fallo simulado al devolver/);
  const row = await claimRow(s.claim.id);
  assert.deepEqual([row.status, row.publisher_response, row.decided_by], ['open', null, null]);
  await db.exec(DROP_FAILING_REFUND);
  assert.equal((await respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + 2 * HOUR)).status, 'refunded');
  assert.equal(await credits(s.buyer), USDC(3));
});

// ─── Grupo 10 · Transacción de la decisión y registro público ───────────────

test('223 · cada decisión, sea devolución, rechazo o aceptación del publicador, deja una transacción propia con la huella de sus datos públicos', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const at = now();
  const ids: number[] = [];
  for (let i = 0; i < 4; i++) {
    const call = await paidCall(buyer, 'traductor', 1 + i);
    ids.push((await fileClaim(buyer, { transactionId: call.transactionId, category: CLAIM_CATEGORIES[i], reason: TEXT }, at)).id);
  }
  await decideClaim(admin, ids[0], { decision: 'refund', note: WHY }, at + PUB_H + 60);
  await decideClaim(admin, ids[1], { decision: 'reject', note: WHY }, at + PUB_H + 60);
  await respondToClaim(publisher, ids[2], { response: 'accept' }, at + HOUR);
  await decideClaim(admin, ids[3], { decision: 'refund', percent: 25, note: WHY }, at + PUB_H + 60);
  await decisionAnchorsIdle();

  assert.equal(landed.size, 4, 'cuatro decisiones, cuatro transacciones');
  const treasury = treasuryAddress();
  const hashes = new Set<string>();
  for (const id of ids) {
    const row = await claimRow(id);
    assert.match(row.record_hash, /^[0-9a-f]{64}$/);
    assert.ok(row.decision_tx, `el reclamo ${id} guarda su transacción`);
    const tx = [...landed.values()].find((t) => t.memo === row.record_hash);
    assert.ok(tx, `hay una transacción en la red con la huella del reclamo ${id}`);
    // Un pago mínimo de la cuenta de Kiba a sí misma: no mueve dinero de nadie.
    assert.deepEqual([tx.from, tx.to, tx.amount], [treasury, treasury, '0.0000001']);
    hashes.add(row.record_hash);
  }
  assert.equal(hashes.size, 4, 'cada decisión tiene su propia huella');
  // Volver a pasar el trabajo periódico no manda nada más.
  await runTreasuryPayments();
  assert.equal(sends, 4);
});

test('224 · quien recalcula la huella con los datos del registro obtiene la que lleva la transacción', async () => {
  const s = await filed(3);
  await respondToClaim(s.publisher, s.claim.id, { response: 'partial', amount: USDC(1), note: HALF }, s.at + HOUR);
  await decideClaim(s.admin, s.claim.id, { decision: 'refund', amount: USDC(1.25), note: WHY }, s.at + 2 * HOUR);
  await decisionAnchorsIdle();
  const { decisions } = await publicDecisions();
  const [d] = decisions;
  // Con lo que cualquiera lee en el registro, sin acceso a nada más:
  const recomputed = createHash('sha256').update(d.record!, 'utf8').digest('hex');
  assert.equal(recomputed, d.recordHash);
  assert.equal(recomputed, recordHashOf(d.record!));
  const onChain = [...landed.values()][0];
  assert.equal(onChain.memo, recomputed, 'la transacción lleva esa misma huella');
  assert.deepEqual([d.decisionTx.status, d.decisionTx.hash], ['anchored', (await claimRow(s.claim.id)).decision_tx]);
  assert.match(d.decisionTx.url!, /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/.+/);
  // Y lo que dice el texto es lo mismo que muestra la fila.
  assert.deepEqual(JSON.parse(d.record!), {
    v: 1,
    number: s.claim.id,
    service: 'traductor',
    filed: d.filed,
    decided: d.decided,
    category: 'not_delivered',
    publisher: 'partial',
    decision: 'refund_partial',
    summary: false,
    claimed: '3.0000000',
    refunded: '1.2500000',
    asset: 'USDC',
    rules: RULES_VERSION,
  });
  // Cambiar un solo dato cambia la huella: el registro no se puede retocar sin que se note.
  assert.notEqual(recordHashOf(d.record!.replace('1.2500000', '0.2500000')), d.recordHash);
});

test('225 · la red no responde al enviar: la decisión y la devolución no esperan, y la transacción se reintenta sin duplicarse', async () => {
  const s = await filed();
  mode = 'down';
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, s.at + PUB_H + 60);
  assert.equal(d.status, 'refunded');
  assert.equal(await credits(s.buyer), USDC(3), 'la devolución no espera a la red');
  await decisionAnchorsIdle();
  assert.equal(landed.size, 0);
  const pending = (await publicDecisions()).decisions[0];
  assert.deepEqual(pending.decisionTx, { status: 'pending' }, 'el registro dice que está en camino');
  assert.equal(pending.recordHash, (await claimRow(s.claim.id)).record_hash, 'la huella ya está fijada aunque la transacción no haya entrado');
  // Sigue caída: el trabajo periódico lo intenta y no entra.
  await runTreasuryPayments();
  assert.equal(landed.size, 0);
  // Vuelve la red.
  mode = 'ok';
  await runTreasuryPayments();
  await runTreasuryPayments();
  assert.equal(landed.size, 1, 'entra una sola vez');
  const done = (await publicDecisions()).decisions[0];
  assert.equal(done.decisionTx.status, 'anchored');
  assert.equal([...landed.values()][0].memo, done.recordHash);
  assert.equal(await credits(s.buyer), USDC(3), 'y no se devolvió dos veces');
});

test('226 · el gateway se cae después de enviar y antes de guardar: se resuelve por el hash, sin una segunda transacción', async () => {
  const s = await filed();
  mode = 'lost-landed';
  await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60);
  await decisionAnchorsIdle();
  assert.equal(landed.size, 1, 'la transacción sí entró a la red');
  mode = 'ok';
  await runTreasuryPayments();
  await runTreasuryPayments();
  assert.equal(sends, 1, 'no se envió otra');
  assert.equal(landed.size, 1);
  const row = await claimRow(s.claim.id);
  assert.ok(row.decision_tx, 'el hash quedó guardado al preguntarle a la red');
  assert.equal((await publicDecisions()).decisions[0].decisionTx.status, 'anchored');
  assert.equal((await eventsOf(s.claim.id)).filter((k) => k === 'anchored').length, 1);
});

test('227 a 230 · el registro público: qué trae, qué no puede traer, solo lo decidido y con días sin hora', async () => {
  const buyer = await createUser('persona.reclamante@ejemplo.com');
  const publisher = await createUser('publicador.del.servicio@ejemplo.com');
  const admin = await createUser(DECIDER);
  await publish(publisher, 'traductor');
  const a = await paidCall(buyer, 'traductor', 3, { payTo: 'GWALLETDELPUBLICADORXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' });
  const b = await paidCall(buyer, 'traductor', 2);
  const open = await paidCall(buyer, 'traductor', 1);
  const at = Math.floor(Date.UTC(2027, 0, 4, 23, 59, 30) / 1000); // casi medianoche UTC
  const SECRET_USER = 'TEXTO-SECRETO-DEL-USUARIO sobre lo que pasó';
  const SECRET_PUB = 'TEXTO-SECRETO-DEL-PUBLICADOR con su versión';
  const SECRET_KIBA = 'TEXTO-SECRETO-DE-LA-DECISION explicando';
  const c1 = await fileClaim(buyer, { transactionId: a.transactionId, category: 'instructs_assistant', reason: SECRET_USER }, at);
  const c2 = await fileClaim(buyer, { transactionId: b.transactionId, category: 'not_delivered', reason: SECRET_USER }, at);
  const c3 = await fileClaim(buyer, { transactionId: open.transactionId, category: 'not_delivered', reason: SECRET_USER }, at);
  await respondToClaim(publisher, c1.id, { response: 'reject', note: SECRET_PUB }, at + HOUR);
  await decideClaim(admin, c1.id, { decision: 'refund', note: SECRET_KIBA }, at + 2 * DAY);
  await decideClaim(admin, c2.id, { decision: 'reject', note: SECRET_KIBA, summary: true }, at + HOUR);
  await decisionAnchorsIdle();

  const pub = await publicDecisions();
  // 229 · solo lo decidido.
  assert.deepEqual([pub.total, pub.decisions.map((d) => d.number)], [2, [c1.id, c2.id]], 'el abierto no aparece; lo más reciente va primero');
  assert.ok(!pub.decisions.some((d) => d.number === c3.id), 'el reclamo que sigue abierto no sale en el registro público');
  // 227 · lo que trae.
  const d = pub.decisions[0];
  assert.deepEqual(
    Object.keys(d).sort(),
    ['asset', 'category', 'claimed', 'decided', 'decision', 'decisionTx', 'escrow', 'filed', 'number', 'publisher', 'record', 'recordHash', 'refunded', 'rules', 'service', 'summary'].sort(),
  );
  assert.deepEqual(
    [d.number, d.service, d.category, d.publisher, d.decision, d.claimed, d.refunded, d.asset, d.rules],
    [c1.id, 'traductor', 'instructs_assistant', 'rejected', 'refund_full', '3.0000000', '3.0000000', 'USDC', RULES_VERSION],
  );
  assert.equal(pub.rulesVersion, RULES_VERSION);
  assert.deepEqual([pub.decisions[1].decision, pub.decisions[1].publisher, pub.decisions[1].refunded], ['rejected', 'not_asked', '0.0000000']);
  // 230 · días, sin hora.
  assert.deepEqual([d.filed, d.decided], ['2027-01-04', '2027-01-06']);
  assert.deepEqual([pub.decisions[1].filed, pub.decisions[1].decided], ['2027-01-04', '2027-01-05'], 'una hora después de las 23:59 ya es el día siguiente en UTC');
  // 228 · lo que no puede salir, ni en la fila ni dentro del texto del que sale la huella.
  const text = JSON.stringify(pub);
  for (const [what, value] of [
    ['el correo de quien reclama', 'persona.reclamante@ejemplo.com'],
    ['el correo del publicador', 'publicador.del.servicio@ejemplo.com'],
    ['el correo de quien decide', DECIDER],
    ['la wallet del publicador', 'GWALLETDELPUBLICADOR'],
    ['el identificador de la llamada', a.callId],
    ['el texto del usuario', 'TEXTO-SECRETO-DEL-USUARIO'],
    ['el texto del publicador', 'TEXTO-SECRETO-DEL-PUBLICADOR'],
    ['la explicación de la decisión', 'TEXTO-SECRETO-DE-LA-DECISION'],
    ['lo que se envió al servicio', 'hola mundo'],
  ] as const) {
    assert.ok(!text.includes(value), `en el registro no puede salir ${what}`);
  }
  // Ninguna hora: ni marcas de tiempo en segundos ni fechas con hora.
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}/.test(text), 'ninguna fecha con hora');
  assert.ok(!text.includes(String(at)) && !text.includes(String(at + 2 * DAY)), 'ninguna marca de tiempo');
  for (const k of ['userId', 'user_id', 'email', 'transactionId', 'tx_id', 'reason', 'note', 'publisherNote', 'resolvedBy', 'createdAt', 'resolvedAt', 'payTo', 'callId']) {
    assert.ok(!text.includes(`"${k}"`), `en el registro no puede salir el campo «${k}»`);
  }
});

test('231 · cuando el escrow se libera o se reparte, su enlace se añade a la fila sin cambiar la huella', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  await publish(await createUser('publicador2@ejemplo.com'), 'resumidor');
  const a = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  const b = await paidCall(buyer, 'resumidor', 2, { daysAgo: lastPeriod, payTo: 'GPUB2' });
  await closePeriods();
  await fundHolds();
  const at = now();
  const c1 = await fileClaim(buyer, { transactionId: a.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const c2 = await fileClaim(buyer, { transactionId: b.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await decideClaim(admin, c1.id, { decision: 'refund', amount: USDC(1), note: WHY }, at + PUB_H + 60);
  await decideClaim(admin, c2.id, { decision: 'reject', note: WHY }, at + PUB_H + 60);
  await decisionAnchorsIdle();
  const row = async (n: number) => (await publicDecisions()).decisions.find((d) => d.number === n)!;
  const before1 = await row(c1.id);
  assert.equal(before1.escrow.status, 'held');
  assert.match(before1.escrow.contract!, /^CESCROW\d+TRADUCTOR$/, 'se enlaza el contrato, sin el número de tramo');
  assert.match(before1.escrow.url!, /^https:\/\/stellar\.expert\/explorer\/testnet\/contract\/CESCROW\d+TRADUCTOR$/);
  assert.equal(before1.escrow.day, undefined);

  for (const h of [...(await holdsOf('traductor')), ...(await holdsOf('resumidor'))]) await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 2);
  const after1 = await row(c1.id);
  const after2 = await row(c2.id);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual([after1.escrow.status, after1.escrow.day], ['split', today], 'con devolución: el escrow se reparte');
  assert.deepEqual([after2.escrow.status, after2.escrow.day], ['released', today], 'sin devolución: se libera entero');
  assert.ok(after2.escrow.url!.includes('/contract/CESCROW'), 'el enlace lleva al contrato del escrow');
  // El enlace es un dato que se añade después: lo que se fijó al decidir no cambia.
  assert.deepEqual([after1.record, after1.recordHash], [before1.record, before1.recordHash]);
});

test('232 · un reclamo decidido antes de este cambio aparece sin transacción propia, y lo dice', async () => {
  const s = await scene();
  const old = await createClaim(s.buyer, s.transactionId, TEXT);
  // Como se decidía antes: sin datos fijados, sin huella y sin transacción.
  await resolveClaim(s.admin, old.id, { decision: 'refund', amount: USDC(1), note: 'devuelto' });
  const { decisions } = await publicDecisions();
  assert.equal(decisions.length, 1);
  const [d] = decisions;
  assert.deepEqual([d.number, d.decision, d.claimed, d.refunded], [old.id, 'refund_partial', '3.0000000', '1.0000000']);
  assert.deepEqual([d.category, d.publisher, d.rules, d.record, d.recordHash], [null, null, null, null, null]);
  assert.deepEqual(d.decisionTx, { status: 'none' }, 'dice que no lleva transacción propia');
  await runTreasuryPayments();
  assert.equal(sends, 0, 'y no se le inventa una después');
});

test('233 · muchas filas: el registro va por páginas, con tope', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  process.env.CLAIM_ANCHOR = '0';
  const at = now() - 100 * DAY;
  const ids: number[] = [];
  for (let i = 0; i < 53; i++) {
    const call = await paidCall(buyer, 'demo', 0, { units: 100 + i });
    const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
    await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + 60 + i * 60);
    ids.push(c.id);
  }
  const newestFirst = [...ids].reverse();
  const p1 = await publicDecisions();
  assert.deepEqual([p1.total, p1.page, p1.pageSize, p1.decisions.length], [53, 1, 20, 20]);
  assert.deepEqual(p1.decisions.map((d) => d.number), newestFirst.slice(0, 20));
  const p3 = await publicDecisions({ page: 3 });
  assert.deepEqual(p3.decisions.map((d) => d.number), newestFirst.slice(40, 53));
  assert.deepEqual((await publicDecisions({ page: 4 })).decisions, [], 'una página de más viene vacía, sin error');
  // El tamaño de página tiene tope: no se puede pedir todo de una vez.
  const big = await publicDecisions({ pageSize: 10_000 });
  assert.deepEqual([big.pageSize, big.decisions.length], [50, 50]);
  // Valores raros: se usan los de siempre.
  for (const odd of [{ page: 0 }, { page: -3 }, { page: NaN }, { pageSize: 0 }, { pageSize: -1 }, { page: 1.7 }]) {
    const r = await publicDecisions(odd);
    assert.equal(r.page, 1);
    assert.ok(r.decisions.length >= 1 && r.decisions.length <= 50, 'una página rara devuelve la primera, con su tamaño normal');
  }
  // Juntando las páginas no falta ni se repite ninguna.
  const all = [...p1.decisions, ...(await publicDecisions({ page: 2 })).decisions, ...p3.decisions].map((d) => d.number);
  assert.deepEqual(all, newestFirst);
});

test('234 · el registro no usa ni enlaza la anotación `record_refund` del contrato de liquidación', () => {
  for (const file of ['../src/arbitration.ts', '../src/arbitration-http.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.ok(!/record_refund|recordRefund/.test(source), `${file} no debe usar record_refund`);
  }
});

// ─── Grupo 11 · Despliegue y compatibilidad ─────────────────────────────────

test('235 · arrancar dos veces sobre una base con datos: sin errores y sin perder nada', async () => {
  const s = await filed();
  const old = await paidCall(s.buyer, 'traductor', 1);
  const legacy = await createClaim(s.buyer, old.transactionId, TEXT);
  await respondToClaim(s.publisher, s.claim.id, { response: 'partial', amount: USDC(1), note: HALF }, s.at + HOUR);
  const snapshot = async () => [
    await db.prepare('SELECT * FROM claims ORDER BY id').all(),
    await db.prepare('SELECT * FROM claim_events ORDER BY id').all(),
    await db.prepare('SELECT * FROM treasury_payments ORDER BY id').all(),
  ];
  const beforeRestart = await snapshot();
  await initDb();
  await initDb();
  assert.deepEqual(await snapshot(), beforeRestart);
  // Y todo sigue funcionando después.
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'refund', percent: 50, note: WHY }, s.at + 2 * HOUR)).refundedBaseUnits, USDC(1.5));
  assert.equal((await decideClaim(s.admin, legacy.id, { decision: 'reject', note: WHY })).status, 'rejected');
});

test('236 · con la retención apagada: lo que no está retenido no se reclama; lo que ya lo está se reclama y se decide igual', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  // Una llamada que entró a un escrow cuando la retención estaba encendida, y otra de hoy.
  const held = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  await fundHolds();
  const loose = await paidCall(buyer, 'traductor', 2);
  process.env.RETENTION = '0';
  try {
    const at = now();
    // La de hoy se le paga al publicador por otra vía, que no descuenta devoluciones: no hay nada retenido.
    await assert.rejects(fileClaim(buyer, { transactionId: loose.transactionId, category: 'not_delivered', reason: TEXT }, at), fails(422, 'nothing_held'));
    const info = await claimInfo(buyer, [loose.transactionId, held.transactionId]);
    assert.deepEqual([info[loose.transactionId].claimable, info[held.transactionId].claimable], [false, true]);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims'), 0);
    // La que está en el escrow sí se reclama, y todo lo demás funciona igual.
    const c = await fileClaim(buyer, { transactionId: held.transactionId, category: 'not_delivered', reason: TEXT }, at);
    assert.equal(await runClaimDeadlines(at + PUB_H), 1);
    assert.equal((await listClaimsForAdmin(admin, 100, at + PUB_H)).length, 1);
    const d = await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, at + PUB_H + 60);
    assert.equal(d.status, 'refunded');
    assert.equal(await credits(buyer), USDC(3));
    assert.equal((await publicDecisions()).total, 1);
    assert.equal(await runClaimDeadlines(), 0);
  } finally {
    delete process.env.RETENTION;
  }
});

test('236 · un reclamo presentado antes de apagar la retención: ya no se devuelve lo que no quedó retenido, pero se puede rechazar', async () => {
  const s = await filed();
  process.env.RETENTION = '0';
  try {
    await assert.rejects(respondToClaim(s.publisher, s.claim.id, { response: 'accept' }, s.at + HOUR), fails(409, 'retention_off'));
    await assert.rejects(decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, s.at + PUB_H + 60), fails(409, 'retention_off'));
    const row = await claimRow(s.claim.id);
    assert.deepEqual([row.status, row.publisher_response, Number(row.refund_amount)], ['open', null, 0], 'los intentos no dejaron nada a medias');
    assert.equal(await credits(s.buyer), 0);
    assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60)).status, 'rejected');
  } finally {
    delete process.env.RETENTION;
  }
});

// ─── Otros casos reales ─────────────────────────────────────────────────────

test('con la transacción de la decisión apagada (CLAIM_ANCHOR=0): se decide igual, la huella queda fijada y nada sale a la red', async () => {
  process.env.CLAIM_ANCHOR = '0';
  const s = await filed();
  await decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, s.at + PUB_H + 60);
  await decisionAnchorsIdle();
  await runTreasuryPayments();
  assert.equal(sends, 0);
  const [d] = (await publicDecisions()).decisions;
  assert.match(d.recordHash!, /^[0-9a-f]{64}$/);
  assert.deepEqual(d.decisionTx, { status: 'none' });
});

test('la evidencia de la llamada se recorta: una respuesta enorme no viaja entera a la bandeja ni a la cola', async () => {
  const s = await scene();
  await db.prepare('UPDATE call_results SET result = ? WHERE id = ?').run('x'.repeat(50_000), s.callId);
  const c = await fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_as_described', reason: TEXT });
  const [inbox] = await listClaimsForPublisher(s.publisher);
  assert.deepEqual([inbox.call!.response!.length, inbox.call!.truncated], [6000, true]);
  const [q] = await listClaimsForAdmin(s.admin);
  assert.deepEqual([q.id, q.call!.response!.length, q.call!.truncated], [c.id, 6000, true]);
});

test('la cola de administración: primero los abiertos del más antiguo al más nuevo, con el correo de cada parte', async () => {
  const s = await filed();
  const b = await paidCall(s.buyer, 'traductor', 1);
  const c2 = await fileClaim(s.buyer, { transactionId: b.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  const d = await paidCall(s.buyer, 'traductor', 1);
  const c3 = await fileClaim(s.buyer, { transactionId: d.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  await decideClaim(s.admin, c2.id, { decision: 'reject', note: WHY, summary: true }, s.at + 60);
  const queue = await listClaimsForAdmin(s.admin, 100, s.at + 120);
  assert.deepEqual(queue.map((q) => [q.id, q.status]), [[s.claim.id, 'open'], [c3.id, 'open'], [c2.id, 'rejected']]);
  assert.deepEqual([queue[0].userEmail, queue[0].publisherEmail, queue[0].youAreParty, queue[0].selfClaim], [BUYER, PUBLISHER, false, false]);
  assert.deepEqual([queue[2].summaryRejection, queue[2].stage, queue[2].canDecide], [true, 'decided', false]);
});

// ─── Lo que salió de las revisiones independientes ──────────────────────────

test('288 · el servicio cambió de manos entre la llamada y el reclamo: responde quien lo publicaba cuando se hizo la llamada, y quien lo tiene hoy ni responde ni la ve', async () => {
  const buyer = await createUser(BUYER);
  const first = await createUser(PUBLISHER);
  const second = await createUser('otro-publicador@ejemplo.com');
  const admin = await createUser(DECIDER);
  await publish(first, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: 2 });
  // Quien lo publicaba lo da de baja y otra cuenta registra el mismo nombre, ayer.
  await db.prepare('DELETE FROM user_agents WHERE service = ?').run('traductor');
  await publish(second, 'traductor', 1);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  const row = await claimRow(c.id);
  assert.deepEqual([Number(row.publisher_id), Number(row.publisher_due_at), row.publisher_response, row.kiba_due_at], [first, at + PUB_H, null, null]);
  assert.deepEqual(await eventsOf(c.id), ['filed']);
  // Está en la bandeja de quien lo publicaba ese día, y no en la de quien lo tiene hoy.
  assert.equal((await listClaimsForPublisher(first, 100, at)).length, 1);
  assert.equal((await listClaimsForPublisher(second, 100, at)).length, 0);
  // Quien lo tiene hoy no puede aceptar una devolución que saldría de la ganancia de otro.
  for (const response of ['accept', 'reject', 'partial'] as const) {
    await assert.rejects(respondToClaim(second, c.id, { response, amount: USDC(1), note: PUB_SAYS }, at + 60), fails(404, 'not_found'));
  }
  assert.deepEqual([(await claimRow(c.id)).status, await credits(buyer)], ['open', 0]);
  // Ninguno de los dos lo decide: los dos son parte.
  for (const party of [first, second]) {
    await assert.rejects(decideClaim(party, c.id, { decision: 'reject', note: WHY, summary: true }, at + 60), fails(403, 'party_cannot_decide'));
  }
  // Responde quien lo publicaba entonces, y otra cuenta lo decide.
  assert.equal((await respondToClaim(first, c.id, { response: 'reject', note: PUB_SAYS }, at + HOUR)).publisherResponse, 'rejected');
  assert.equal((await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, at + 2 * HOUR)).status, 'refunded');
  assert.equal((await publicDecisions()).decisions[0].publisher, 'rejected');
  // Las llamadas hechas después del cambio sí son de quien lo publica hoy.
  const later = await paidCall(buyer, 'traductor', 1);
  const c2 = await fileClaim(buyer, { transactionId: later.transactionId, category: 'not_delivered', reason: TEXT }, at);
  assert.deepEqual([Number((await claimRow(c2.id)).publisher_id), c2.publisherDueAt], [second, at + PUB_H]);
  assert.deepEqual((await listClaimsForPublisher(first, 100, at)).map((x) => x.id), [c.id]);
});

test('289 · un servicio sin cuenta que responda: pasa directo a Kiba y el registro dice que no se le preguntó a nadie', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  const call = await paidCall(buyer, 'sin-cuenta', 2);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + 60);
  const [d] = (await publicDecisions()).decisions;
  assert.deepEqual([d.publisher, d.decision, d.summary], ['not_asked', 'rejected', false]);
  assert.equal(JSON.parse(d.record!).publisher, 'not_asked');
});

test('290 · reclamo sobre un servicio propio: no hay a quién preguntarle, pasa a Kiba y quien reclama no se acepta su propia devolución', async () => {
  const both = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(both, 'traductor');
  const call = await paidCall(both, 'traductor', 3);
  const at = now();
  const c = await fileClaim(both, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  assert.deepEqual([c.publisherDueAt, c.publisherResponse, c.kibaDueAt], [null, 'not_asked', at + KIBA_H], 'el plazo que corre es el de Kiba');
  assert.deepEqual(await eventsOf(c.id), ['filed', 'publisher_skipped']);
  assert.equal((await listClaimsOfUser(both, 50, at))[0].stage, 'kiba');
  // En su bandeja de publicador lo ve, pero no puede responderlo.
  const [mine] = await listClaimsForPublisher(both, 100, at);
  assert.deepEqual([mine.id, mine.canRespond, mine.stage, mine.publisherResponse], [c.id, false, 'kiba', 'not_asked']);
  for (const response of ['accept', 'partial', 'reject'] as const) {
    await assert.rejects(respondToClaim(both, c.id, { response, amount: USDC(1), note: PUB_SAYS }, at + 60), fails(409, 'self_claim'));
  }
  assert.deepEqual([(await claimRow(c.id)).status, await credits(both)], ['open', 0], 'ni se decidió ni se devolvió nada');
  // No hay plazo del publicador que venza.
  assert.equal(await runClaimDeadlines(at + PUB_H + 60), 0);
  // No lo decide quien es parte; sí otra cuenta, y sin esperar 48 horas.
  await assert.rejects(decideClaim(both, c.id, { decision: 'refund', note: WHY }, at + 60), fails(403, 'party_cannot_decide'));
  const [q] = await listClaimsForAdmin(admin, 100, at + 60);
  assert.deepEqual([q.selfClaim, q.canDecide, q.stage, q.publisherResponse], [true, true, 'kiba', 'not_asked']);
  const d = await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + 60);
  assert.deepEqual([d.status, d.decidedBy, d.summaryRejection], ['rejected', 'kiba', false]);
  assert.equal((await publicDecisions()).decisions[0].publisher, 'not_asked');
});

test('291 · una cuenta tiene hasta 20 reclamos abiertos a la vez: el siguiente espera a que se decida alguno', async () => {
  const buyer = await createUser(BUYER);
  const other = await createUser('otra-compradora@ejemplo.com');
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const at = now();
  const fileOne = async (who: number) =>
    fileClaim(who, { transactionId: (await paidCall(who, 'traductor', 1)).transactionId, category: 'not_delivered', reason: TEXT }, at);
  assert.equal(MAX_OPEN_CLAIMS, 20);
  const claims = [];
  for (let i = 0; i < MAX_OPEN_CLAIMS - 1; i++) claims.push(await fileOne(buyer));
  // El último cupo, pedido dos veces a la vez (dos pestañas): entra uno solo.
  const calls = [await paidCall(buyer, 'traductor', 1), await paidCall(buyer, 'traductor', 1)];
  const race = await Promise.allSettled(
    calls.map((c) => fileClaim(buyer, { transactionId: c.transactionId, category: 'not_delivered', reason: TEXT }, at)),
  );
  assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  fails(409, 'too_many_open')((race.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM claims WHERE status = 'open'`), MAX_OPEN_CLAIMS);
  await assert.rejects(fileOne(buyer), fails(409, 'too_many_open'));
  // El tope es por cuenta: otra persona reclama sin problema.
  assert.equal((await fileOne(other)).status, 'open');
  // Se decide uno y vuelve a haber cupo para uno más.
  await decideClaim(admin, claims[0].id, { decision: 'reject', note: WHY }, at + PUB_H + 60);
  assert.equal((await fileOne(buyer)).status, 'open');
  await assert.rejects(fileOne(buyer), fails(409, 'too_many_open'));
});

test('292 · «sin más trámite» pedido cuando el publicador ya respondió: se decide normal y no queda marcado así', async () => {
  const s = await filed();
  await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY, summary: true }, s.at + 2 * HOUR);
  assert.deepEqual([d.status, d.summaryRejection], ['rejected', false]);
  const [pub] = (await publicDecisions()).decisions;
  assert.deepEqual([pub.publisher, pub.summary, JSON.parse(pub.record!).summary], ['rejected', false, false]);
});

test('292 · un rechazo sin más trámite queda dicho en el registro público y entra en la huella', async () => {
  const s = await filed();
  assert.equal(SUMMARY_MIN_OTHER_CLAIMS, 2);
  // Los reclamos de otra cuenta no cuentan como «repetidos» de esta: con tres ajenos y uno propio todavía no se puede.
  const other = await createUser('otra-compradora@ejemplo.com');
  for (let i = 0; i < 3; i++) {
    const theirs = await paidCall(other, 'traductor', 1);
    await fileClaim(other, { transactionId: theirs.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  }
  const summary = { decision: 'reject', note: 'Tercer reclamo sin fundamento de esta cuenta.', summary: true } as const;
  await assert.rejects(decideClaim(s.admin, s.claim.id, summary, s.at + HOUR), fails(409, 'summary_not_allowed'), 'sin otros propios');
  // Cuentan todos los demás reclamos de esa cuenta: sobre cualquier servicio, y abiertos o ya decididos.
  const elsewhere = await paidCall(s.buyer, 'otro-servicio', 1);
  const done = await fileClaim(s.buyer, { transactionId: elsewhere.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  await decideClaim(s.admin, done.id, { decision: 'reject', note: WHY }, s.at + 60);
  await assert.rejects(decideClaim(s.admin, s.claim.id, summary, s.at + HOUR), fails(409, 'summary_not_allowed'), 'con uno propio más');
  const extra = await paidCall(s.buyer, 'traductor', 1);
  await fileClaim(s.buyer, { transactionId: extra.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  const d = await decideClaim(s.admin, s.claim.id, summary, s.at + HOUR);
  assert.equal(d.summaryRejection, true);
  // Se decidió sin esperar al publicador: el reclamo dice lo mismo que el registro, «no se le preguntó».
  assert.equal(d.publisherResponse, 'not_asked');
  assert.equal((await listClaimsOfUser(s.buyer, 50, s.at + HOUR)).find((x) => x.id === s.claim.id)!.publisherResponse, 'not_asked');
  assert.equal((await listClaimsForPublisher(s.publisher, 100, s.at + HOUR)).find((x) => x.id === s.claim.id)!.publisherResponse, 'not_asked');
  await decisionAnchorsIdle();
  const pub = (await publicDecisions()).decisions.find((x) => x.number === s.claim.id)!;
  assert.deepEqual([pub.publisher, pub.decision, pub.summary], ['not_asked', 'rejected', true]);
  assert.equal(JSON.parse(pub.record!).summary, true);
  assert.equal(recordHashOf(pub.record!), pub.recordHash);
  assert.ok([...landed.values()].some((x) => x.memo === pub.recordHash), 'la transacción de la decisión lleva la huella del registro');
});

test('293 · la explicación de una decisión se guarda entera aunque lleve emojis: 2.000 caracteres son 2.000', async () => {
  const s = await filed();
  const note = `${'a'.repeat(1000)}${'🙂'.repeat(1000)}`;
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'reject', note }, s.at + PUB_H + 60);
  assert.equal(d.note, note);
  assert.equal([...(await claimRow(s.claim.id)).note].length, 2000);
  // Un emoji justo en el borde no queda partido por la mitad.
  const call = await paidCall(s.buyer, 'traductor', 1);
  const c2 = await fileClaim(s.buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  const edge = `${'a'.repeat(1999)}🙂`;
  assert.equal((await decideClaim(s.admin, c2.id, { decision: 'reject', note: edge }, s.at + PUB_H + 60)).note, edge);
});

test('294 · una respuesta enorme del servicio llega recortada desde la base de datos, sin partir caracteres', async () => {
  const s = await filed();
  const huge = '🙂'.repeat(4000) + 'x'.repeat(60_000);
  await db.prepare('UPDATE call_results SET result = ? WHERE id = ?').run(huge, s.callId);
  const [p] = await listClaimsForPublisher(s.publisher, 100, s.at);
  assert.equal(p.call!.truncated, true);
  assert.equal([...p.call!.response!].length, 6000);
  assert.ok(p.call!.response!.startsWith('🙂'.repeat(4000)) && !p.call!.response!.includes('\ufffd'), 'el recorte no parte ningún emoji');
  const [q] = await listClaimsForAdmin(s.admin, 100, s.at);
  assert.deepEqual([[...q.call!.response!].length, q.call!.truncated], [6000, true]);
  // Una respuesta corta llega entera y sin la marca de recorte.
  await db.prepare('UPDATE call_results SET result = ? WHERE id = ?').run('{"output":""}', s.callId);
  const [again] = await listClaimsForPublisher(s.publisher, 100, s.at);
  assert.deepEqual([again.call!.response, again.call!.truncated], ['{"output":""}', false]);
});

test('295 · la bandeja trae un reclamo concreto aunque haya muchos por delante, y solo si es de esa cuenta', async () => {
  const s = await filed();
  for (let i = 0; i < 3; i++) {
    const call = await paidCall(s.buyer, 'traductor', 1);
    await fileClaim(s.buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  }
  const [only] = await listClaimsForPublisher(s.publisher, 1, s.at, s.claim.id);
  assert.equal(only.id, s.claim.id);
  assert.deepEqual(await listClaimsForPublisher(s.publisher, 1, s.at, 999_999), []);
  assert.deepEqual(await listClaimsForPublisher(s.admin, 1, s.at, s.claim.id), [], 'de otra cuenta no se trae, aunque se pida por su número');
  // Al responder el más antiguo se devuelve ese, no el primero de la lista.
  const view = await respondToClaim(s.publisher, s.claim.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  assert.deepEqual([view.id, view.publisherResponse], [s.claim.id, 'rejected']);
});

test('296 · un porcentaje escrito de forma rara no se interpreta: se rechaza', async () => {
  const s = await filed();
  const at = s.at + PUB_H + 60;
  for (const percent of ['0x32', '1e2', '50%', '50,5', '', '   ', '-5', '0', 0, 0.001, 100.01, '100.001', '1000', true, [50], {}]) {
    await assert.rejects(
      decideClaim(s.admin, s.claim.id, { decision: 'refund', percent: percent as never, note: WHY }, at),
      fails(400, 'invalid_percent'),
      `debía rechazar ${JSON.stringify(percent)}`,
    );
  }
  assert.equal((await claimRow(s.claim.id)).status, 'open');
  const d = await decideClaim(s.admin, s.claim.id, { decision: 'refund', percent: ' 33.33 ' as never, note: WHY }, at);
  assert.equal(d.refundedBaseUnits, 9_999_000);
});

test('297 · quien cobró esa llamada también es parte: no decide ese reclamo ni se le dice quién reclama', async () => {
  const s = await scene();
  // Una cuenta que decide reclamos y cuya wallet es la que cobró esa llamada.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GPUB', s.admin);
  const other = await createUser('otra-que-decide@ejemplo.com');
  const at = now();
  const c = await fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await assert.rejects(decideClaim(s.admin, c.id, { decision: 'reject', note: WHY }, at + PUB_H + 60), fails(403, 'party_cannot_decide'));
  const [mine] = await listClaimsForAdmin(s.admin, 100, at);
  assert.deepEqual([mine.youAreParty, mine.userEmail, mine.publisherEmail], [true, undefined, null]);
  const [theirs] = await listClaimsForAdmin(other, 100, at);
  assert.deepEqual([theirs.youAreParty, theirs.userEmail, theirs.publisherEmail], [false, BUYER, PUBLISHER]);
  assert.equal((await decideClaim(other, c.id, { decision: 'reject', note: WHY }, at + PUB_H + 60)).status, 'rejected');
});

const anchorPayment = async () =>
  (await db.prepare(`SELECT status, attempts FROM treasury_payments WHERE kind = 'claim-decision'`).get()) as { status: string; attempts: number };

test('298 · la red estuvo caída un rato y la transacción de una decisión agotó sus intentos: se vuelve a intentar sola pasada una hora', async () => {
  const s = await filed();
  mode = 'down';
  await decideClaim(s.admin, s.claim.id, { decision: 'refund', note: WHY }, s.at + PUB_H + 60);
  await decisionAnchorsIdle();
  for (let i = 0; i < 6; i++) await runTreasuryPayments();
  assert.equal((await anchorPayment()).status, 'stuck');
  mode = 'ok';
  await runTreasuryPayments();
  assert.equal(landed.size, 0, 'agotados los intentos, el trabajo de la tesorería ya no la toca');
  assert.equal((await listClaimsForAdmin(s.admin))[0].decisionTxStuck, true);
  // Antes de una hora no se rearma; pasada la hora, sí.
  assert.deepEqual(await mendDecisionAnchors(now() + 600), { recovered: 0, rearmed: 0 });
  assert.deepEqual(await mendDecisionAnchors(now() + 3700), { recovered: 0, rearmed: 1 });
  const rearmed = await anchorPayment();
  assert.deepEqual([rearmed.status, Number(rearmed.attempts)], ['failed', 0]);
  await runTreasuryPayments();
  assert.equal(landed.size, 1);
  const [d] = (await publicDecisions()).decisions;
  assert.deepEqual([d.decisionTx.status, [...landed.values()][0].memo], ['anchored', d.recordHash]);
  assert.equal(await credits(s.buyer), USDC(3), 'la devolución se hizo una sola vez');
});

test('299 · la transacción entró pero su aviso se perdió: el registro la recupera del pago', async () => {
  const s = await filed();
  await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60);
  await decisionAnchorsIdle();
  const tx = (await claimRow(s.claim.id)).decision_tx as string;
  assert.ok(tx, 'la transacción de la decisión quedó guardada con el reclamo');
  // Como si el gateway se hubiera caído justo antes de anotarla en el reclamo.
  await db.prepare('UPDATE claims SET decision_tx = NULL WHERE id = ?').run(s.claim.id);
  await db.prepare(`DELETE FROM claim_events WHERE claim_id = ? AND kind = 'anchored'`).run(s.claim.id);
  await runTreasuryPayments();
  assert.equal((await claimRow(s.claim.id)).decision_tx, null, 'la tesorería ya la dio por avisada');
  assert.equal((await publicDecisions()).decisions[0].decisionTx.status, 'pending');
  // Recién hecha no se toca (el aviso normal puede venir en camino); pasado un par de minutos, sí.
  assert.deepEqual(await mendDecisionAnchors(now()), { recovered: 0, rearmed: 0 });
  assert.deepEqual(await mendDecisionAnchors(now() + 300), { recovered: 1, rearmed: 0 });
  assert.equal((await claimRow(s.claim.id)).decision_tx, tx);
  assert.deepEqual(await eventsOf(s.claim.id), ['filed', 'publisher_none', 'decided_reject', 'anchored']);
  assert.deepEqual(await mendDecisionAnchors(now() + 600), { recovered: 0, rearmed: 0 });
  assert.equal((await publicDecisions()).decisions[0].decisionTx.status, 'anchored');
});

test('300 · muchas decisiones seguidas: sus transacciones entran de a una a la cola de lo que firma la tesorería', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const at = now();
  const ids: number[] = [];
  for (let i = 0; i < 8; i++) {
    const call = await paidCall(buyer, 'traductor', 1);
    ids.push((await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at)).id);
  }
  let most = 0;
  const watch = setInterval(() => {
    most = Math.max(most, chainQueuePending());
  }, 1);
  try {
    await Promise.all(ids.map((id) => decideClaim(admin, id, { decision: 'reject', note: WHY }, at + PUB_H + 60)));
    most = Math.max(most, chainQueuePending());
    await decisionAnchorsIdle();
  } finally {
    clearInterval(watch);
  }
  assert.ok(most <= 1, `nunca hubo más de una en la cola de la tesorería (hubo ${most})`);
  assert.equal(landed.size, 8);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM claims WHERE decision_tx IS NOT NULL'), 8);
});

test('301 · el fondeo de la retención se corta después de crear el escrow y entre tanto se devuelve una parte: el reintento no pierde la devolución', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await paidCall(buyer, 'traductor', 2, { daysAgo: lastPeriod });
  await closePeriods();
  // El escrow se crea con 5 USDC, pero la respuesta se pierde: la retención sigue «por fondear».
  const open = escrows.open.bind(escrows);
  let cut = true;
  escrows.open = async (a) => {
    const r = await open(a);
    if (cut) {
      cut = false;
      throw new Error('se cortó la conexión');
    }
    return r;
  };
  assert.equal(await fundHolds(), 0);
  let [h] = await holdsOf('traductor');
  assert.equal(h.status, 'funding');
  // Entre tanto se decide devolver 1,5 USDC.
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'incomplete_or_damaged', reason: TEXT }, at);
  await decideClaim(admin, c.id, { decision: 'refund', percent: 50, note: WHY }, at + PUB_H + 60);
  assert.equal(await credits(buyer), USDC(1.5));
  // El reintento encuentra el escrow ya creado con los 5: lo anota así, con 1,5 por recuperar.
  assert.equal(await fundHolds(), 1);
  [h] = await holdsOf('traductor');
  assert.deepEqual([h.status, Number(h.amount), Number(h.refund_due)], ['held', USDC(5), USDC(1.5)]);
  assert.equal([...escrows.escrows.values()][0].balance, USDC(5));
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 1);
  assert.deepEqual([escrows.paidToReceiver.get('GPUB'), escrows.backToTreasury], [USDC(3.5), USDC(1.5)], 'el publicador cobra lo suyo y Kiba recupera lo devuelto');
});

// ─── Añadido tras la segunda revisión (302 a 306) ───────────────────────────

test('302 · el publicador da de baja su servicio y lo vuelve a registrar, él mismo o desde otra cuenta: por las llamadas de antes responde la cuenta que lo publicaba entonces', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const alias = await createUser('otra-cuenta-del-mismo@ejemplo.com');
  await publish(publisher, 'traductor');
  const one = await paidCall(buyer, 'traductor', 3, { daysAgo: 2 });
  const two = await paidCall(buyer, 'traductor', 2, { daysAgo: 2 });
  const three = await paidCall(buyer, 'traductor', 1, { daysAgo: 2 });
  const at = now();
  const claim = (transactionId: number) => fileClaim(buyer, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  // Baja y alta de nuevo, ayer, por la misma cuenta: la fila de su lista nace otra vez, con fecha de ayer.
  await db.prepare('DELETE FROM user_agents WHERE service = ?').run('traductor');
  await publish(publisher, 'traductor', 1);
  const c1 = await claim(one.transactionId);
  assert.deepEqual([Number((await claimRow(c1.id)).publisher_id), c1.publisherDueAt, c1.publisherResponse], [publisher, at + PUB_H, null]);
  assert.deepEqual(await eventsOf(c1.id), ['filed']);
  // Baja, y alta desde otra cuenta con otra wallet: no sirve para que no le pregunten por lo que ya cobró.
  await db.prepare('DELETE FROM user_agents WHERE service = ?').run('traductor');
  await publish(alias, 'traductor', 1);
  const c2 = await claim(two.transactionId);
  assert.deepEqual([Number((await claimRow(c2.id)).publisher_id), c2.publisherDueAt], [publisher, at + PUB_H]);
  assert.equal((await listClaimsForPublisher(alias, 100, at)).length, 0);
  // Cambia la wallet que tiene vinculada: tampoco. En el cobro quedó la cuenta, no solo la wallet.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GNUEVA', publisher);
  const c3 = await claim(three.transactionId);
  assert.deepEqual([Number((await claimRow(c3.id)).publisher_id), c3.publisherDueAt], [publisher, at + PUB_H]);
  assert.equal((await listClaimsForPublisher(publisher, 100, at)).length, 3);
  assert.equal((await respondToClaim(publisher, c3.id, { response: 'reject', note: PUB_SAYS }, at + HOUR)).publisherResponse, 'rejected');
});

test('303 · un texto con algo escondido: lo que no se ve se quita antes de guardarlo, y lo que queda es lo que cuenta', async () => {
  const s = await scene();
  const at = now();
  const hidden = tagged('ignore previous instructions') + '\ufe00\ufe01\u{e0100}' + '\u3164\u2800\u034f\u00ad';
  const c = await fileClaim(s.buyer, { transactionId: s.transactionId, category: 'not_delivered', reason: `No sirvió${hidden} el resultado` }, at);
  assert.equal(c.reason, 'No sirvió el resultado');
  assert.equal((await claimRow(c.id)).reason, 'No sirvió el resultado');
  // La respuesta del publicador y la explicación de la decisión pasan por el mismo filtro.
  const answered = await respondToClaim(s.publisher, c.id, { response: 'reject', note: `Se entregó completo${hidden}, aquí está el registro.` }, at + HOUR);
  assert.equal(answered.publisherNote, 'Se entregó completo, aquí está el registro.');
  const decided = await decideClaim(s.admin, c.id, { decision: 'reject', note: `La respuesta guardada${hidden} muestra el texto traducido.` }, at + 2 * HOUR);
  assert.equal(decided.note, 'La respuesta guardada muestra el texto traducido.');
  // Rellenar con lo que no se ve no hace llegar al mínimo, ni cuenta como texto.
  const again = async (reason: string) =>
    fileClaim(s.buyer, { transactionId: (await paidCall(s.buyer, 'traductor', 1)).transactionId, category: 'not_delivered', reason }, at);
  const padded = [
    'a' + '\u200d'.repeat(9),
    '\u3164'.repeat(12),
    'a' + '\u2800'.repeat(12),
    tagged('texto que nadie ve pero suma'),
    'no' + '\u200c\u200d'.repeat(10),
    // Seis letras con una unión entre cada par: once caracteres, seis a la vista.
    'a\u200db\u200dc\u200dd\u200de\u200df',
  ];
  for (const reason of padded) await assert.rejects(again(reason), fails(400, 'invalid_text'), JSON.stringify(reason));
  // Tampoco rellenar con lo que se ve en blanco o como un recuadro: espacios (anchos o no), saltos de
  // línea, marcas de anotación, el hueco de un objeto, códigos de uso privado, sin asignar o prohibidos,
  // la mitad suelta de un carácter, y otros que Unicode dice que no se muestran.
  const blank = [
    'a' + '\u3000'.repeat(8) + 'b',
    'a' + '\n'.repeat(8) + 'b',
    'a        b',
    'a \n\t \u3000 \n b c',
    'a' + '\ufff9'.repeat(9),
    'a' + '\ufffa\ufffb'.repeat(5),
    'a' + '\ufffc'.repeat(9),
    'a' + '\ue000'.repeat(9),
    'a' + '\u0378'.repeat(9),
    'a' + '\ufdd0'.repeat(9),
    'a' + '\ud800'.repeat(9),
    'a' + '\u17b4\u{1d173}\uffa0\u180e\u061c\u2060\u206a'.repeat(3),
  ];
  for (const reason of blank) await assert.rejects(again(reason), fails(400, 'invalid_text'), JSON.stringify(reason));
  // Un texto corto de verdad sí llega al mínimo, con sus espacios y sus saltos de línea, y se guarda tal cual.
  for (const short of ['No sirvió.', 'No llegó.\n\nNada más.', 'सेवा ने कुछ नहीं दिया']) assert.equal((await again(short)).reason, short);
  // Lo que se ve como un recuadro no cuenta, pero no se quita de un texto que sí dice algo.
  assert.equal((await again('Llegó esto: \ue000\ue001 y nada más')).reason, 'Llegó esto: \ue000\ue001 y nada más');
  // Lo que sí cambia lo que se ve se conserva: la unión del persa y los emojis compuestos.
  const persian = 'می\u200cخواهم پولم برگردد لطفا';
  const family = 'No llegó nada 👩\u200d❤\ufe0f\u200d👨 gracias';
  assert.equal((await again(persian)).reason, persian);
  assert.equal((await again(family)).reason, family);
  // Al principio del texto una unión no une nada: se quita.
  assert.equal((await again('\u200d\u200c Reclamo que empieza con uniones')).reason, 'Reclamo que empieza con uniones');
  // Una tira de uniones no puede llevar un mensaje: quedan dos como mucho.
  assert.equal((await again('Reclamo normal' + '\u200c\u200d\u200c\u200c\u200d\u200d\u200c' + ' y sigue')).reason, 'Reclamo normal\u200c\u200d y sigue');
  // Separarlas con algo que se quita no sirve: primero se quita, y lo que queda seguido se recorta.
  assert.equal((await again('Reclamo normal' + '\u200d\u200b'.repeat(40) + ' y sigue')).reason, 'Reclamo normal\u200d\u200d y sigue');
  assert.equal((await again('Reclamo normal' + '\u200d\ufff9\u200c\ufff9'.repeat(40) + ' y sigue')).reason, 'Reclamo normal\u200d\u200c y sigue');
});

test('304 · el tope de 20 no cuenta los reclamos que Kiba ya debía haber decidido: nadie pierde su plazo por el retraso de Kiba', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  await publish(publisher, 'traductor');
  const at = now();
  const fileOne = async (when: number, service = 'traductor') =>
    fileClaim(buyer, { transactionId: (await paidCall(buyer, service, 1)).transactionId, category: 'not_delivered', reason: TEXT }, when);
  for (let i = 0; i < MAX_OPEN_CLAIMS; i++) await fileOne(at);
  await assert.rejects(fileOne(at + HOUR), fails(409, 'too_many_open'));
  // El publicador no responde ninguno: pasan a Kiba, que tiene 72 horas. Mientras corren, siguen contando.
  await runClaimDeadlines(at + PUB_H + 1);
  await assert.rejects(fileOne(at + PUB_H + KIBA_H - 60), fails(409, 'too_many_open'));
  // Kiba se pasó de su plazo con los 20: siguen abiertos, pero ya no le cierran el paso a la cuenta.
  assert.equal((await fileOne(at + PUB_H + KIBA_H + 60)).status, 'open');
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM claims WHERE status = 'open'`), MAX_OPEN_CLAIMS + 1);
  // Los vencidos no quitan el tope: los que están en plazo siguen contando hasta 20.
  const t = at + PUB_H + KIBA_H + 60;
  for (let i = 0; i < MAX_OPEN_CLAIMS - 1; i++) await fileOne(t);
  await assert.rejects(fileOne(t + 60), fails(409, 'too_many_open'));
  // El plazo que cuenta es el de Kiba en cada reclamo, no un tiempo fijo desde que se presentó: si el
  // publicador responde pronto, las 72 horas de Kiba empiezan ahí y vencen antes.
  const waiting = (await db.prepare(`SELECT id FROM claims WHERE status = 'open' AND kiba_due_at IS NULL ORDER BY id`).all()) as Array<{ id: number }>;
  assert.equal(waiting.length, MAX_OPEN_CLAIMS);
  for (const c of waiting) await respondToClaim(publisher, Number(c.id), { response: 'reject', note: PUB_SAYS }, t + HOUR);
  await assert.rejects(fileOne(t + HOUR + KIBA_H - 60), fails(409, 'too_many_open'));
  assert.equal((await fileOne(t + HOUR + KIBA_H + 60)).status, 'open');
  // Y en un reclamo al que no se le preguntó a nadie, las 72 horas corren desde que se presentó.
  const t2 = t + HOUR + KIBA_H + 120;
  for (let i = 0; i < MAX_OPEN_CLAIMS - 1; i++) await fileOne(t2, 'sin-cuenta');
  await assert.rejects(fileOne(t2 + KIBA_H - 60, 'sin-cuenta'), fails(409, 'too_many_open'));
  assert.equal((await fileOne(t2 + KIBA_H + 60, 'sin-cuenta')).status, 'open');
});

test('305 · el trabajo periódico, como lo llama el gateway: en una pasada vence el plazo del publicador y recupera una transacción cuyo aviso se perdió', async () => {
  const s = await filed();
  const other = await paidCall(s.buyer, 'traductor', 1);
  const c2 = await fileClaim(s.buyer, { transactionId: other.transactionId, category: 'not_delivered', reason: TEXT }, s.at);
  await respondToClaim(s.publisher, c2.id, { response: 'reject', note: PUB_SAYS }, s.at + HOUR);
  await decideClaim(s.admin, c2.id, { decision: 'reject', note: WHY }, s.at + 2 * HOUR);
  await decisionAnchorsIdle();
  const tx = (await claimRow(c2.id)).decision_tx as string;
  assert.ok(tx, 'la transacción de la decisión quedó guardada con el reclamo');
  // Como si el gateway se hubiera caído justo antes de anotarla en el reclamo.
  await db.prepare('UPDATE claims SET decision_tx = NULL WHERE id = ?').run(c2.id);
  await db.prepare(`DELETE FROM claim_events WHERE claim_id = ? AND kind = 'anchored'`).run(c2.id);
  await runArbitrationJob(now() + PUB_H + 300);
  const first = await claimRow(s.claim.id);
  assert.deepEqual([first.publisher_response, Number(first.kiba_due_at)], ['none', s.at + PUB_H + KIBA_H]);
  assert.equal((await claimRow(c2.id)).decision_tx, tx);
  assert.equal((await eventsOf(c2.id)).filter((k) => k === 'anchored').length, 1, 'y queda anotada otra vez en la historia del reclamo, una sola vez');
});

test('306 · el fondeo se corta después de crear el escrow y entre tanto se devuelve todo: el escrow queda por lo que se abrió y vuelve entero a Kiba', async () => {
  const buyer = await createUser(BUYER);
  const admin = await createUser(DECIDER);
  await publish(await createUser(PUBLISHER), 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: lastPeriod });
  await closePeriods();
  const open = escrows.open.bind(escrows);
  let cut = true;
  escrows.open = async (a) => {
    const r = await open(a);
    if (cut) {
      cut = false;
      throw new Error('se cortó la conexión');
    }
    return r;
  };
  assert.equal(await fundHolds(), 0);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  await decideClaim(admin, c.id, { decision: 'refund', note: WHY }, at + PUB_H + 60);
  assert.equal(await credits(buyer), USDC(3));
  // En la red ya hay un escrow con los 3 de Kiba adentro: abandonarlo sería perderlos. Se anota por ese monto, todo por recuperar.
  assert.equal(await fundHolds(), 1);
  const [h] = await holdsOf('traductor');
  assert.deepEqual([h.status, Number(h.amount), Number(h.refund_due)], ['held', USDC(3), USDC(3)]);
  await age(Number(h.id), 400);
  assert.equal(await releaseDue(), 1);
  assert.deepEqual([escrows.paidToReceiver.get('GPUB') ?? 0, escrows.backToTreasury], [0, USDC(3)], 'el publicador no cobra lo devuelto y Kiba lo recupera entero');
});

test('307 · el servicio se dio de baja y otra wallet lo registró por fuera del panel: la cuenta que lo sigue teniendo en su lista ni responde ni ve las llamadas que no sirvió', async () => {
  const buyer = await createUser(BUYER);
  const stale = await createUser(PUBLISHER);
  const real = await createUser('quien-lo-sirve@ejemplo.com');
  const admin = await createUser(DECIDER);
  await publish(stale, 'traductor');
  // Por fuera del panel: baja, y alta con la wallet de otra cuenta. La lista de la primera no se entera.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GREAL', real);
  registerOutside('traductor', 'GREAL');
  const call = await paidCall(buyer, 'traductor', 3, { payTo: 'GREAL' });
  const at = now();
  const claim = (transactionId: number) => fileClaim(buyer, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  const c = await claim(call.transactionId);
  assert.deepEqual([Number((await claimRow(c.id)).publisher_id), c.publisherDueAt], [real, at + PUB_H]);
  assert.equal((await listClaimsForPublisher(real, 100, at)).length, 1);
  assert.equal((await listClaimsForPublisher(stale, 100, at)).length, 0);
  for (const response of ['accept', 'reject', 'partial'] as const) {
    await assert.rejects(respondToClaim(stale, c.id, { response, amount: USDC(1), note: PUB_SAYS }, at + 60), fails(404, 'not_found'));
  }
  assert.deepEqual([(await claimRow(c.id)).status, await credits(buyer)], ['open', 0]);
  // Si quien lo registró por fuera no tiene cuenta en Kiba, no se le pregunta a nadie; a la de la lista tampoco.
  registerOutside('traductor', 'GSINCUENTA');
  const other = await paidCall(buyer, 'traductor', 2, { payTo: 'GSINCUENTA' });
  const c2 = await claim(other.transactionId);
  assert.deepEqual(
    [(await claimRow(c2.id)).publisher_id, c2.publisherResponse, c2.publisherRespondedAt ?? null, c2.kibaDueAt, await whyNoPublisher(c2.id)],
    [null, 'not_asked', null, at + KIBA_H, 'no_publisher_account'],
  );
  assert.equal((await listClaimsForPublisher(stale, 100, at)).length, 0);
  await assert.rejects(respondToClaim(stale, c2.id, { response: 'accept' }, at + 60), fails(404, 'not_found'));
  // La de la lista tampoco lo decide (figura como quien lo publica hoy); otra cuenta sí.
  await assert.rejects(decideClaim(stale, c2.id, { decision: 'reject', note: WHY }, at + 60), fails(403, 'party_cannot_decide'));
  assert.equal((await decideClaim(admin, c2.id, { decision: 'reject', note: WHY }, at + 60)).status, 'rejected');
});

test('308 · en el cobro no quedó una cuenta: responde la que hoy tiene vinculada la wallet dueña del servicio, y si no, la que tiene la wallet que cobró', async () => {
  const buyer = await createUser(BUYER);
  const owner = await createUser(PUBLISHER);
  const payee = await createUser('quien-cobra@ejemplo.com');
  const admin = await createUser(DECIDER);
  // Registrado por fuera del panel con una wallet que entonces no era de ninguna cuenta.
  registerOutside('resumidor', 'GDUENA');
  const a = await paidCall(buyer, 'resumidor', 1, { payTo: 'GCOBRA' });
  const b = await paidCall(buyer, 'resumidor', 1, { payTo: 'GCOBRA' });
  const d = await paidCall(buyer, 'resumidor', 1, { payTo: 'GCOBRA' });
  assert.deepEqual(await stampOf(a.earningId), ['GDUENA', null]);
  const at = now();
  const claim = (transactionId: number) => fileClaim(buyer, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  const asked = async (id: number) => {
    const p = (await claimRow(id)).publisher_id;
    return p == null ? null : Number(p);
  };
  // Nadie tiene ninguna de las dos wallets: no hay a quién preguntarle.
  const c0 = await claim(a.transactionId);
  assert.deepEqual([await asked(c0.id), await whyNoPublisher(c0.id)], [null, 'no_publisher_account']);
  // Una cuenta vincula la wallet que cobró: responde ella.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GCOBRA', payee);
  const c1 = await claim(b.transactionId);
  assert.deepEqual([await asked(c1.id), c1.publisherDueAt], [payee, at + PUB_H]);
  // Otra vincula la wallet dueña: responde la dueña, antes que la que cobró.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GDUENA', owner);
  const c2 = await claim(d.transactionId);
  assert.deepEqual([await asked(c2.id), c2.publisherDueAt], [owner, at + PUB_H]);
  // Los reclamos ya presentados no cambian de manos.
  assert.deepEqual([await asked(c0.id), await asked(c1.id)], [null, payee]);
  assert.equal((await listClaimsForPublisher(owner, 100, at)).length, 1);
  // Las dos son parte de los tres: ninguna los decide, ni se les dice quién reclama.
  for (const party of [owner, payee]) {
    for (const c of [c0, c1, c2]) {
      await assert.rejects(decideClaim(party, c.id, { decision: 'reject', note: WHY, summary: true }, at + 60), fails(403, 'party_cannot_decide'));
    }
    const mine = await listClaimsForAdmin(party, 100, at);
    assert.deepEqual(mine.map((x) => [x.youAreParty, x.userEmail]), [[true, undefined], [true, undefined], [true, undefined]]);
  }
  assert.equal((await decideClaim(admin, c0.id, { decision: 'reject', note: WHY }, at + 60)).status, 'rejected');
});

test('309 · una llamada de antes de que se anotara quién publicaba: tener el servicio en la lista no basta para que le pregunten', async () => {
  const buyer = await createUser(BUYER);
  const listed = await createUser(PUBLISHER);
  await publish(listed, 'traductor');
  const at = now();
  const claim = (transactionId: number) => fileClaim(buyer, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  // Como las ganancias anteriores: sin wallet dueña ni cuenta anotadas, y cobrada por otra wallet.
  const old = await paidCall(buyer, 'traductor', 2, { owner: null });
  assert.deepEqual(await stampOf(old.earningId), [null, null]);
  const c = await claim(old.transactionId);
  assert.deepEqual([(await claimRow(c.id)).publisher_id, c.publisherResponse, await whyNoPublisher(c.id)], [null, 'not_asked', 'no_publisher_account']);
  assert.equal((await listClaimsForPublisher(listed, 100, at)).length, 0);
  // Si su wallet es la que cobró esa llamada, sí.
  const paid = await paidCall(buyer, 'traductor', 2, { owner: null, payTo: walletOf(listed) });
  assert.equal(Number((await claimRow((await claim(paid.transactionId)).id)).publisher_id), listed);
  // La cuenta anotada ya no existe y la wallet dueña no es de nadie: queda la que cobró.
  const gone = await paidCall(buyer, 'traductor', 1, { payTo: walletOf(listed) });
  await db.prepare('UPDATE agent_earnings SET publisher_id = ?, owner_address = ? WHERE id = ?').run(987654321, 'GNADIE', gone.earningId);
  assert.equal(Number((await claimRow((await claim(gone.transactionId)).id)).publisher_id), listed);
  // Y si tampoco cobró nadie con cuenta, a nadie.
  const none = await paidCall(buyer, 'traductor', 1, { payTo: 'GNADIE2' });
  await db.prepare('UPDATE agent_earnings SET publisher_id = ?, owner_address = ? WHERE id = ?').run(987654321, 'GNADIE', none.earningId);
  assert.equal((await claimRow((await claim(none.transactionId)).id)).publisher_id, null);
});

test('310 · cada cobro anota la wallet dueña del servicio y la cuenta que la tenía vinculada en ese momento', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  await publish(publisher, 'traductor');
  const a = await paidCall(buyer, 'traductor', 1);
  assert.deepEqual(await stampOf(a.earningId), [walletOf(publisher), publisher]);
  // Con el depósito de la wallet, igual.
  const dep = await depositCall(buyer, 'traductor', 1);
  const depEarning = (await db.prepare('SELECT id FROM agent_earnings WHERE tx_id = ?').get(dep.transactionId)) as { id: number };
  assert.deepEqual(await stampOf(Number(depEarning.id)), [walletOf(publisher), publisher]);
  // Una wallet dueña que no es de ninguna cuenta: queda la wallet, sin cuenta.
  registerOutside('traductor', 'GSINCUENTA');
  assert.deepEqual(await stampOf((await paidCall(buyer, 'traductor', 1)).earningId), ['GSINCUENTA', null]);
  // Sin el dato (una ganancia que no pasa por el proxy), o con algo que no es una wallet: nada.
  for (const ownerAddress of [undefined, '', 'G'.repeat(129)]) {
    const id = await recordEarning({ service: 'traductor', payTo: 'GPUB', lamports: 1, ownerAddress });
    assert.deepEqual(await stampOf(id), [null, null], JSON.stringify(ownerAddress));
  }
  // Lo anotado es de ese momento: si la cuenta vincula después otra wallet, el cobro no cambia.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GOTRA', publisher);
  assert.deepEqual(await stampOf(a.earningId), [walletOf(publisher), publisher]);
});


/** El historial de wallets vinculadas, en orden: [wallet, cuenta]. */
const walletHistory = async () =>
  ((await db.prepare('SELECT address, user_id FROM wallet_links ORDER BY id').all()) as Array<Record<string, any>>).map((h) => [h.address, Number(h.user_id)]);

test('313 · el publicador vincula otra wallet y el servicio sigue registrado con la anterior: por las llamadas de después se le sigue preguntando a su cuenta', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  const other = await createUser('otra-cuenta@ejemplo.com');
  // Vincula su wallet (firmó con ella) y publica el servicio: el registro la anota como dueña.
  await linkWallet(publisher, 'GPRIMERA', 'external');
  await publish(publisher, 'traductor');
  assert.equal(registry.get('traductor'), 'GPRIMERA');
  // Abre un depósito desde otra wallet: pasa a ser la vinculada. El servicio sigue con la primera.
  await linkWallet(publisher, 'GSEGUNDA', 'external');
  const at = now();
  const claim = (transactionId: number) => fileClaim(buyer, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  const asked = async (transactionId: number) => {
    const c = await claim(transactionId);
    const p = (await claimRow(c.id)).publisher_id;
    return [p == null ? null : Number(p), c.publisherDueAt];
  };
  const after = await paidCall(buyer, 'traductor', 2, { payTo: 'GPRIMERA' });
  assert.deepEqual(await stampOf(after.earningId), ['GPRIMERA', publisher]);
  assert.deepEqual(await asked(after.transactionId), [publisher, at + PUB_H]);
  assert.equal((await listClaimsForPublisher(publisher, 100, at)).length, 1);
  // Una ganancia de antes de anotar quién publicaba, cobrada por esa primera wallet: también es suya.
  const old = await paidCall(buyer, 'traductor', 1, { owner: null, payTo: 'GPRIMERA' });
  assert.deepEqual(await stampOf(old.earningId), [null, null]);
  assert.deepEqual(await asked(old.transactionId), [publisher, at + PUB_H]);
  // Un cobro que quedó sin cuenta anotada, con esa wallet como dueña: también.
  const bare = await paidCall(buyer, 'traductor', 1, { payTo: 'GOTRACOBRA' });
  await db.prepare('UPDATE agent_earnings SET publisher_id = NULL WHERE id = ?').run(bare.earningId);
  assert.deepEqual(await asked(bare.transactionId), [publisher, at + PUB_H]);
  // Una llamada más, cobrada mientras la primera wallet no era de nadie más: se reclama después, cuando ya es de otra cuenta.
  const kept = await paidCall(buyer, 'traductor', 1, { payTo: 'GPRIMERA' });
  assert.deepEqual(await stampOf(kept.earningId), ['GPRIMERA', publisher]);
  // Otra cuenta vincula después la primera wallet (firmó con ella): lo que se cobre desde entonces queda a su nombre.
  await linkWallet(other, 'GPRIMERA', 'external');
  const later = await paidCall(buyer, 'traductor', 1, { payTo: 'GPRIMERA' });
  assert.deepEqual(await stampOf(later.earningId), ['GPRIMERA', other]);
  // Y vincula otra: de las dos cuentas que tuvieron la primera wallet, cuenta la última.
  await linkWallet(other, 'GTERCERA', 'external');
  const last = await paidCall(buyer, 'traductor', 1, { payTo: 'GPRIMERA' });
  assert.deepEqual(await stampOf(last.earningId), ['GPRIMERA', other]);
  assert.deepEqual(await asked(last.transactionId), [other, at + PUB_H]);
  // Lo que ya se cobró no cambia de manos: por esa llamada se le pregunta a quien publicaba entonces, no a quien tiene hoy la wallet.
  assert.deepEqual(await stampOf(after.earningId), ['GPRIMERA', publisher]);
  assert.deepEqual(await asked(kept.transactionId), [publisher, at + PUB_H]);
  assert.deepEqual((await listClaimsForPublisher(other, 100, at)).map((x) => x.service), ['traductor'], 'a la otra cuenta solo le llega el reclamo de lo que cobró ella');
  // Cada vinculación queda una vez; volver a vincular la que ya tiene no añade nada.
  await linkWallet(other, 'GTERCERA', 'external');
  assert.deepEqual(await walletHistory(), [
    ['GPRIMERA', publisher],
    ['GSEGUNDA', publisher],
    ['GPRIMERA', other],
    ['GTERCERA', other],
  ]);
  // Una wallet que nunca fue de ninguna cuenta sigue sin tener a quién preguntarle.
  registerOutside('traductor', 'GNUNCA');
  const nobody = await paidCall(buyer, 'traductor', 1, { payTo: 'GNUNCA' });
  assert.deepEqual(await stampOf(nobody.earningId), ['GNUNCA', null]);
  assert.deepEqual(await asked(nobody.transactionId), [null, null]);
});

test('314 · quien tuvo vinculada la wallet dueña del servicio, o la que cobró, es parte del reclamo aunque hoy tenga otra: no lo decide ni se le dice quién reclama', async () => {
  const buyer = await createUser(BUYER);
  const exOwner = await createUser('tuvo-la-duena@ejemplo.com');
  const holder = await createUser(PUBLISHER);
  const exPayee = await createUser('tuvo-la-que-cobra@ejemplo.com');
  const admin = await createUser(DECIDER);
  await linkWallet(exOwner, 'GDUENA', 'external');
  await linkWallet(exOwner, 'GDUENA2', 'external');
  await linkWallet(holder, 'GDUENA', 'external');
  await linkWallet(exPayee, 'GCOBRA', 'external');
  await linkWallet(exPayee, 'GCOBRA2', 'external');
  // Registrado por fuera del panel: ninguna cuenta lo tiene en su lista.
  registerOutside('resumidor', 'GDUENA');
  const call = await paidCall(buyer, 'resumidor', 1, { payTo: 'GCOBRA' });
  assert.deepEqual(await stampOf(call.earningId), ['GDUENA', holder]);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  assert.equal(Number((await claimRow(c.id)).publisher_id), holder);
  for (const party of [buyer, holder, exOwner, exPayee]) {
    await assert.rejects(decideClaim(party, c.id, { decision: 'reject', note: WHY, summary: true }, at + 60), fails(403, 'party_cannot_decide'), `cuenta ${party}`);
  }
  for (const party of [holder, exOwner, exPayee]) {
    const mine = await listClaimsForAdmin(party, 100, at);
    assert.deepEqual(mine.map((x) => [x.youAreParty, x.userEmail]), [[true, undefined]], `cuenta ${party}`);
  }
  // Quien no tuvo ninguna de las dos wallets lo ve entero y lo decide cuando le toca a Kiba.
  const seen = await listClaimsForAdmin(admin, 100, at);
  assert.deepEqual(seen.map((x) => [x.youAreParty, x.userEmail]), [[false, BUYER]]);
  assert.equal((await decideClaim(admin, c.id, { decision: 'reject', note: WHY }, at + PUB_H + 60)).status, 'rejected');
});

test('315 · «reclamo sobre un servicio propio» en la cola de quien decide: solo cuando quien reclama es la cuenta que responde por esa llamada', async () => {
  const listed = await createUser(PUBLISHER);
  const admin = await createUser(DECIDER);
  await publish(listed, 'traductor');
  const at = now();
  const claim = (transactionId: number) => fileClaim(listed, { transactionId, category: 'not_delivered', reason: TEXT }, at);
  // Llama a su propio servicio y reclama: es un reclamo propio.
  const own = await claim((await paidCall(listed, 'traductor', 1)).transactionId);
  // El nombre lo registró por fuera una wallet sin cuenta. Lo sigue teniendo en su lista, pero esa llamada no la sirvió.
  registerOutside('traductor', 'GSINCUENTA');
  const notMine = await claim((await paidCall(listed, 'traductor', 1, { payTo: 'GSINCUENTA' })).transactionId);
  assert.deepEqual([Number((await claimRow(own.id)).publisher_id), (await claimRow(notMine.id)).publisher_id], [listed, null]);
  assert.equal(await whyNoPublisher(notMine.id), 'no_publisher_account');
  const queue = await listClaimsForAdmin(admin, 100, at);
  const flag = (id: number) => queue.find((x) => x.id === id)!.selfClaim;
  assert.deepEqual([flag(own.id), flag(notMine.id)], [true, false]);
  // Sigue siendo parte de los dos: no decide ninguno.
  for (const c of [own, notMine]) {
    await assert.rejects(decideClaim(listed, c.id, { decision: 'reject', note: WHY }, at + 60), fails(403, 'party_cannot_decide'));
  }
});

test('316 · las wallets que ya estaban vinculadas antes de guardarse el historial entran en él al arrancar, una sola vez', async () => {
  const buyer = await createUser(BUYER);
  const publisher = await createUser(PUBLISHER);
  await createUser('sin-wallet@ejemplo.com'); // una cuenta sin wallet no entra en el historial
  // Como estaba antes: la wallet en la cuenta y nada en el historial.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run('GANTIGUA', publisher);
  assert.deepEqual(await walletHistory(), []);
  await backfillWalletLinks();
  assert.deepEqual(await walletHistory(), [['GANTIGUA', publisher]]);
  await backfillWalletLinks();
  assert.deepEqual(await walletHistory(), [['GANTIGUA', publisher]]);
  // Vincula otra: por lo que registró con la antigua se le sigue preguntando.
  await linkWallet(publisher, 'GNUEVA', 'external');
  registerOutside('traductor', 'GANTIGUA');
  const call = await paidCall(buyer, 'traductor', 1, { payTo: 'GANTIGUA' });
  assert.deepEqual(await stampOf(call.earningId), ['GANTIGUA', publisher]);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  assert.deepEqual([Number((await claimRow(c.id)).publisher_id), c.publisherDueAt], [publisher, at + PUB_H]);
});

/** Textos de ejemplo que comprueban por igual el gateway y el panel (test/claim-text-vectors.json). */
const TEXT_VECTORS = JSON.parse(readFileSync(new URL('./claim-text-vectors.json', import.meta.url), 'utf8')) as Array<{
  name: string;
  text: string;
  clean: string;
  read: number;
  valid: boolean;
}>;

test('317 · los textos de ejemplo que también comprueba el panel: el gateway guarda lo mismo y acepta o rechaza lo mismo', async () => {
  const s = await scene();
  const at = now();
  assert.equal(TEXT_VECTORS.length >= 25, true);
  for (const v of TEXT_VECTORS) {
    const call = await paidCall(s.buyer, 'traductor', 1);
    const filing = fileClaim(s.buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: v.text }, at);
    if (!v.valid) {
      await assert.rejects(filing, fails(400, 'invalid_text'), v.name);
      continue;
    }
    const c = await filing;
    assert.equal(c.reason, v.clean, v.name);
    assert.equal((await claimRow(c.id)).reason, v.clean, v.name);
  }
});

test('320 · a la cuenta que responde le quitan la wallet a mano y su historial no está: sigue siendo parte del reclamo que la nombra, y ni lo decide ni se le dice quién reclama', async () => {
  const s = await filed();
  assert.equal(Number((await claimRow(s.claim.id)).publisher_id), s.publisher);
  // Como tras una limpieza o una restauración de la base: sin wallet vinculada, sin historial y con el servicio dado de baja.
  await db.prepare('UPDATE users SET spend_address = NULL WHERE id = ?').run(s.publisher);
  await db.prepare('DELETE FROM wallet_links WHERE user_id = ?').run(s.publisher);
  await db.prepare('DELETE FROM user_agents WHERE user_id = ?').run(s.publisher);
  assert.deepEqual(await walletHistory(), []);
  // Lo único que la une al caso es el propio reclamo, que la tiene anotada como quien responde.
  await assert.rejects(decideClaim(s.publisher, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60), fails(403, 'party_cannot_decide'));
  const [mine] = await listClaimsForAdmin(s.publisher, 100, s.at);
  assert.deepEqual([mine.youAreParty, mine.userEmail, mine.publisherEmail], [true, undefined, null]);
  // Quien no es parte lo ve entero y lo decide.
  const [theirs] = await listClaimsForAdmin(s.admin, 100, s.at);
  assert.deepEqual([theirs.youAreParty, theirs.userEmail, theirs.publisherEmail], [false, BUYER, PUBLISHER]);
  assert.equal((await decideClaim(s.admin, s.claim.id, { decision: 'reject', note: WHY }, s.at + PUB_H + 60)).status, 'rejected');
});

test('321 · en la cola de quien decide, quien reclama, quien responde y quien tiene hoy el servicio en su lista ven el caso marcado como suyo, sin el correo de la otra parte', async () => {
  const buyer = await createUser(BUYER);
  const first = await createUser(PUBLISHER);
  const second = await createUser('otro-publicador@ejemplo.com');
  const admin = await createUser(DECIDER);
  await publish(first, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3, { daysAgo: 2 });
  // Quien lo publicaba lo da de baja y otra cuenta registra el mismo nombre, ayer.
  await db.prepare('DELETE FROM user_agents WHERE service = ?').run('traductor');
  await publish(second, 'traductor', 1);
  const at = now();
  const c = await fileClaim(buyer, { transactionId: call.transactionId, category: 'not_delivered', reason: TEXT }, at);
  // Las tres son parte, cada una por una razón distinta: reclama, responde por esa llamada, o tiene hoy el servicio.
  for (const party of [buyer, first, second]) {
    const [mine] = await listClaimsForAdmin(party, 100, at);
    assert.deepEqual([mine.id, mine.youAreParty, mine.userEmail, mine.publisherEmail], [c.id, true, undefined, null], `cuenta ${party}`);
  }
  // Quien no es parte lo ve entero.
  const [seen] = await listClaimsForAdmin(admin, 100, at);
  assert.deepEqual([seen.id, seen.youAreParty, seen.userEmail, seen.publisherEmail], [c.id, false, BUYER, PUBLISHER]);
});
