// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair, scValToNative } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { recordEarning } from '../src/settlement';
import { closePeriods, createClaim, fundHolds, resolveClaim, setHoldBackend, type HoldBackend } from '../src/retention';
import { KIBA_PAY_REF } from '../src/kiba-pay';
import { callAndStore } from '../src/results';
import type { callOnBehalf } from '../src/proxy';
import { isServiceFault } from '../src/reputation';
import {
  MAX_ENTRIES,
  MAX_WEEKS,
  UsageContractError,
  WEEK_SECS,
  batchIdOf,
  buildBatchParts,
  entryToScVal,
  parseBatchId,
  prepareUsage,
  runUsageJob,
  sendPendingUsage,
  setUsageChain,
  usageEnabled,
  weekOf,
  type BatchEntry,
  type CountedCall,
  type UsageChain,
} from '../src/usage';

const USDC = (n: number) => Math.round(n * 1e7);
const now = () => Math.floor(Date.now() / 1000);
const wallet = () => Keypair.random().publicKey();

/** Escrow mínimo: guarda lo que se fondea. */
class FakeEscrows implements HoldBackend {
  opened: number[] = [];
  async ready() {}
  async open(a: { amount: number }) {
    this.opened.push(a.amount);
    return { escrowId: `C${this.opened.length}#0` };
  }
  async release() {}
  async resolve() {}
}

/** Contrato de uso en memoria, con las reglas que importan aquí: no acepta repetidos. */
class FakeUsage implements UsageChain {
  batches = new Map<string, { service: string; entries: BatchEntry[]; callsHash: string }>();
  refunds = new Map<string, { service: string; client: string | null; amount: bigint; week: number }>();
  fail = false;
  /** Simula que el envío entró pero el gateway no alcanzó a enterarse. */
  loseAnswer = false;
  async recordBatch(a: { service: string; batchId: bigint; entries: BatchEntry[]; callsHash: string }) {
    if (this.fail) throw new Error('RPC no responde');
    const key = a.batchId.toString();
    if (this.batches.has(key)) throw new UsageContractError(1, 'lote repetido');
    this.batches.set(key, { service: a.service, entries: a.entries, callsHash: a.callsHash });
    if (this.loseAnswer) throw new Error('se cortó la conexión');
    return `tx-batch-${key}`;
  }
  async recordRefund(a: { service: string; client: string | null; amount: bigint; claimId: bigint; week: number }) {
    if (this.fail) throw new Error('RPC no responde');
    const key = a.claimId.toString();
    if (this.refunds.has(key)) throw new UsageContractError(6, 'reclamo repetido');
    this.refunds.set(key, { service: a.service, client: a.client, amount: a.amount, week: a.week });
    return `tx-refund-${key}`;
  }
}

let chain: FakeUsage;
let escrows: FakeEscrows;

before(async () => {
  await initDb();
});

after(async () => {
  setHoldBackend(null);
  setUsageChain(null);
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  chain = new FakeUsage();
  escrows = new FakeEscrows();
  setUsageChain(chain);
  setHoldBackend(escrows);
});

async function createUser(email: string, spendAddress: string | null = null): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, spend_address, created_at) VALUES (?, 'x', 0, ?, ?) RETURNING id`)
    .run(email, spendAddress, now());
  return Number(r.lastInsertRowid);
}

/** Una llamada pagada con créditos: su movimiento y su ganancia. */
async function paidCall(a: { userId: number; service: string; payTo: string; lamports: number; callId?: string; at?: number }) {
  const t = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'debit', ?, ?, '{}', ?) RETURNING id`)
    .run(a.userId, a.lamports, a.service, now());
  const transactionId = Number(t.lastInsertRowid);
  const earningId = await recordEarning({
    service: a.service,
    payTo: a.payTo,
    lamports: a.lamports,
    paidBy: { userId: a.userId, transactionId, paidWith: 'credit' },
    callId: a.callId,
  });
  if (a.at != null) await db.prepare('UPDATE agent_earnings SET created_at = ? WHERE id = ?').run(a.at, earningId);
  return { transactionId, earningId };
}

/** Cierra y fondea todo lo pendiente (por volumen: entra de inmediato). */
async function retainAll() {
  await closePeriods(now() + 8 * 86_400);
  await fundHolds();
}

