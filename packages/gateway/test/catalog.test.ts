// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { FORMULA_VERSION, WEEK_SECONDS, computeScore } from '../src/score';
import { BASE_SCORE, LOW_QUALITY, computeService, isLowQuality, setScoreEnabled } from '../src/profile';
import { probeAndStore, setProbeNet, type ProbeNet, type ProbeTarget } from '../src/listing';
import {
  CATALOG_DEFAULT_LIMIT,
  PROBE_NOW_EVERY_SECONDS,
  candidates,
  catalog,
  probeNow,
  rank,
  registeredTargets,
  runEntryProbes,
  setCatalogBackend,
  withListing,
  type BackendFetch,
} from '../src/catalog';

/**
 * Escenarios del orden del catálogo (DR-17).
 *
 * Sin búsqueda:
 *   - con historia primero (de mejor a peor puntaje), después los «Nuevos», al final los que
 *     terminaron mal; empates en el orden del backend; servicios sin identidad;
 *   - más de 20 servicios: salen los 20 mejores, no los 20 primeros del backend; `limit`.
 * En una búsqueda:
 *   - la respuesta trae el perfil de reputación (antes no lo traía);
 *   - relevancia × puntaje; un servicio con historia que no corresponde a la búsqueda no queda
 *     encima de uno nuevo que sí; un resultado; relevancias iguales o ilegibles; modos.
 * Cuando algo falla:
 *   - backend caído o con respuestas raras; reputación apagada o rota; datos basura.
 * Con la prueba de entrada:
 *   - el que no ha pasado no aparece aunque tenga el mejor puntaje; el recorte a 20 se hace
 *     después de quitarlos; modos observe y off.
 * Quién «terminó mal»:
 *   - el stub que falla para todos se hunde solo; el umbral exacto; un solo cliente (o un
 *     competidor) no hunde a nadie; las llamadas del publicador no cuentan; lo viejo no cuenta;
 *     el que mejora sale del fondo.
 * El badge en el catálogo.
 * Lo que ve el publicador de sus servicios:
 *   - si aparece o no y por qué; cuándo es el siguiente intento; lo que le falta para el badge;
 *   - «probar ahora»: arregla y entra sin esperar; el botón no sirve para bombardear una dirección.
 */

const WEEK = WEEK_SECONDS;
const now = () => Math.floor(Date.now() / 1000);
const W = Math.floor(now() / WEEK);
const NOW = W * WEEK + WEEK / 2;
const wallet = () => Keypair.random().publicKey();

type Row = Record<string, unknown> & { service: string };
/** Lo que devuelve el backend por un servicio. */
const svc = (service: string, extra: Record<string, unknown> = {}): Row => ({
  service,
  pricePerCall: 0.01,
  description: `servicio ${service}`,
  endpoint: `http://${service}.test`,
  ownerWallet: `OWNER-${service}`,
  acceptedToken: 'USDC',
  totalCalls: 0,
  ...extra,
});
const targetOf = (r: Row): ProbeTarget => ({ service: r.service, endpoint: String(r.endpoint), owner: String(r.ownerWallet) });

/** Un backend de mentira: sin búsqueda devuelve `rows`; con búsqueda, `hits` con su relevancia. */
class FakeBackend {
  rows: Row[] = [];
  hits: Array<[Row, number, string?]> = [];
  calls: Array<{ q?: string; mode?: string; limit: number }> = [];
  fail: Error | null = null;
  raw: unknown = undefined;
  fetch: BackendFetch = async (params) => {
    this.calls.push(params);
    if (this.fail) throw this.fail;
    if (this.raw !== undefined) return this.raw;
    if (params.q) {
      return {
        query: params.q,
        mode: params.mode,
        count: this.hits.length,
        results: this.hits.slice(0, params.limit).map(([r, score, matchType]) => ({ ...r, score, matchType: matchType ?? 'hybrid' })),
      };
    }
    return this.rows.slice(0, params.limit);
  };
}
let be: FakeBackend;
const names = async (opts: Parameters<typeof catalog>[0] = {}) => (await catalog(opts)).agents.map((a) => a.service);

