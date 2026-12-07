// Prueba manual contra el contrato de uso en testnet (no corre en `npm test`): envía un lote y
// un reembolso de prueba al servicio inventado `prueba-fase2` por el mismo camino que usa el
// trabajo periódico, y comprueba que un reintento no se cuenta dos veces.
//   KIBA_USAGE_CONTRACT_ID=C... KIBA_USAGE_REPORTER_SECRET=S... npx tsx test/e2e-usage.mts
import './_setup-env';
import { Keypair } from '@stellar/stellar-sdk';

const usage = await import('../src/usage');
const { batchIdOf, weekOf } = usage;
const { db, initDb, pool } = await import('../src/db');
await initDb();

const ref = Math.floor(Date.now() / 1000) % 1_000_000_000;
const client = Keypair.random().publicKey();
const now = Math.floor(Date.now() / 1000);
const entries = JSON.stringify([
  { client: null, week: weekOf(now), calls: 2, volume: '20000000' },
  { client, week: weekOf(now), calls: 1, volume: '10000000' },
]);
const batchId = batchIdOf('hold', ref, 0).toString();
await db
  .prepare(
    `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at)
     VALUES (?, 'hold', ?, 0, 'prueba-fase2', ?, 3, 30000000, ?, 'pending', ?)`,
  )
  .run(batchId, ref, entries, 'ab'.repeat(32), now);
await db
  .prepare(`INSERT INTO usage_refunds (claim_id, service, client, amount, week, status, created_at) VALUES (?, 'prueba-fase2', ?, 10000000, ?, 'pending', ?)`)
  .run(ref, client, weekOf(now), now);

console.log('batch_id', batchId, 'cliente', client);
console.log('primer envío', await usage.sendPendingUsage());
console.log(await db.prepare('SELECT status, tx_hash, error FROM usage_batches WHERE batch_id = ?').get(batchId));
console.log(await db.prepare('SELECT status, tx_hash, error FROM usage_refunds WHERE claim_id = ?').get(ref));

// Reintento de lo mismo: el contrato lo rechaza por repetido y se da por enviado.
await db.prepare(`UPDATE usage_batches SET status = 'pending' WHERE batch_id = ?`).run(batchId);
await db.prepare(`UPDATE usage_refunds SET status = 'pending' WHERE claim_id = ?`).run(ref);
console.log('reintento', await usage.sendPendingUsage());
console.log(await db.prepare('SELECT status, error, attempts FROM usage_batches WHERE batch_id = ?').get(batchId));
await pool.end();