const call = (i: number, o: Partial<CountedCall> = {}): CountedCall => ({
  earningId: i,
  callId: `res_${i}`,
  client: null,
  createdAt: 2_970 * WEEK_SECS + 10,
  amount: 100,
  ...o,
});

// ─── Número de lote (DR-14) ──────────────────────────────────────────────────

test('batchIdOf: tipo, fila y parte no chocan y se pueden leer de vuelta', () => {
  assert.notEqual(batchIdOf('hold', 15, 0), batchIdOf('pay', 15, 0));
  assert.notEqual(batchIdOf('hold', 15, 0), batchIdOf('hold', 15, 1));
  assert.equal(batchIdOf('hold', 1, 0), (1n << 56n) | (1n << 16n));
  assert.deepEqual(parseBatchId(batchIdOf('pay', 123_456, 7)), { kind: 'pay', refId: 123_456, part: 7 });
  // Cabe en un u64.
  assert.ok(batchIdOf('pay', 2 ** 40 - 1, 65_535) < 1n << 64n);
  assert.throws(() => batchIdOf('hold', 2 ** 40, 0), /fuera de rango/);
  assert.throws(() => batchIdOf('hold', 1, 65_536), /fuera de rango/);
});

// ─── Partir una tanda ───────────────────────────────────────────────────────

test('buildBatchParts: junta por cliente y semana, con el bruto y los anónimos aparte', () => {
  const [a, b] = [wallet(), wallet()].sort();
  const w = 2_970;
  const parts = buildBatchParts([
    call(1, { client: b, amount: 300 }),
    call(2, { client: a, amount: 100 }),
    call(3, { client: a, amount: 150 }),
    call(4, { client: a, amount: 50, createdAt: (w - 1) * WEEK_SECS + 5 }),
    call(5, { client: null, amount: 70 }),
    call(6, { client: 'no-es-una-wallet', amount: 30 }), // dirección inválida: cuenta como anónima
    call(7, { client: a, amount: 0 }), // no es una llamada pagada
  ]);
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0].entries, [
    { client: a, week: w - 1, calls: 1, volume: '50' },
    { client: null, week: w, calls: 2, volume: '100' },
    { client: a, week: w, calls: 2, volume: '250' },
    { client: b, week: w, calls: 1, volume: '300' },
  ]);
  assert.equal(parts[0].calls, 6);
  assert.equal(parts[0].volume, 700n);
  assert.deepEqual([...parts[0].earningIds].sort(), [1, 2, 3, 4, 5, 6]);
  const ids = ['res_1', 'res_2', 'res_3', 'res_4', 'res_5', 'res_6'].sort().join('\n');
  assert.equal(parts[0].callsHash, createHash('sha256').update(ids).digest('hex'));
});

test('buildBatchParts: el resultado no depende del orden de llegada', () => {
  const clients = Array.from({ length: 5 }, wallet);
  const calls = clients.flatMap((c, i) => [call(i * 2, { client: c }), call(i * 2 + 1, { client: c, createdAt: 2_969 * WEEK_SECS })]);
  const again = buildBatchParts([...calls].reverse());
  assert.deepEqual(again, buildBatchParts(calls).map((p) => ({ ...p, earningIds: again[0].earningIds })));
  assert.deepEqual(again[0].entries, buildBatchParts(calls)[0].entries);
  assert.equal(again[0].callsHash, buildBatchParts(calls)[0].callsHash);
});

test('buildBatchParts: corta por el máximo de entradas y de semanas del contrato', () => {
  const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => call(i, { client: wallet() }));
  const byEntries = buildBatchParts(many);
  assert.deepEqual(byEntries.map((p) => p.entries.length), [MAX_ENTRIES, 5]);
  assert.equal(byEntries[0].calls + byEntries[1].calls, MAX_ENTRIES + 5);

  const c = wallet();
  const weeks = Array.from({ length: MAX_WEEKS + 2 }, (_, i) => call(i, { client: c, createdAt: (2_900 + i) * WEEK_SECS }));
  const byWeeks = buildBatchParts(weeks);
  assert.deepEqual(byWeeks.map((p) => new Set(p.entries.map((e) => e.week)).size), [MAX_WEEKS, 2]);
  // Una ganancia sin llamada entra al hash con su propio id.
  assert.equal(
    buildBatchParts([call(9, { callId: null })])[0].callsHash,
    createHash('sha256').update('earning:9').digest('hex'),
  );
});

