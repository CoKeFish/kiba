// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

// Calificaciones hechas directo en Stellar 8004, sin pasar por Kiba (DR-19). La red es simulada:
// un registro de reputación de mentira con sus eventos, su ventana de ledgers y sus lecturas.
// Cada test es una situación que puede pasar de verdad en producción.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { setRatingChain } from '../src/ratings';
import { WEEK_SECONDS, computeScore } from '../src/score';
import { computeService, currentRatings, runScoreJob, setScoreEnabled } from '../src/profile';
import {
  checkDirectRevocations,
  cursorAt,
  cursorLedger,
  directEnabled,
  parseEvent,
  runDirectJob,
  setDirectChain,
  thumbOf,
  type ChainFeedback,
  type DirectChain,
  type EventPage,
  type FeedbackEvent,
} from '../src/direct';

const WEEK = WEEK_SECONDS;
const now = () => Math.floor(Date.now() / 1000);
const W = Math.floor(now() / WEEK);
/** Un instante fijo: la mitad de la semana en curso. */
const NOW = W * WEEK + WEEK / 2;
const wallet = () => Keypair.random().publicKey();
const hash = (n: number) => n.toString(16).padStart(64, '0');

// ─── El registro de reputación de mentira ───────────────────────────────────

const END = 4294967295;
class FakeRegistry implements DirectChain {
  /** Ventana de ledgers que «guarda» el RPC. */
  oldest = 1000;
  latest = 5000;
  /** Ledgers que recorre una consulta de eventos (el RPC de verdad recorre 10.000). */
  scan = 10_000;
  pageSize = 200;
  log: FeedbackEvent[] = [];
  store = new Map<string, ChainFeedback[]>();
  raters = new Map<number, string[]>();
  calls = { range: 0, events: 0, clients: 0, lastIndex: 0, feedback: 0 };
  eventsDown = false;
  readsDown = false;
  private txSeq = 1;

  /** Alguien califica directo en el contrato. Devuelve el número de la calificación y su transacción. */
  give(agentId: number, client: string, o: Partial<ChainFeedback> & { ledger?: number; at?: number; tx?: string; silent?: boolean } = {}) {
    const key = `${agentId}:${client}`;
    const list = this.store.get(key) ?? [];
    const fb: ChainFeedback = { value: o.value ?? 100n, decimals: o.decimals ?? 0, tag1: o.tag1 ?? 'kiba', tag2: o.tag2 ?? 'utilidad', revoked: false };
    list.push(fb);
    this.store.set(key, list);
    const r = this.raters.get(agentId) ?? [];
    if (!r.includes(client)) r.push(client);
    this.raters.set(agentId, r);
    const ledger = o.ledger ?? ++this.latest;
    this.latest = Math.max(this.latest, ledger);
    const tx = o.tx ?? hash(this.txSeq++);
    if (!o.silent) {
      this.log.push({ kind: 'new', ledger, at: o.at ?? NOW - 3600, txHash: tx, agentId, client, index: list.length, tag1: fb.tag1, tag2: fb.tag2, value: fb.value, decimals: fb.decimals });
      this.log.sort((a, b) => a.ledger - b.ledger);
    }
    return { index: list.length, tx, ledger };
  }

  revoke(agentId: number, client: string, index: number, o: { ledger?: number; silent?: boolean } = {}) {
    const fb = this.store.get(`${agentId}:${client}`)?.[index - 1];
    if (fb) fb.revoked = true;
    const ledger = o.ledger ?? ++this.latest;
    this.latest = Math.max(this.latest, ledger);
    if (!o.silent) {
      this.log.push({ kind: 'revoked', ledger, at: NOW - 1800, txHash: hash(this.txSeq++), agentId, client, index });
      this.log.sort((a, b) => a.ledger - b.ledger);
    }
  }

  async range() {
    this.calls.range++;
    if (this.eventsDown) throw new Error('el RPC no responde');
    return { oldest: this.oldest, latest: this.latest };
  }

  async events(from: { cursor: string } | { start: number }): Promise<EventPage> {
    this.calls.events++;
    if (this.eventsDown) throw new Error('el RPC no responde');
    let after = -1;
    let first: number;
    if ('start' in from) {
      if (from.start < this.oldest || from.start > this.latest) throw new Error(`startLedger must be within the ledger range: ${this.oldest} - ${this.latest}`);
      first = from.start;
    } else {
      const led = cursorLedger(from.cursor);
      if (led < this.oldest) throw new Error('cursor fuera de la ventana del RPC');
      const n = Number(from.cursor.split('-')[1]);
      if (n === END) first = led + 1;
      else {
        first = led;
        after = n;
      }
    }
    const last = Math.min(first + this.scan - 1, this.latest);
    const all = this.log.map((e, i) => ({ e, i })).filter(({ e, i }) => e.ledger >= Math.max(first, this.oldest) && e.ledger <= last && i > after);
    const page = all.slice(0, this.pageSize);
    const cursor = all.length > this.pageSize ? `${cursorAt(page[page.length - 1].e.ledger).split('-')[0]}-${page[page.length - 1].i}` : cursorAt(last);
    return { events: page.map((p) => p.e), cursor, latestLedger: this.latest };
  }

