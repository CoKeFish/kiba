// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import {
  ATTEST_TAG1,
  ATTEST_TAG2,
  attestEnabled,
  attestationDocument,
  attestationKey,
  listAttestations,
  runAttestJob,
  setAttestChain,
  type AttestCall,
  type AttestChain,
  type AttestOutcome,
  type ChainFeedback,
  type SignedAttestation,
} from '../src/attest';
import { ATTEST_DECIMALS, attestationUrl, computeService, getReputation, reputationProfiles, runScoreJob, setScoreEnabled } from '../src/profile';
import { ContractError } from '../src/reporter';
import { PARAMS, WEEK_SECONDS, measureReliability, type Caller } from '../src/score';

const WEEK = WEEK_SECONDS;
const now = () => Math.floor(Date.now() / 1000);
/** Un instante fijo para todo el archivo: la mitad de la semana en curso. La última cerrada es W − 1. */
const W = Math.floor(now() / WEEK);
const NOW = W * WEEK + WEEK / 2;
/** Un instante de hace `weeks` semanas (0 = la semana en curso). */
const ago = (weeks: number) => NOW - weeks * WEEK;
const wallet = () => Keypair.random().publicKey();

// ─── La red de mentira ──────────────────────────────────────────────────────

type OnSubmit =
  /** Entra a la red. */
  | 'land'
  /** Entra, pero la respuesta se pierde: quien envía recibe un error. */
  | 'land-then-throw'
  /** No llega nunca a la red, sin error. */
  | 'drop'
  /** No llega a la red y quien envía recibe un error. */
  | 'throw'
  /** Entra a la red y falla allí (paga comisión, no deja nada). */
  | 'fail';

class FakeChain implements AttestChain {
  readonly address = wallet();
  /** Entradas de 8004 por identidad y cliente. */
  readonly entries = new Map<string, ChainFeedback[]>();
  /** Transacciones que la red recuerda. */
  readonly txs = new Map<string, { call: AttestCall; state: 'built' | 'landed' | 'failed'; expiresAt: number }>();
  readonly built: AttestCall[] = [];
  submits = 0;
  onSubmit: OnSubmit = 'land';
  feeXlm = 0.15;
  /** Hora del último bloque y del más viejo que el RPC recuerda. */
  ledgerTime = now();
  oldest = 0;
  /** Identidades que 8004 rechaza, con el número del error. */
  readonly rejects = new Map<number, number>();
  buildError: Error | null = null;
  /** Todo falla: el RPC no responde. */
  down = false;
  /** Las lecturas de 8004 fallan (lo demás responde). */
  readsDown = false;
  private n = 0;

  private check(): void {
    if (this.down) throw new Error('el RPC no responde');
  }
  private key(agentId: number, client: string): string {
    return `${agentId}|${client}`;
  }
  of(agentId: number, client = this.address): ChainFeedback[] {
    return this.entries.get(this.key(agentId, client)) ?? [];
  }

  kiba(): string {
    return this.address;
  }

  async build(call: AttestCall): Promise<SignedAttestation> {
    this.check();
    const code = this.rejects.get(call.agentId);
    if (code != null) throw new ContractError(code, `el contrato rechazó give_feedback: error #${code}`);
    if (this.buildError) throw this.buildError;
    const hash = `${String(++this.n).padStart(4, '0')}${'ab'.repeat(30)}`;
    const expiresAt = this.ledgerTime + 60;
    this.txs.set(hash, { call, state: 'built', expiresAt });
    this.built.push(call);
    return { hash, xdr: `xdr:${hash}`, expiresAt, feeXlm: this.feeXlm };
  }

  async submit(signedXdr: string): Promise<void> {
    this.check();
    this.submits++;
    const tx = this.txs.get(signedXdr.slice(4));
    if (!tx) throw new Error('la red no conoce esa transacción');
    // Reenviar una que ya entró no la aplica otra vez.
    if (tx.state !== 'built') return;
    if (this.ledgerTime > tx.expiresAt) throw new Error('txTOO_LATE');
    if (this.onSubmit === 'drop') return;
    if (this.onSubmit === 'throw') throw new Error('se cayó la conexión');
    if (this.onSubmit === 'fail') {
      tx.state = 'failed';
      return;
    }
    tx.state = 'landed';
    const k = this.key(tx.call.agentId, this.address);
    this.entries.set(k, [...(this.entries.get(k) ?? []), { value: tx.call.value, decimals: ATTEST_DECIMALS, tag1: ATTEST_TAG1, tag2: ATTEST_TAG2, revoked: false }]);
    if (this.onSubmit === 'land-then-throw') throw new Error('se perdió la respuesta');
  }

  async outcome(hash: string): Promise<AttestOutcome> {
    this.check();
    const tx = this.txs.get(hash);
    if (tx?.state === 'landed') return { status: 'success' };
    if (tx?.state === 'failed') return { status: 'failed' };
    return { status: 'not_found', latestLedgerTime: this.ledgerTime, oldestLedgerTime: this.oldest };
  }

  async lastIndex(agentId: number, client: string): Promise<number> {
    this.check();
    if (this.readsDown) throw new Error('no se pudo leer get_last_index');
    return (this.entries.get(this.key(agentId, client)) ?? []).length;
  }

  async feedback(agentId: number, client: string, index: number): Promise<ChainFeedback | null> {
    this.check();
    if (this.readsDown) throw new Error('no se pudo leer read_feedback');
    return (this.entries.get(this.key(agentId, client)) ?? [])[index - 1] ?? null;
  }
}

let chain: FakeChain;

before(async () => {
  await initDb();
});

after(async () => {
  setAttestChain(null);
  setScoreEnabled(null);
  delete process.env.KIBA_ATTEST;
  delete process.env.KIBA_ATTEST_MAX_PER_RUN;
  delete process.env.KIBA_ATTEST_MAX_FEE_XLM;
  await pool.end();
});

