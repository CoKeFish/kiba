// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { KIBA_PAY_REF } from '../src/kiba-pay';
import { setRatingChain, type RatingChain } from '../src/ratings';
import { prepareUsage, sendPendingUsage, setUsageChain, type UsageChain } from '../src/usage';
import { FORMULA_VERSION, PARAMS, WEEK_SECONDS, computeScore } from '../src/score';
import {
  collectInputs,
  computeService,
  excludedWallets,
  getReputation,
  reputationProfiles,
  runScoreJob,
  scoreEnabled,
  setScoreEnabled,
  withReputation,
} from '../src/profile';

const WEEK = WEEK_SECONDS;
const now = () => Math.floor(Date.now() / 1000);
/** Un instante fijo para todo el archivo: la mitad de la semana en curso. */
const W = Math.floor(now() / WEEK);
const NOW = W * WEEK + WEEK / 2;
/** Un instante de hace `weeks` semanas. */
const ago = (weeks: number) => NOW - weeks * WEEK;
const wallet = () => Keypair.random().publicKey();
const near = (got: number, want: number, tol = 1e-6) => assert.ok(Math.abs(got - want) <= tol, `esperaba ${want} y dio ${got}`);

before(async () => {
  await initDb();
});

after(async () => {
  setScoreEnabled(null);
  setUsageChain(null);
  setRatingChain(null);
  await pool.end();
});

let seq = 1;
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  seq = 1;
  setScoreEnabled(true);
  setUsageChain(null);
  setRatingChain(null);
});

// ─── Ayudas ─────────────────────────────────────────────────────────────────

async function user(email: string, spendAddress: string | null = null): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind) VALUES (?, 'x', 0, ?, ?, ?) RETURNING id`)
    .run(email, now(), spendAddress, spendAddress ? 'external' : null);
  return Number(r.lastInsertRowid);
}

/** Un servicio con su identidad de 8004 (enlazada, salvo que se diga otra cosa). Devuelve su agent_id. */
async function publish(service: string, owner: string, o: { ownerUser?: number; since?: number; status?: string; agentId?: number } = {}): Promise<number> {
  const agentId = o.agentId ?? 100 + seq++;
  await db.prepare('UPDATE service_identities SET superseded_at = ? WHERE service = ? AND superseded_at IS NULL').run(now(), service);
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(service, owner, o.since ?? 0, `${agentId}`.padStart(16, 'a'), agentId, o.status ?? 'linked', now());
  if (o.ownerUser) {
    await db
      .prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (service) DO UPDATE SET user_id = EXCLUDED.user_id')
      .run(service, o.ownerUser, now());
  }
  return agentId;
}

type Entry = [client: string | null, week: number, calls: number];
/** Un lote del contrato de uso, ya enviado salvo que se diga otra cosa. */
async function batch(service: string, entries: Entry[], o: { status?: 'sent' | 'pending'; createdAt?: number; sentAt?: number; raw?: string } = {}) {
  const id = seq++;
  const status = o.status ?? 'sent';
  const calls = entries.reduce((n, e) => n + e[2], 0);
  await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
       VALUES (?, 'hold', ?, 0, ?, ?, ?, ?, 'h', ?, ?, ?)`,
    )
    .run(
      String(id),
      id,
      service,
      o.raw ?? JSON.stringify(entries.map(([client, week, n]) => ({ client, week, calls: n, volume: String(n * 1000) }))),
      calls,
      calls * 1000,
      status,
      o.createdAt ?? now() - 3600,
      status === 'sent' ? (o.sentAt ?? now() - 3600) : null,
    );
  return id;
}

/** Un reembolso aprobado, ya enviado al contrato salvo que se diga otra cosa. */
async function refund(service: string, client: string | null, week: number, o: { status?: 'sent' | 'pending'; sentAt?: number } = {}) {
  const status = o.status ?? 'sent';
  await db
    .prepare(`INSERT INTO usage_refunds (claim_id, service, client, amount, week, status, created_at, sent_at) VALUES (?, ?, ?, 1000, ?, ?, ?, ?)`)
    .run(seq++, service, client, week, status, now() - 3600, status === 'sent' ? (o.sentAt ?? now() - 3600) : null);
}