  async clients(agentId: number, start: number, limit: number) {
    this.calls.clients++;
    if (this.readsDown) throw new Error('no se pudo leer get_clients_paginated');
    return (this.raters.get(agentId) ?? []).slice(start, start + limit);
  }

  async lastIndex(agentId: number, client: string) {
    this.calls.lastIndex++;
    if (this.readsDown) throw new Error('no se pudo leer get_last_index');
    return this.store.get(`${agentId}:${client}`)?.length ?? 0;
  }

  async feedback(agentId: number, client: string, index: number) {
    this.calls.feedback++;
    if (this.readsDown) throw new Error('no se pudo leer read_feedback');
    const fb = this.store.get(`${agentId}:${client}`)?.[index - 1];
    return fb ? { ...fb } : null;
  }
}

let reg: FakeRegistry;
let seq = 1;

before(async () => {
  await initDb();
});

after(async () => {
  setScoreEnabled(null);
  setDirectChain(null);
  setRatingChain(null);
  delete process.env.KIBA_DIRECT;
  delete process.env.KIBA_DIRECT_MAX_READS;
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  seq = 1;
  reg = new FakeRegistry();
  setDirectChain(reg);
  setScoreEnabled(true);
  // Las de Kiba no se revisan contra la red en estos tests.
  setRatingChain({ build: async () => '', lastIndex: async () => 0 });
  delete process.env.KIBA_DIRECT;
  delete process.env.KIBA_DIRECT_MAX_READS;
});

// ─── Ayudas ─────────────────────────────────────────────────────────────────

/** Un servicio con su identidad de 8004 enlazada. Devuelve su agent_id. */
async function publish(service: string, owner: string, o: { since?: number; agentId?: number } = {}): Promise<number> {
  const agentId = o.agentId ?? 100 + seq++;
  await db.prepare('UPDATE service_identities SET superseded_at = ? WHERE service = ? AND superseded_at IS NULL').run(now(), service);
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'linked', ?)`)
    .run(service, owner, o.since ?? 0, `${agentId}`.padStart(16, 'a'), agentId, now() - seq);
  return agentId;
}

/** Llamadas pagadas de un cliente la semana pasada, ya en el contrato de uso. */
async function paid(service: string, client: string, calls = 5, week = W - 1) {
  const id = seq++;
  await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
       VALUES (?, 'hold', ?, 0, ?, ?, ?, ?, 'h', 'sent', ?, ?)`,
    )
    .run(String(id), id, service, JSON.stringify([{ client, week, calls, volume: String(calls * 1000) }]), calls, calls * 1000, now() - 3600, now() - 3600);
}