let seq = 1;
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  seq = 1;
  chain = new FakeChain();
  setAttestChain(chain);
  setScoreEnabled(true);
  delete process.env.KIBA_ATTEST;
  delete process.env.KIBA_ATTEST_MAX_PER_RUN;
  delete process.env.KIBA_ATTEST_MAX_FEE_XLM;
});

// ─── Ayudas ─────────────────────────────────────────────────────────────────

async function user(email: string, spendAddress: string | null = null): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind) VALUES (?, 'x', 0, ?, ?, ?) RETURNING id`)
    .run(email, now(), spendAddress, spendAddress ? 'external' : null);
  return Number(r.lastInsertRowid);
}

/** Un servicio con su identidad de 8004 (enlazada, salvo que se diga otra cosa). Devuelve su agent_id. */
async function publish(service: string, owner: string = wallet(), o: { ownerUser?: number; since?: number; status?: string } = {}): Promise<number> {
  const agentId = 100 + seq++;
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

/** Llamadas vistas por el gateway: `ok` que respondieron y `failed` que fallaron, de un cliente, en un instante. */
async function calls(service: string, userId: number | null, ok: number, failed: number, at: number, o: { payer?: string; latency?: number } = {}) {
  for (let i = 0; i < ok + failed; i++) {
    await db
      .prepare(
        `INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at)
         VALUES (?, 'gateway', 'reliability', ?, ?, ?, ?, ?, ?)`,
      )
      .run(service, i < ok ? 1 : 0, o.payer ?? null, userId, `res_${seq++}`, o.latency ?? 500, at);
  }
}

/** Una llamada pagada ya anotada en el contrato de uso (para que el servicio tenga historia). */
async function paid(service: string, client: string, week: number, n: number) {
  const id = seq++;
  await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
       VALUES (?, 'hold', ?, 0, ?, ?, ?, ?, 'h', 'sent', ?, ?)`,
    )
    .run(String(id), id, service, JSON.stringify([{ client, week, calls: n, volume: String(n * 1000) }]), n, n * 1000, now() - 3600, now() - 3600);
}

type AttRow = Record<string, unknown>;
const rows = async (service?: string) =>
  (await db
    .prepare(`SELECT * FROM reliability_attestations ${service ? 'WHERE service = ?' : ''} ORDER BY week, id`)
    .all(...(service ? [service] : []))) as AttRow[];
const statuses = async (service: string) => (await rows(service)).map((r) => `${Number(r.week) - W}:${r.status}`);
/** Deja que los reintentos corran ya, sin esperar los minutos de verdad. */
const retryNow = () => db.exec('UPDATE reliability_attestations SET retry_at = 0 WHERE retry_at IS NOT NULL');
/** El piso que la fórmula da para esos clientes al cierre de una semana, como entero con 4 decimales. */
const floorOf = (callers: Caller[], week = W - 1, since = 0) => Math.round(measureReliability({ week, since, callers }).floor * 10 ** ATTEST_DECIMALS);
const caller = (id: string, weeks: Array<[week: number, ok: number, failed: number]>): Caller => ({ id, weeks: weeks.map(([week, ok, failed]) => ({ week, ok, failed })) });

/** Cinco clientes con llamadas la semana pasada: `ok` buenas y `failed` malas cada uno. */
async function fiveClients(service: string, ok: number, failed: number, at = ago(1)): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const u = await user(`${service}-c${i}-${seq}@test`);
    ids.push(u);
    await calls(service, u, ok, failed, at);
  }
  return ids;
}

// ─── Qué valor se publica ───────────────────────────────────────────────────

test('un servicio sin llamadas no se atesta, y su puntaje usa la fiabilidad de un servicio sin datos', async () => {
  await publish('callado');
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 0);
  assert.deepEqual(await rows(), []);
  await computeService('callado', NOW);
  const p = await getReputation('callado');
  assert.deepEqual([p.score, p.reliability?.floor, p.reliability?.attested], [0.4131, 0.864, false]);
});