test('entryToScVal: produce el BatchEntry del contrato', () => {
  const c = wallet();
  assert.deepEqual(scValToNative(entryToScVal({ client: c, week: 2_970, calls: 3, volume: '30000000' })), {
    calls: 3,
    client: c,
    volume: 30_000_000n,
    week: 2_970,
  });
  assert.equal(scValToNative(entryToScVal({ client: null, week: 1, calls: 1, volume: '1' })).client, null);
});

// ─── Retenciones ─────────────────────────────────────────────────────────────

test('una retención fondeada se registra con el bruto por cliente y semana', async () => {
  const [wa, payTo] = [wallet(), wallet()];
  const ana = await createUser('ana@test.com', wa);
  const sinWallet = await createUser('sin@test.com');
  const lastWeek = now() - WEEK_SECS;
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(8), callId: 'res_a1' });
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(7), callId: 'res_a2', at: lastWeek });
  await paidCall({ userId: sinWallet, service: 'svc', payTo, lamports: USDC(6), callId: 'res_s1' });

  // Mientras la retención no esté fondeada no hay nada que registrar.
  await closePeriods(now() + 8 * 86_400);
  assert.deepEqual(await prepareUsage(), { batches: 0, refunds: 0 });
  await fundHolds();

  assert.equal(usageEnabled(), true);
  await runUsageJob();
  assert.equal(chain.batches.size, 1);
  const [[batchId, sent]] = [...chain.batches];
  assert.deepEqual(parseBatchId(BigInt(batchId)), { kind: 'hold', refId: 1, part: 0 });
  assert.equal(sent.service, 'svc');
  assert.deepEqual(sent.entries, [
    { client: wa, week: weekOf(lastWeek), calls: 1, volume: String(USDC(7)) },
    { client: null, week: weekOf(now()), calls: 1, volume: String(USDC(6)) },
    { client: wa, week: weekOf(now()), calls: 1, volume: String(USDC(8)) },
  ]);
  assert.equal(sent.callsHash, createHash('sha256').update(['res_a1', 'res_a2', 'res_s1'].join('\n')).digest('hex'));
  // El bruto del lote es el monto del escrow (aquí no hubo devoluciones).
  assert.equal(escrows.opened[0], USDC(21));

  const row = (await db.prepare('SELECT status, tx_hash, calls, volume FROM usage_batches').get()) as Record<string, unknown>;
  assert.deepEqual(row, { status: 'sent', tx_hash: `tx-batch-${batchId}`, calls: 3, volume: USDC(21) });
  // Otra pasada no registra nada nuevo.
  await runUsageJob();
  assert.equal(chain.batches.size, 1);
  assert.equal(((await db.prepare('SELECT COUNT(*)::int AS n FROM usage_batches').get()) as { n: number }).n, 1);
});

test('una devolución antes de fondear no baja el bruto del lote (DR-13)', async () => {
  const [wa, payTo] = [wallet(), wallet()];
  const ana = await createUser('ana@test.com', wa);
  const admin = await createUser('admin@test.com');
  const a = await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(12), callId: 'res_1' });
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(10), callId: 'res_2' });

  const claim = await createClaim(ana, a.transactionId, 'El servicio devolvió un texto vacío.');
  await resolveClaim(admin, claim.id, { decision: 'refund' });
  await retainAll();
  await runUsageJob();

  // El escrow guarda el neto; el lote lleva el bruto; la diferencia es el reembolso, también on-chain.
  assert.equal(escrows.opened[0], USDC(10));
  const [sent] = [...chain.batches.values()];
  assert.deepEqual(sent.entries, [{ client: wa, week: weekOf(now()), calls: 2, volume: String(USDC(22)) }]);
  assert.deepEqual([...chain.refunds.values()], [{ service: 'svc', client: wa, amount: BigInt(USDC(12)), week: weekOf(now()) }]);
  assert.equal(BigInt(sent.entries[0].volume) - [...chain.refunds.values()][0].amount, BigInt(escrows.opened[0]));

  const obs = (await db.prepare(`SELECT service, source, dimension, outcome, payer_address, user_id, call_id FROM reputation_observations`).all()) as unknown[];
  assert.deepEqual(obs, [{ service: 'svc', source: 'claim', dimension: 'no_claim', outcome: 0, payer_address: wa, user_id: ana, call_id: 'res_1' }]);
});

