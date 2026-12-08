// Prueba manual contra testnet (no corre en `npm test`): la atestación semanal de fiabilidad en
// Stellar 8004 (decisión DR-07), por el mismo camino que usa el trabajo periódico y firmada con la
// clave del reporter. Se comprueba en la red lo que quedó escrito, que un corte justo después de
// enviar no deja dos entradas, y que el puntaje del gateway sale igual leyendo solo la red.
//
//   KIBA_USAGE_CONTRACT_ID=C... KIBA_8004_IDENTITY_ID=C... KIBA_8004_REPUTATION_ID=C... \
//   KIBA_USAGE_REPORTER_SECRET=S...   (la clave con la que Kiba atesta; paga las comisiones)
//   E2E_AGENTS=292,293,294,296        (cuatro identidades de 8004 que NO son del reporter)
//   E2E_KIBA_AGENT=291                (una identidad de 8004 que SÍ es del reporter)
//     npx tsx test/e2e-attest.mts
//
// Envía tres transacciones (`give_feedback`), una por cada uno de los tres primeros servicios.
// Los servicios no existen en el registro de Kiba: sus identidades son identidades reales de 8004
// que quedaron de pruebas anteriores, y las llamadas se anotan en la base como las habría visto
// el gateway la semana pasada. Lo demás (el contrato de reputación, la firma, la comisión, el RPC,
// Horizon) es lo real.
import './_setup-env';
process.env.STELLAR_NETWORK = 'testnet';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'https://e2e.kiba.test';
delete process.env.KIBA_ATTEST;
delete process.env.KIBA_ATTEST_MAX_FEE_XLM;
delete process.env.KIBA_ATTEST_MAX_PER_RUN;

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Account, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { TRUNCATE_SQL } from './_setup-env';

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`falta ${k}`);
  return v;
};
const REPUTATION_ID = need('KIBA_8004_REPUTATION_ID');
const IDENTITY_ID = need('KIBA_8004_IDENTITY_ID');
need('KIBA_USAGE_CONTRACT_ID');
need('KIBA_USAGE_REPORTER_SECRET');
const agents = need('E2E_AGENTS').split(',').map(Number);
const kibaAgent = Number(need('E2E_KIBA_AGENT'));
assert.equal(agents.length, 4, 'E2E_AGENTS lleva cuatro identidades');

const { db, initDb, pool } = await import('../src/db');
const attest = await import('../src/attest');
const profile = await import('../src/profile');
const { getReporter } = await import('../src/reporter');
const { computeScore, measureReliability, noDataReliabilityFloor, WEEK_SECONDS } = await import('../src/score');
type Caller = import('../src/score').Caller;
type AttestChain = import('../src/attest').AttestChain;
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
/** La semana en curso; la que se atesta es la anterior, la última que cerró. */
const WEEK = Math.floor(now() / WEEK_SECONDS);
const CLOSED = WEEK - 1;
const kiba = getReporter().address;

/** Lee del contrato sin enviar nada. */
async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(kiba, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`no se pudo leer ${fn}: ${(sim as { error?: string }).error}`);
  return scValToNative(sim.result.retval);
}
const lastIndex = async (agentId: number) => Number(await read(REPUTATION_ID, 'get_last_index', [u32(agentId), addr(kiba)]));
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
  const invoke = env.v1().tx().operations()[0].body().invokeHostFunctionOp().hostFunction().invokeContract();
  assert.equal(invoke.functionName().toString(), 'give_feedback');
  return invoke.args().map((a) => scValToNative(a));
}

// ── Los servicios de la prueba y lo que el gateway vio de cada uno ───────────
type Svc = { name: string; agentId: number; owner: string; clients: Array<[ok: number, failed: number]> };
const phantomId = Number(await read(IDENTITY_ID, 'total_agents', [])) + 100_000;
const owners = new Map<number, string>();
for (const a of [...agents, kibaAgent]) owners.set(a, String(await read(IDENTITY_ID, 'find_owner', [u32(a)])));
for (const a of agents) assert.notEqual(owners.get(a), kiba, `la identidad ${a} es del reporter: elige otra`);
assert.equal(owners.get(kibaAgent), kiba, `la identidad ${kibaAgent} no es del reporter`);