test('llamadas buenas de varios clientes: se publica el piso de la fórmula, con las etiquetas, el enlace y el hash del documento', async () => {
  const agentId = await publish('bueno');
  const ids = await fiveClients('bueno', 10, 0);
  const run = await runAttestJob(NOW);
  assert.deepEqual(run, { attested: 1, pending: 0, none: 0, rejected: 0, failed: 0 });

  const expected = floorOf(ids.map((u) => caller(`u:${u}`, [[W - 1, 10, 0]])));
  // 0,9224: cinco clientes que llegaron justo esa semana. Un cliente pesa la mitad en su primera
  // semana, también aquí: es la misma regla de la fórmula.
  assert.equal(expected, 9224);
  assert.equal(chain.built.length, 1);
  const call = chain.built[0];
  assert.deepEqual([call.agentId, call.value], [agentId, expected]);
  assert.equal(call.uri, attestationUrl(attestationKey(agentId, W - 1)));
  assert.match(call.uri, new RegExp(`/v1/8004/reliability/v1-${agentId}-${W - 1}\\.json$`));
  assert.deepEqual(chain.of(agentId), [{ value: expected, decimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1', revoked: false }]);

  const [row] = await rows('bueno');
  assert.deepEqual(
    [row.status, Number(row.week), Number(row.value), Number(row.feedback_index), row.attester, row.pending_hash, row.error],
    ['confirmed', W - 1, expected, 1, chain.address, null, null],
  );
  assert.equal(typeof row.tx_hash, 'string');
  assert.ok(Number(row.confirmed_at) > 0);

  // El documento público es exactamente el que se firmó: su hash es el que viajó a 8004.
  const doc = (await attestationDocument(attestationKey(agentId, W - 1)))!;
  assert.equal(createHash('sha256').update(doc).digest('hex'), call.hash);
  const parsed = JSON.parse(doc);
  assert.deepEqual(
    { agentId: parsed.agentId, clientAddress: parsed.clientAddress, value: parsed.value, valueDecimals: parsed.valueDecimals, tag1: parsed.tag1, tag2: parsed.tag2 },
    { agentId, clientAddress: chain.address, value: expected, valueDecimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1' },
  );
  assert.deepEqual(parsed.kiba, {
    service: 'bueno',
    what: 'reliability',
    formulaVersion: '1',
    week: W - 1,
    fromWeek: W - 12,
    weekEndedAt: new Date(W * WEEK * 1000).toISOString(),
    mean: 0.9714,
    floor: 0.9224,
    callers: 5,
    calls: 50,
    failed: 0,
    p95Ms: 500,
  });
  // No dice quién llamó: solo totales.
  for (const u of ids) assert.equal(doc.includes(`u:${u}`), false);
});

test('un servicio que falla la mitad de las veces queda con un piso bajo, y su puntaje baja cuando entra la atestación', async () => {
  await publish('flojo');
  const ids = await fiveClients('flojo', 5, 5);
  await computeService('flojo', NOW);
  assert.equal((await getReputation('flojo')).score, 0.4131);

  await runAttestJob(NOW);
  const expected = floorOf(ids.map((u) => caller(`u:${u}`, [[W - 1, 5, 5]])));
  assert.equal(expected, 6219);
  assert.equal(chain.built[0].value, expected);

  // La pasada del puntaje se entera sola de que hay una atestación nueva.
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const p = await getReputation('flojo');
  assert.deepEqual([p.reliability?.floor, p.reliability?.attested], [0.6219, true]);
  assert.equal(p.score, Math.round(0.6219 * p.usefulness!.floor * p.noClaim!.floor * 1e4) / 1e4);
  assert.equal(p.score, 0.2974);
});

test('las llamadas de quien publicó el servicio no cuentan: si solo se llamó a sí mismo no hay nada que atestar', async () => {
  const owner = wallet();
  const dueño = await user('dueno@test', wallet());
  await publish('solo', owner, { ownerUser: dueño });
  await calls('solo', dueño, 400, 0, ago(1));
  await calls('solo', null, 50, 0, ago(1), { payer: owner }); // la wallet que cobra, por fuera
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 1, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 0);
  assert.deepEqual(await statuses('solo'), ['-1:none']);
  // Y no se vuelve a calcular en cada pasada de esa semana.
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  assert.equal((await rows('solo')).length, 1);
  // El documento de una semana sin atestación no se publica.
  assert.equal(await attestationDocument(String((await rows('solo'))[0].doc_key)), null);
});

test('el publicador que se llama mil veces no mejora lo que se atesta de sus clientes de verdad', async () => {
  const dueño = await user('dueno@test', wallet());
  await publish('inflado', wallet(), { ownerUser: dueño });
  await calls('inflado', dueño, 1000, 0, ago(1));
  const a = await user('a@test');
  const b = await user('b@test');
  await calls('inflado', a, 1, 3, ago(1));
  await calls('inflado', b, 2, 2, ago(1));
  await runAttestJob(NOW);
  assert.equal(chain.built[0].value, floorOf([caller(`u:${a}`, [[W - 1, 1, 3]]), caller(`u:${b}`, [[W - 1, 2, 2]])]));
  const doc = JSON.parse((await attestationDocument(String((await rows('inflado'))[0].doc_key)))!);
  assert.deepEqual([doc.kiba.callers, doc.kiba.calls, doc.kiba.failed], [2, 8, 5]);
});

test('un solo cliente con mil llamadas pesa lo mismo que con diez: el tope por cliente también vale aquí', async () => {
  await publish('mil');
  await publish('diez');
  const u = await user('u@test');
  await calls('mil', u, 0, 1000, ago(1));
  await calls('diez', u, 0, 10, ago(1));
  await runAttestJob(NOW);
  const byAgent = new Map(chain.built.map((c) => [c.agentId, c.value]));
  const [mil, diez] = [(await rows('mil'))[0], (await rows('diez'))[0]];
  assert.equal(byAgent.get(Number(mil.agent_id)), byAgent.get(Number(diez.agent_id)));
  // Un solo cliente, en su primera semana, baja el piso de 0,864 a 0,677.
  assert.equal(Number(mil.value), 6770);
  // Desde la semana siguiente pesa completo, y ahí está su tope: 0,5688. Ni con mil fallas más baja de ahí.
  await calls('mil', u, 0, 1000, ago(0));
  await runAttestJob(NOW + WEEK);
  assert.equal(Number((await rows('mil'))[1].value), 5688);
  assert.equal(Number((await rows('diez'))[1].value), 5688); // diez fallas ya llegan al tope
});

test('lo que pasó antes de que la identidad valiera es del dueño anterior y no se atesta', async () => {
  await publish('heredado', wallet(), { since: W - 2 });
  const u = await user('u@test');
  const v = await user('v@test');
  await calls('heredado', u, 0, 300, ago(5)); // del dueño anterior
  await calls('heredado', v, 6, 0, ago(1));
  await runAttestJob(NOW);
  assert.equal(chain.built[0].value, floorOf([caller(`u:${v}`, [[W - 1, 6, 0]])], W - 1, W - 2));
  const doc = JSON.parse((await attestationDocument(String((await rows('heredado'))[0].doc_key)))!);
  assert.deepEqual([doc.kiba.fromWeek, doc.kiba.calls, doc.kiba.failed], [W - 2, 6, 0]);
});

test('lo de la semana en curso no entra en la atestación de la semana que cerró', async () => {
  await publish('reciente');
  const u = await user('u@test');
  const v = await user('v@test');
  await calls('reciente', u, 8, 0, ago(1));
  await calls('reciente', v, 0, 200, ago(0)); // esta semana se rompió
  await calls('reciente', u, 0, 200, W * WEEK + 5); // justo después del cierre
  await calls('reciente', u, 2, 0, W * WEEK - 5); // justo antes: sí entra
  await runAttestJob(NOW);
  assert.equal(chain.built[0].value, floorOf([caller(`u:${u}`, [[W - 1, 10, 0]])]));
  // El perfil sí muestra lo que se está midiendo ahora.
  await computeService('reciente', NOW);
  const p = await getReputation('reciente');
  assert.equal(p.reliability?.measured.failed, 400);
  assert.equal(p.reliability?.attested, true);
});

test('un servicio que solo tuvo llamadas esta semana espera al cierre: todavía no hay nada que atestar', async () => {
  await publish('nuevo');
  await fiveClients('nuevo', 4, 0, ago(0));
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  assert.deepEqual(await rows(), []);
  // Una semana después, sí.
  assert.equal((await runAttestJob(NOW + WEEK)).attested, 1);
  assert.deepEqual(await statuses('nuevo'), ['0:confirmed']);
});

test('cuando toda la actividad sale de la ventana se publica una última vez el piso «sin datos», y después nada más', async () => {
  const agentId = await publish('apagado');
  await fiveClients('apagado', 0, 6, ago(1));
  await runAttestJob(NOW);
  assert.ok(chain.built[0].value < 6000);
  // Mientras quede algo en la ventana se sigue atestando, y el piso se va recuperando con el olvido.
  await runAttestJob(NOW + 5 * WEEK);
  await runAttestJob(NOW + 9 * WEEK);
  assert.equal(chain.built.length, 3);
  assert.ok(chain.built[1].value < chain.built[2].value && chain.built[2].value < 8640, `${chain.built[1].value} y ${chain.built[2].value}`);
  // 12 semanas después de sus últimas llamadas ya no queda nada: vuelve al piso de un servicio sin datos.
  const later = NOW + PARAMS.windowWeeks * WEEK;
  assert.equal((await runAttestJob(later)).attested, 1);
  assert.equal(chain.built[3].value, 8640);
  const doc = JSON.parse((await attestationDocument(attestationKey(agentId, W + 11)))!);
  assert.deepEqual([doc.kiba.callers, doc.kiba.calls, doc.kiba.floor], [0, 0, 0.864]);
  // La semana siguiente no hay nada nuevo que decir.
  assert.deepEqual(await runAttestJob(later + WEEK), { attested: 0, pending: 0, none: 1, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 4);
  // Si vuelve a tener llamadas, se vuelve a atestar.
  await fiveClients('apagado', 3, 0, later + WEEK);
  assert.equal((await runAttestJob(later + 2 * WEEK)).attested, 1);
  assert.ok(chain.built[4].value > 8640);
});

// ─── Cuándo se atesta ───────────────────────────────────────────────────────

test('una sola atestación por identidad y semana, por muchas veces que corra el trabajo', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 1);
  for (let i = 0; i < 4; i++) await runAttestJob(NOW);
  await runAttestJob(NOW + 3600);
  assert.equal(chain.built.length, 1);
  assert.equal(chain.of(agentId).length, 1);
  assert.deepEqual(await statuses('svc'), ['-1:confirmed']);
});

test('en el primer despliegue se atesta la última semana cerrada, con todo lo visto en la ventana', async () => {
  await publish('viejo');
  const u = await user('u@test');
  const v = await user('v@test');
  await calls('viejo', u, 4, 1, ago(6));
  await calls('viejo', v, 2, 0, ago(3));
  await calls('viejo', u, 1, 1, ago(1));
  await calls('viejo', v, 0, 9, ago(13)); // fuera de la ventana
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.built.length, 1);
  assert.equal(chain.built[0].value, floorOf([caller(`u:${u}`, [[W - 6, 4, 1], [W - 1, 1, 1]]), caller(`u:${v}`, [[W - 3, 2, 0]])]));
  assert.deepEqual(await statuses('viejo'), ['-1:confirmed']);
});

test('justo después del cierre se espera un margen antes de atestar', async () => {
  await publish('svc');
  await fiveClients('svc', 3, 0, ago(1));
  assert.equal((await runAttestJob(W * WEEK + 30)).attested, 0);
  assert.equal(chain.built.length, 0);
  assert.equal((await runAttestJob(W * WEEK + 121)).attested, 1);
});

test('si el trabajo estuvo caído dos semanas no rellena las viejas: atesta solo la última cerrada', async () => {
  await publish('svc');
  await fiveClients('svc', 3, 1, ago(3));
  // Hace dos semanas quiso atestar y la red no respondió.
  chain.buildError = new Error('el RPC no responde');
  assert.deepEqual(await runAttestJob(NOW - 2 * WEEK), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 1 });
  assert.deepEqual(await statuses('svc'), ['-3:pending']);
  chain.buildError = null;
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.deepEqual(await statuses('svc'), ['-3:skipped', '-1:confirmed']);
  assert.equal(chain.built.length, 1);
  assert.equal(JSON.parse((await attestationDocument(String((await rows('svc'))[1].doc_key)))!).kiba.week, W - 1);
});