/** Una calificación hecha por Kiba, como queda anotada en el gateway. */
async function kibaRating(
  service: string,
  agentId: number,
  w: string,
  up: boolean,
  o: { status?: 'pending' | 'confirmed'; tx?: string | null; index?: number | null; at?: number; landedAt?: number | null } = {},
): Promise<string> {
  const id = `rat_${String(seq++).padStart(24, '0')}`;
  const status = o.status ?? 'confirmed';
  const at = o.at ?? NOW - 7200;
  await db
    .prepare(
      `INSERT INTO service_ratings (id, user_id, service, thumb, reason, source, status, wallet, agent_id, tx_hash, feedback_index,
                                    created_at, expires_at, confirmed_at, landed_at)
       VALUES (?, ?, ?, ?, 'accurate', 'dashboard', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, 900 + seq, service, up ? 1 : 0, status, w, agentId, status === 'confirmed' ? (o.tx ?? null) : null, o.index === undefined ? null : o.index, at, at + 7 * 86_400, status === 'confirmed' ? at : null, o.landedAt ?? null);
  return id;
}

/** El gateway confirma una calificación suya que estaba pendiente (lo que hace `absorb` en ratings.ts). */
async function confirm(id: string, tx: string, index: number | null = null) {
  await db.prepare(`UPDATE service_ratings SET status = 'confirmed', tx_hash = ?, confirmed_at = ?, feedback_index = ? WHERE id = ?`).run(tx, now(), index, id);
}

const n = (v: unknown): number | null => (v == null ? null : Number(v));
const directRows = async () =>
  (
    (await db
      .prepare('SELECT agent_id, wallet, feedback_index, service, thumb, source, tx_hash, landed_at, revoked_at FROM direct_ratings ORDER BY agent_id, wallet, feedback_index')
      .all()) as Array<Record<string, unknown>>
  ).map((r) => ({
    agent_id: Number(r.agent_id),
    wallet: String(r.wallet),
    feedback_index: Number(r.feedback_index),
    service: String(r.service),
    thumb: Number(r.thumb),
    source: String(r.source),
    tx_hash: (r.tx_hash as string | null) ?? null,
    landed_at: Number(r.landed_at),
    revoked_at: n(r.revoked_at),
  }));
const kibaRow = async (id: string) => {
  const r = (await db.prepare('SELECT status, tx_hash, feedback_index, landed_at, revoked_at FROM service_ratings WHERE id = ?').get(id)) as Record<string, unknown>;
  return { status: String(r.status), tx_hash: (r.tx_hash as string | null) ?? null, feedback_index: n(r.feedback_index), landed_at: n(r.landed_at), revoked_at: n(r.revoked_at) };
};
/** La utilidad que da la fórmula para el servicio, calculada ahora. */
async function usefulness(service: string) {
  const done = await computeService(service, NOW);
  assert.ok(done, 'el servicio no tiene identidad enlazada');
  return done.result.usefulness;
}

// ─── Qué formato cuenta ─────────────────────────────────────────────────────

test('formato de Kiba: solo kiba / utilidad con valor 100 o 0 y sin decimales', () => {
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: 100n, decimals: 0 }), 1);
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: 0n, decimals: 0 }), 0);
  // Valores intermedios, decimales u otras etiquetas: no es una calificación de Kiba.
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: 50n, decimals: 0 }), null);
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: 100n, decimals: 2 }), null);
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: 10000n, decimals: 2 }), null);
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'utilidad', value: -100n, decimals: 0 }), null);
  assert.equal(thumbOf({ tag1: 'Kiba', tag2: 'utilidad', value: 100n, decimals: 0 }), null);
  assert.equal(thumbOf({ tag1: 'kiba', tag2: 'fiabilidad-v1', value: 100n, decimals: 0 }), null);
  assert.equal(thumbOf({ tag1: 'starred', tag2: '', value: 100n, decimals: 0 }), null);
  assert.equal(thumbOf({}), null);
});

test('eventos reales de testnet: se leen la calificación y la revocación tal como las entrega el RPC', () => {
  const given = parseEvent({
    type: 'contract',
    ledger: 6144891,
    ledgerClosedAt: '2026-12-08T16:41:44Z',
    txHash: 'f988233133b6a58646d3e2215d9455b624e3cebe5073891be5aec955f2ecece2',
    topic: ['AAAADwAAAAxuZXdfZmVlZGJhY2s=', 'AAAAAwAAASQ=', 'AAAAEgAAAAAAAAAACRsO1d6tRpbMoPm4qB6YGr93feQGB0+1+8uJTRXwaDY=', 'AAAADgAAAARraWJh'],
    value:
      'AAAAEQAAAAEAAAAHAAAADwAAAAhlbmRwb2ludAAAAA4AAAAZaHR0cHM6Ly9lMmUua2liYS50ZXN0L21jcAAAAAAAAA8AAAANZmVlZGJhY2tfaGFzaAAAAAAAAA0AAAAgh1afNDc/qTF9ZqUrzD9x5CIcIow2kNyMHSM6XOLMvlQAAAAPAAAADmZlZWRiYWNrX2luZGV4AAAAAAAFAAAAAAAAAAMAAAAPAAAADGZlZWRiYWNrX3VyaQAAAA4AAABEaHR0cHM6Ly9lMmUua2liYS50ZXN0L3YxLzgwMDQvZmVlZGJhY2svYWNlNWJkNjBlZDg4Zjc4NTgxM2MxODk0Lmpzb24AAAAPAAAABHRhZzIAAAAOAAAACHV0aWxpZGFkAAAADwAAAAV2YWx1ZQAAAAAAAAoAAAAAAAAAAAAAAAAAAAAAAAAADwAAAA52YWx1ZV9kZWNpbWFscwAAAAAAAwAAAAA=',
  });
  assert.deepEqual(given, {
    kind: 'new',
    ledger: 6144891,
    at: Date.parse('2026-12-08T16:41:44Z') / 1000,
    txHash: 'f988233133b6a58646d3e2215d9455b624e3cebe5073891be5aec955f2ecece2',
    agentId: 292,
    client: 'GAERWDWV32WUNFWMUD43RKA6TANL65354QDAOT5V7PFYSTIV6BUDM76W',
    index: 3,
    tag1: 'kiba',
    tag2: 'utilidad',
    value: 0n,
    decimals: 0,
  });
  assert.equal(thumbOf(given!), 0);
  const revoked = parseEvent({
    ledger: 6144892,
    ledgerClosedAt: '2026-12-08T16:41:49Z',
    txHash: '513f71c9232c0e89b5c6940bd703a6193dcb3b779ac8beae0b70b552ef9b5e3b',
    topic: ['AAAADwAAABBmZWVkYmFja19yZXZva2Vk', 'AAAAAwAAASQ=', 'AAAAEgAAAAAAAAAACRsO1d6tRpbMoPm4qB6YGr93feQGB0+1+8uJTRXwaDY=', 'AAAABQAAAAAAAAAD'],
    value: 'AAAAEQAAAAEAAAAA',
  });
  assert.deepEqual(revoked, {
    kind: 'revoked',
    ledger: 6144892,
    at: Date.parse('2026-12-08T16:41:49Z') / 1000,
    txHash: '513f71c9232c0e89b5c6940bd703a6193dcb3b779ac8beae0b70b552ef9b5e3b',
    agentId: 292,
    client: 'GAERWDWV32WUNFWMUD43RKA6TANL65354QDAOT5V7PFYSTIV6BUDM76W',
    index: 3,
  });
});

test('un evento mal formado o de otro tipo no rompe la lectura: se ignora', () => {
  assert.equal(parseEvent({}), null);
  assert.equal(parseEvent({ topic: ['no-es-xdr'], value: 'x', ledger: 1, ledgerClosedAt: 'ayer', txHash: 'x' }), null);
  // Otro evento del mismo contrato (por ejemplo, una respuesta a una calificación).
  assert.equal(parseEvent({ ledger: 5, ledgerClosedAt: '2026-12-08T16:41:49Z', txHash: hash(1), topic: ['AAAADwAAAAxuZXdfcmVzcG9uc2U='], value: 'AAAAEQAAAAEAAAAA' }), null);
  // Un evento de una transacción que falló no cuenta.
  assert.equal(
    parseEvent({
      inSuccessfulContractCall: false,
      ledger: 6144892,
      ledgerClosedAt: '2026-12-08T16:41:49Z',
      txHash: hash(2),
      topic: ['AAAADwAAABBmZWVkYmFja19yZXZva2Vk', 'AAAAAwAAASQ=', 'AAAAEgAAAAAAAAAACRsO1d6tRpbMoPm4qB6YGr93feQGB0+1+8uJTRXwaDY=', 'AAAABQAAAAAAAAAD'],
      value: 'AAAAEQAAAAEAAAAA',
    }),
    null,
  );
});

test('el cursor del RPC dice en qué ledger va', () => {
  assert.equal(cursorLedger('0026017026388525055-4294967295'), 6057560);
  assert.equal(cursorLedger(cursorAt(6144891)), 6144891);
  assert.equal(cursorLedger('basura'), 0);
});

// ─── Calificaciones directas por eventos ────────────────────────────────────

test('alguien que pagó califica directo en 8004: el gateway la ve y cuenta en el puntaje', async () => {
  const owner = wallet();
  const client = wallet();
  const agentId = await publish('clima', owner);
  await paid('clima', client);
  assert.equal((await usefulness('clima')).ratings, 0);

  const given = reg.give(agentId, client, { value: 100n, at: NOW - 3600 });
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 1);
  assert.deepEqual(await directRows(), [
    { agent_id: agentId, wallet: client, feedback_index: 1, service: 'clima', thumb: 1, source: 'event', tx_hash: given.tx, landed_at: NOW - 3600, revoked_at: null },
  ]);
  const u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, { ratings: 1, up: 1, down: 0 });
  // Da lo mismo que si esa calificación se hubiera hecho por Kiba.
  const expected = computeScore({ week: W, since: 0, payers: [{ id: client, weeks: [{ week: W - 1, calls: 5, refunded: 0 }], rating: { week: W, up: true } }], callers: [] });
  assert.equal((await computeService('clima', NOW))!.result.score, expected.score);
});

test('un pulgar abajo directo (valor 0) cuenta como pulgar abajo', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, client, { value: 0n });
  await runDirectJob(NOW);
  const u = await usefulness('clima');
  assert.deepEqual({ up: u.up, down: u.down }, { up: 0, down: 1 });
});

test('lo escrito en 8004 con otro formato se ve en la cadena pero no entra al puntaje', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, client, { tag1: 'starred', tag2: '', value: 95n });
  reg.give(agentId, client, { value: 50n }); // valor intermedio
  reg.give(agentId, client, { value: 10000n, decimals: 2 }); // «100,00»
  reg.give(agentId, client, { tag2: 'fiabilidad-v1', value: 9000n, decimals: 4 }); // se hace pasar por la atestación de Kiba
  reg.give(agentId, client, { tag1: 'KIBA' });
  const run = await runDirectJob(NOW);
  assert.equal(run.events, 5);
  assert.equal(run.added, 0);
  assert.deepEqual(await directRows(), []);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('una calificación a una identidad que no es de un servicio de Kiba se ignora', async () => {
  await publish('clima', wallet());
  reg.give(99999, wallet());
  const run = await runDirectJob(NOW);
  assert.equal(run.events, 1);
  assert.deepEqual(await directRows(), []);
});

test('quien no ha pagado califica directo: queda anotada pero no cuenta (DR-04)', async () => {
  const intruder = wallet();
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, intruder, { value: 0n });
  await runDirectJob(NOW);
  assert.equal((await directRows()).length, 1);
  assert.equal((await usefulness('clima')).ratings, 0);
  // Cuando paga su primera llamada, su calificación empieza a contar.
  await paid('clima', intruder, 1, W);
  const u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, down: u.down }, { ratings: 1, down: 1 });
});

test('cien wallets sin pagar califican directo para inflar un servicio: el puntaje no se mueve', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const before = (await computeService('clima', NOW))!.result.score;
  for (let i = 0; i < 100; i++) reg.give(agentId, wallet(), { value: 100n });
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 100);
  assert.equal((await computeService('clima', NOW))!.result.score, before);
});

test('una wallet ligada a quien publicó el servicio califica directo: no cuenta (DR-10)', async () => {
  const owner = wallet();
  const friend = wallet();
  const agentId = await publish('clima', owner);
  await paid('clima', friend);
  await db.prepare(`INSERT INTO reputation_exclusions (service, wallet, owner, created_at) VALUES ('clima', ?, ?, ?)`).run(friend, owner, now());
  reg.give(agentId, friend, { value: 100n });
  await runDirectJob(NOW);
  assert.equal((await directRows()).length, 1);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('la misma wallet califica por Kiba y después directo: cuenta la última, y al revocarla vuelve la anterior', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  // Por Kiba, pulgar arriba: es su calificación número 1 en 8004.
  const first = reg.give(agentId, client, { value: 100n, at: NOW - 7200, tx: hash(900) });
  const id = await kibaRating('clima', agentId, client, true, { tx: first.tx, index: 1, landedAt: NOW - 7200 });
  // Después, directo en el contrato, pulgar abajo: la número 2.
  const second = reg.give(agentId, client, { value: 0n, at: NOW - 3600 });
  await runDirectJob(NOW);
  let u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, { ratings: 1, up: 0, down: 1 });
  assert.equal((await directRows()).length, 1, 'la de Kiba no se duplica como directa');

  reg.revoke(agentId, client, second.index);
  const run = await runDirectJob(NOW);
  assert.equal(run.revoked, 1);
  u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, { ratings: 1, up: 1, down: 0 });
  assert.equal((await kibaRow(id)).revoked_at, null);
});

test('la misma wallet califica directo dos veces el mismo día: cuenta la de número más alto', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, client, { value: 100n, at: NOW - 3600 });
  reg.give(agentId, client, { value: 0n, at: NOW - 3600 }); // mismo ledger, mismo segundo
  await runDirectJob(NOW);
  const u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, { ratings: 1, up: 0, down: 1 });
});

// ─── Las de Kiba no son directas ────────────────────────────────────────────

test('el evento de una calificación hecha por Kiba no la duplica: solo confirma su número y su fecha', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 100n, at: NOW - 5000, tx: hash(77) });
  // Kiba la anotó sin número (no pudo leerlo) y todavía sin la fecha del ledger.
  const id = await kibaRating('clima', agentId, client, true, { tx: given.tx, index: null });
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 0);
  assert.deepEqual(await directRows(), []);
  const row = await kibaRow(id);
  assert.equal(row.feedback_index, 1);
  assert.equal(row.landed_at, NOW - 5000);
  assert.equal((await usefulness('clima')).ratings, 1);
});

test('Kiba había anotado mal el número de una calificación: el evento lo corrige', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const a = reg.give(agentId, client, { value: 100n, at: NOW - 9000, tx: hash(11) });
  const b = reg.give(agentId, client, { value: 0n, at: NOW - 8000, tx: hash(12) });
  // Las dos se confirmaron casi a la vez y a las dos se les anotó el último número.
  const idA = await kibaRating('clima', agentId, client, true, { tx: a.tx, index: 2, landedAt: NOW - 9000 });
  const idB = await kibaRating('clima', agentId, client, false, { tx: b.tx, index: 2, landedAt: NOW - 8000 });
  await runDirectJob(NOW);
  assert.equal((await kibaRow(idA)).feedback_index, 1);
  assert.equal((await kibaRow(idB)).feedback_index, 2);
  // El usuario revoca la primera (la número 1): la que deja de contar es esa, no la otra.
  reg.revoke(agentId, client, 1);
  await runDirectJob(NOW);
  assert.notEqual((await kibaRow(idA)).revoked_at, null);
  assert.equal((await kibaRow(idB)).revoked_at, null);
});

test('el evento llega antes de que Kiba confirme su propia calificación: no queda contada dos veces', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const id = await kibaRating('clima', agentId, client, true, { status: 'pending' });
  // El usuario firmó, la transacción entró, y el gateway se cayó antes de anotarla.
  const given = reg.give(agentId, client, { value: 100n, at: NOW - 600, tx: hash(55) });
  await runDirectJob(NOW);
  assert.equal((await directRows()).length, 1, 'mientras tanto se ve como directa');
  assert.equal((await usefulness('clima')).ratings, 1);
  // El gateway vuelve y la confirma por su camino normal.
  await confirm(id, given.tx);
  assert.equal((await currentRatings('clima', agentId, NOW + WEEK)).length, 1, 'aunque esté en las dos tablas, cuenta una vez');
  await runDirectJob(NOW);
  assert.deepEqual(await directRows(), [], 'la copia directa se retira');
  const row = await kibaRow(id);
  assert.equal(row.feedback_index, 1);
  assert.equal(row.landed_at, NOW - 600);
  const u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up }, { ratings: 1, up: 1 });
});

test('califica por Kiba y revoca enseguida, antes de que Kiba la anote: queda revocada', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const id = await kibaRating('clima', agentId, client, false, { status: 'pending' });
  const given = reg.give(agentId, client, { value: 0n, tx: hash(56) });
  reg.revoke(agentId, client, given.index);
  await runDirectJob(NOW); // ve las dos cosas en la misma pasada
  await confirm(id, given.tx);
  await runDirectJob(NOW);
  assert.deepEqual(await directRows(), []);
  assert.notEqual((await kibaRow(id)).revoked_at, null);
  assert.equal((await usefulness('clima')).ratings, 0);
});

// ─── Revocaciones ───────────────────────────────────────────────────────────

test('una calificación hecha por Kiba se revoca directo en 8004: deja de contar en la pasada siguiente, sin esperar horas', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 0n, tx: hash(31), silent: true });
  const id = await kibaRating('clima', agentId, client, false, { tx: given.tx, index: 1, landedAt: NOW - 7200 });
  assert.equal((await usefulness('clima')).down, 1);
  reg.revoke(agentId, client, 1);
  const run = await runDirectJob(NOW);
  assert.equal(run.revoked, 1);
  assert.notEqual((await kibaRow(id)).revoked_at, null);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('una calificación directa se revoca: deja de contar', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 0n });
  await runDirectJob(NOW);
  assert.equal((await usefulness('clima')).down, 1);
  reg.revoke(agentId, client, given.index);
  await runDirectJob(NOW);
  assert.equal((await usefulness('clima')).ratings, 0);
  assert.notEqual((await directRows())[0].revoked_at, null);
});

test('una revocación de algo que Kiba no tiene anotado no cambia nada', async () => {
  const agentId = await publish('clima', wallet());
  reg.revoke(agentId, wallet(), 7);
  reg.revoke(4242, wallet(), 1);
  const run = await runDirectJob(NOW);
  assert.equal(run.events, 2);
  assert.equal(run.revoked, 0);
});

test('se perdió el evento de una revocación: la revisión periódica en el contrato la encuentra', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 0n });
  await runDirectJob(NOW);
  reg.revoke(agentId, client, given.index, { silent: true });
  await runDirectJob(NOW);
  assert.equal((await usefulness('clima')).down, 1, 'sin evento, todavía no se sabe');
  // La primera revisión la mira; antes de 6 horas no se vuelve a preguntar por la misma.
  assert.deepEqual(await checkDirectRevocations(), ['clima']);
  assert.deepEqual(await checkDirectRevocations(), []);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('la revisión periódica no vuelve a preguntar por una calificación antes de tiempo, y sí después', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.give(agentId, client);
  await runDirectJob(NOW);
  const before = reg.calls.feedback;
  assert.deepEqual(await checkDirectRevocations(), []);
  assert.equal(reg.calls.feedback, before + 1);
  assert.deepEqual(await checkDirectRevocations(), []);
  assert.equal(reg.calls.feedback, before + 1, 'recién revisada: no se pregunta otra vez');
  await db.prepare('UPDATE direct_ratings SET chain_checked_at = chain_checked_at - 7 * 3600').run();
  reg.revoke(agentId, client, 1, { silent: true });
  assert.deepEqual(await checkDirectRevocations(), ['clima']);
});

test('el trabajo del puntaje recalcula el servicio cuando aparece o se revoca una calificación directa', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  // Sin nada nuevo, la pasada siguiente no lo recalcula.
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });

  const given = reg.give(agentId, client, { value: 0n });
  await runDirectJob(now() + 300);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
  await db.prepare('UPDATE service_scores SET computed_at = ?').run(now() + 600);
  assert.deepEqual(await runScoreJob(NOW), { computed: 0, changed: 0 });

  reg.revoke(agentId, client, given.index);
  await runDirectJob(now() + 900);
  assert.deepEqual(await runScoreJob(NOW), { computed: 1, changed: 1 });
});

// ─── La lectura de eventos, pasada a pasada ─────────────────────────────────

test('primera pasada: lee toda la ventana que guarda el RPC, en varios saltos, y la siguiente no repite nada', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.oldest = 1000;
  reg.latest = 46_000;
  reg.scan = 10_000;
  reg.give(agentId, client, { ledger: 1500 });
  reg.give(agentId, wallet(), { ledger: 23_000 });
  reg.give(agentId, wallet(), { ledger: 45_999 });
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 3);
  assert.equal(run.gap, false);
  assert.equal(reg.calls.events, 5, '45.000 ledgers a 10.000 por consulta');
  const saved = (await db.prepare('SELECT cursor, ledger FROM reputation_cursors').get()) as { cursor: string; ledger: string };
  assert.equal(Number(saved.ledger), 46_000);

  const again = await runDirectJob(NOW);
  assert.equal(again.events, 0);
  assert.equal(reg.calls.events, 6, 'una sola consulta: ya estaba al día');
  reg.give(agentId, wallet()); // algo nuevo, en un ledger posterior
  assert.equal((await runDirectJob(NOW)).added, 1);
});

test('una calificación del ledger más viejo que guarda el RPC puede quedar fuera de la primera lectura: la encuentra el repaso', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.give(agentId, client, { ledger: 1005 }); // dentro del margen con el que se empieza
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 1);
  assert.equal((await directRows())[0].source, 'sweep');
});

test('muchos eventos en pocos ledgers: se leen por páginas sin saltarse ninguno ni repetirlo', async () => {
  const agentId = await publish('clima', wallet());
  reg.pageSize = 50;
  for (let i = 0; i < 230; i++) reg.give(agentId, wallet(), { ledger: 2000 + Math.floor(i / 40) });
  const run = await runDirectJob(NOW);
  assert.equal(run.events, 230);
  assert.equal(run.added, 230);
  assert.equal((await directRows()).length, 230);
});

test('el proceso se cae después de anotar y antes de guardar por dónde iba: al releer no se duplica nada', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 0n });
  reg.revoke(agentId, client, given.index);
  await runDirectJob(NOW);
  const rows = await directRows();
  await db.prepare('DELETE FROM reputation_cursors').run(); // como si no hubiera alcanzado a guardarlo
  const run = await runDirectJob(NOW + 60);
  assert.equal(run.events, 2);
  assert.equal(run.added, 0);
  assert.equal(run.revoked, 0);
  assert.deepEqual(await directRows(), rows);
});

test('el RPC no responde: el trabajo no falla, y cuando vuelve retoma donde iba', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.give(agentId, client);
  await runDirectJob(NOW);
  reg.eventsDown = true;
  reg.readsDown = true;
  reg.give(agentId, wallet());
  const down = await runDirectJob(NOW);
  assert.deepEqual({ events: down.events, added: down.added }, { events: 0, added: 0 });
  reg.eventsDown = false;
  reg.readsDown = false;
  const back = await runDirectJob(NOW);
  assert.equal(back.added, 1);
  assert.equal((await directRows()).length, 2);
});

test('fallan solo los eventos: el repaso se hace igual', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.give(agentId, client);
  reg.eventsDown = true;
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 1);
  assert.equal((await directRows())[0].source, 'sweep');
});

test('el gateway estuvo caído más de lo que el RPC guarda: avisa del hueco y el repaso recupera lo que se perdió', async () => {
  const client = wallet();
  const late = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  await paid('clima', late);
  reg.give(agentId, client, { value: 100n });
  const first = await runDirectJob(NOW);
  assert.equal(first.swept, 1);
  // Pasan dos semanas con el gateway apagado. Alguien califica y esa parte de los eventos ya salió del RPC.
  reg.give(agentId, late, { value: 0n, ledger: reg.latest + 50_000 });
  reg.latest += 250_000;
  reg.oldest = reg.latest - 120_960;
  const run = await runDirectJob(NOW + 14 * 86_400);
  assert.equal(run.gap, true);
  assert.equal(run.added, 1, 'la encontró el repaso');
  const rows = await directRows();
  const found = rows.find((r) => r.wallet === late)!;
  assert.equal(found.source, 'sweep');
  assert.equal(found.tx_hash, null);
  assert.equal(found.landed_at, NOW + 14 * 86_400, 'sin evento no se sabe la fecha: vale cuando Kiba la vio');
  const gap = (await db.prepare('SELECT gap_at FROM reputation_cursors').get()) as { gap_at: unknown };
  assert.equal(Number(gap.gap_at), NOW + 14 * 86_400);
  // Y la lectura de eventos sigue normal desde ahí.
  reg.give(agentId, wallet());
  const next = await runDirectJob(NOW + 14 * 86_400 + 300);
  assert.equal(next.gap, false);
  assert.equal(next.added, 1);
});

test('el repaso encontró una calificación y después llega su evento: se le anotan la transacción y la fecha de verdad', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  const given = reg.give(agentId, client, { at: NOW - 86_400, ledger: 4000 });
  reg.eventsDown = true;
  await runDirectJob(NOW);
  assert.equal((await directRows())[0].tx_hash, null);
  reg.eventsDown = false;
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 0, 'no es una calificación nueva');
  const row = (await directRows())[0];
  assert.deepEqual({ source: row.source, tx: row.tx_hash, at: row.landed_at }, { source: 'event', tx: given.tx, at: NOW - 86_400 });
});

// ─── El repaso ──────────────────────────────────────────────────────────────

test('el repaso no vuelve a leer lo que ya conoce, y no se repite antes de un día', async () => {
  const agentId = await publish('clima', wallet());
  const a = wallet();
  const b = wallet();
  reg.give(agentId, a);
  reg.give(agentId, a, { tag1: 'otro' }); // no es de Kiba, pero el repaso ya la miró
  reg.give(agentId, b, { silent: true });
  const first = await runDirectJob(NOW);
  // 1 página de clientes + 2 números + 2 calificaciones sin anotar (la de otro formato y la silenciosa).
  assert.deepEqual({ clients: reg.calls.clients, lastIndex: reg.calls.lastIndex, feedback: reg.calls.feedback }, { clients: 1, lastIndex: 2, feedback: 2 });
  assert.equal(first.swept, 1);
  const again = await runDirectJob(NOW + 3600);
  assert.equal(again.reads, 0, 'antes de un día no se repasa');
  const tomorrow = await runDirectJob(NOW + 25 * 3600);
  assert.equal(tomorrow.reads, 3, 'al día siguiente: la página de clientes y los dos números, ninguna calificación');
  assert.equal(reg.calls.feedback, 2);
});

test('más clientes de los que caben en una página: el repaso los recorre todos', async () => {
  const agentId = await publish('clima', wallet());
  for (let i = 0; i < 120; i++) reg.give(agentId, wallet(), { silent: true });
  process.env.KIBA_DIRECT_MAX_READS = '1000';
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 120);
  assert.equal(reg.calls.clients, 3, 'páginas de 50, 50 y 20');
  assert.equal(run.swept, 1);
});

test('el repaso tiene un tope de lecturas por pasada: sigue en la siguiente desde donde iba, sin perder ninguna', async () => {
  const agentId = await publish('clima', wallet());
  const other = await publish('musica', wallet());
  for (let i = 0; i < 70; i++) reg.give(agentId, wallet(), { silent: true });
  for (let i = 0; i < 10; i++) reg.give(other, wallet(), { silent: true });
  process.env.KIBA_DIRECT_MAX_READS = '60';
  let passes = 0;
  let swept = 0;
  for (; passes < 10 && swept < 2; passes++) {
    const run = await runDirectJob(NOW + passes);
    assert.ok(run.reads <= 62, `gastó ${run.reads} lecturas`);
    swept += run.swept;
  }
  assert.equal(swept, 2);
  assert.ok(passes > 2, 'no cabía en una pasada');
  assert.equal((await directRows()).length, 80);
});

test('el repaso encuentra una calificación que ya estaba revocada: queda anotada como revocada y no cuenta', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  const given = reg.give(agentId, client, { value: 0n, silent: true });
  reg.revoke(agentId, client, given.index, { silent: true });
  await runDirectJob(NOW);
  assert.notEqual((await directRows())[0].revoked_at, null);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('una calificación de Kiba quedó sin número y sin evento: el repaso le pone el número en vez de duplicarla', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, client, { value: 100n, silent: true });
  const id = await kibaRating('clima', agentId, client, true, { tx: hash(70), index: null, landedAt: NOW - 7200 });
  await runDirectJob(NOW);
  assert.deepEqual(await directRows(), []);
  assert.equal((await kibaRow(id)).feedback_index, 1);
  assert.equal((await usefulness('clima')).ratings, 1);
});

test('el repaso no duplica las calificaciones de Kiba que ya tienen su número', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  reg.give(agentId, client, { value: 100n, silent: true });
  await kibaRating('clima', agentId, client, true, { tx: hash(71), index: 1 });
  const run = await runDirectJob(NOW);
  assert.equal(run.added, 0);
  assert.equal(reg.calls.feedback, 0, 'ni siquiera la vuelve a leer');
});

// ─── Cambio de dueño y apagado ──────────────────────────────────────────────

test('el servicio cambia de dueño: las calificaciones directas a la identidad anterior no pasan a la nueva', async () => {
  const client = wallet();
  const oldAgent = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(oldAgent, client, { value: 0n });
  await runDirectJob(NOW);
  assert.equal((await usefulness('clima')).down, 1);
  const newAgent = await publish('clima', wallet(), { since: W - 1 });
  assert.equal((await usefulness('clima')).ratings, 0);
  // Si califica a la identidad nueva, esa sí cuenta.
  reg.give(newAgent, client, { value: 100n });
  await runDirectJob(NOW);
  const u = await usefulness('clima');
  assert.deepEqual({ ratings: u.ratings, up: u.up, down: u.down }, { ratings: 1, up: 1, down: 0 });
});

test('una calificación directa con fecha de la semana que viene (reloj adelantado) no cuenta todavía', async () => {
  const client = wallet();
  const agentId = await publish('clima', wallet());
  await paid('clima', client);
  reg.give(agentId, client, { value: 0n, at: (W + 1) * WEEK + 10 });
  await runDirectJob(NOW);
  assert.equal((await usefulness('clima')).ratings, 0);
});

test('con KIBA_DIRECT=off no se lee nada de la red', async () => {
  const agentId = await publish('clima', wallet());
  reg.give(agentId, wallet());
  process.env.KIBA_DIRECT = 'off';
  assert.equal(directEnabled(), false);
  const run = await runDirectJob(NOW);
  assert.deepEqual(run, { events: 0, added: 0, revoked: 0, reads: 0, swept: 0, gap: false });
  assert.deepEqual(await checkDirectRevocations(), []);
  assert.deepEqual(reg.calls, { range: 0, events: 0, clients: 0, lastIndex: 0, feedback: 0 });
});

test('sin servicios con identidad no se gasta ninguna lectura de contrato', async () => {
  reg.give(500, wallet());
  const run = await runDirectJob(NOW);
  assert.equal(run.reads, 0);
  assert.equal(run.events, 1);
});
