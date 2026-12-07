// Prueba manual contra testnet (no corre en `npm test`): un usuario califica servicios con su
// wallet por el mismo camino que usan el panel y el conector (guardar, armar, firmar, enviar con
// la comisión pagada por Kiba) y se comprueba en la red lo que quedó escrito en Stellar 8004.
//
//   KIBA_8004_REPUTATION_ID=C... KIBA_8004_IDENTITY_ID=C... \
//   SPEND_COLLECTOR_SECRET=S...   (quien paga la comisión; en producción, la cuenta de Kiba)
//   E2E_USER_SECRET=S...          (la wallet del usuario: una cuenta de testnet con fondos)
//   E2E_OTHER_WALLET=G...         (otra cuenta de testnet, dueña de E2E_OWNED_AGENT en 8004)
//   E2E_AGENTS=292,293,294,296    (cuatro identidades de 8004 que NO son de la wallet del usuario)
//   E2E_OWNED_AGENT=293 [E2E_WAIT_S=480]
//     npx tsx test/e2e-rating.mts
//
// Con KIBA_RATING_MAX_FEE_XLM=0.001 E2E_ONLY_CAP=1 solo comprueba el tope de comisión (no envía nada).
//
// Los servicios no existen en el registro de Kiba: el «registro» de la prueba es una lista en
// memoria, y sus identidades son identidades reales de 8004 que quedaron de pruebas anteriores.
// Lo demás (el contrato de reputación, las firmas, quién paga, Horizon) es lo real.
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
const otherWallet = need('E2E_OTHER_WALLET');
const agents = need('E2E_AGENTS').split(',').map(Number);
const ownedAgent = Number(need('E2E_OWNED_AGENT'));
const WAIT_S = Number(process.env.E2E_WAIT_S ?? 480);
const ONLY_CAP = process.env.E2E_ONLY_CAP === '1';

const { db, initDb, pool } = await import('../src/db');
const ratings = await import('../src/ratings');
const { RatingError } = ratings;
const { setRegistryReader } = await import('../src/agents');
const { collectorKeypair, getSpendChain, submitPrepared } = await import('../src/spend');
await initDb();
await db.exec(TRUNCATE_SQL);

const HORIZON = 'https://horizon-testnet.stellar.org';
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
const lastIndex = async (agentId: number) => Number(await read(REPUTATION_ID, 'get_last_index', [u32(agentId), addr(wallet)]));
const xlm = async (account: string) => {
  const r = (await (await fetch(`${HORIZON}/accounts/${account}`)).json()) as { balances: Array<{ asset_type: string; balance: string }> };
  return Number(r.balances.find((b) => b.asset_type === 'native')!.balance);
};
/** La transacción tal como quedó en la red (Horizon tarda un momento en tenerla). */
async function onChain(hash: string): Promise<Record<string, any>> {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${HORIZON}/transactions/${hash}`);
    if (r.ok) return (await r.json()) as Record<string, any>;
    await sleep(1500);
  }
  throw new Error(`Horizon no tiene la transacción ${hash}`);
}
/** Los argumentos de `give_feedback` de una transacción ya en la red. */
function feedbackArgs(tx: Record<string, any>): unknown[] {
  const env = xdr.TransactionEnvelope.fromXDR(tx.envelope_xdr, 'base64');
  const inner = env.switch().name === 'envelopeTypeTxFeeBump' ? env.feeBump().tx().innerTx().v1().tx() : env.v1().tx();
  const invoke = inner.operations()[0].body().invokeHostFunctionOp().hostFunction().invokeContract();
  assert.equal(invoke.functionName().toString(), 'give_feedback');
  return invoke.args().map((a) => scValToNative(a));
}
const fails = async (fn: () => Promise<unknown>, code: string): Promise<string> => {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof RatingError, `se esperaba ${code}, llegó: ${(err as Error).message}`);
    assert.equal(err.code, code);
    return err.message;
  }
  throw new Error(`se esperaba ${code} y no falló`);
};
const signXdr = (preparedXdr: string): string => {
  const t = TransactionBuilder.fromXDR(preparedXdr, Networks.TESTNET) as Transaction;
  t.sign(userKp);
  return t.toXDR();
};
const signHash = (hash: string) => '0x' + userKp.sign(Buffer.from(hash, 'hex')).toString('hex');

// ── El «registro» de la prueba y sus identidades reales ─────────────────────
const registry = new Map<string, string>();
setRegistryReader({
  fetchAgent: (async (service: string) => {
    const owner = registry.get(service);
    return owner ? { service, ownerAddress: owner, pricePerCallBaseUnits: 1_000_000n, endpoint: 'https://e2e.kiba.test', description: 'prueba', createdAt: BigInt(now()) } : null;
  }) as never,
});
async function publish(service: string, agentId: number, owner: string): Promise<void> {
  registry.set(service, owner);
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, 0, ?, ?, 'linked', ?)`)
    .run(service, owner, createHash('sha256').update(service).digest('hex').slice(0, 16), agentId, now());
}
async function user(email: string, address: string): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind) VALUES (?, 'x', 0, ?, ?, 'external') RETURNING id`)
    .run(email, now(), address);
  return Number(r.lastInsertRowid);
}
const pay = (userId: number, service: string) =>
  db
    .prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at, user_id, refunded, usage_batch_id, payer_address) VALUES (?, 'GPUBLISHER', 1000000, ?, ?, 0, NULL, NULL)`)
    .run(service, now(), userId);

