// Prueba manual contra testnet (no corre en `npm test`): el puntaje que calcula el gateway contra
// lo que se lee directo de Stellar 8004. Un usuario califica un servicio dos veces con su wallet
// (por el camino real: guardar, armar, firmar, enviar con la comisión pagada por Kiba), después
// revoca sus calificaciones directo en el contrato, sin pasar por Kiba, y en cada paso se
// comprueba que el puntaje guardado es el que saldría leyendo solo la red.
//
//   KIBA_8004_REPUTATION_ID=C... KIBA_8004_IDENTITY_ID=C... \
//   SPEND_COLLECTOR_SECRET=S...   (quien paga la comisión de calificar; en producción, la cuenta de Kiba)
//   E2E_USER_SECRET=S...          (la wallet del usuario: una cuenta de testnet con fondos; paga sus revocaciones)
//   E2E_AGENT=292                 (una identidad de 8004 que NO es de la wallet del usuario)
//     npx tsx test/e2e-score.mts
//
// El servicio no existe en el registro de Kiba: su identidad es una identidad real de 8004 que
// quedó de pruebas anteriores. Las llamadas pagadas se anotan en la base como ya enviadas (el
// camino al contrato de uso se prueba en e2e-usage.mts). Lo demás (el contrato de reputación,
// las firmas, quién paga, Horizon, la lectura de revocaciones) es lo real.
import './_setup-env';
process.env.STELLAR_NETWORK = 'testnet';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'https://e2e.kiba.test';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Account, Contract, Keypair, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr, type Transaction } from '@stellar/stellar-sdk';
import { TRUNCATE_SQL } from './_setup-env';

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`falta ${k}`);
  return v;
};
const REPUTATION_ID = need('KIBA_8004_REPUTATION_ID');
const IDENTITY_ID = need('KIBA_8004_IDENTITY_ID');
need('SPEND_COLLECTOR_SECRET');
const userKp = Keypair.fromSecret(need('E2E_USER_SECRET'));
const wallet = userKp.publicKey();
const agentId = Number(need('E2E_AGENT'));

const { db, initDb, pool } = await import('../src/db');
const ratings = await import('../src/ratings');
const { setRegistryReader } = await import('../src/agents');
const { submitPrepared } = await import('../src/spend');
const { computeScore, WEEK_SECONDS } = await import('../src/score');
const profile = await import('../src/profile');
await initDb();
await db.exec(TRUNCATE_SQL);
profile.setScoreEnabled(true);

const HORIZON = 'https://horizon-testnet.stellar.org';
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WEEK = Math.floor(now() / WEEK_SECONDS);