let seq = 1;
async function user(email: string, o: { wallet?: string | null; level?: string } = {}): Promise<number> {
  const r = await db
    .prepare(
      `INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind, publisher_trust)
       VALUES (?, 'x', 0, ?, ?, ?, ?) RETURNING id`,
    )
    .run(email, now(), o.wallet ?? null, o.wallet ? 'external' : null, o.level ?? 'new');
  return Number(r.lastInsertRowid);
}
async function identity(service: string, owner = `OWNER-${service}`, ownerUser?: number): Promise<number> {
  const agentId = 100 + seq++;
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, 0, ?, ?, 'linked', ?)`)
    .run(service, owner, `${agentId}`.padStart(16, 'a'), agentId, now());
  if (ownerUser) await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run(service, ownerUser, now());
  return agentId;
}
/** Le pone a un servicio un puntaje ya calculado, sin pasar por la fórmula. */
async function scored(service: string, o: { state?: 'new' | 'established'; score: number; lowQuality?: boolean }) {
  const agentId = await identity(service);
  const result = { ...computeScore({ week: W, since: 0, payers: [], callers: [] }), state: o.state ?? 'established', score: o.score };
  await db
    .prepare(
      `INSERT INTO service_scores (service, version, week, agent_id, owner, state, score, profile, inputs_hash, computed_at, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'h', ?, ?)`,
    )
    .run(service, FORMULA_VERSION, W, agentId, `OWNER-${service}`, result.state, o.score, JSON.stringify({ result, p95Ms: null, ...(o.lowQuality ? { lowQuality: true } : {}) }), now(), now());
}

type Entry = [client: string | null, week: number, calls: number];
async function batch(service: string, entries: Entry[]) {
  const id = seq++;
  const calls = entries.reduce((n, e) => n + e[2], 0);
  await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
       VALUES (?, 'hold', ?, 0, ?, ?, ?, ?, 'h', 'sent', ?, ?)`,
    )
    .run(String(id), id, service, JSON.stringify(entries.map(([client, week, n]) => ({ client, week, calls: n, volume: String(n * 1000) }))), calls, calls * 1000, now() - 3600, now() - 3600);
}
async function refund(service: string, client: string | null, week: number, times = 1) {
  for (let i = 0; i < times; i++) {
    await db
      .prepare(`INSERT INTO usage_refunds (claim_id, service, client, amount, week, status, created_at, sent_at) VALUES (?, ?, ?, 1000, ?, 'sent', ?, ?)`)
      .run(seq++, service, client, week, now() - 3600, now() - 3600);
  }
}
async function seen(service: string, userId: number, ok: boolean, times = 1, at = NOW - 3600) {
  for (let i = 0; i < times; i++) {
    await db
      .prepare(
        `INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at)
         VALUES (?, 'gateway', 'reliability', ?, NULL, ?, ?, 500, ?)`,
      )
      .run(service, ok ? 1 : 0, userId, `res_${seq++}`, at);
  }
}

/** Visitas de la prueba de entrada: pasa el servicio que esté en `ok`. */
function probeNet(ok: Set<string>, rows: Row[]): ProbeNet {
  const of = (url: string) => rows.find((r) => url.startsWith(`${r.endpoint}/`))!;
  return {
    get: async (url) => {
      const r = of(url);
      if (!ok.has(r.service)) throw new Error('connect ECONNREFUSED');
      return { status: 200, body: { service: r.service, ownerWallet: r.ownerWallet, platformAuth: true } };
    },
    post: async () => ({ status: 401, body: { reason: 'wrong-service' } }),
  };
}

before(async () => {
  await initDb();
});
after(async () => {
  setScoreEnabled(null);
  setCatalogBackend(null);
  setProbeNet(null);
  await pool.end();
});
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  seq = 1;
  be = new FakeBackend();
  setCatalogBackend(be.fetch);
  setProbeNet(null);
  setScoreEnabled(true);
  // La prueba de entrada tiene sus propios escenarios más abajo: aquí no estorba.
  process.env.KIBA_ENTRY_PROBE = 'off';
});

// ─── Sin búsqueda ───────────────────────────────────────────────────────────

test('con historia primero, después los nuevos, al final los que terminaron mal', async () => {
  be.rows = ['hundido', 'nuevo', 'regular', 'sin-puntaje', 'bueno'].map((s) => svc(s));
  await scored('hundido', { score: 0.2, lowQuality: true });
  await scored('nuevo', { state: 'new', score: 0.43 });
  await scored('regular', { score: 0.55 });
  await scored('bueno', { score: 0.81 });
  assert.deepEqual(await names(), ['bueno', 'regular', 'nuevo', 'sin-puntaje', 'hundido']);
});

test('cada servicio sale con su perfil, y lo que traía del backend no cambia', async () => {
  be.rows = [svc('bueno', { totalCalls: 7, source: 'registry' }), svc('sin-puntaje')];
  await scored('bueno', { score: 0.81 });
  const { agents, query, mode } = await catalog();
  assert.equal(query, undefined);
  assert.equal(mode, undefined);
  const { reputation, ...rest } = agents[0];
  assert.deepEqual(rest, be.rows[0]);
  assert.equal(reputation!.state, 'established');
  assert.equal(reputation!.score, 0.81);
  assert.equal(reputation!.lowQuality, undefined);
  assert.deepEqual(agents[1].reputation, { state: 'unrated', formulaVersion: FORMULA_VERSION, score: null, publisher: { level: null, verified: false } });
});

test('un servicio con historia y mal puntaje sigue antes que los nuevos (mientras no termine mal)', async () => {
  be.rows = [svc('nuevo'), svc('flojo')];
  await scored('nuevo', { state: 'new', score: 0.45 });
  await scored('flojo', { score: 0.2 });
  assert.deepEqual(await names(), ['flojo', 'nuevo']);
});

test('entre los nuevos: el que tiene puntaje se compara con el de un servicio del que no se sabe nada', async () => {
  be.rows = [svc('nuevo-malo'), svc('sin-puntaje'), svc('nuevo-bueno')];
  await scored('nuevo-malo', { state: 'new', score: BASE_SCORE - 0.1 });
  await scored('nuevo-bueno', { state: 'new', score: BASE_SCORE + 0.02 });
  assert.equal(BASE_SCORE, 0.4131);
  assert.deepEqual(await names(), ['nuevo-bueno', 'sin-puntaje', 'nuevo-malo']);
});