const collector = collectorKeypair().publicKey();
console.log('wallet del usuario:', wallet);
console.log('paga la comisión (Kiba):', collector);

const services: string[] = [];
for (const agentId of agents) {
  const owner = String(await read(IDENTITY_ID, 'find_owner', [u32(agentId)]));
  assert.notEqual(owner, wallet, `la identidad ${agentId} es de la wallet del usuario: elige otra`);
  const service = `e2e-calificar-${agentId}`;
  await publish(service, agentId, owner);
  services.push(service);
  console.log(`servicio ${service} → identidad ${agentId}, dueño ${owner}`);
}
const userId = await user('califica@kiba.test', wallet);
for (const s of services) await pay(userId, s);
const [svcA, svcB, svcC, svcD] = services;
const [agentA, agentB, agentC, agentD] = agents;

if (ONLY_CAP) {
  // ── Tope de comisión: con un tope más bajo que lo que pide la red, no se arma nada ──
  const c = await ratings.createRating(userId, { service: svcA, thumb: 'up', reason: 'accurate', source: 'dashboard' });
  const before = await lastIndex(agentA);
  console.log('\ntope de comisión →', await fails(() => ratings.prepareRating(userId, c.ratingId), 'fee_too_high'));
  assert.equal(await lastIndex(agentA), before);
  assert.equal(Number(((await db.prepare('SELECT COUNT(*) AS n FROM spend_prepared').get()) as { n: number }).n), 0);
  console.log('nada se envió ni quedó armado. Tope comprobado.');
  await pool.end();
  process.exit(0);
}