const five = (ok: number, failed: number): Array<[number, number]> => Array.from({ length: 5 }, () => [ok, failed]);
const services: Record<'fiable' | 'falla' | 'corte' | 'callado' | 'deKiba' | 'fantasma', Svc> = {
  // Cinco clientes, todo respondió.
  fiable: { name: `e2e-fiable-${agents[0]}`, agentId: agents[0], owner: owners.get(agents[0])!, clients: five(10, 0) },
  // Cinco clientes, cuatro de cada diez llamadas fallaron.
  falla: { name: `e2e-falla-${agents[1]}`, agentId: agents[1], owner: owners.get(agents[1])!, clients: five(6, 4) },
  // El que sufre el corte: el proceso se cae justo después de enviar su atestación.
  corte: { name: `e2e-corte-${agents[2]}`, agentId: agents[2], owner: owners.get(agents[2])!, clients: [[8, 1], [8, 0], [7, 1]] },
  // Sin llamadas: no se atesta.
  callado: { name: `e2e-callado-${agents[3]}`, agentId: agents[3], owner: owners.get(agents[3])!, clients: [] },
  // Su identidad es del reporter: 8004 no deja que Kiba se califique a sí misma (error #1).
  deKiba: { name: `e2e-de-kiba-${kibaAgent}`, agentId: kibaAgent, owner: kiba, clients: five(5, 0) },
  // Su identidad no existe en 8004 (error #6).
  fantasma: { name: 'e2e-fantasma', agentId: phantomId, owner: owners.get(agents[0])!, clients: five(5, 0) },
};
const sends = [services.fiable, services.falla, services.corte];

/** Los clientes de un servicio como los ve la fórmula. */
const callersOf = new Map<string, Caller[]>();
let n = 0;
for (const s of Object.values(services)) {
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, 0, ?, ?, 'linked', ?)`)
    .run(s.name, s.owner, createHash('sha256').update(s.name).digest('hex').slice(0, 16), s.agentId, now());
  const callers: Caller[] = [];
  for (const [ok, failed] of s.clients) {
    const u = await db
      .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`)
      .run(`cliente-${++n}@kiba.test`, now());
    const userId = Number(u.lastInsertRowid);
    for (let i = 0; i < ok + failed; i++) {
      await db
        .prepare(
          `INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at)
           VALUES (?, 'gateway', 'reliability', ?, NULL, ?, ?, 400, ?)`,
        )
        // A mitad de la semana pasada.
        .run(s.name, i < ok ? 1 : 0, userId, `res_e2e_${n}_${i}`, CLOSED * WEEK_SECONDS + WEEK_SECONDS / 2);
    }
    callers.push({ id: `u:${userId}`, weeks: [{ week: CLOSED, ok, failed }] });
  }
  callersOf.set(s.name, callers);
}
/** El piso que la fórmula pública da al cierre de la semana, calculado aquí aparte del trabajo. */
const expected = (s: Svc) => Math.round(measureReliability({ week: CLOSED, since: 0, callers: callersOf.get(s.name)! }).floor * 10_000);

const rowOf = async (s: Svc) =>
  (await db.prepare('SELECT * FROM reliability_attestations WHERE service = ?').get(s.name)) as Record<string, unknown> | undefined;
const indexes = async () => Object.fromEntries(await Promise.all(Object.values(services).map(async (s) => [s.name, await lastIndex(s.agentId)] as const)));