test('empates: se respeta el orden del backend', async () => {
  be.rows = ['c', 'a', 'b', 'x', 'y'].map((s) => svc(s));
  for (const s of ['c', 'a', 'b']) await scored(s, { score: 0.7 });
  assert.deepEqual(await names(), ['c', 'a', 'b', 'x', 'y']);
});

test('con el catálogo vacío responde una lista vacía', async () => {
  assert.deepEqual(await catalog(), { agents: [] });
});

test('más de 20 servicios: salen los 20 mejores, no los 20 primeros del backend', async () => {
  be.rows = Array.from({ length: 60 }, (_, i) => svc(`s${String(i).padStart(2, '0')}`));
  await scored('s55', { score: 0.9 });
  await scored('s40', { score: 0.8 });
  await scored('s03', { score: 0.1, lowQuality: true });
  const got = await names();
  assert.equal(got.length, CATALOG_DEFAULT_LIMIT);
  assert.deepEqual(got.slice(0, 2), ['s55', 's40']);
  assert.deepEqual(got.slice(2), be.rows.filter((r) => !['s55', 's40', 's03'].includes(r.service)).slice(0, 18).map((r) => r.service));
  assert.ok(!got.includes('s03'));
  // Al backend siempre se le piden 100: el orden se arma sobre todos.
  assert.deepEqual(be.calls[0], { limit: 100 });
  const all = await names({ limit: 100 });
  assert.equal(all.length, 60);
  assert.equal(all[59], 's03');
});

test('limit: valores raros caen en el valor por defecto o en el tope', async () => {
  be.rows = Array.from({ length: 30 }, (_, i) => svc(`s${i}`));
  assert.equal((await names({ limit: 5 })).length, 5);
  assert.equal((await names({ limit: 1 })).length, 1);
  assert.equal((await names({ limit: 1000 })).length, 30);
  for (const limit of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, undefined]) assert.equal((await names({ limit })).length, 20, String(limit));
  assert.equal((await names({ limit: 7.9 })).length, 7);
});

// ─── En una búsqueda ────────────────────────────────────────────────────────

test('una búsqueda trae el perfil de reputación de cada resultado', async () => {
  be.hits = [
    [svc('traductor'), 0.91, 'hybrid'],
    [svc('clima'), 0.31, 'semantic'],
  ];
  await scored('traductor', { score: 0.8 });
  const r = await catalog({ q: '  traducir texto ' });
  assert.equal(r.query, 'traducir texto');
  assert.equal(r.mode, 'hybrid');
  assert.deepEqual(be.calls[0], { q: 'traducir texto', mode: 'hybrid', limit: 100 });
  assert.equal(r.agents[0].service, 'traductor');
  assert.equal(r.agents[0].reputation!.score, 0.8);
  // La relevancia del backend y el tipo de coincidencia se conservan tal cual.
  assert.equal(r.agents[0].score, 0.91);
  assert.equal(r.agents[0].matchType, 'hybrid');
  assert.equal(r.agents[1].reputation!.state, 'unrated');
});

test('relevancia × puntaje: entre los que corresponden, gana el más confiable aunque sea un poco menos relevante', async () => {
  be.hits = [
    [svc('exacto-pero-malo'), 0.95],
    [svc('casi-igual-y-bueno'), 0.9],
    [svc('nada-que-ver'), 0.2],
  ];
  await scored('exacto-pero-malo', { score: 0.3 });
  await scored('casi-igual-y-bueno', { score: 0.85 });
  await scored('nada-que-ver', { score: 0.9 });
  assert.deepEqual(await names({ q: 'traducir' }), ['casi-igual-y-bueno', 'exacto-pero-malo', 'nada-que-ver']);
});

test('un servicio con historia que no corresponde a la búsqueda no queda encima de uno nuevo que sí', async () => {
  be.hits = [
    [svc('traductor-nuevo'), 0.88],
    [svc('clima-con-historia'), 0.35],
    [svc('precios-con-historia'), 0.3],
  ];
  await scored('clima-con-historia', { score: 0.9 });
  await scored('precios-con-historia', { score: 0.88 });
  assert.deepEqual(await names({ q: 'traducir' }), ['traductor-nuevo', 'clima-con-historia', 'precios-con-historia']);
});

test('entre resultados parecidos, la mitad menos relevante va después (la relevancia manda primero)', async () => {
  // Búsqueda por palabra exacta: los cuatro contienen la palabra. La escala se estira dentro de
  // la respuesta, así que el orden grueso es por relevancia y la reputación ordena dentro.
  be.hits = [
    [svc('n1'), 1, 'keyword'],
    [svc('h1'), 0.8, 'keyword'],
    [svc('h2'), 0.3, 'keyword'],
    [svc('n2'), 0, 'keyword'],
  ];
  await scored('h1', { score: 0.6 });
  await scored('h2', { score: 0.9 });
  assert.deepEqual(await names({ q: 'traducir', mode: 'keyword' }), ['h1', 'n1', 'h2', 'n2']);
});