/** Lee del contrato sin enviar nada. */
async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(wallet, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`no se pudo leer ${fn}: ${(sim as { error?: string }).error}`);
  return scValToNative(sim.result.retval);
}
/** La transacción tal como quedó en la red (Horizon tarda un momento en tenerla). */
async function onChain(hash: string): Promise<Record<string, any>> {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${HORIZON}/transactions/${hash}`);
    if (r.ok) return (await r.json()) as Record<string, any>;
    await sleep(1500);
  }
  throw new Error(`Horizon no tiene la transacción ${hash}`);
}
const signXdr = (preparedXdr: string): string => {
  const t = TransactionBuilder.fromXDR(preparedXdr, Networks.TESTNET) as Transaction;
  t.sign(userKp);
  return t.toXDR();
};

/** El usuario revoca una calificación suya directo en 8004: la firma y la paga con su wallet. */
async function revokeOnChain(index: number): Promise<string> {
  const tx = new TransactionBuilder(await server.getAccount(wallet), { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(REPUTATION_ID).call('revoke_feedback', addr(wallet), u32(agentId), u64(index)))
    .setTimeout(120)
    .build();
  const ready = await server.prepareTransaction(tx);
  ready.sign(userKp);
  const sent = await server.sendTransaction(ready);
  assert.notEqual(sent.status, 'ERROR', `la red rechazó la revocación: ${JSON.stringify(sent.errorResult ?? sent.status)}`);
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return sent.hash;
    if (r.status === 'FAILED') throw new Error(`la revocación falló en la red: ${sent.hash}`);
    await sleep(1500);
  }
  throw new Error(`la revocación no se confirmó: ${sent.hash}`);
}

/** Lo que dice 8004 de las calificaciones de esta prueba, leído sin pasar por la base de Kiba. */
type ChainRating = { index: number; value: number; revoked: boolean; at: number };
const mine: Array<{ index: number; hash: string }> = [];
async function ratingsOnChain(): Promise<ChainRating[]> {
  const out: ChainRating[] = [];
  for (const m of mine) {
    const fb = (await read(REPUTATION_ID, 'read_feedback', [u32(agentId), addr(wallet), u64(m.index)])) as Record<string, unknown>;
    assert.equal(fb.tag1, 'kiba');
    assert.equal(fb.tag2, 'utilidad');
    const tx = await onChain(m.hash);
    out.push({ index: m.index, value: Number(fb.value), revoked: fb.is_revoked === true, at: Math.floor(Date.parse(tx.created_at) / 1000) });
  }
  return out;
}
/** El puntaje que sale de la fórmula pública con las calificaciones leídas de la red. */
function scoreFromChain(chain: ChainRating[]) {
  // De cada wallet cuenta su última calificación no revocada.
  const last = chain.filter((c) => !c.revoked).sort((a, b) => b.index - a.index)[0];
  return computeScore({
    week: WEEK,
    since: 0,
    payers: [
      { id: wallet, weeks: [{ week: WEEK - 1, calls: 4, refunded: 0 }], rating: last ? { week: Math.floor(last.at / WEEK_SECONDS), up: last.value === 100 } : null },
      { id: otherPayer, weeks: [{ week: WEEK - 1, calls: 3, refunded: 0 }] },
    ],
    callers: [],
  });
}
/** Recalcula en el gateway y comprueba que da lo mismo que leyendo solo la red. */
async function check(step: string, expected: { ratings: number; up: number; down: number }) {
  const done = await profile.computeService(service);
  assert.ok(done, 'el servicio no tiene identidad enlazada');
  const chain = await ratingsOnChain();
  const fromChain = scoreFromChain(chain);
  const u = done.result.usefulness;
  console.log(`\n${step}`);
  console.log('   en 8004:', JSON.stringify(chain));
  console.log('   puntaje del gateway:', done.result.score, '| con lo leído de la red:', fromChain.score);
  console.log('   utilidad:', JSON.stringify({ calificaciones: u.ratings, arriba: u.up, abajo: u.down, piso: u.floor }));
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, expected);
  assert.deepEqual(done.result, fromChain);
  assert.equal((await profile.getReputation(service)).score, fromChain.score);
}

// ── El servicio de la prueba, sobre una identidad real de 8004 ───────────────
const owner = String(await read(IDENTITY_ID, 'find_owner', [u32(agentId)]));
assert.notEqual(owner, wallet, `la identidad ${agentId} es de la wallet del usuario: elige otra`);
const service = `e2e-puntaje-${agentId}`;
const otherPayer = Keypair.random().publicKey();
setRegistryReader({
  fetchAgent: (async (s: string) =>
    s === service ? { service, ownerAddress: owner, pricePerCallBaseUnits: 1_000_000n, endpoint: 'https://e2e.kiba.test', description: 'prueba', createdAt: BigInt(now()) } : null) as never,
});
await db
  .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, 0, ?, ?, 'linked', ?)`)
  .run(service, owner, createHash('sha256').update(service).digest('hex').slice(0, 16), agentId, now());
const userRow = await db
  .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind) VALUES ('califica@kiba.test', 'x', 0, ?, ?, 'external') RETURNING id`)
  .run(now(), wallet);
const userId = Number(userRow.lastInsertRowid);
await db
  .prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at, user_id, refunded, usage_batch_id, payer_address) VALUES (?, 'GPUBLISHER', 1000000, ?, ?, 0, NULL, NULL)`)
  .run(service, now(), userId);
// Las llamadas pagadas, como quedan después de que su lote entró al contrato de uso.
await db
  .prepare(
    `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
     VALUES ('1', 'hold', 1, 0, ?, ?, 7, 7000, 'h', 'sent', ?, ?)`,
  )
  .run(
    service,
    JSON.stringify([
      { client: wallet, week: WEEK - 1, calls: 4, volume: '4000' },
      { client: otherPayer, week: WEEK - 1, calls: 3, volume: '3000' },
    ]),
    now() - 3600,
    now() - 3600,
  );
console.log('wallet del usuario:', wallet);
console.log(`servicio ${service} → identidad ${agentId}, dueño ${owner}`);