/** Una calificación en 8004, confirmada salvo que se diga otra cosa. */
async function rated(
  service: string,
  agentId: number,
  w: string,
  up: boolean,
  at: number,
  o: { status?: string; index?: number | null; landedAt?: number | null; userId?: number; tx?: string; revokedAt?: number } = {},
) {
  const id = `rat_${String(seq++).padStart(24, '0')}`;
  const status = o.status ?? 'confirmed';
  await db
    .prepare(
      `INSERT INTO service_ratings (id, user_id, service, thumb, reason, source, status, wallet, agent_id, tx_hash, feedback_index,
                                    created_at, expires_at, confirmed_at, landed_at, revoked_at)
       VALUES (?, ?, ?, ?, 'accurate', 'dashboard', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      o.userId ?? 900 + seq,
      service,
      up ? 1 : 0,
      status,
      w,
      agentId,
      status === 'confirmed' ? (o.tx ?? `tx-${id}`) : null,
      o.index === undefined ? 1 : o.index,
      at,
      at + 7 * 86_400,
      status === 'confirmed' ? at : null,
      o.landedAt ?? null,
      o.revokedAt ?? null,
    );
  return id;
}

/** Una llamada vista por el gateway. */
async function seen(service: string, userId: number | null, ok: boolean, at: number, o: { latency?: number; payer?: string; dimension?: string } = {}) {
  await db
    .prepare(
      `INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at)
       VALUES (?, 'gateway', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(service, o.dimension ?? 'reliability', ok ? 1 : 0, o.payer ?? null, userId, `res_${seq++}`, o.latency ?? 500, at);
}

const scoreRows = async (service: string) =>
  (await db.prepare('SELECT * FROM service_scores WHERE service = ? ORDER BY week').all(service)) as Array<Record<string, unknown>>;
const exclusions = async (service: string) =>
  (await db.prepare('SELECT wallet, owner FROM reputation_exclusions WHERE service = ? ORDER BY wallet').all(service)) as Array<{ wallet: string; owner: string }>;

/** Contrato de uso que acepta todo: aquí importa lo que el gateway anota después de enviar. */
class FakeUsage implements UsageChain {
  async recordBatch(a: { batchId: bigint }) {
    return `tx-batch-${a.batchId}`;
  }
  async recordRefund(a: { claimId: bigint }) {
    return `tx-refund-${a.claimId}`;
  }
}

/** Llamadas pagadas de verdad: pasan por `prepareUsage` y `sendPendingUsage`, como en producción. */
async function payThroughGateway(userId: number, service: string, payTo: string, calls: number, at = ago(1)) {
  const s = await db
    .prepare(`INSERT INTO settlements (service, pay_to, amount_lamports, escrow_id, status, created_at, settled_at) VALUES (?, ?, ?, ?, 'settled', ?, ?) RETURNING id`)
    .run(service, payTo, calls * 1000, KIBA_PAY_REF, at, at);
  for (let i = 0; i < calls; i++) {
    await db
      .prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at, user_id, settlement_id, settled_at) VALUES (?, ?, 1000, ?, ?, ?, ?)`)
      .run(service, payTo, at, userId, Number(s.lastInsertRowid), at);
  }
  setUsageChain(new FakeUsage());
  await prepareUsage();
  await sendPendingUsage();
}

// ─── Sin identidad ──────────────────────────────────────────────────────────

test('un servicio sin identidad enlazada no tiene puntaje: el perfil dice «unrated»', async () => {
  assert.equal(await computeService('nadie', NOW), null);
  await publish('a-medias', wallet(), { status: 'transferred' });
  assert.equal(await computeService('a-medias', NOW), null);
  assert.deepEqual(await scoreRows('a-medias'), []);
  assert.deepEqual(await getReputation('a-medias'), { state: 'unrated', formulaVersion: '1', score: null, publisher: { level: null } });
  assert.deepEqual(await getReputation('nadie'), { state: 'unrated', formulaVersion: '1', score: null, publisher: { level: null } });
});

test('un servicio recién enlazado y sin datos queda «nuevo», con el puntaje de partida', async () => {
  const agentId = await publish('recien', wallet());
  const done = await computeService('recien', NOW);
  assert.equal(done?.result.state, 'new');
  assert.equal(done?.result.score, 0.4131);
  assert.equal(done?.changed, true);
  const [row] = await scoreRows('recien');
  assert.equal(row.version, FORMULA_VERSION);
  assert.equal(Number(row.week), W);
  assert.equal(Number(row.agent_id), agentId);
  assert.equal(Number(row.score), 0.4131);
  const p = await getReputation('recien');
  assert.equal(p.state, 'new');
  assert.equal(p.score, 0.4131);
  assert.equal(p.week, W);
  assert.deepEqual(p.reliability, { floor: 0.864, attested: false, measured: { mean: 0.95, floor: 0.864, callers: 0, calls: 0, failed: 0, p95Ms: null } });
  assert.deepEqual(p.usefulness, { mean: 0.7, floor: 0.5099, ratings: 0, up: 0, down: 0 });
  assert.deepEqual(p.noClaim, { mean: 0.98, floor: 0.9377, payers: 0, paidCalls: 0, refundedCalls: 0 });
});

// ─── Solo cuenta lo que ya está en la cadena ────────────────────────────────

test('un lote, un reembolso o una calificación que todavía no entraron a la cadena no cuentan', async () => {
  const [a, b] = [wallet(), wallet()];
  const agentId = await publish('svc', wallet());
  const lote = await batch('svc', [[a, W - 1, 4], [b, W - 1, 2]], { status: 'pending' });
  await refund('svc', a, W - 1, { status: 'pending' });
  await rated('svc', agentId, a, false, ago(1), { status: 'pending' });
  await rated('svc', agentId, b, false, ago(1), { status: 'expired' });
  let r = (await computeService('svc', NOW))!.result;
  assert.deepEqual([r.noClaim.paidCalls, r.noClaim.refundedCalls, r.usefulness.ratings, r.state], [0, 0, 0, 'new']);
  assert.equal(r.score, 0.4131);

  // El lote entra a la cadena: ahora sí.
  await db.prepare(`UPDATE usage_batches SET status = 'sent', sent_at = ? WHERE id = (SELECT id FROM usage_batches WHERE batch_id = ?)`).run(now(), String(lote));
  r = (await computeService('svc', NOW))!.result;
  assert.deepEqual([r.noClaim.paidCalls, r.noClaim.payers, r.noClaim.refundedCalls, r.state], [6, 2, 0, 'established']);
  // El reembolso entra.
  await db.prepare(`UPDATE usage_refunds SET status = 'sent', sent_at = ?`).run(now());
  r = (await computeService('svc', NOW))!.result;
  assert.equal(r.noClaim.refundedCalls, 1);
  assert.equal(r.usefulness.ratings, 0);
});

// ─── Los datos que llegan a la fórmula ──────────────────────────────────────

test('junta por cliente y por semana lo de todos los lotes, y los que no tienen wallet van juntos', async () => {
  const [a, b] = [wallet(), wallet()].sort();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 3], [b, W - 2, 1], [null, W - 2, 5]]);
  await batch('svc', [[a, W - 2, 2], [a, W - 1, 4], [null, W - 1, 1]]);
  await batch('otro', [[a, W - 1, 99]]);
  await refund('svc', a, W - 2);
  await refund('svc', a, W - 2);
  await refund('svc', null, W - 1);
  await refund('otro', a, W - 1);
  await rated('svc', agentId, a, true, ago(1));
  const done = (await computeService('svc', NOW))!;
  assert.deepEqual(done.inputs.payers, [
    { id: '', weeks: [{ week: W - 2, calls: 5, refunded: 0 }, { week: W - 1, calls: 1, refunded: 1 }] },
    { id: a, weeks: [{ week: W - 2, calls: 5, refunded: 2 }, { week: W - 1, calls: 4, refunded: 0 }], rating: { week: W - 1, up: true } },
    { id: b, weeks: [{ week: W - 2, calls: 1, refunded: 0 }] },
  ]);
  // Lo guardado es exactamente lo que da la fórmula con esos datos.
  assert.deepEqual(done.result, computeScore({ week: W, since: 0, payers: done.inputs.payers, callers: [] }));
  assert.deepEqual(
    [done.result.noClaim.paidCalls, done.result.noClaim.payers, done.result.noClaim.callsWithoutWallet, done.result.noClaim.refundedCalls],
    [16, 2, 6, 3],
  );
});

test('lo que está fuera de la ventana de 12 semanas o es de antes de la identidad no entra', async () => {
  const [a, b, c] = [wallet(), wallet(), wallet()];
  await publish('viejo', wallet());
  await batch('viejo', [[a, W - 12, 50], [b, W - 11, 2]], { createdAt: ago(11) });
  await batch('viejo', [[c, W - 30, 50]], { createdAt: ago(30) });
  await refund('viejo', a, W - 12);
  let r = (await computeService('viejo', NOW))!;
  assert.deepEqual(r.inputs.payers.map((p) => p.id), [b]);
  assert.equal(r.result.noClaim.paidCalls, 2);

  // Un servicio con dueño nuevo desde hace 2 semanas: lo anterior no es suyo.
  await publish('heredado', wallet(), { since: W - 2 });
  await batch('heredado', [[a, W - 5, 80], [a, W - 3, 10], [b, W - 2, 1], [c, W - 1, 1]], { createdAt: ago(1) });
  await refund('heredado', a, W - 3);
  r = (await computeService('heredado', NOW))!;
  assert.deepEqual(r.inputs.payers.map((p) => p.id).sort(), [b, c].sort());
  assert.equal(r.result.from, W - 2);
  assert.deepEqual([r.result.noClaim.paidCalls, r.result.noClaim.refundedCalls, r.result.state], [2, 0, 'new']);
});

test('un lote con datos dañados se salta sin tumbar el cálculo', async () => {
  const a = wallet();
  await publish('svc', wallet());
  await batch('svc', [], { raw: '{esto no es json' });
  await batch('svc', [], { raw: JSON.stringify({ no: 'es una lista' }) });
  await batch('svc', [], { raw: JSON.stringify([{ client: a, week: 'x', calls: 5 }, { client: a, week: W - 1, calls: -3 }, { client: 7, week: W - 1, calls: 2 }, null]) });
  await batch('svc', [[a, W - 1, 3]]);
  const r = (await computeService('svc', NOW))!;
  // La entrada con `client` que no es texto cuenta como «sin wallet»; las demás dañadas no cuentan.
  assert.deepEqual(r.inputs.payers, [
    { id: '', weeks: [{ week: W - 1, calls: 2, refunded: 0 }] },
    { id: a, weeks: [{ week: W - 1, calls: 3, refunded: 0 }] },
  ]);
});

// ─── Quién no cuenta (DR-10) ────────────────────────────────────────────────

test('la wallet que cobra el servicio no cuenta, aunque se compre mil llamadas y se califique', async () => {
  const owner = wallet();
  const agentId = await publish('propio', owner);
  await batch('propio', [[owner, W - 1, 1000]]);
  await rated('propio', agentId, owner, true, ago(1));
  const done = (await computeService('propio', NOW))!;
  assert.equal(done.inputs.payers[0].excluded, true);
  assert.equal(done.result.state, 'new');
  assert.equal(done.result.score, 0.4131);
  assert.deepEqual(await excludedWallets('propio', owner), [owner]);
});

test('la cuenta que publicó el servicio paga con otra wallet: Kiba la marca al armar el lote y no cuenta', async () => {
  const owner = wallet();
  const segunda = wallet();
  const cliente = wallet();
  const publicador = await user('pub@test', segunda);
  const comprador = await user('cli@test', cliente);
  await publish('inflado', owner, { ownerUser: publicador });
  await payThroughGateway(publicador, 'inflado', owner, 40);
  await payThroughGateway(comprador, 'inflado', owner, 2);
  assert.deepEqual(await exclusions('inflado'), [{ wallet: segunda, owner }]);

  const done = (await computeService('inflado', NOW))!;
  const byId = new Map(done.inputs.payers.map((p) => [p.id, p]));
  assert.equal(byId.get(segunda)?.excluded, true);
  assert.equal(byId.get(cliente)?.excluded, undefined);
  assert.equal(byId.get(segunda)?.weeks[0].calls, 40);
  assert.deepEqual([done.result.noClaim.paidCalls, done.result.noClaim.payers, done.result.state], [2, 1, 'new']);
  assert.deepEqual(await excludedWallets('inflado', owner), [owner, segunda].sort());
  // En otro servicio esa misma wallet es un cliente cualquiera.
  await publish('ajeno', wallet());
  await payThroughGateway(publicador, 'ajeno', wallet(), 3);
  assert.equal((await computeService('ajeno', NOW))!.result.noClaim.paidCalls, 3);
  assert.deepEqual(await exclusions('ajeno'), []);
});

test('si el publicador cambia de wallet, la vieja sigue marcada y la nueva queda marcada también', async () => {
  const owner = wallet();
  const [vieja, nueva] = [wallet(), wallet()];
  const publicador = await user('pub@test', vieja);
  await publish('svc', owner, { ownerUser: publicador });
  await payThroughGateway(publicador, 'svc', owner, 5);
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(nueva, publicador);
  await batch('svc', [[nueva, W - 1, 7]]); // pagó con la nueva antes de que nadie la marcara
  const done = (await computeService('svc', NOW))!;
  assert.deepEqual(done.inputs.payers.map((p) => p.excluded), [true, true]);
  assert.equal(done.result.state, 'new');
  assert.deepEqual((await exclusions('svc')).map((e) => e.wallet).sort(), [vieja, nueva].sort());
});

test('el publicador sin wallet vinculada no genera marcas ni errores', async () => {
  const owner = wallet();
  const publicador = await user('pub@test');
  await publish('svc', owner, { ownerUser: publicador });
  await payThroughGateway(publicador, 'svc', owner, 5);
  assert.deepEqual(await exclusions('svc'), []);
  const done = (await computeService('svc', NOW))!;
  // Sus llamadas van al grupo «sin wallet», que pesa como un solo pagador.
  assert.deepEqual(done.inputs.payers, [{ id: '', weeks: [{ week: W - 1, calls: 5, refunded: 0 }] }]);
  assert.equal(done.result.noClaim.callsWithoutWallet, 5);
});

test('las marcas de un dueño anterior no pasan al dueño nuevo', async () => {
  const [ownerA, ownerB, walletA] = [wallet(), wallet(), wallet()];
  const cuentaA = await user('a@test', walletA);
  const cuentaB = await user('b@test', wallet());
  await publish('svc', ownerA, { ownerUser: cuentaA });
  await payThroughGateway(cuentaA, 'svc', ownerA, 9, ago(5));
  assert.equal((await computeService('svc', NOW))!.result.noClaim.paidCalls, 0);

  // B registra el mismo nombre: identidad nueva, que vale desde hace 2 semanas (DR-16).
  await publish('svc', ownerB, { ownerUser: cuentaB, since: W - 2 });
  // A, que ya no tiene nada que ver, le paga al servicio de B.
  await batch('svc', [[walletA, W - 1, 3]]);
  const done = (await computeService('svc', NOW))!;
  const a = done.inputs.payers.find((p) => p.id === walletA)!;
  assert.equal(a.excluded, undefined);
  assert.deepEqual([done.result.noClaim.paidCalls, done.result.state], [3, 'established']);
  // Y la wallet que cobraba antes tampoco queda vetada para siempre.
  assert.ok(!(await excludedWallets('svc', ownerB)).includes(ownerA));
});

// ─── Calificaciones ─────────────────────────────────────────────────────────

test('de cada wallet cuenta la última calificación, sobre la identidad vigente', async () => {
  const [a, b, c] = [wallet(), wallet(), wallet()];
  const viejo = await publish('svc', wallet());
  await rated('svc', viejo, c, false, ago(4)); // al dueño anterior
  const agentId = await publish('svc', wallet(), { since: W - 3 });
  await batch('svc', [[a, W - 2, 1], [b, W - 2, 1], [c, W - 2, 1]]);
  await rated('svc', agentId, a, true, ago(2));
  await rated('svc', agentId, a, false, ago(1)); // cambió de opinión
  await rated('svc', agentId, b, false, ago(2));
  await rated('svc', agentId, b, true, ago(1));
  const r = (await computeService('svc', NOW))!;
  const rating = (id: string) => r.inputs.payers.find((p) => p.id === id)?.rating;
  assert.deepEqual(rating(a), { week: W - 1, up: false });
  assert.deepEqual(rating(b), { week: W - 1, up: true });
  assert.equal(rating(c), undefined);
  assert.deepEqual([r.result.usefulness.ratings, r.result.usefulness.up, r.result.usefulness.down], [2, 1, 1]);
});

test('dos calificaciones de la misma wallet en el mismo segundo: cuenta la de número más alto en 8004', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 1]]);
  await rated('svc', agentId, a, true, ago(1), { index: 1 });
  await rated('svc', agentId, a, false, ago(1), { index: 2 });
  await rated('svc', agentId, a, true, ago(1), { index: null });
  const r = (await computeService('svc', NOW))!;
  assert.deepEqual(r.inputs.payers[0].rating, { week: W - 1, up: false });
  assert.equal(r.result.usefulness.ratings, 1);
});

test('quien califica sin haber pagado no cuenta; empieza a contar cuando su llamada pagada llega a la cadena', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await rated('svc', agentId, a, false, ago(1));
  let r = (await computeService('svc', NOW))!.result;
  assert.equal(r.usefulness.ratings, 0);
  assert.equal(r.usefulness.floor, 0.5099);
  await batch('svc', [[a, W - 1, 1]], { status: 'pending' });
  assert.equal((await computeService('svc', NOW))!.result.usefulness.ratings, 0);
  await db.prepare(`UPDATE usage_batches SET status = 'sent', sent_at = ?`).run(now());
  r = (await computeService('svc', NOW))!.result;
  assert.equal(r.usefulness.down, 1);
  assert.ok(r.usefulness.floor < 0.5099);
});

test('la semana de una calificación es la de su transacción en la red, no la de cuando Kiba la anotó', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 3, 1]], { createdAt: ago(3) });
  // La transacción entró hace 2 semanas, pero Kiba se enteró hoy (la respuesta se había perdido).
  await rated('svc', agentId, a, true, NOW, { landedAt: ago(2) });
  const r = (await computeService('svc', NOW))!;
  assert.deepEqual(r.inputs.payers[0].rating, { week: W - 2, up: true });
  near(r.result.usefulness.good, PARAMS.decay[2]);
});

test('el trabajo le pregunta a la red la fecha de cada calificación y recalcula con ella', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 3, 1]], { createdAt: ago(3) });
  await rated('svc', agentId, a, true, now() - 30, { tx: 'tx-perdida' });
  const asked: string[] = [];
  let known = false;
  setRatingChain({
    build: async () => '',
    lastIndex: async () => 1,
    landedAt: async (hash: string) => {
      asked.push(hash);
      return known ? ago(2) : null;
    },
  } as RatingChain);
  // La red todavía no la conoce: se usa la fecha en que se anotó, y se vuelve a preguntar después.
  await runScoreJob(NOW);
  assert.deepEqual(asked, ['tx-perdida']);
  assert.equal((await getReputation('svc')).usefulness?.up, 1);
  const antes = (await scoreRows('svc'))[0];
  known = true;
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const stored = JSON.parse(String((await scoreRows('svc'))[0].profile)) as { result: { usefulness: { good: number } } };
  near(stored.result.usefulness.good, PARAMS.decay[2]);
  assert.notEqual((await scoreRows('svc'))[0].inputs_hash, antes.inputs_hash);
  // Ya la tiene: no vuelve a preguntar.
  await runScoreJob(NOW);
  assert.equal(asked.length, 2);
});

test('una calificación posterior a la semana que se calcula no se cuela en ella', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 1]]);
  await rated('svc', agentId, a, true, ago(1));
  await rated('svc', agentId, a, false, NOW + WEEK); // la semana que viene
  const r = (await computeService('svc', NOW))!;
  assert.deepEqual(r.inputs.payers[0].rating, { week: W - 1, up: true });
});

// ─── Calificaciones revocadas en 8004 ───────────────────────────────────────

/** 8004 de mentira: sabe qué calificaciones (identidad, wallet, número) están revocadas. */
class Fake8004 implements RatingChain {
  revoked = new Set<string>();
  asked: string[] = [];
  down = false;
  async build(): Promise<string> {
    return '';
  }
  async lastIndex(): Promise<number> {
    return 0;
  }
  async landedAt(): Promise<number | null> {
    return null;
  }
  async isRevoked(agentId: number, w: string, index: number): Promise<boolean | null> {
    if (this.down) throw new Error('la red no responde');
    this.asked.push(`${agentId}|${w}|${index}`);
    return this.revoked.has(`${agentId}|${w}|${index}`);
  }
}

test('una calificación revocada deja de contar, y vuelve a contar la anterior de esa wallet', async () => {
  const [a, b] = [wallet(), wallet()];
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 3, 1], [b, W - 3, 1]], { createdAt: ago(3) });
  await rated('svc', agentId, a, true, ago(2), { index: 1 });
  await rated('svc', agentId, a, false, ago(1), { index: 2, revokedAt: now() });
  await rated('svc', agentId, b, false, ago(1), { index: 1, revokedAt: now() });
  const r = (await computeService('svc', NOW))!;
  const rating = (id: string) => r.inputs.payers.find((p) => p.id === id)?.rating;
  assert.deepEqual(rating(a), { week: W - 2, up: true });
  assert.equal(rating(b), undefined);
  assert.deepEqual([r.result.usefulness.ratings, r.result.usefulness.up, r.result.usefulness.down], [1, 1, 0]);
});

test('el trabajo ve en 8004 que alguien revocó su calificación y recalcula sin ella', async () => {
  const [a, b] = [wallet(), wallet()];
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 2], [b, W - 2, 2]], { createdAt: ago(2) });
  await rated('svc', agentId, a, false, ago(1), { index: 3 });
  await rated('svc', agentId, b, true, ago(1), { index: 1 });
  const net = new Fake8004();
  setRatingChain(net);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  assert.deepEqual(net.asked.sort(), [`${agentId}|${a}|3`, `${agentId}|${b}|1`].sort());
  const antes = await getReputation('svc');
  assert.deepEqual([antes.usefulness?.up, antes.usefulness?.down], [1, 1]);

  // `a` revoca su pulgar abajo directo en el contrato. Kiba lo revisa cada 6 horas.
  net.revoked.add(`${agentId}|${a}|3`);
  net.asked = [];
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });
  assert.deepEqual(net.asked, []);
  await db.prepare('UPDATE service_ratings SET chain_checked_at = ?').run(now() - 6 * 3600 - 1);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const despues = await getReputation('svc');
  assert.deepEqual([despues.usefulness?.ratings, despues.usefulness?.up, despues.usefulness?.down], [1, 1, 0]);
  assert.ok(despues.score! > antes.score!);
  // La revocada no se vuelve a consultar; la otra sí, cuando le toca.
  net.asked = [];
  await db.prepare('UPDATE service_ratings SET chain_checked_at = ?').run(now() - 6 * 3600 - 1);
  await runScoreJob(NOW);
  assert.deepEqual(net.asked, [`${agentId}|${b}|1`]);
});

test('si 8004 no responde, ninguna calificación se da por revocada y el puntaje se calcula igual', async () => {
  const a = wallet();
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 3]], { createdAt: ago(2) });
  await rated('svc', agentId, a, true, ago(1));
  const net = new Fake8004();
  net.down = true;
  setRatingChain(net);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  assert.equal((await getReputation('svc')).usefulness?.up, 1);
  const row = (await db.prepare('SELECT revoked_at, chain_checked_at FROM service_ratings').get()) as Record<string, unknown>;
  assert.deepEqual([row.revoked_at, row.chain_checked_at], [null, null]);
  // Cuando la red vuelve, se revisa en la pasada siguiente.
  net.down = false;
  await runScoreJob(NOW);
  assert.equal(net.asked.length, 1);
});

test('solo se revisan en 8004 las calificaciones que pueden contar', async () => {
  const [a, b, c, d, e] = [wallet(), wallet(), wallet(), wallet(), wallet()];
  const viejo = await publish('svc', wallet());
  await rated('svc', viejo, a, true, ago(2), { index: 1 }); // sobre la identidad del dueño anterior
  const agentId = await publish('svc', wallet(), { since: W - 3 });
  await rated('svc', agentId, b, true, ago(1), { index: null }); // sin número en 8004
  await rated('svc', agentId, c, true, ago(1), { status: 'pending', index: 1 }); // no entró a la red
  await rated('svc', agentId, d, true, ago(14), { index: 1 }); // de hace más de 91 días
  await rated('svc', agentId, e, true, ago(1), { index: 7 });
  const net = new Fake8004();
  setRatingChain(net);
  await runScoreJob(NOW);
  assert.deepEqual(net.asked, [`${agentId}|${e}|7`]);
});

test('con muchas calificaciones, se revisan por tandas y ninguna se queda sin revisar', async () => {
  const agentId = await publish('svc', wallet());
  const wallets = Array.from({ length: 120 }, () => wallet());
  for (const w of wallets) await rated('svc', agentId, w, true, ago(1));
  const net = new Fake8004();
  setRatingChain(net);
  await runScoreJob(NOW);
  assert.equal(net.asked.length, 50);
  await runScoreJob(NOW);
  await runScoreJob(NOW);
  assert.equal(net.asked.length, 120);
  assert.equal(new Set(net.asked).size, 120);
  await runScoreJob(NOW);
  assert.equal(net.asked.length, 120);
});

// ─── Fiabilidad ─────────────────────────────────────────────────────────────

test('la fiabilidad sale de lo que vio el gateway, por cuenta de Kiba, sin contar a quien publicó', async () => {
  const owner = wallet();
  const publicador = await user('pub@test', wallet());
  const u1 = await user('u1@test', wallet());
  const u2 = await user('u2@test');
  await publish('svc', owner, { ownerUser: publicador });
  for (let i = 0; i < 4; i++) await seen('svc', u1, true, ago(1), { latency: 100 + i * 100 });
  await seen('svc', u1, false, ago(1));
  await seen('svc', u2, true, ago(2), { latency: 2000 });
  await seen('svc', u2, false, ago(2));
  for (let i = 0; i < 50; i++) await seen('svc', publicador, true, ago(1), { latency: 1 }); // se llama a sí mismo
  await seen('svc', null, true, ago(1), { payer: owner }); // la wallet que cobra, por fuera
  await seen('svc', u1, false, ago(13)); // fuera de la ventana
  await seen('svc', u1, false, ago(1), { dimension: 'no_claim' }); // otra pregunta
  await seen('otro', u1, false, ago(1));
  const done = (await computeService('svc', NOW))!;
  const live = done.inputs.callers.filter((c) => !c.excluded);
  assert.deepEqual(live, [
    { id: `u:${u1}`, weeks: [{ week: W - 1, ok: 4, failed: 1 }] },
    { id: `u:${u2}`, weeks: [{ week: W - 2, ok: 1, failed: 1 }] },
  ]);
  assert.equal(done.inputs.callers.filter((c) => c.excluded).length, 2);
  const m = done.result.reliability.measured;
  assert.deepEqual([m.callers, m.calls, m.failed], [2, 7, 2]);
  assert.ok(m.floor < 0.864);
  // Lo medido todavía no está atestado en 8004: al puntaje entra el piso de un servicio sin datos.
  assert.deepEqual([done.result.reliability.floor, done.result.reliability.attested, done.inputs.attested], [0.864, false, null]);
  // Las llamadas que solo vio el gateway no son llamadas pagadas en la cadena.
  assert.equal(done.result.state, 'new');
  const p = await getReputation('svc');
  assert.equal(p.reliability?.attested, false);
  assert.equal(p.reliability?.attestation, undefined);
  assert.deepEqual([p.reliability?.measured.callers, p.reliability?.measured.calls, p.reliability?.measured.failed], [2, 7, 2]);
  const p95 = p.reliability?.measured.p95Ms ?? 0;
  assert.ok(p95 > 300 && p95 <= 2000, `p95 ${p95}`);
});

test('el tiempo de respuesta sale solo de las llamadas que respondieron', async () => {
  const u = await user('u@test');
  await publish('svc', wallet());
  await seen('svc', u, false, ago(1), { latency: 60_000 });
  assert.equal((await computeService('svc', NOW))!.inputs.p95Ms, null);
  await seen('svc', u, true, ago(1), { latency: 800 });
  assert.equal((await computeService('svc', NOW))!.inputs.p95Ms, 800);
});

// ─── El tiempo ──────────────────────────────────────────────────────────────

test('el puntaje es el mismo durante toda la semana y cambia al empezar la siguiente', async () => {
  const [a, b, c] = [wallet(), wallet(), wallet()];
  const u = await user('u@test');
  const agentId = await publish('svc', wallet());
  await batch('svc', [[a, W - 1, 2], [b, W - 1, 2], [c, W - 2, 3]]);
  await rated('svc', agentId, a, true, ago(1));
  await seen('svc', u, true, ago(1));
  const lunes = (await computeService('svc', W * WEEK))!; // primer segundo de la semana
  const hash = (await scoreRows('svc'))[0].inputs_hash;
  for (const t of [W * WEEK + 1, NOW, W * WEEK + WEEK - 1]) {
    const otra = (await computeService('svc', t))!;
    assert.equal(otra.changed, false, `instante ${t}`);
    assert.deepEqual(otra.result, lunes.result);
  }
  assert.equal((await scoreRows('svc')).length, 1);
  assert.equal((await scoreRows('svc'))[0].inputs_hash, hash);

  // Primer segundo de la semana siguiente: otra fila, y lo mismo pesa menos.
  const siguiente = (await computeService('svc', (W + 1) * WEEK))!;
  assert.equal(siguiente.result.week, W + 1);
  assert.ok(siguiente.result.score < lunes.result.score);
  assert.ok(siguiente.result.noClaim.good < lunes.result.noClaim.good);
  const rows = await scoreRows('svc');
  assert.deepEqual(rows.map((r) => Number(r.week)), [W, W + 1]);
  assert.equal(Number(rows[0].score), lunes.result.score); // la semana anterior queda guardada tal cual
  // El catálogo muestra la más reciente.
  assert.equal((await getReputation('svc')).week, W + 1);
});

test('doce semanas después, sin datos nuevos, el servicio vuelve a «nuevo»', async () => {
  const a = wallet();
  await publish('svc', wallet());
  await batch('svc', [[a, W - 1, 5]]);
  assert.equal((await computeService('svc', NOW))!.result.state, 'established');
  const r = (await computeService('svc', NOW + 11 * WEEK))!.result;
  assert.deepEqual([r.state, r.noClaim.paidCalls, r.score], ['new', 0, 0.4131]);
});

// ─── El trabajo periódico ───────────────────────────────────────────────────

test('el trabajo calcula lo que falta y no repite lo que no cambió', async () => {
  const a = wallet();
  const u = await user('u@test');
  const agentId = await publish('uno', wallet());
  await publish('dos', wallet());
  await publish('sin-enlazar', wallet(), { status: 'registered' });
  await batch('uno', [[a, W - 1, 3]]);
  assert.deepEqual(await runScoreJob(NOW), { computed: 2, changed: 2 });
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });

  // Un reloj simulado: cada cosa nueva pasa 5 minutos después de la anterior, y el trabajo
  // corre 2,5 minutos después de cada una.
  let t = now() - 3000;
  const ran = () => db.prepare('UPDATE service_scores SET computed_at = ?').run(t + 150);
  await ran();
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['lote', () => batch('uno', [[wallet(), W - 1, 1]], { sentAt: t })],
    ['reembolso', () => refund('uno', a, W - 1, { sentAt: t })],
    ['calificación', () => rated('uno', agentId, a, true, t)],
    ['llamada', () => seen('uno', u, true, t)],
    ['marca', () => db.prepare(`INSERT INTO reputation_exclusions (service, wallet, owner, created_at) VALUES ('uno', ?, '', ?)`).run(a, t)],
  ];
  for (const [name, step] of steps) {
    t += 300;
    await step();
    assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 }, name);
    await ran();
    assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 }, `${name}, segunda pasada`);
  }
  // La última marca dejó sin contar al pagador de las 3 llamadas.
  assert.equal((await getReputation('uno')).state, 'new');

  // Empieza otra semana: se recalculan todos, aunque no haya nada nuevo.
  assert.deepEqual(await runScoreJob(NOW + WEEK), { computed: 2, changed: 2 });
  assert.equal((await scoreRows('uno')).length, 2);
});

test('un dato que quedó guardado justo antes del último cálculo no se pierde: se vuelve a mirar', async () => {
  const a = wallet();
  await publish('svc', wallet());
  await runScoreJob(NOW);
  const t = now() - 1000;
  await db.prepare('UPDATE service_scores SET computed_at = ?').run(t);
  // El lote lleva anotada una hora 30 segundos anterior al cálculo, pero se guardó después.
  await batch('svc', [[a, W - 1, 4]], { sentAt: t - 30 });
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  assert.equal((await getReputation('svc')).noClaim?.paidCalls, 4);
  // Uno de hace una hora ya se contó en su momento: no hace recalcular.
  await db.prepare('UPDATE service_scores SET computed_at = ?').run(t);
  await db.prepare('UPDATE usage_batches SET sent_at = ?').run(t - 3600);
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });
});

test('aunque nada lo avise, cada puntaje se rehace cada 6 horas', async () => {
  const a = wallet();
  const publicador = await user('pub@test');
  await publish('svc', wallet(), { ownerUser: publicador });
  await batch('svc', [[a, W - 1, 4]], { sentAt: now() - 8 * 3600 });
  await runScoreJob(NOW);
  assert.equal((await getReputation('svc')).state, 'established');
  // El publicador vincula la wallet con la que había pagado: nada de lo que el trabajo vigila cambió.
  await db.prepare('UPDATE users SET spend_address = ?, spend_kind = ? WHERE id = ?').run(a, 'external', publicador);
  await db.prepare('UPDATE service_scores SET computed_at = ?').run(now() - 5 * 3600);
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });
  await db.prepare('UPDATE service_scores SET computed_at = ?').run(now() - 6 * 3600 - 5);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const p = await getReputation('svc');
  assert.deepEqual([p.state, p.noClaim?.paidCalls], ['new', 0]);
});

test('con más servicios que el tope de una pasada, los que faltan se calculan en la siguiente y ninguno se queda atrás', async () => {
  for (let i = 0; i < 6; i++) await publish(`s${i}`, wallet());
  process.env.KIBA_SCORE_MAX_PER_RUN = '4';
  try {
    assert.deepEqual(await runScoreJob(NOW), { computed: 4, changed: 4 });
    assert.deepEqual(await runScoreJob(NOW), { computed: 2, changed: 2 });
    assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });
    // En la semana siguiente pasa lo mismo: cuatro y luego los dos que faltaban.
    assert.deepEqual(await runScoreJob(NOW + WEEK), { computed: 4, changed: 4 });
    const hechos = (await db.prepare('SELECT service FROM service_scores WHERE week = ? ORDER BY service').all(W + 1)) as Array<{ service: string }>;
    assert.deepEqual(hechos.map((r) => r.service), ['s0', 's1', 's2', 's3']);
    assert.deepEqual(await runScoreJob(NOW + WEEK), { computed: 2, changed: 2 });
    assert.deepEqual(await runScoreJob(NOW + WEEK), { computed: 0, changed: 0 });
  } finally {
    delete process.env.KIBA_SCORE_MAX_PER_RUN;
  }
});

test('apagado, el trabajo no hace nada y el catálogo sale tal cual', async () => {
  await publish('svc', wallet());
  setScoreEnabled(false);
  assert.equal(scoreEnabled(), false);
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });
  assert.deepEqual(await scoreRows('svc'), []);
  const catalog = [{ service: 'svc', pricePerCall: 1 }];
  assert.equal(await withReputation(catalog), catalog);
});

test('dos cálculos del mismo servicio a la vez dejan una sola fila', async () => {
  const a = wallet();
  await publish('svc', wallet());
  await batch('svc', [[a, W - 1, 3]]);
  const all = await Promise.all(Array.from({ length: 8 }, () => computeService('svc', NOW)));
  assert.ok(all.every((r) => r?.result.score === all[0]?.result.score));
  assert.equal((await scoreRows('svc')).length, 1);
});

test('si un servicio falla al calcularse, los demás se calculan igual', async () => {
  await publish('bueno', wallet());
  await publish('roto', wallet());
  await publish('zeta', wallet());
  // La base rechaza guardar el puntaje de un solo servicio.
  await db.exec(`
    CREATE OR REPLACE FUNCTION test_score_fails() RETURNS trigger AS $$
    BEGIN IF NEW.service = 'roto' THEN RAISE EXCEPTION 'fallo simulado'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER test_score_fails BEFORE INSERT ON service_scores FOR EACH ROW EXECUTE FUNCTION test_score_fails();`);
  try {
    assert.deepEqual(await runScoreJob(NOW), { computed: 2, changed: 2 });
    assert.equal((await scoreRows('bueno')).length, 1);
    assert.equal((await scoreRows('zeta')).length, 1);
    assert.deepEqual(await scoreRows('roto'), []);
    assert.equal((await getReputation('roto')).state, 'unrated');
  } finally {
    await db.exec('DROP TRIGGER IF EXISTS test_score_fails ON service_scores; DROP FUNCTION IF EXISTS test_score_fails();');
  }
  // Cuando la base vuelve a aceptarlo, el servicio se calcula en la pasada siguiente.
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  assert.equal((await getReputation('roto')).state, 'new');
});

// ─── Cambio de dueño ────────────────────────────────────────────────────────

test('cuando el servicio cambia de dueño, el puntaje del anterior deja de mostrarse y se calcula el del nuevo', async () => {
  const [a, b] = [wallet(), wallet()];
  const viejo = await publish('svc', wallet());
  await batch('svc', [[a, W - 2, 5], [b, W - 2, 5]], { createdAt: ago(2) });
  await rated('svc', viejo, a, true, ago(2));
  await runScoreJob(NOW);
  assert.equal((await getReputation('svc')).state, 'established');

  await publish('svc', wallet(), { since: W + 1 }); // el dueño nuevo cuenta desde la semana que viene
  // Antes de que pase el trabajo, el catálogo no muestra el puntaje del dueño anterior.
  assert.equal((await getReputation('svc')).state, 'unrated');
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const p = await getReputation('svc');
  assert.deepEqual([p.state, p.score, p.noClaim?.paidCalls, p.usefulness?.ratings], ['new', 0.4131, 0, 0]);
});

// ─── El catálogo ────────────────────────────────────────────────────────────

test('el catálogo trae el perfil de cada servicio sin perder nada de lo que ya traía', async () => {
  const a = wallet();
  const verificado = await user('pub@test', wallet());
  await db.prepare(`UPDATE users SET publisher_trust = 'verified' WHERE id = ?`).run(verificado);
  const agentId = await publish('traductor', wallet(), { ownerUser: verificado });
  await publish('nuevo', wallet());
  await batch('traductor', [[a, W - 1, 4], [wallet(), W - 1, 2]]);
  await rated('traductor', agentId, a, true, ago(1));
  await runScoreJob(NOW);

  const catalog = [
    { service: 'traductor', pricePerCall: 0.01, totalCalls: 6, source: 'chain', nested: { x: 1 } },
    { service: 'nuevo', pricePerCall: 0.02 },
    { service: 'sin-identidad', pricePerCall: 0.03 },
    { service: 'ext:clima', kind: 'external', priceUsd: 0.01 },
    { name: 'sin campo service' },
    null,
    'texto',
  ];
  const out = (await withReputation(catalog)) as Array<Record<string, unknown>>;
  assert.equal(out.length, catalog.length);
  const { reputation: rep, ...rest } = out[0];
  assert.deepEqual(rest, catalog[0]);
  const r = rep as Awaited<ReturnType<typeof getReputation>>;
  assert.equal(r.state, 'established');
  assert.equal(r.formulaVersion, '1');
  assert.ok(typeof r.score === 'number' && r.score > 0.4131 && r.score < 1);
  assert.equal(r.score, Math.round(r.reliability!.floor * r.usefulness!.floor * r.noClaim!.floor * 1e4) / 1e4);
  assert.deepEqual(r.publisher, { level: 'verified' });
  assert.deepEqual([r.noClaim?.payers, r.noClaim?.paidCalls, r.usefulness?.up], [2, 6, 1]);
  assert.equal((out[1].reputation as { state: string }).state, 'new');
  assert.deepEqual(out[2].reputation, { state: 'unrated', formulaVersion: '1', score: null, publisher: { level: null } });
  // Lo que no es un servicio del catálogo de Kiba pasa sin tocar.
  assert.equal(out[3], catalog[3]);
  assert.equal(out[4], catalog[4]);
  assert.equal(out[5], null);
  assert.equal(out[6], 'texto');
  // El catálogo original no se modifica.
  assert.equal('reputation' in (catalog[0] as object), false);
  // Se puede convertir a JSON tal cual (es lo que reciben el dashboard y los conectores).
  assert.doesNotThrow(() => JSON.stringify(out));
});

test('si el perfil no se puede leer, el catálogo responde igual, sin perfil', async () => {
  await publish('svc', wallet());
  await runScoreJob(NOW);
  // Un nombre con un carácter que la base no acepta hace fallar la consulta.
  const catalog = [{ service: 'svc' }, { service: 'malo\u0000' }];
  const out = await withReputation(catalog);
  assert.equal(out, catalog);
  // Un puntaje guardado con datos dañados no rompe a los demás.
  await db.prepare(`UPDATE service_scores SET profile = '{no es json' WHERE service = 'svc'`).run();
  await publish('otro', wallet());
  await runScoreJob(NOW);
  const perfiles = await reputationProfiles(['svc', 'otro']);
  assert.equal(perfiles.get('svc')?.state, 'unrated');
  assert.equal(perfiles.get('otro')?.state, 'new');
});

test('un catálogo vacío o sin servicios de Kiba no consulta nada y sale igual', async () => {
  assert.deepEqual(await withReputation([]), []);
  const soloExternos = [{ service: 'ext:a' }, { service: 'ext:b' }];
  assert.deepEqual(await withReputation(soloExternos), soloExternos);
  assert.equal((await reputationProfiles([])).size, 0);
});

// ─── Tamaño ─────────────────────────────────────────────────────────────────

test('un servicio con 3.000 pagadores repartidos en lotes de 90 se calcula en pocos segundos', async () => {
  const agentId = await publish('grande', wallet());
  const wallets = Array.from({ length: 3000 }, () => wallet());
  for (let i = 0; i < wallets.length; i += 90) {
    await batch('grande', wallets.slice(i, i + 90).map((w, k) => [w, W - 1 - ((i + k) % 10), 1 + (k % 4)] as Entry));
  }
  for (let i = 0; i < 300; i++) await rated('grande', agentId, wallets[i], i % 7 !== 0, ago(1));
  const t0 = Date.now();
  const done = (await computeService('grande', NOW))!;
  const ms = Date.now() - t0;
  assert.ok(ms < 5000, `tardó ${ms} ms`);
  assert.equal(done.result.noClaim.payers, 3000);
  assert.equal(done.result.usefulness.ratings, 300);
  assert.equal(done.result.state, 'established');
});

// ─── Los datos son los mismos que se leerían de la cadena ───────────────────

test('lo que entra a la fórmula es lo mismo que guarda el contrato de uso: llamadas y reembolsos por cliente y semana', async () => {
  // Lo que el contrato guardaría (`client_weeks`) después de estos lotes y reembolsos.
  const [a, b] = [wallet(), wallet()];
  await publish('svc', wallet());
  const ledger = new Map<string, { calls: number; refunded: number }>();
  const add = (client: string | null, week: number, calls: number, refunded: number) => {
    const key = `${client ?? ''}|${week}`;
    const s = ledger.get(key) ?? { calls: 0, refunded: 0 };
    s.calls += calls;
    s.refunded += refunded;
    ledger.set(key, s);
  };
  const lots: Entry[][] = [
    [[a, W - 3, 2], [b, W - 3, 1], [null, W - 3, 4]],
    [[a, W - 3, 1], [a, W - 1, 6]],
    [[b, W - 2, 2], [null, W - 1, 1]],
  ];
  for (const entries of lots) {
    await batch('svc', entries, { createdAt: ago(1) });
    for (const [client, week, calls] of entries) add(client, week, calls, 0);
  }
  for (const [client, week] of [[a, W - 3], [null, W - 3], [b, W - 2]] as Array<[string | null, number]>) {
    await refund('svc', client, week);
    add(client, week, 0, 1);
  }
  const inputs = await collectInputs('svc', { agentId: 1, owner: 'GOWNER', since: 0 }, NOW);
  const flat = new Map<string, { calls: number; refunded: number }>();
  for (const p of inputs.payers) for (const w of p.weeks) flat.set(`${p.id}|${w.week}`, { calls: w.calls, refunded: w.refunded });
  assert.deepEqual([...flat.entries()].sort(), [...ledger.entries()].sort());
});