test('lo mismo cuando la búsqueda da relevancias muy juntas (modo semántico)', async () => {
  // El modo semántico devuelve todo entre 0.5 y 0.9: la escala se estira dentro de la respuesta.
  be.hits = [
    [svc('traductor-nuevo'), 0.86, 'semantic'],
    [svc('traductor-con-historia'), 0.84, 'semantic'],
    [svc('clima-con-historia'), 0.62, 'semantic'],
    [svc('otro'), 0.58, 'semantic'],
  ];
  await scored('traductor-con-historia', { score: 0.7 });
  await scored('clima-con-historia', { score: 0.95 });
  assert.deepEqual(await names({ q: 'traducir', mode: 'semantic' }), ['traductor-con-historia', 'traductor-nuevo', 'clima-con-historia', 'otro']);
  assert.equal(be.calls[0].mode, 'semantic');
});

test('en una búsqueda, el que terminó mal va después de los demás que corresponden, pero antes de lo que no corresponde', async () => {
  be.hits = [
    [svc('traductor-hundido'), 0.95],
    [svc('traductor-nuevo'), 0.8],
    [svc('clima'), 0.1],
  ];
  await scored('traductor-hundido', { score: 0.15, lowQuality: true });
  await scored('clima', { score: 0.9 });
  assert.deepEqual(await names({ q: 'traducir' }), ['traductor-nuevo', 'traductor-hundido', 'clima']);
});

test('búsqueda con un solo resultado, con relevancias iguales o con relevancias ilegibles', async () => {
  be.hits = [[svc('unico'), 0.4]];
  assert.deepEqual(await names({ q: 'x' }), ['unico']);
  be.hits = [
    [svc('b'), 0.5],
    [svc('a'), 0.5],
  ];
  await scored('a', { score: 0.9 });
  await scored('b', { score: 0.6 });
  assert.deepEqual(await names({ q: 'x' }), ['a', 'b']);
  be.raw = { query: 'x', mode: 'hybrid', count: 2, results: [{ ...svc('b'), score: 'alto' }, { ...svc('a') }] };
  assert.deepEqual(await names({ q: 'x' }), ['a', 'b']);
});

test('búsqueda sin resultados', async () => {
  be.hits = [];
  assert.deepEqual(await catalog({ q: 'nada' }), { query: 'nada', mode: 'hybrid', agents: [] });
});

test('una búsqueda vacía o de espacios es el catálogo completo', async () => {
  be.rows = [svc('a')];
  for (const q of ['', '   ', undefined]) {
    const r = await catalog({ q, mode: 'keyword' });
    assert.equal(r.query, undefined);
    assert.equal(r.agents.length, 1);
  }
  assert.ok(be.calls.every((c) => c.q === undefined && c.mode === undefined));
});

test('una búsqueda respeta el limit después de ordenar', async () => {
  // 35 resultados igual de relevantes y 5 que no corresponden; el mejor puntaje está en el puesto 31.
  be.hits = Array.from({ length: 40 }, (_, i) => [svc(`s${i}`), i < 35 ? 0.7 : 0.1] as [Row, number]);
  await scored('s30', { score: 0.95 });
  await scored('s38', { score: 0.99 });
  assert.deepEqual(await names({ q: 'x', limit: 3 }), ['s30', 's0', 's1']);
  const all = await names({ q: 'x', limit: 100 });
  assert.equal(all.length, 40);
  assert.equal(all[35], 's38'); // el primero de los que no corresponden
});

// ─── Cuando algo falla ──────────────────────────────────────────────────────

test('si el backend no responde, el catálogo falla con ese error (la ruta responde que no hay catálogo)', async () => {
  be.fail = new Error('connect ECONNREFUSED backend:4000');
  await assert.rejects(catalog(), /ECONNREFUSED/);
  await assert.rejects(catalog({ q: 'x' }), /ECONNREFUSED/);
});

test('si el backend responde algo que no es un catálogo, se dice; no se inventa una lista', async () => {
  for (const raw of [null, 'error', 42, { error: 'search failed' }, { results: 'no' }]) {
    be.raw = raw;
    await assert.rejects(catalog(), /no devolvió un catálogo/, JSON.stringify(raw));
  }
});

test('la basura dentro de la lista se descarta y un nombre repetido cuenta una vez', async () => {
  be.raw = [null, 7, 'texto', [], {}, { service: '' }, { service: 42 }, svc('bueno'), svc('bueno', { description: 'copia' }), svc('otro')];
  const { agents } = await catalog();
  assert.deepEqual(
    agents.map((a) => a.service),
    ['bueno', 'otro'],
  );
  assert.equal(agents[0].description, 'servicio bueno');
  assert.equal(candidates(be.raw).length, 2);
});

test('con la reputación apagada sale el orden del backend, sin perfil', async () => {
  setScoreEnabled(false);
  be.rows = [svc('a'), svc('b')];
  await scored('b', { score: 0.9 });
  const { agents } = await catalog();
  assert.deepEqual(agents, be.rows);
});

test('si la reputación no se puede leer, el catálogo sale igual, en el orden del backend', async () => {
  be.rows = [svc('a'), svc('b')];
  await scored('b', { score: 0.9 });
  await db.exec('ALTER TABLE service_scores RENAME TO service_scores_rota');
  try {
    const { agents } = await catalog();
    assert.deepEqual(agents, be.rows);
  } finally {
    await db.exec('ALTER TABLE service_scores_rota RENAME TO service_scores');
  }
  assert.deepEqual(await names(), ['b', 'a']);
});