/** Califica por el camino real y devuelve el número de la calificación en 8004. */
async function rate(thumb: 'up' | 'down'): Promise<number> {
  const created = await ratings.createRating(userId, { service, thumb, reason: thumb === 'up' ? 'accurate' : 'slow', source: 'dashboard' });
  const p = await ratings.prepareRating(userId, created.ratingId);
  assert.ok(p.tx, 'no se armó la transacción');
  const sent = await submitPrepared(userId, { signedXdr: signXdr(p.tx.xdr) });
  const r = await ratings.getRating(userId, created.ratingId);
  assert.equal(r.status, 'confirmed');
  assert.ok(r.feedbackIndex, 'la calificación quedó sin número de 8004');
  mine.push({ index: r.feedbackIndex, hash: sent.hash });
  console.log(`   calificó ${thumb === 'up' ? 'pulgar arriba' : 'pulgar abajo'}: transacción ${sent.hash}, número ${r.feedbackIndex} en 8004`);
  return r.feedbackIndex;
}

// ── 0. Antes de calificar ────────────────────────────────────────────────────
await check('0. sin calificaciones', { ratings: 0, up: 0, down: 0 });

// ── 1. Pulgar arriba: la semana sale de la fecha de la transacción en la red ──
const first = await rate('up');
{
  await onChain(mine[0].hash);
  const filled = await ratings.fillRatingLedgerTimes();
  assert.deepEqual(filled, [service]);
  const row = (await db.prepare('SELECT landed_at FROM service_ratings WHERE feedback_index = ?').get(first)) as { landed_at: number | string };
  const tx = await onChain(mine[0].hash);
  assert.equal(Number(row.landed_at), Math.floor(Date.parse(tx.created_at) / 1000));
  console.log('   fecha de la transacción según Horizon:', tx.created_at, '→ la misma que guardó el gateway');
}
await check('1. después del pulgar arriba', { ratings: 1, up: 1, down: 0 });

// ── 2. Cambia de opinión: pulgar abajo (en la prueba se salta la espera de 24 horas) ──
await db.prepare('UPDATE service_ratings SET created_at = created_at - 2 * 86400, confirmed_at = confirmed_at - 2 * 86400 WHERE feedback_index = ?').run(first);
const second = await rate('down');
await onChain(mine[1].hash);
await ratings.fillRatingLedgerTimes();
await check('2. después del pulgar abajo (cuenta la última)', { ratings: 1, up: 0, down: 1 });

// ── 3. Revoca el pulgar abajo directo en 8004: Kiba se entera mirando la red ──
/** Hace pasar las 6 horas entre una revisión y la siguiente. */
const letTimePass = () => db.prepare('UPDATE service_ratings SET chain_checked_at = NULL').run();
{
  assert.deepEqual(await ratings.checkRatingRevocations(), []);
  const hash = await revokeOnChain(second);
  console.log(`\n   revocó la número ${second} directo en el contrato: transacción ${hash}`);
  // Sin volver a mirar, el gateway todavía no lo sabe.
  assert.equal((await profile.computeService(service))!.result.usefulness.down, 1);
  await letTimePass();
  const job = await profile.runScoreJob();
  assert.deepEqual(job, { computed: 1, changed: 1 });
  const row = (await db.prepare('SELECT revoked_at FROM service_ratings WHERE feedback_index = ?').get(second)) as { revoked_at: number | null };
  assert.ok(row.revoked_at, 'el gateway no marcó la calificación como revocada');
}
await check('3. revocado el pulgar abajo (vuelve a contar el pulgar arriba)', { ratings: 1, up: 1, down: 0 });

// ── 4. Revoca también el pulgar arriba: queda sin calificaciones ─────────────
{
  const hash = await revokeOnChain(first);
  console.log(`\n   revocó la número ${first}: transacción ${hash}`);
  await letTimePass();
  assert.deepEqual(await ratings.checkRatingRevocations(), [service]);
}
await check('4. revocadas las dos', { ratings: 0, up: 0, down: 0 });

// ── 5. Revocar dos veces no se puede, y el gateway no vuelve a preguntar por una revocada ──
await assert.rejects(() => revokeOnChain(first));
await letTimePass();
assert.deepEqual(await ratings.checkRatingRevocations(), []);
assert.equal(Number(((await db.prepare('SELECT COUNT(*) AS n FROM service_ratings WHERE chain_checked_at IS NOT NULL').get()) as { n: number }).n), 0);

const rows = (await db.prepare('SELECT thumb, status, tx_hash, feedback_index, landed_at, revoked_at FROM service_ratings ORDER BY feedback_index').all()) as Array<Record<string, unknown>>;
console.table(rows);
console.log('\nTodo comprobado en testnet.');
await pool.end();
process.exit(0);