test('una retención anulada (todo devuelto) igual se registra', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  const admin = await createUser('admin@test.com');
  const a = await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25), callId: 'res_1' });
  await closePeriods();
  const claim = await createClaim(ana, a.transactionId, 'No entregó nada de lo que pedí.');
  await resolveClaim(admin, claim.id, { decision: 'refund' });
  await fundHolds();
  assert.equal(((await db.prepare('SELECT status FROM earning_holds').get()) as { status: string }).status, 'void');

  await runUsageJob();
  assert.equal(escrows.opened.length, 0);
  assert.equal([...chain.batches.values()][0].entries[0].volume, String(USDC(25)));
  assert.equal(chain.refunds.size, 1);
});

test('un reclamo rechazado no registra reembolso', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  const admin = await createUser('admin@test.com');
  const a = await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25) });
  const claim = await createClaim(ana, a.transactionId, 'No me gustó el resultado, quiero mi plata.');
  await resolveClaim(admin, claim.id, { decision: 'reject' });
  await retainAll();
  await runUsageJob();
  assert.equal(chain.refunds.size, 0);
  assert.equal(((await db.prepare('SELECT COUNT(*)::int AS n FROM reputation_observations').get()) as { n: number }).n, 0);
});

// ─── Pagos con pay() ─────────────────────────────────────────────────────────

test('un pago hecho con pay() se registra con su propio tipo de lote', async () => {
  const [wa, payTo] = [wallet(), wallet()];
  const ana = await createUser('ana@test.com', wa);
  const a = await paidCall({ userId: ana, service: 'licencias', payTo, lamports: USDC(3), callId: 'res_lic' });
  const s = await db
    .prepare(`INSERT INTO settlements (service, pay_to, amount_lamports, escrow_id, status, created_at, settled_at) VALUES ('licencias', ?, ?, ?, 'pending', ?, NULL) RETURNING id`)
    .run(payTo, USDC(3), KIBA_PAY_REF, now());
  await db.prepare('UPDATE agent_earnings SET settlement_id = ? WHERE id = ?').run(s.lastInsertRowid, a.earningId);

  // Pendiente: todavía no se sabe si el pago entró.
  await runUsageJob();
  assert.equal(chain.batches.size, 0);

  await db.prepare(`UPDATE settlements SET status = 'settled', settled_at = ? WHERE id = ?`).run(now(), s.lastInsertRowid);
  await runUsageJob();
  const [[batchId, sent]] = [...chain.batches];
  assert.deepEqual(parseBatchId(BigInt(batchId)), { kind: 'pay', refId: Number(s.lastInsertRowid), part: 0 });
  assert.deepEqual(sent.entries, [{ client: wa, week: weekOf(now()), calls: 1, volume: String(USDC(3)) }]);
});

test('la liquidación de una retención liberada no se cuenta otra vez', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25) });
  await retainAll();
  await runUsageJob();
  // Al liberar, retention.ts crea una fila en settlements y la liga a las mismas ganancias.
  const s = await db
    .prepare(`INSERT INTO settlements (service, pay_to, amount_lamports, escrow_id, status, created_at, settled_at) VALUES ('svc', ?, ?, 'C1#0', 'settled', ?, ?) RETURNING id`)
    .run(payTo, USDC(25), now(), now());
  await db.prepare('UPDATE agent_earnings SET settlement_id = ?').run(s.lastInsertRowid);
  await runUsageJob();
  assert.equal(chain.batches.size, 1);
});

// ─── Reintentos ──────────────────────────────────────────────────────────────

test('si el envío falla, el lote queda pendiente y el reintento manda lo mismo', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25), callId: 'res_1' });
  await retainAll();

  chain.fail = true;
  await runUsageJob();
  const pending = (await db.prepare('SELECT batch_id, entries, status, error, attempts FROM usage_batches').get()) as Record<string, unknown>;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.error, 'RPC no responde');
  assert.equal(pending.attempts, 1);

  chain.fail = false;
  await runUsageJob();
  assert.deepEqual(chain.batches.get(String(pending.batch_id))?.entries, JSON.parse(String(pending.entries)));
  assert.equal(((await db.prepare('SELECT status FROM usage_batches').get()) as { status: string }).status, 'sent');
});