test('un puntaje guardado ilegible cuenta como sin puntaje, y no daña a los demás', async () => {
  be.rows = [svc('danado'), svc('bueno')];
  await scored('danado', { score: 0.99 });
  await scored('bueno', { score: 0.6 });
  await db.prepare(`UPDATE service_scores SET profile = '{roto' WHERE service = 'danado'`).run();
  const { agents } = await catalog();
  assert.deepEqual(
    agents.map((a) => [a.service, a.reputation!.state]),
    [
      ['bueno', 'established'],
      ['danado', 'unrated'],
    ],
  );
});

test('si la prueba de entrada no se puede leer, salen todos (el catálogo no se queda vacío)', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('a'), svc('b')];
  await db.exec('ALTER TABLE service_probes RENAME TO service_probes_rota');
  try {
    assert.deepEqual(await names(), ['a', 'b']);
  } finally {
    await db.exec('ALTER TABLE service_probes_rota RENAME TO service_probes');
  }
  assert.deepEqual(await names(), []);
});

test('rank no cambia la lista que recibe', () => {
  const list = candidates([svc('a'), svc('b')]);
  const copy = JSON.stringify(list);
  rank(list, new Map());
  assert.equal(JSON.stringify(list), copy);
});

// ─── Con la prueba de entrada ───────────────────────────────────────────────

test('el que no ha pasado la prueba no aparece, aunque tenga el mejor puntaje', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('sin-probar'), svc('falla'), svc('pasa')];
  await scored('sin-probar', { score: 0.95 });
  await scored('falla', { score: 0.9 });
  await scored('pasa', { score: 0.5 });
  setProbeNet(probeNet(new Set(['pasa']), be.rows));
  await probeAndStore(targetOf(be.rows[1]));
  await probeAndStore(targetOf(be.rows[2]));
  assert.deepEqual(await names(), ['pasa']);
  assert.deepEqual(await names({ q: 'x' }), []); // el backend de mentira no tiene resultados de búsqueda
  be.hits = be.rows.map((r, i) => [r, 0.9 - i * 0.1] as [Row, number]);
  assert.deepEqual(await names({ q: 'x' }), ['pasa']);
});

test('la pasada de pruebas usa lo que hay en el registro, y después el catálogo lo muestra', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('a'), svc('b'), svc('c')];
  setProbeNet(probeNet(new Set(['a', 'c']), be.rows));
  assert.deepEqual(await names(), []);
  assert.deepEqual(await registeredTargets(), be.rows.map(targetOf));
  assert.deepEqual(await runEntryProbes(), { probed: 3, passed: 2, failed: 1 });
  assert.deepEqual(await names(), ['a', 'c']);
});

test('si cambia de dirección en el registro, sale del catálogo hasta la siguiente pasada', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('a')];
  setProbeNet(probeNet(new Set(['a']), be.rows));
  await runEntryProbes();
  assert.deepEqual(await names(), ['a']);
  be.rows = [svc('a', { endpoint: 'http://a-nueva.test' })];
  setProbeNet(probeNet(new Set(['a']), be.rows));
  assert.deepEqual(await names(), []);
  await runEntryProbes();
  assert.deepEqual(await names(), ['a']);
});

test('el recorte a 20 se hace después de quitar los que no aparecen', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = Array.from({ length: 50 }, (_, i) => svc(`s${String(i).padStart(2, '0')}`));
  const ok = new Set(be.rows.slice(25).map((r) => r.service));
  setProbeNet(probeNet(ok, be.rows));
  await runEntryProbes();
  const got = await names();
  assert.equal(got.length, 20);
  assert.deepEqual(got, be.rows.slice(25, 45).map((r) => r.service));
});

test('modo observe: aparecen todos aunque fallen la prueba', async () => {
  process.env.KIBA_ENTRY_PROBE = 'observe';
  be.rows = [svc('a'), svc('b')];
  setProbeNet(probeNet(new Set(['a']), be.rows));
  await runEntryProbes();
  assert.deepEqual(await names(), ['a', 'b']);
});

test('la pasada de pruebas no lanza si el backend está caído', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.fail = new Error('backend caído');
  assert.deepEqual(await runEntryProbes(), { probed: 0, passed: 0, failed: 0 });
});

test('un servicio del registro sin dirección no aparece ni rompe la pasada', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('sin-direccion', { endpoint: undefined }), svc('bien')];
  setProbeNet(probeNet(new Set(['bien']), [be.rows[1]]));
  assert.deepEqual(await runEntryProbes(), { probed: 2, passed: 1, failed: 1 });
  assert.deepEqual(await names(), ['bien']);
});

// ─── Quién «terminó mal» ────────────────────────────────────────────────────

const inputs = (payers: Array<[string, number, number, boolean?]>, callers: Array<[string, number, number, boolean?]> = [], week = W) => ({
  week,
  since: 0,
  payers: payers.map(([id, calls, refunded, excluded]) => ({ id, ...(excluded ? { excluded: true } : {}), weeks: [{ week, calls, refunded }] })),
  callers: callers.map(([id, ok, failed, excluded]) => ({ id, ...(excluded ? { excluded: true } : {}), weeks: [{ week, ok, failed }] })),
});