test('con más servicios que el máximo por pasada, sigue en la siguiente sin repetir ninguno', async () => {
  process.env.KIBA_ATTEST_MAX_PER_RUN = '2';
  const agents: number[] = [];
  const u = await user('u@test');
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    agents.push(await publish(name));
    await calls(name, u, 2, 0, ago(1));
  }
  assert.equal((await runAttestJob(NOW)).attested, 2);
  assert.equal((await runAttestJob(NOW)).attested, 2);
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal((await runAttestJob(NOW)).attested, 0);
  assert.deepEqual(chain.built.map((c) => c.agentId).sort(), [...agents].sort());
  for (const id of agents) assert.equal(chain.of(id).length, 1);
});

test('un servicio que no deja atestarse no les quita el turno a los demás', async () => {
  process.env.KIBA_ATTEST_MAX_PER_RUN = '1';
  const u = await user('u@test');
  const roto = await publish('a-roto');
  const sano = await publish('b-sano');
  await calls('a-roto', u, 2, 0, ago(1));
  await calls('b-sano', u, 2, 0, ago(1));
  chain.rejects.set(roto, 6);
  await runAttestJob(NOW);
  await runAttestJob(NOW);
  assert.deepEqual(await statuses('a-roto'), ['-1:rejected']);
  assert.deepEqual(await statuses('b-sano'), ['-1:confirmed']);
  assert.equal(chain.of(sano).length, 1);
});