// ── 1. Pulgar arriba, firmando la transacción completa (wallet externa) ──────
{
  const idx0 = await lastIndex(agentA);
  const [walletBefore, collectorBefore] = [await xlm(wallet), await xlm(collector)];
  const created = await ratings.createRating(userId, { service: svcA, thumb: 'up', reason: 'accurate', source: 'dashboard' });
  assert.equal(created.status, 'needs_signature');
  assert.equal(created.hasWallet, true);
  assert.equal(created.counts, true);
  const p = await ratings.prepareRating(userId, created.ratingId);
  assert.ok(p.tx && p.wallet?.address === wallet);
  const sent = await submitPrepared(userId, { signedXdr: signXdr(p.tx.xdr) });
  const r = await ratings.getRating(userId, created.ratingId);
  console.log('\n1. pulgar arriba →', { status: r.status, txHash: r.txHash, feedbackIndex: r.feedbackIndex });
  assert.equal(r.status, 'confirmed');
  assert.equal(r.txHash, sent.hash);
  assert.equal(r.feedbackIndex, idx0 + 1);
  assert.equal(await lastIndex(agentA), idx0 + 1);

  const fb = (await read(REPUTATION_ID, 'read_feedback', [u32(agentA), addr(wallet), u64(idx0 + 1)])) as Record<string, unknown>;
  console.log('   en 8004:', JSON.stringify(fb, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
  assert.equal(Number(fb.value), 100);
  assert.equal(Number(fb.value_decimals), 0);
  assert.equal(fb.tag1, 'kiba');
  assert.equal(fb.tag2, 'utilidad');

  // Lo que quedó firmado en la red: quién califica, el enlace del motivo y su hash.
  const tx = await onChain(sent.hash);
  const args = feedbackArgs(tx);
  const docKey = /feedback\/([0-9a-f]{24})\.json$/.exec(String(args[7]))?.[1];
  assert.ok(docKey, `feedback_uri inesperado: ${args[7]}`);
  const doc = await ratings.feedbackDocument(docKey);
  assert.ok(doc, 'el documento del motivo no se sirve');
  assert.equal(args[0], wallet);
  assert.equal(args[1], agentA);
  assert.equal(args[7], ratings.documentUrl(docKey));
  assert.equal(Buffer.from(args[8] as Uint8Array).toString('hex'), createHash('sha256').update(doc).digest('hex'));
  assert.equal(r.documentUrl, ratings.documentUrl(docKey));
  console.log('   documento:', doc);
  console.log('   feedback_uri:', args[7], '| el hash en la red coincide con el del documento');

  // Quién pagó: la wallet del usuario no pone nada.
  assert.equal(tx.fee_account, collector);
  assert.equal(tx.source_account, wallet);
  const [walletAfter, collectorAfter] = [await xlm(wallet), await xlm(collector)];
  assert.equal(walletAfter, walletBefore);
  console.log('   comisión:', Number(tx.fee_charged) / 1e7, 'XLM, pagada por', tx.fee_account);
  console.log('   saldo de la wallet del usuario: igual |', 'Kiba pagó', (collectorBefore - collectorAfter).toFixed(7), 'XLM');

  const obs = (await db.prepare(`SELECT * FROM reputation_observations WHERE service = ? AND source = 'rating'`).all(svcA)) as Array<Record<string, unknown>>;
  assert.equal(obs.length, 1);
  assert.equal(obs[0].payer_address, wallet);
  // No puede calificar de nuevo el mismo servicio antes de 24 horas.
  console.log('   calificar otra vez →', await fails(() => ratings.createRating(userId, { service: svcA, thumb: 'down', reason: 'slow', source: 'dashboard' }), 'too_soon'));
}

// ── 2. Pulgar abajo, firmando solo el hash (Privy), con espera entre armar y enviar ──
const createdB = await ratings.createRating(userId, { service: svcB, thumb: 'down', reason: 'slow', source: 'connector' });
const preparedB = await ratings.prepareRating(userId, createdB.ratingId);
assert.ok(preparedB.tx);
const armedAt = Date.now();
console.log(`\n2. pulgar abajo armado; se envía a los ${WAIT_S} s para probar el margen de comisión…`);

// ── Mientras tanto (no envían nada): el contrato rechaza al dueño y a una identidad que no existe ──
{
  // La base de datos cree que el dueño es otro; en la red, la identidad es de quien califica.
  const realOwner = String(await read(IDENTITY_ID, 'find_owner', [u32(ownedAgent)]));
  assert.equal(realOwner, otherWallet, `E2E_OWNED_AGENT debe ser de E2E_OTHER_WALLET (es de ${realOwner})`);
  const ownerUser = await user('duenio@kiba.test', otherWallet);
  await publish('e2e-calificar-propio', ownedAgent, wallet);
  await pay(ownerUser, 'e2e-calificar-propio');
  const own = await ratings.createRating(ownerUser, { service: 'e2e-calificar-propio', thumb: 'up', reason: 'fast', source: 'dashboard' });
  console.log('\n3. el dueño real de la identidad califica →', await fails(() => ratings.prepareRating(ownerUser, own.ratingId), 'own_service'));

  await publish('e2e-calificar-fantasma', 4_000_000, otherWallet);
  await pay(userId, 'e2e-calificar-fantasma');
  const ghost = await ratings.createRating(userId, { service: 'e2e-calificar-fantasma', thumb: 'up', reason: 'fast', source: 'dashboard' });
  console.log('4. identidad que no existe en 8004 →', await fails(() => ratings.prepareRating(userId, ghost.ratingId), 'no_identity'));
}

{
  const left = WAIT_S * 1000 - (Date.now() - armedAt);
  if (left > 0) await sleep(left);
  const idx0 = await lastIndex(agentB);
  const sent = await submitPrepared(userId, { hash: preparedB.tx!.hash, signature: signHash(preparedB.tx!.hash) });
  const r = await ratings.getRating(userId, createdB.ratingId);
  const tx = await onChain(sent.hash);
  console.log(`\n2. enviado ${Math.round((Date.now() - armedAt) / 1000)} s después de armarlo →`, { status: r.status, txHash: r.txHash, feedbackIndex: r.feedbackIndex });
  console.log('   comisión:', Number(tx.fee_charged) / 1e7, 'XLM');
  assert.equal(r.status, 'confirmed');
  assert.equal(r.feedbackIndex, idx0 + 1);
  const fb = (await read(REPUTATION_ID, 'read_feedback', [u32(agentB), addr(wallet), u64(idx0 + 1)])) as Record<string, unknown>;
  assert.equal(Number(fb.value), 0);
  assert.equal(fb.tag1, 'kiba');
  assert.equal(fb.tag2, 'utilidad');
}

// ── 5 y 6. Dos calificaciones armadas a la vez; una entra sin que el gateway se entere ──
{
  const cC = await ratings.createRating(userId, { service: svcC, thumb: 'up', reason: 'good_value', source: 'dashboard' });
  const cD = await ratings.createRating(userId, { service: svcD, thumb: 'down', reason: 'incomplete', source: 'dashboard' });
  const pC = await ratings.prepareRating(userId, cC.ratingId);
  const pD = await ratings.prepareRating(userId, cD.ratingId);
  const [idxC, idxD] = [await lastIndex(agentC), await lastIndex(agentD)];

  // 5. La firma de C llega a la red, pero el gateway no recibe la respuesta (se envía por fuera).
  const outer = await getSpendChain().submitSponsored(signXdr(pC.tx!.xdr));
  assert.equal(((await db.prepare('SELECT status FROM service_ratings WHERE id = ?').get(cC.ratingId)) as { status: string }).status, 'pending');
  let rC = await ratings.getRating(userId, cC.ratingId);
  for (let i = 0; i < 20 && rC.status !== 'confirmed'; i++) {
    await sleep(1500); // Horizon tarda un momento en tener la transacción
    rC = await ratings.getRating(userId, cC.ratingId);
  }
  console.log('\n5. respuesta perdida → al consultarla:', { status: rC.status, txHash: rC.txHash, feedbackIndex: rC.feedbackIndex });
  assert.equal(rC.status, 'confirmed');
  assert.equal(rC.txHash, outer);
  assert.equal(rC.feedbackIndex, idxC + 1);
  assert.equal(await lastIndex(agentC), idxC + 1);
  // Pedirla otra vez no arma nada nuevo: ya está.
  assert.equal((await ratings.prepareRating(userId, cC.ratingId, { fresh: true })).tx, undefined);

  // 6. La de D se armó con el número de secuencia que C acaba de gastar: la red la rechaza.
  let stale = '';
  try {
    await submitPrepared(userId, { signedXdr: signXdr(pD.tx!.xdr) });
  } catch (err) {
    stale = (err as Error).message;
  }
  console.log('6. la otra, armada antes, al enviarla →', stale);
  assert.ok(stale, 'la transacción con secuencia vieja debió fallar');
  assert.equal(await lastIndex(agentD), idxD);
  // El panel pide una nueva (`fresh`) y esa sí entra.
  const again = await ratings.prepareRating(userId, cD.ratingId, { fresh: true });
  assert.ok(again.tx && again.tx.hash !== pD.tx!.hash);
  const sent = await submitPrepared(userId, { signedXdr: signXdr(again.tx.xdr) });
  const rD = await ratings.getRating(userId, cD.ratingId);
  console.log('   armada de nuevo →', { status: rD.status, txHash: rD.txHash, feedbackIndex: rD.feedbackIndex });
  assert.equal(rD.status, 'confirmed');
  assert.equal(rD.txHash, sent.hash);
  assert.equal(await lastIndex(agentD), idxD + 1);
}

// ── Resumen que cualquiera puede leer en 8004, filtrado por las etiquetas de Kiba ──
for (const [agentId, expected] of [[agentA, 100], [agentB, 0]] as const) {
  const s = (await read(REPUTATION_ID, 'get_summary', [u32(agentId), nativeToScVal([wallet], { type: 'address' }), str('kiba'), str('utilidad')])) as Record<string, unknown>;
  console.log(`\nget_summary(${agentId}, [wallet], kiba, utilidad) →`, JSON.stringify(s, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
  assert.ok(Number(s.count) >= 1);
  if (Number(s.count) === 1) assert.equal(Number(s.summary_value), expected);
}

await ratings.runRatingsJob();
const rows = (await db.prepare(`SELECT service, thumb, status, source, tx_hash, feedback_index FROM service_ratings ORDER BY created_at`).all()) as Array<Record<string, unknown>>;
console.table(rows);
assert.equal(rows.filter((r) => r.status === 'confirmed').length, 4);
const txs = (await db.prepare(`SELECT outcome, COUNT(*) AS n FROM service_rating_txs GROUP BY outcome ORDER BY outcome`).all()) as Array<Record<string, unknown>>;
console.log('transacciones armadas, por resultado:', JSON.stringify(txs));
assert.equal(Number(((await db.prepare(`SELECT COUNT(*) AS n FROM reputation_observations WHERE source = 'rating'`).get()) as { n: number }).n), 4);

console.log('\nTodo comprobado en testnet.');
await pool.end();
process.exit(0);