test('regla: 10 llamadas pagadas o más, y más de la mitad reembolsadas, de al menos dos clientes', () => {
  assert.deepEqual(LOW_QUALITY, { minCalls: 10, badShare: 0.5, minClients: 2 });
  assert.equal(isLowQuality(inputs([['a', 5, 3], ['b', 5, 3]])), true); // 6 de 10
  assert.equal(isLowQuality(inputs([['a', 5, 3], ['b', 5, 2]])), false); // 5 de 10: justo la mitad no alcanza
  assert.equal(isLowQuality(inputs([['a', 5, 5], ['b', 4, 4]])), false); // 9 llamadas: todavía no
  assert.equal(isLowQuality(inputs([['a', 100, 20], ['b', 100, 20]])), false);
  assert.equal(isLowQuality(inputs([])), false);
});

test('regla: un solo cliente (o un competidor) no hunde a nadie', () => {
  assert.equal(isLowQuality(inputs([['competidor', 30, 30]])), false);
  assert.equal(isLowQuality(inputs([['competidor', 30, 30], ['cliente', 5, 0]])), false);
  assert.equal(isLowQuality(inputs([], [['u:1', 0, 50]])), false);
  // Con un segundo cliente al que también le fue mal, sí.
  assert.equal(isLowQuality(inputs([['competidor', 30, 30], ['cliente', 5, 1]])), true);
});

test('regla: lo mismo con las llamadas que vio fallar el gateway', () => {
  assert.equal(isLowQuality(inputs([], [['u:1', 2, 3], ['u:2', 2, 3]])), true); // 6 de 10
  assert.equal(isLowQuality(inputs([], [['u:1', 3, 2], ['u:2', 2, 3]])), false); // 5 de 10
  assert.equal(isLowQuality(inputs([], [['u:1', 0, 5], ['u:2', 0, 4]])), false); // 9 llamadas
  // Pocas pagadas en la cadena pero muchas fallas vistas: se hunde igual.
  assert.equal(isLowQuality(inputs([['a', 1, 0]], [['u:1', 1, 6], ['u:2', 1, 6]])), true);
});

test('regla: las llamadas del publicador no cuentan, ni para bien ni para mal', () => {
  assert.equal(isLowQuality(inputs([['dueño', 20, 20, true], ['a', 3, 3]])), false);
  // No puede salvarse llamándose a sí mismo muchas veces.
  assert.equal(isLowQuality(inputs([['dueño', 500, 0, true], ['a', 5, 3], ['b', 5, 3]])), true);
  assert.equal(isLowQuality(inputs([], [['u:9', 500, 0, true], ['u:1', 2, 3], ['u:2', 2, 3]])), true);
});

test('regla: lo que pasó hace más de 12 semanas no cuenta; un reembolso que llegó antes que su lote sí', () => {
  const old = inputs([['a', 5, 5], ['b', 5, 5]], [], W - 12);
  assert.equal(isLowQuality({ ...old, week: W }), false);
  assert.equal(isLowQuality({ ...inputs([['a', 5, 5], ['b', 5, 5]], [], W - 11), week: W }), true);
  // 6 reembolsos y todavía ningún lote (0 llamadas anotadas) + 4 llamadas buenas de otro.
  assert.equal(isLowQuality(inputs([['a', 0, 6], ['b', 4, 0], ['c', 0, 1]])), true);
  // Números raros no rompen la cuenta.
  assert.equal(isLowQuality(inputs([['a', Number.NaN, -3], ['b', 1e9, 0]])), false);
});

test('el stub que falla para todos se hunde solo: de primero entre los nuevos al final del catálogo', async () => {
  be.rows = [svc('stub'), svc('honesto'), svc('sin-uso')];
  await identity('stub');
  await identity('honesto');
  const a = wallet();
  const b = wallet();
  const c = wallet();
  // Semana 1: los dos empiezan igual, con pocas llamadas.
  await batch('stub', [[a, W, 2]]);
  await batch('honesto', [[a, W, 2]]);
  await computeService('stub', NOW);
  await computeService('honesto', NOW);
  let got = await catalog();
  assert.equal(got.agents.find((x) => x.service === 'stub')!.reputation!.lowQuality, undefined);
  // Después: al stub le llegan clientes y a casi todos les devuelven la plata.
  await batch('stub', [[b, W, 5], [c, W, 5]]);
  await refund('stub', a, W, 2);
  await refund('stub', b, W, 4);
  await refund('stub', c, W, 3);
  await batch('honesto', [[b, W, 5], [c, W, 5]]);
  await computeService('stub', NOW);
  await computeService('honesto', NOW);
  got = await catalog();
  assert.deepEqual(
    got.agents.map((x) => x.service),
    ['honesto', 'sin-uso', 'stub'],
  );
  const stub = got.agents[2].reputation!;
  assert.equal(stub.lowQuality, true);
  assert.equal(stub.state, 'established');
  assert.equal(stub.noClaim!.paidCalls, 12);
  assert.equal(stub.noClaim!.refundedCalls, 9);
  assert.ok(stub.score! < got.agents[0].reputation!.score!);
});