test('un servicio cuya identidad todavía no está enlazada espera, y se atesta cuando lo esté', async () => {
  const agentId = await publish('a-medias', wallet(), { status: 'transferred' });
  await fiveClients('a-medias', 3, 0);
  assert.equal((await runAttestJob(NOW)).attested, 0);
  assert.deepEqual(await rows(), []);
  await db.prepare(`UPDATE service_identities SET status = 'linked' WHERE agent_id = ?`).run(agentId);
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.of(agentId).length, 1);
});

test('cambio de dueño: la atestación del dueño anterior no vale para el nuevo, que empieza sin datos', async () => {
  const first = await publish('svc', wallet());
  await fiveClients('svc', 0, 8, ago(1));
  await runAttestJob(NOW);
  await computeService('svc', NOW);
  assert.equal((await getReputation('svc')).reliability?.attested, true);
  assert.ok((await getReputation('svc')).score! < 0.3);

  // Otra wallet registra el mismo nombre: identidad nueva, que vale desde esta semana.
  const second = await publish('svc', wallet(), { since: W });
  assert.notEqual(second, first);
  assert.equal((await runAttestJob(NOW)).attested, 0); // todavía no tiene ninguna semana cerrada
  await computeService('svc', NOW);
  let p = await getReputation('svc');
  assert.deepEqual([p.reliability?.floor, p.reliability?.attested, p.score], [0.864, false, 0.4131]);

  // Cuando cierre su primera semana se atesta lo suyo, sobre su identidad.
  await fiveClients('svc', 6, 0, ago(0));
  assert.equal((await runAttestJob(NOW + WEEK)).attested, 1);
  assert.deepEqual([chain.of(first).length, chain.of(second).length], [1, 1]);
  assert.ok(chain.of(second)[0].value > 9000);
  await computeService('svc', NOW + WEEK);
  p = await getReputation('svc');
  assert.deepEqual([p.reliability?.attested, p.reliability?.attestation?.week], [true, W]);
});

// ─── Lo que sale mal ────────────────────────────────────────────────────────

test('la respuesta de la red se pierde al enviar: la atestación entró y no se publica otra', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'land-then-throw';
  assert.equal((await runAttestJob(NOW)).attested, 1);
  chain.onSubmit = 'land';
  await runAttestJob(NOW);
  await runAttestJob(NOW);
  assert.equal(chain.built.length, 1);
  assert.equal(chain.of(agentId).length, 1);
  assert.deepEqual(await statuses('svc'), ['-1:confirmed']);
});

test('el gateway se cae después de firmar y antes de saber qué pasó: la siguiente pasada reenvía LA MISMA y entra una sola vez', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop'; // no llegó a la red y nadie se enteró
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 1, none: 0, rejected: 0, failed: 0 });
  const [pending] = await rows('svc');
  assert.equal(pending.status, 'pending');
  assert.ok(pending.pending_hash && pending.pending_xdr);
  assert.equal(chain.of(agentId).length, 0);

  chain.onSubmit = 'land';
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.built.length, 1); // no se armó otra
  assert.equal(chain.of(agentId).length, 1);
  const [done] = await rows('svc');
  assert.deepEqual([done.status, done.tx_hash, done.pending_hash, Number(done.feedback_index)], ['confirmed', pending.pending_hash, null, 1]);
});

test('mientras una atestación está en camino no se arma otra para esa identidad, ni siquiera al cerrar otra semana', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  chain.down = true; // la red deja de responder una semana entera
  assert.deepEqual(await runAttestJob(NOW + WEEK), { attested: 0, pending: 1, none: 0, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 1);
  assert.deepEqual(await statuses('svc'), ['-1:pending']);
  // Vuelve la red: la vieja ya venció sin entrar y se atesta la última semana cerrada.
  chain.down = false;
  chain.onSubmit = 'land';
  chain.ledgerTime += 3600;
  await runAttestJob(NOW + WEEK);
  await runAttestJob(NOW + WEEK);
  assert.deepEqual(await statuses('svc'), ['-1:skipped', '0:confirmed']);
  assert.equal(chain.of(agentId).length, 1);
});

test('la transacción vence sin entrar: se arma otra, y en 8004 queda una sola', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  // Todavía puede entrar: se reenvía la misma y se sigue esperando.
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 1, none: 0, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 1);
  assert.equal(chain.submits, 2);

  chain.ledgerTime += 120; // ya venció
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 1 });
  let [row] = await rows('svc');
  assert.deepEqual([row.status, row.pending_hash, Number(row.attempts), Number(row.chain_failures)], ['pending', null, 1, 0]);
  assert.match(String(row.error), /venció sin entrar/);
  // El reintento espera unos minutos.
  assert.equal((await runAttestJob(NOW)).attested, 0);
  assert.equal(chain.built.length, 1);

  await retryNow();
  chain.onSubmit = 'land';
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.built.length, 2);
  // El número y el documento son los mismos de la primera vez.
  assert.deepEqual([chain.built[1].value, chain.built[1].hash, chain.built[1].uri], [chain.built[0].value, chain.built[0].hash, chain.built[0].uri]);
  assert.equal(chain.of(agentId).length, 1);
  [row] = await rows('svc');
  assert.deepEqual([row.status, row.error], ['confirmed', null]);
});