console.log('Kiba atesta con:', kiba);
console.log(`semana que se atesta: ${CLOSED} (cerró el ${new Date(WEEK * WEEK_SECONDS * 1000).toISOString()})`);
for (const s of Object.values(services)) console.log(`   ${s.name} → identidad ${s.agentId}, dueño ${s.owner}, piso esperado ${s.clients.length ? expected(s) / 10_000 : '(sin llamadas)'}`);

const balanceBefore = await xlm(kiba);
const before = await indexes();

// ── 0. Activa con la configuración de verdad, sin nada inyectado ─────────────
assert.equal(attest.attestEnabled(), true, 'la atestación debería estar activa con estas variables');
process.env.KIBA_ATTEST = 'off';
assert.equal(attest.attestEnabled(), false);
assert.deepEqual(await attest.runAttestJob(), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
delete process.env.KIBA_ATTEST;
console.log('\n0. activa con las variables reales; con KIBA_ATTEST=off no hace nada');

// ── 1. Tope de comisión: si atestar cuesta más que el tope, no se envía nada ──
{
  process.env.KIBA_ATTEST_MAX_FEE_XLM = '0.001';
  const run = await attest.runAttestJob();
  console.log('\n1. con el tope de comisión en 0,001 XLM:', JSON.stringify(run));
  // Las dos que 8004 no acepta se descartan al armarlas (no cuestan nada); las otras tres no se envían.
  assert.deepEqual(run, { attested: 0, pending: 0, none: 0, rejected: 2, failed: 3 });
  assert.deepEqual(await indexes(), before, 'el tope no evitó un envío');
  for (const s of sends) {
    const r = (await rowOf(s))!;
    assert.equal(r.status, 'pending');
    assert.equal(r.pending_hash, null);
    assert.match(String(r.error), /tope/);
    console.log(`   ${s.name}: ${r.error}`);
  }
  // Mientras no toque el reintento, otra pasada no hace nada.
  assert.deepEqual(await attest.runAttestJob(), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  delete process.env.KIBA_ATTEST_MAX_FEE_XLM;
  await db.exec('UPDATE reliability_attestations SET retry_at = 0 WHERE retry_at IS NOT NULL');
}

// ── 2. Las que 8004 no acepta: no se envían y no se insiste ──────────────────
{
  const own = (await rowOf(services.deKiba))!;
  const ghost = (await rowOf(services.fantasma))!;
  console.log('\n2. las que 8004 no acepta:');
  console.log(`   ${services.deKiba.name}: ${own.status} (${own.error})`);
  console.log(`   ${services.fantasma.name}: ${ghost.status} (${ghost.error})`);
  assert.deepEqual([own.status, ghost.status], ['rejected', 'rejected']);
  assert.match(String(own.error), /#1\b/);
  assert.match(String(ghost.error), /#6\b/);
  assert.equal(await rowOf(services.callado), undefined, 'un servicio sin llamadas no lleva fila');
}

// ── 3. La pasada de verdad, con un corte justo después de enviar la tercera ──
// La red es la real. Solo se le quita, una vez, la respuesta a «¿qué pasó con esta transacción?»
// de la atestación del servicio del corte: es lo que vería el gateway si se cae en ese momento.
const real = attest.stellarAttestChain();
let cutHash: string | null = null;
let cut = false;
const withCut: AttestChain = {
  kiba: () => real.kiba(),
  build: async (call) => {
    const signed = await real.build(call);
    if (call.agentId === services.corte.agentId && !cut) cutHash = signed.hash;
    return signed;
  },
  submit: (x) => real.submit(x),
  outcome: async (hash) => {
    if (hash === cutHash && !cut) {
      cut = true;
      throw new Error('corte simulado: el proceso se cayó después de enviar');
    }
    return real.outcome(hash);
  },
  lastIndex: (a, c) => real.lastIndex(a, c),
  feedback: (a, c, i) => real.feedback(a, c, i),
};
attest.setAttestChain(withCut);
{
  const run = await attest.runAttestJob();
  console.log('\n3. pasada con el corte:', JSON.stringify(run));
  assert.deepEqual(run, { attested: 2, pending: 0, none: 0, rejected: 0, failed: 1 });
  assert.equal(cut, true);
  const r = (await rowOf(services.corte))!;
  // Para el gateway quedó «enviada, sin saber»: guardada antes de enviar, con su hash.
  assert.equal(r.status, 'pending');
  assert.equal(r.pending_hash, cutHash);
  assert.equal(r.tx_hash, null);
  // En la red sí entró.
  assert.equal(await lastIndex(services.corte.agentId), before[services.corte.name] + 1);
  console.log(`   ${services.corte.name}: en la base «enviada, sin saber» (${cutHash}); en 8004 ya entró`);
}

// ── 4. Al volver, la reconoce por su hash: no envía otra ─────────────────────
{
  const run = await attest.runAttestJob();
  console.log('\n4. pasada siguiente:', JSON.stringify(run));
  assert.deepEqual(run, { attested: 1, pending: 0, none: 0, rejected: 0, failed: 0 });
  const r = (await rowOf(services.corte))!;
  assert.equal(r.status, 'confirmed');
  assert.equal(r.tx_hash, cutHash);
}

// ── 5. Más pasadas no agregan nada ───────────────────────────────────────────
attest.setAttestChain(null);
{
  for (let i = 0; i < 2; i++) assert.deepEqual(await attest.runAttestJob(), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  const after = await indexes();
  for (const s of Object.values(services)) assert.equal(after[s.name], before[s.name] + (sends.includes(s) ? 1 : 0), `${s.name}: entradas de más o de menos en 8004`);
  console.log('\n5. dos pasadas más: nada nuevo. Una sola entrada por servicio atestado, ninguna en los demás');
}

// ── 6. Lo que quedó escrito en la red, leído sin pasar por la base de Kiba ───
let fees = 0;
const chainFloor = new Map<string, number>();
console.log('\n6. en la red:');
for (const s of sends) {
  const r = (await rowOf(s))!;
  const index = before[s.name] + 1;
  assert.equal(r.status, 'confirmed');
  assert.equal(Number(r.value), expected(s), `${s.name}: el valor guardado no es el de la fórmula`);
  assert.equal(Number(r.feedback_index), index);

  // La entrada en el contrato de reputación.
  const fb = (await read(REPUTATION_ID, 'read_feedback', [u32(s.agentId), addr(kiba), u64(index)])) as Record<string, unknown>;
  assert.equal(Number(fb.value), expected(s));
  assert.equal(Number(fb.value_decimals), 4);
  assert.equal(fb.tag1, 'kiba');
  assert.equal(fb.tag2, 'fiabilidad-v1');
  assert.equal(fb.is_revoked, false);
  chainFloor.set(s.name, Number(fb.value) / 10 ** Number(fb.value_decimals));

  // La transacción: quién la firmó y pagó, y con qué argumentos.
  const tx = await onChain(String(r.tx_hash));
  assert.equal(tx.successful, true);
  assert.equal(tx.source_account, kiba);
  assert.equal(tx.fee_account, kiba);
  const key = attest.attestationKey(s.agentId, CLOSED);
  const doc = await attest.attestationDocument(key);
  assert.ok(doc, 'el documento de la atestación no se sirve');
  const args = feedbackArgs(tx);
  assert.equal(args[0], kiba);
  assert.equal(Number(args[1]), s.agentId);
  assert.equal(Number(args[2]), expected(s));
  assert.equal(Number(args[3]), 4);
  assert.deepEqual([args[4], args[5]], ['kiba', 'fiabilidad-v1']);
  assert.equal(args[6], `${process.env.PUBLIC_URL}/mcp`);
  assert.equal(args[7], `${process.env.PUBLIC_URL}/v1/8004/reliability/${key}.json`);
  assert.equal(Buffer.from(args[8] as Uint8Array).toString('hex'), createHash('sha256').update(doc).digest('hex'), 'el hash de la red no es el del documento');

  // El documento: lo que resume el número, sin decir quién llamó.
  const d = JSON.parse(doc);
  const calls = s.clients.reduce((t, [ok, failed]) => t + ok + failed, 0);
  const failed = s.clients.reduce((t, [, f]) => t + f, 0);
  assert.deepEqual(
    [d.agentId, d.clientAddress, d.value, d.valueDecimals, d.tag1, d.tag2, d.kiba.service, d.kiba.week, d.kiba.callers, d.kiba.calls, d.kiba.failed],
    [s.agentId, kiba, expected(s), 4, 'kiba', 'fiabilidad-v1', s.name, CLOSED, s.clients.length, calls, failed],
  );
  assert.equal(Math.round(d.kiba.floor * 10_000), expected(s));
  assert.ok(!/u:\d+|cliente-/.test(doc), 'el documento no debe identificar a los clientes');

  const fee = Number(tx.fee_charged) / 1e7;
  fees += fee;
  console.log(`   ${s.name}: entrada ${index} de la identidad ${s.agentId}, valor ${fb.value} (${chainFloor.get(s.name)}), ${calls} llamadas, ${failed} fallas`);
  console.log(`      transacción ${r.tx_hash} · comisión ${fee} XLM · fecha ${tx.created_at}`);
}

// ── 7. El puntaje del gateway contra el que sale leyendo solo la red ─────────
console.log('\n7. puntaje:');
for (const s of sends) {
  const done = await profile.computeService(s.name);
  assert.ok(done, 'el servicio no tiene identidad enlazada');
  // Con lo que hay en la red: la fiabilidad atestada y ninguna llamada pagada ni calificación.
  const fromChain = computeScore({ week: WEEK, since: 0, payers: [], callers: [], attested: { floor: chainFloor.get(s.name)!, week: CLOSED } });
  assert.equal(done.result.score, fromChain.score);
  assert.equal(done.result.reliability.floor, chainFloor.get(s.name));
  assert.equal(done.result.reliability.attested, true);
  const p = await profile.getReputation(s.name);
  assert.equal(p.score, fromChain.score);
  assert.equal(p.reliability?.attestation?.txHash, (await rowOf(s))!.tx_hash);
  console.log(`   ${s.name}: puntaje del gateway ${done.result.score} | leyendo solo la red ${fromChain.score} | fiabilidad ${p.reliability?.floor}`);
  console.log(`      ${p.reliability?.attestation?.explorerUrl}`);
}
for (const s of [services.callado, services.deKiba, services.fantasma]) {
  // Sin atestación, la fiabilidad del puntaje es la de un servicio sin datos, haya visto lo que haya visto el gateway.
  const done = await profile.computeService(s.name);
  assert.ok(done);
  assert.equal(done.result.reliability.attested, false);
  assert.equal(done.result.reliability.floor, noDataReliabilityFloor());
  console.log(`   ${s.name}: sin atestación → fiabilidad ${done.result.reliability.floor}, puntaje ${done.result.score}`);
}

// ── 8. Cuánto costó ──────────────────────────────────────────────────────────
{
  const spent = balanceBefore - (await xlm(kiba));
  console.log(`\n8. tres atestaciones: ${fees.toFixed(7)} XLM en comisiones (${(fees / 3).toFixed(7)} cada una); el saldo del reporter bajó ${spent.toFixed(7)} XLM`);
  assert.ok(Math.abs(spent - fees) < 1e-6, 'el reporter pagó algo más que las tres comisiones');
  assert.ok(fees < 1, 'las atestaciones costaron más de lo previsto');
}

const table = (await db
  .prepare('SELECT service, agent_id, week, value, status, feedback_index, tx_hash, error FROM reliability_attestations ORDER BY id')
  .all()) as Array<Record<string, unknown>>;
console.table(table);
console.log('\nTodo comprobado en testnet.');
await pool.end();
process.exit(0);