test('si el envío entró pero no se supo, el reintento lo da por registrado sin contarlo dos veces', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  const admin = await createUser('admin@test.com');
  const a = await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25) });
  await retainAll();

  chain.loseAnswer = true;
  await sendPendingUsage().catch(() => undefined);
  await prepareUsage();
  assert.deepEqual(await sendPendingUsage(), { batches: 0, refunds: 0 });
  assert.equal(chain.batches.size, 1);

  chain.loseAnswer = false;
  assert.deepEqual(await sendPendingUsage(), { batches: 1, refunds: 0 });
  assert.equal(chain.batches.size, 1);
  const row = (await db.prepare('SELECT status, tx_hash FROM usage_batches').get()) as { status: string; tx_hash: string | null };
  assert.deepEqual(row, { status: 'sent', tx_hash: null });

  // Lo mismo con un reembolso ya registrado.
  const claim = await createClaim(ana, a.transactionId, 'El resultado llegó vacío y sin archivo.');
  await resolveClaim(admin, claim.id, { decision: 'refund', amount: USDC(5) });
  chain.refunds.set(String(claim.id), { service: 'svc', client: null, amount: 1n, week: 0 });
  await runUsageJob();
  assert.equal(chain.refunds.size, 1);
  assert.equal(((await db.prepare('SELECT status FROM usage_refunds').get()) as { status: string }).status, 'sent');
});

test('sin contrato configurado el trabajo no hace nada', async () => {
  const payTo = wallet();
  const ana = await createUser('ana@test.com', wallet());
  await paidCall({ userId: ana, service: 'svc', payTo, lamports: USDC(25) });
  await retainAll();
  setUsageChain(null);
  assert.equal(usageEnabled(), false);
  await runUsageJob();
  assert.equal(((await db.prepare('SELECT COUNT(*)::int AS n FROM usage_batches').get()) as { n: number }).n, 0);
});

// ─── Observaciones de fiabilidad ─────────────────────────────────────────────

const fakeCall = (fn: () => Promise<unknown>) =>
  (async () => ({
    result: await fn(),
    cost: { lamports: 1234, usd: 0.01 },
    mode: 'virtual',
    paidWith: 'credit',
    newBalance: { lamports: 0, usd: 0 },
    trace: {},
  })) as unknown as typeof callOnBehalf;

const observations = async () =>
  (await db
    .prepare('SELECT service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms FROM reputation_observations ORDER BY id')
    .all()) as Array<Record<string, unknown>>;

test('cada llamada deja una observación de fiabilidad', async () => {
  const wa = wallet();
  const ana = await createUser('ana@test.com', wa);
  const ok = await callAndStore({ userId: ana, connectionId: null, service: 'svc', payload: {}, waitMs: 1000 }, fakeCall(async () => ({ ok: true })));
  await assert.rejects(
    () => callAndStore({ userId: ana, connectionId: null, service: 'svc', payload: {}, waitMs: 1000 }, fakeCall(async () => Promise.reject(new Error('502 del servicio')))),
    /502/,
  );
  await new Promise((r) => setTimeout(r, 100));
  const obs = await observations();
  assert.equal(obs.length, 2);
  assert.deepEqual(
    { ...obs[0], latency_ms: null },
    { service: 'svc', source: 'gateway', dimension: 'reliability', outcome: 1, payer_address: wa, user_id: ana, call_id: ok.resultId, latency_ms: null },
  );
  assert.ok(Number(obs[0].latency_ms) >= 0);
  assert.equal(obs[1].outcome, 0);
});

test('quedarse sin saldo no cuenta contra el servicio', async () => {
  const ana = await createUser('ana@test.com');
  for (const msg of ['saldo insuficiente: la llamada cuesta 0.0100 USD', 'depósito insuficiente: la llamada cuesta 1 USD', 'debit failed: saldo']) {
    assert.equal(isServiceFault(new Error(msg)), false);
    await assert.rejects(() => callAndStore({ userId: ana, connectionId: null, service: 'svc', payload: {}, waitMs: 1000 }, fakeCall(async () => Promise.reject(new Error(msg)))));
  }
  assert.equal(isServiceFault(new Error('timeout of 120000ms exceeded')), true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(await observations(), []);
});