test('la transacción entra a la red y falla allí: se reintenta, y a la tercera se deja por esa semana', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'fail';
  for (let i = 1; i <= 3; i++) {
    assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 1 }, `intento ${i}`);
    const [row] = await rows('svc');
    assert.deepEqual([row.status, Number(row.chain_failures)], [i < 3 ? 'pending' : 'failed', i]);
    assert.match(String(row.error), /entró a la red y falló/);
    await retryNow();
  }
  // No más intentos esta semana, aunque la red ya funcione.
  chain.onSubmit = 'land';
  assert.equal((await runAttestJob(NOW)).attested, 0);
  assert.equal(chain.built.length, 3);
  assert.equal(chain.of(agentId).length, 0);
  // El puntaje sigue funcionando, con la fiabilidad de un servicio sin datos.
  await computeService('svc', NOW);
  assert.deepEqual([(await getReputation('svc')).reliability?.attested, (await getReputation('svc')).score], [false, 0.4131]);
  // La semana siguiente se vuelve a intentar.
  assert.equal((await runAttestJob(NOW + WEEK)).attested, 1);
  assert.deepEqual(await statuses('svc'), ['-1:failed', '0:confirmed']);
});

test('8004 no acepta la atestación (la identidad es de Kiba, o no existe): no se insiste esa semana y no se gasta nada', async () => {
  const propio = await publish('de-kiba', chain.address);
  const fantasma = await publish('fantasma');
  const u = await user('u@test');
  await calls('de-kiba', u, 5, 0, ago(1));
  await calls('fantasma', u, 5, 0, ago(1));
  chain.rejects.set(propio, 1);
  chain.rejects.set(fantasma, 6);
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 2, failed: 0 });
  assert.deepEqual(await statuses('de-kiba'), ['-1:rejected']);
  assert.match(String((await rows('fantasma'))[0].error), /error #6/);
  assert.equal(chain.submits, 0);
  for (let i = 0; i < 3; i++) assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  await computeService('de-kiba', NOW);
  assert.deepEqual([(await getReputation('de-kiba')).reliability?.floor, (await getReputation('de-kiba')).reliability?.attested], [0.864, false]);
  // Si la semana siguiente ya se puede (la identidad se transfirió), se atesta.
  chain.rejects.delete(propio);
  await runAttestJob(NOW + WEEK);
  assert.deepEqual(await statuses('de-kiba'), ['-1:rejected', '0:confirmed']);
});

test('si la comisión pasa del tope no se envía nada, y se envía cuando vuelve a lo normal', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.feeXlm = 24.9; // lo que costó en testnet una llamada que renovaba el contrato entero de 8004
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 1 });
  assert.equal(chain.submits, 0);
  let [row] = await rows('svc');
  assert.deepEqual([row.status, row.pending_hash], ['pending', null]);
  assert.match(String(row.error), /costaría hasta 24\.9 XLM \(tope: 1\)/);
  // Por mucho que se repita, no se da por perdida: no se gastó nada.
  for (let i = 0; i < 8; i++) {
    await retryNow();
    await runAttestJob(NOW);
  }
  [row] = await rows('svc');
  assert.deepEqual([row.status, Number(row.chain_failures)], ['pending', 0]);
  assert.equal(chain.of(agentId).length, 0);

  chain.feeXlm = 0.15;
  await retryNow();
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.of(agentId).length, 1);
  // El tope se puede cambiar por variable de entorno.
  process.env.KIBA_ATTEST_MAX_FEE_XLM = '0.1';
  await publish('otro');
  await fiveClients('otro', 3, 0);
  assert.equal((await runAttestJob(NOW)).failed, 1);
  assert.match(String((await rows('otro'))[0].error), /tope: 0\.1/);
});

test('el reporter se queda sin XLM: no se publica nada, nada se rompe y se publica cuando vuelve a tener saldo', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'throw';
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 1, none: 0, rejected: 0, failed: 0 });
  // La transacción firmada no entró y vence; el catálogo y el puntaje siguen respondiendo.
  await computeService('svc', NOW);
  assert.equal((await reputationProfiles(['svc'])).get('svc')?.score, 0.4131);
  chain.ledgerTime += 120;
  await runAttestJob(NOW);
  assert.deepEqual(await statuses('svc'), ['-1:pending']);
  assert.equal(chain.of(agentId).length, 0);
  chain.onSubmit = 'land';
  await retryNow();
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.of(agentId).length, 1);
});

test('la red no responde: el trabajo no lanza, no deja nada a medias y el perfil se sigue leyendo', async () => {
  await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.down = true;
  const run = await runAttestJob(NOW);
  assert.deepEqual(run, { attested: 0, pending: 0, none: 0, rejected: 0, failed: 1 });
  const [row] = await rows('svc');
  assert.deepEqual([row.status, row.pending_hash, row.tx_hash], ['pending', null, null]);
  assert.match(String(row.error), /no responde/);
  await computeService('svc', NOW);
  assert.equal((await getReputation('svc')).state, 'new');
  chain.down = false;
  await retryNow();
  assert.equal((await runAttestJob(NOW)).attested, 1);
});

test('dos pasadas a la vez publican una sola atestación', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  const [a, b] = await Promise.all([runAttestJob(NOW), runAttestJob(NOW)]);
  assert.equal(a.attested + b.attested, 1);
  assert.equal(chain.built.length, 1);
  assert.equal(chain.of(agentId).length, 1);
});

test('una fila que otro proceso ya tiene en camino no se toca', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  const [mine] = await rows('svc');
  // Otro proceso la confirma mientras tanto.
  await db.prepare(`UPDATE reliability_attestations SET status = 'confirmed', tx_hash = pending_hash, pending_hash = NULL, pending_xdr = NULL, confirmed_at = ? WHERE id = ?`).run(now(), mine.id);
  chain.onSubmit = 'land';
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 1);
  assert.equal(chain.of(agentId).length, 0);
});