test('un servicio que solo falla (nunca cobra) también se hunde, por lo que vio el gateway', async () => {
  be.rows = [svc('caido'), svc('sin-uso')];
  await identity('caido');
  const u1 = await user('u1@kiba.test');
  const u2 = await user('u2@kiba.test');
  await seen('caido', u1, false, 6);
  await seen('caido', u2, false, 5);
  await seen('caido', u2, true, 1);
  await computeService('caido', NOW);
  const got = await catalog();
  assert.deepEqual(
    got.agents.map((x) => x.service),
    ['sin-uso', 'caido'],
  );
  assert.equal(got.agents[1].reputation!.lowQuality, true);
  assert.equal(got.agents[1].reputation!.state, 'new');
});

test('un competidor que llama 30 veces con datos malos no hunde al servicio', async () => {
  be.rows = [svc('victima'), svc('sin-uso')];
  await identity('victima');
  const atacante = await user('atacante@kiba.test');
  const cliente = await user('cliente@kiba.test');
  await seen('victima', atacante, false, 30);
  await seen('victima', cliente, true, 4);
  await computeService('victima', NOW);
  const got = await catalog();
  assert.equal(got.agents.find((x) => x.service === 'victima')!.reputation!.lowQuality, undefined);
});

test('las llamadas fallidas del propio publicador no hunden su servicio', async () => {
  be.rows = [svc('en-pruebas')];
  const dueno = await user('dueno@kiba.test');
  await identity('en-pruebas', 'OWNER-en-pruebas', dueno);
  const cliente = await user('cliente@kiba.test');
  await seen('en-pruebas', dueno, false, 40);
  await seen('en-pruebas', cliente, false, 2);
  await seen('en-pruebas', cliente, true, 3);
  await computeService('en-pruebas', NOW);
  assert.equal((await catalog()).agents[0].reputation!.lowQuality, undefined);
});

test('el que mejora sale del fondo', async () => {
  be.rows = [svc('mejora'), svc('sin-uso')];
  await identity('mejora');
  const a = wallet();
  const b = wallet();
  await batch('mejora', [[a, W, 5], [b, W, 5]]);
  await refund('mejora', a, W, 3);
  await refund('mejora', b, W, 3);
  await computeService('mejora', NOW);
  assert.deepEqual(await names(), ['sin-uso', 'mejora']);
  // Llegan 4 llamadas buenas más: 6 reembolsos de 14 ya no es más de la mitad.
  await batch('mejora', [[a, W, 2], [b, W, 2]]);
  await computeService('mejora', NOW);
  const got = await catalog();
  assert.deepEqual(
    got.agents.map((x) => x.service),
    ['mejora', 'sin-uso'],
  );
  assert.equal(got.agents[0].reputation!.lowQuality, undefined);
});

test('un servicio inflado por su dueño no sube: sus propias llamadas no le dan historia', async () => {
  be.rows = [svc('inflado'), svc('real')];
  const w = wallet();
  const dueno = await user('dueno@kiba.test', { wallet: w });
  await identity('inflado', 'OWNER-inflado', dueno);
  await identity('real');
  await batch('inflado', [[w, W, 200]]);
  await batch('real', [[wallet(), W, 3]]);
  await computeService('inflado', NOW);
  await computeService('real', NOW);
  const got = await catalog();
  assert.deepEqual(
    got.agents.map((x) => [x.service, x.reputation!.state]),
    [
      ['real', 'established'],
      ['inflado', 'new'],
    ],
  );
});

// ─── El badge en el catálogo ────────────────────────────────────────────────

test('el badge «Publicador verificado» sale en el perfil solo cuando todo se cumple', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  be.rows = [svc('con-badge'), svc('sin-nivel'), svc('sin-wallet'), svc('sin-identidad'), svc('sin-cuenta')];
  const mk = async (service: string, o: { level?: string; wallet?: boolean; identity?: boolean; account?: boolean }) => {
    const id = o.account === false ? undefined : await user(`${service}@kiba.test`, { wallet: o.wallet === false ? null : wallet(), level: o.level ?? 'verified' });
    if (o.identity !== false) await identity(service, `OWNER-${service}`, id);
    else if (id) await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run(service, id, now());
  };
  await mk('con-badge', {});
  await mk('sin-nivel', { level: 'new' });
  await mk('sin-wallet', { wallet: false });
  await mk('sin-identidad', { identity: false });
  await mk('sin-cuenta', { account: false });
  setProbeNet(probeNet(new Set(be.rows.map((r) => r.service)), be.rows));
  await runEntryProbes();
  const got = await catalog();
  const badge = Object.fromEntries(got.agents.map((a) => [a.service, a.reputation!.publisher]));
  assert.deepEqual(badge, {
    'con-badge': { level: 'verified', verified: true },
    'sin-nivel': { level: 'new', verified: false },
    'sin-wallet': { level: 'verified', verified: false },
    'sin-identidad': { level: 'verified', verified: false },
    'sin-cuenta': { level: null, verified: false },
  });
});

test('el badge no cambia el orden: el orden es por reputación', async () => {
  be.rows = [svc('con-badge'), svc('sin-badge')];
  const id = await user('v@kiba.test', { wallet: wallet(), level: 'trusted' });
  await identity('con-badge', 'OWNER-con-badge', id);
  await scored('sin-badge', { score: 0.8 });
  const got = await catalog();
  assert.deepEqual(
    got.agents.map((a) => [a.service, a.reputation!.publisher.verified]),
    [
      ['sin-badge', false],
      ['con-badge', true],
    ],
  );
});