test('pasó tanto tiempo que la red ya no recuerda la transacción: se busca la entrada en 8004 y no se publica dos veces', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'land-then-throw';
  // Entró, pero el gateway se cayó antes de anotarlo y volvió días después.
  await runAttestJob(NOW);
  await db
    .prepare(`UPDATE reliability_attestations SET status = 'pending', pending_hash = tx_hash, pending_xdr = 'xdr:' || tx_hash, pending_expires = ?, pending_sent_at = ?, tx_hash = NULL, feedback_index = NULL, confirmed_at = NULL`)
    .run(now() + 60, now());
  const [lost] = await rows('svc');
  chain.txs.clear(); // el RPC la olvidó
  chain.ledgerTime = now() + 10 * 86_400;
  chain.oldest = now() + 9 * 86_400;
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.built.length, 1);
  assert.equal(chain.of(agentId).length, 1);
  const [row] = await rows('svc');
  assert.deepEqual([row.status, row.tx_hash, Number(row.feedback_index)], ['confirmed', lost.pending_hash, 1]);
});

test('la red no la recuerda y en 8004 tampoco está: no entró, se libera y se publica de nuevo', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  chain.txs.clear();
  chain.ledgerTime = now() + 10 * 86_400;
  chain.oldest = now() + 9 * 86_400;
  assert.equal((await runAttestJob(NOW)).failed, 1);
  assert.deepEqual(await statuses('svc'), ['-1:pending']);
  chain.onSubmit = 'land';
  await retryNow();
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.of(agentId).length, 1);
});

test('la red no la recuerda y 8004 no se puede leer: se queda en espera, sin armar otra a ciegas', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'land-then-throw';
  await runAttestJob(NOW);
  await db
    .prepare(`UPDATE reliability_attestations SET status = 'pending', pending_hash = tx_hash, pending_xdr = 'xdr:' || tx_hash, pending_expires = ?, pending_sent_at = ?, tx_hash = NULL, feedback_index = NULL, confirmed_at = NULL`)
    .run(now() + 60, now());
  chain.txs.clear();
  chain.ledgerTime = now() + 10 * 86_400;
  chain.oldest = now() + 9 * 86_400;
  chain.readsDown = true;
  for (let i = 0; i < 3; i++) assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 1, none: 0, rejected: 0, failed: 0 });
  assert.deepEqual(await statuses('svc'), ['-1:pending']);
  assert.equal(chain.built.length, 1);
  chain.readsDown = false;
  assert.equal((await runAttestJob(NOW)).attested, 1);
  assert.equal(chain.of(agentId).length, 1);
});

test('una entrada parecida que ya estaba en 8004 antes de armar la atestación no se confunde con ella', async () => {
  const agentId = await publish('svc');
  const ids = await fiveClients('svc', 3, 0);
  const value = floorOf(ids.map((u) => caller(`u:${u}`, [[W - 1, 3, 0]])));
  // La identidad ya tenía una entrada de Kiba con el mismo número (una atestación anterior).
  chain.entries.set(`${agentId}|${chain.address}`, [{ value, decimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1', revoked: false }]);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  assert.equal(Number((await rows('svc'))[0].index_before), 1);
  chain.txs.clear();
  chain.ledgerTime = now() + 10 * 86_400;
  chain.oldest = now() + 9 * 86_400;
  // No entró: la entrada vieja no cuenta como prueba.
  assert.equal((await runAttestJob(NOW)).failed, 1);
  assert.deepEqual(await statuses('svc'), ['-1:pending']);
  chain.onSubmit = 'land';
  await retryNow();
  await runAttestJob(NOW);
  assert.equal(chain.of(agentId).length, 2);
  assert.equal(Number((await rows('svc'))[0].feedback_index), 2);
});

// ─── Puntaje y perfil ───────────────────────────────────────────────────────

test('el perfil dice de dónde sale la fiabilidad: la atestación, su semana y su transacción, y aparte lo medido', async () => {
  const agentId = await publish('svc');
  const payer = wallet();
  await paid('svc', payer, W - 1, 4);
  await fiveClients('svc', 9, 1);
  await runAttestJob(NOW);
  await runScoreJob(NOW);
  const [row] = await rows('svc');
  const p = await getReputation('svc');
  assert.equal(p.state, 'established');
  assert.deepEqual(p.reliability, {
    floor: Number(row.value) / 1e4,
    attested: true,
    attestation: {
      week: W - 1,
      txHash: String(row.tx_hash),
      explorerUrl: p.reliability!.attestation!.explorerUrl,
      documentUrl: attestationUrl(attestationKey(agentId, W - 1)),
    },
    // Lo medido va hasta hoy: esos clientes ya no son nuevos, así que no coincide con lo atestado al cierre.
    measured: { mean: 0.92, floor: 0.8474, callers: 5, calls: 50, failed: 5, p95Ms: 500 },
  });
  assert.equal(Number(row.value), 8467);
  assert.match(String(p.reliability!.attestation!.explorerUrl), new RegExp(String(row.tx_hash)));
  // El puntaje es el producto de los tres pisos que trae el perfil.
  assert.equal(p.score, Math.round(p.reliability!.floor * p.usefulness!.floor * p.noClaim!.floor * 1e4) / 1e4);
});

test('una atestación nueva cambia el puntaje en la siguiente pasada, y si nada cambia no se reescribe', async () => {
  await publish('svc');
  await fiveClients('svc', 2, 6);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const antes = (await getReputation('svc')).score!;
  await runAttestJob(NOW);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  const después = (await getReputation('svc')).score!;
  assert.ok(después < antes * 0.7, `${después} contra ${antes}`);
  const hash = async () => ((await db.prepare(`SELECT inputs_hash FROM service_scores WHERE service = 'svc'`).get()) as { inputs_hash: string }).inputs_hash;
  const h = await hash();
  await computeService('svc', NOW);
  assert.equal(await hash(), h);
});

test('la semana siguiente el puntaje usa la atestación más reciente', async () => {
  await publish('svc');
  const ids = await fiveClients('svc', 0, 5, ago(1));
  await runAttestJob(NOW);
  await computeService('svc', NOW);
  const malo = (await getReputation('svc')).reliability!;
  // El servicio se arregla: esta semana responde todo.
  for (const u of ids) await calls('svc', u, 40, 0, ago(0));
  await runAttestJob(NOW + WEEK);
  await computeService('svc', NOW + WEEK);
  const mejor = (await getReputation('svc')).reliability!;
  assert.deepEqual([malo.attestation?.week, mejor.attestation?.week], [W - 1, W]);
  assert.ok(mejor.floor > malo.floor);
  // El puntaje de la semana pasada, recalculado hoy, sigue usando la atestación que tenía entonces.
  const entonces = (await computeService('svc', NOW))!;
  assert.deepEqual([entonces.result.reliability.week, entonces.result.reliability.floor], [W - 1, malo.floor]);
});

test('una atestación que no llegó a confirmarse no entra al puntaje', async () => {
  await publish('svc');
  await fiveClients('svc', 0, 5);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  await computeService('svc', NOW);
  assert.deepEqual([(await getReputation('svc')).reliability?.attested, (await getReputation('svc')).score], [false, 0.4131]);
});

test('si Kiba deja de atestar, la última atestación deja de valer cuando sale de la ventana', async () => {
  await publish('svc');
  await fiveClients('svc', 0, 5);
  await runAttestJob(NOW);
  // Once semanas después todavía vale; doce, ya no.
  const at = async (weeks: number) => (await computeService('svc', NOW + weeks * WEEK))!.result.reliability;
  assert.deepEqual([(await at(10)).attested, (await at(10)).week], [true, W - 1]);
  assert.equal((await at(11)).attested, false);
  assert.equal((await at(11)).floor, 0.864);
});

test('«Muchas fallas» no espera a la atestación: usa lo que el gateway mide en vivo', async () => {
  await publish('svc');
  await fiveClients('svc', 10, 0, ago(1));
  await runAttestJob(NOW);
  // Esta semana se rompió.
  for (let i = 0; i < 3; i++) await calls('svc', await user(`roto${i}@test`), 0, 30, ago(0));
  await computeService('svc', NOW);
  const p = await getReputation('svc');
  assert.equal(p.lowQuality, true);
  assert.deepEqual([p.reliability?.attested, p.reliability?.floor], [true, 0.9224]);
  // Lo medido ya lo refleja (tres clientes nuevos pesan poco todavía), y entrará al puntaje al cierre.
  assert.deepEqual([p.reliability!.measured.calls, p.reliability!.measured.failed], [140, 90]);
  assert.ok(p.reliability!.measured.floor < 0.8, `medido ${p.reliability!.measured.floor}`);
});

test('el documento público solo existe para atestaciones que están en 8004', async () => {
  const agentId = await publish('svc');
  await fiveClients('svc', 3, 0);
  chain.onSubmit = 'drop';
  await runAttestJob(NOW);
  const key = attestationKey(agentId, W - 1);
  assert.equal(key, `v1-${agentId}-${W - 1}`);
  assert.equal(await attestationDocument(key), null); // todavía en camino
  chain.onSubmit = 'land';
  await runAttestJob(NOW);
  const doc = await attestationDocument(key);
  assert.ok(doc);
  assert.equal(createHash('sha256').update(doc!).digest('hex'), (await rows('svc'))[0].doc_hash);
  for (const bad of ['', 'v1', `v1-${agentId}`, `v1-${agentId}-${W}`, `v2-${agentId}-${W - 1}`, `v1-${agentId}-${W - 1}.json`, "v1-1-1' OR '1'='1", '../../etc/passwd', 'x'.repeat(500)]) {
    assert.equal(await attestationDocument(bad), null, bad);
  }
});

test('la lista de atestaciones de un servicio trae cada semana con su estado y su transacción', async () => {
  await publish('svc');
  const ids = await fiveClients('svc', 3, 1, ago(1));
  await runAttestJob(NOW);
  for (const u of ids) await calls('svc', u, 1, 0, ago(0));
  chain.onSubmit = 'fail';
  await runAttestJob(NOW + WEEK);
  const list = await listAttestations('svc');
  assert.deepEqual(
    list.map((a) => [a.week, a.status, a.txHash != null, a.feedbackIndex]),
    [
      [W, 'pending', false, null],
      [W - 1, 'confirmed', true, 1],
    ],
  );
  assert.ok(list[1].floor > 0 && list[1].floor < 1);
  assert.match(list[0].error ?? '', /falló/);
  assert.deepEqual(await listAttestations('nadie'), []);
});

// ─── Encendido y apagado ────────────────────────────────────────────────────

test('con KIBA_ATTEST=off no se atesta nada', async () => {
  await publish('svc');
  await fiveClients('svc', 3, 0);
  process.env.KIBA_ATTEST = 'off';
  assert.equal(attestEnabled(), false);
  assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
  assert.equal(chain.built.length, 0);
  process.env.KIBA_ATTEST = ' OFF ';
  assert.equal(attestEnabled(), false);
  delete process.env.KIBA_ATTEST;
  assert.equal(attestEnabled(), true);
  assert.equal((await runAttestJob(NOW)).attested, 1);
});

test('sin el registro de reputación de 8004 configurado no se atesta', async () => {
  setAttestChain(null);
  const saved = process.env.KIBA_8004_REPUTATION_ID;
  delete process.env.KIBA_8004_REPUTATION_ID;
  try {
    assert.equal(attestEnabled(), false);
    await publish('svc');
    await fiveClients('svc', 3, 0);
    assert.deepEqual(await runAttestJob(NOW), { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 });
    assert.deepEqual(await rows(), []);
  } finally {
    if (saved !== undefined) process.env.KIBA_8004_REPUTATION_ID = saved;
  }
});