// ─── Lo que ve el publicador de sus servicios ───────────────────────────────

/** Un servicio propio como lo devuelve «mis servicios» (lo que dice el registro). */
const own = (r: Row) => ({ service: r.service, endpoint: String(r.endpoint), owner: String(r.ownerWallet), totalCalls: 3 });
type Mine = ReturnType<typeof own> & { listing?: Record<string, unknown>; checklist?: Record<string, unknown>; reputation?: { publisher: Record<string, unknown>; score: number | null } };

test('mis servicios: el que pasó aparece, con su checklist y su perfil', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  const r = svc('mio');
  const id = await user('yo@kiba.test', { wallet: wallet(), level: 'verified' });
  await scored('mio', { score: 0.77 });
  await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run('mio', id, now());
  setProbeNet(probeNet(new Set(['mio']), [r]));
  await probeAndStore(targetOf(r));
  const [mine] = (await withListing([own(r)])) as Mine[];
  assert.equal(mine.totalCalls, 3);
  assert.equal(mine.listing!.listed, true);
  assert.equal(mine.listing!.probe, 'passed');
  assert.deepEqual(mine.checklist, { probe: true, identity: true, wallet: true, level: 'verified', verified: true });
  assert.equal(mine.reputation!.score, 0.77);
  assert.deepEqual(mine.reputation!.publisher, { level: 'verified', verified: true });
});

test('mis servicios: el que no pasó dice por qué y cuándo se reintenta', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  const r = svc('mio');
  setProbeNet(probeNet(new Set(), [r]));
  const [antes] = (await withListing([own(r)])) as Mine[];
  assert.deepEqual(antes.listing, { listed: false, probe: 'pending' });
  await probeAndStore(targetOf(r));
  const [mine] = (await withListing([own(r)])) as Mine[];
  assert.equal(mine.listing!.listed, false);
  assert.equal(mine.listing!.probe, 'failed');
  assert.equal(mine.listing!.reason, 'unreachable');
  assert.ok(Number(mine.listing!.nextAt) > now());
  assert.deepEqual(mine.checklist, { probe: false, identity: false, wallet: false, level: null, verified: false });
  assert.deepEqual(mine.reputation!.publisher, { level: null, verified: false });
});

test('mis servicios: sin servicios, o si el estado no se puede leer, responde lo que hay', async () => {
  assert.deepEqual(await withListing([]), []);
  const mine = [own(svc('mio'))];
  await db.exec('ALTER TABLE service_probes RENAME TO service_probes_rota');
  try {
    process.env.KIBA_ENTRY_PROBE = 'enforce';
    assert.deepEqual(await withListing(mine), mine);
  } finally {
    await db.exec('ALTER TABLE service_probes_rota RENAME TO service_probes');
  }
});

test('probar ahora: lo arregla y entra sin esperar al reintento', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  const r = svc('mio');
  be.rows = [r];
  const ok = new Set<string>();
  let visits = 0;
  const inner = probeNet(ok, [r]);
  setProbeNet({ get: (u) => (visits++, inner.get(u)), post: inner.post });
  const first = (await probeNow(own(r))) as Mine;
  assert.equal(first.listing!.probe, 'failed');
  assert.equal(visits, 1);
  assert.deepEqual(await names(), []);
  // Lo arregla y vuelve a darle al botón enseguida: no se visita otra vez (30 segundos entre pruebas).
  ok.add('mio');
  const tooSoon = (await probeNow(own(r))) as Mine;
  assert.equal(tooSoon.listing!.probe, 'failed');
  assert.equal(visits, 1);
  // Pasados los 30 segundos, sí.
  await db.prepare('UPDATE service_probes SET checked_at = checked_at - ? WHERE service = ?').run(PROBE_NOW_EVERY_SECONDS + 1, 'mio');
  const fixed = (await probeNow(own(r))) as Mine;
  assert.equal(fixed.listing!.probe, 'passed');
  assert.equal(fixed.listing!.listed, true);
  assert.equal(visits, 2);
  assert.deepEqual(await names(), ['mio']);
});

test('probar ahora: con la prueba apagada no visita nada', async () => {
  const r = svc('mio');
  let visits = 0;
  setProbeNet({ get: async () => (visits++, { status: 200, body: {} }), post: async () => ({ status: 200, body: {} }) });
  const mine = (await probeNow(own(r))) as Mine;
  assert.equal(visits, 0);
  assert.deepEqual(mine.listing, { listed: true, probe: 'off' });
});

test('probar ahora: un servicio que cambió de dirección se prueba con la nueva aunque la vieja se haya probado hace un momento', async () => {
  process.env.KIBA_ENTRY_PROBE = 'enforce';
  const v1 = svc('mio');
  const v2 = svc('mio', { endpoint: 'http://mio-nueva.test' });
  setProbeNet(probeNet(new Set(['mio']), [v1, v2]));
  assert.equal(((await probeNow(own(v1))) as Mine).listing!.probe, 'passed');
  const moved = (await probeNow(own(v2))) as Mine;
  assert.equal(moved.listing!.probe, 'passed');
  const row = (await db.prepare('SELECT endpoint FROM service_probes WHERE service = ?').get('mio')) as { endpoint: string };
  assert.equal(row.endpoint, 'http://mio-nueva.test');
});
