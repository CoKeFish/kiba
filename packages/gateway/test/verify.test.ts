// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

// El informe público del puntaje (report.ts) y su verificación contra la cadena (verify.ts),
// DR-19. Hay un «mundo» de mentira que guarda lo que estaría en la cadena (contrato de uso,
// Stellar 8004, transacciones y documentos) y, a la vez, deja en la base del gateway lo que Kiba
// habría anotado. Cada test es una situación real: o todo coincide, o Kiba publica algo que no
// es lo de la cadena, o la cadena tiene algo más nuevo, o algo no se puede comprobar.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Account, Asset, Contract, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { setRatingChain } from '../src/ratings';
import { setDirectChain } from '../src/direct';
import { PARAMS, WEEK_SECONDS, computeScore, noDataReliabilityFloor } from '../src/score';
import { attestationUrl, computeService, getReputation, setScoreEnabled } from '../src/profile';
import { reputationIndex, reputationReport, type ReputationReport } from '../src/report';
import { decodeCall } from '../src/verify-chain';
import { scoreFromReport, verifyReport, type ChainEntry, type ChainTx, type Check, type VerifyChain, type VerifyOptions } from '../src/verify';

const WEEK = WEEK_SECONDS;
const now = () => Math.floor(Date.now() / 1000);
const W = Math.floor(now() / WEEK);
/** Un instante fijo: la mitad de la semana en curso. */
const NOW = W * WEEK + WEEK / 2;
const wallet = () => Keypair.random().publicKey();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const reporter = Keypair.random();
const ATTESTER = reporter.publicKey();
const CONTRACTS = { usage: 'CUSAGE', identity: 'CIDENTITY', reputation: 'CREPUTATION' };
const OPTS: VerifyOptions = { contracts: CONTRACTS, attester: ATTESTER };

// ─── El mundo: la cadena y lo que Kiba anotó ────────────────────────────────

let seq = 1;
class World implements VerifyChain {
  week = W;
  down = false;
  identities = new Map<string, { agentId: number; since: number }>();
  owners = new Map<number, string>();
  usage = new Map<string, { calls: number; refunded: number }>();
  entries = new Map<string, ChainEntry[]>();
  raters = new Map<number, string[]>();
  txs = new Map<string, ChainTx>();
  docs = new Map<string, string>();
  reads = 0;

  // ── Lo que pasa en la cadena, y lo que Kiba anota de eso ──

  /** Un servicio con su identidad de 8004 enlazada en el contrato de uso. */
  async publish(service: string, owner: string, o: { since?: number } = {}): Promise<number> {
    const agentId = 100 + seq++;
    const since = o.since ?? 0;
    this.identities.set(service, { agentId, since });
    this.owners.set(agentId, owner);
    await db.prepare('UPDATE service_identities SET superseded_at = ? WHERE service = ? AND superseded_at IS NULL').run(now(), service);
    await db
      .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'linked', ?)`)
      .run(service, owner, since, `${agentId}`.padStart(16, 'a'), agentId, now());
    return agentId;
  }

  /** Llamadas pagadas (y reembolsos) de un cliente en una semana. `client` null = usuarios sin wallet. */
  async pay(service: string, client: string | null, week: number, calls: number, o: { refunded?: number; chainOnly?: boolean; dbOnly?: boolean } = {}) {
    const refunded = o.refunded ?? 0;
    if (!o.dbOnly) {
      const k = `${service}|${client ?? ''}|${week}`;
      const c = this.usage.get(k) ?? { calls: 0, refunded: 0 };
      c.calls += calls;
      c.refunded += refunded;
      this.usage.set(k, c);
    }
    if (!o.chainOnly) {
      const id = seq++;
      if (calls > 0) {
        await db
          .prepare(
            `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at, sent_at)
             VALUES (?, 'hold', ?, 0, ?, ?, ?, ?, 'h', 'sent', ?, ?)`,
          )
          .run(String(id), id, service, JSON.stringify([{ client, week, calls, volume: String(calls * 1000) }]), calls, calls * 1000, now() - 3600, now() - 3600);
      }
      for (let i = 0; i < refunded; i++) {
        await db
          .prepare(`INSERT INTO usage_refunds (claim_id, service, client, amount, week, status, created_at, sent_at) VALUES (?, ?, ?, 1000, ?, 'sent', ?, ?)`)
          .run(seq++, service, client, week, now() - 3600, now() - 3600);
      }
    }
  }

  private write(agentId: number, w: string, e: ChainEntry): number {
    const k = `${agentId}|${w}`;
    const list = this.entries.get(k) ?? [];
    list.push(e);
    this.entries.set(k, list);
    const r = this.raters.get(agentId) ?? [];
    if (!r.includes(w)) r.push(w);
    this.raters.set(agentId, r);
    return list.length;
  }

  /**
   * Una calificación en 8004. `via`: 'kiba' la anota como hecha por Kiba, 'direct' como vista en
   * los eventos, 'sweep' como encontrada en el repaso (sin transacción), 'none' no la anota.
   */
  async rate(service: string, w: string, up: boolean, o: { at?: number; via?: 'kiba' | 'direct' | 'sweep' | 'none'; landed?: boolean } = {}) {
    const { agentId } = this.identities.get(service)!;
    const at = o.at ?? NOW - 3600;
    const index = this.write(agentId, w, { value: up ? 100n : 0n, decimals: 0, tag1: 'kiba', tag2: 'utilidad', revoked: false });
    const tx = sha(`tx-${seq++}`);
    this.txs.set(tx, { at, successful: true, call: { contract: CONTRACTS.reputation, fn: 'give_feedback', args: [w, agentId, up ? 100n : 0n, 0, 'kiba', 'utilidad', 'https://kiba/mcp', 'https://kiba/doc.json', Buffer.alloc(32)] } });
    const via = o.via ?? 'kiba';
    if (via === 'kiba') {
      await db
        .prepare(
          `INSERT INTO service_ratings (id, user_id, service, thumb, reason, source, status, wallet, agent_id, tx_hash, feedback_index, created_at, expires_at, confirmed_at, landed_at)
           VALUES (?, ?, ?, ?, 'accurate', 'dashboard', 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(`rat_${String(seq++).padStart(24, '0')}`, 900 + seq, service, up ? 1 : 0, w, agentId, tx, index, at, at + 7 * 86_400, at, o.landed === false ? null : at);
    } else if (via !== 'none') {
      await db
        .prepare(
          `INSERT INTO direct_ratings (agent_id, wallet, feedback_index, service, thumb, source, tx_hash, landed_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(agentId, w, index, service, up ? 1 : 0, via === 'sweep' ? 'sweep' : 'event', via === 'sweep' ? null : tx, at, at);
    }
    return { index, tx, agentId };
  }

  /** Revoca una calificación en 8004. Con `seen`, Kiba ya se enteró. */
  async revoke(service: string, w: string, index: number, o: { seen?: boolean } = {}) {
    const { agentId } = this.identities.get(service)!;
    this.entries.get(`${agentId}|${w}`)![index - 1].revoked = true;
    if (o.seen) {
      await db.prepare('UPDATE service_ratings SET revoked_at = ? WHERE agent_id = ? AND wallet = ? AND feedback_index = ?').run(now(), agentId, w, index);
      await db.prepare('UPDATE direct_ratings SET revoked_at = ? WHERE agent_id = ? AND wallet = ? AND feedback_index = ?').run(now(), agentId, w, index);
    }
  }

  /** La atestación semanal de fiabilidad de Kiba. Con `chainOnly`, todavía no está anotada. */
  async attest(service: string, week: number, value: number, o: { chainOnly?: boolean; at?: number } = {}) {
    const { agentId } = this.identities.get(service)!;
    const index = this.write(agentId, ATTESTER, { value: BigInt(value), decimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1', revoked: false });
    const docKey = `v1-${agentId}-${week}`;
    const doc = JSON.stringify({ agentId, clientAddress: ATTESTER, value, valueDecimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1', kiba: { service, what: 'reliability', week, floor: value / 10_000 } });
    const uri = attestationUrl(docKey);
    this.docs.set(uri, doc);
    const tx = sha(`tx-${seq++}`);
    this.txs.set(tx, {
      at: o.at ?? (week + 1) * WEEK + 300,
      successful: true,
      call: { contract: CONTRACTS.reputation, fn: 'give_feedback', args: [ATTESTER, agentId, BigInt(value), 4, 'kiba', 'fiabilidad-v1', 'https://kiba/mcp', uri, Buffer.from(sha(doc), 'hex')] },
    });
    if (!o.chainOnly) {
      await db
        .prepare(
          `INSERT INTO reliability_attestations (service, agent_id, week, version, value, doc_key, doc, doc_hash, status, attester, tx_hash, feedback_index, created_at, confirmed_at)
           VALUES (?, ?, ?, '1', ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`,
        )
        .run(service, agentId, week, value, docKey, doc, sha(doc), ATTESTER, tx, index, now(), now());
    }
    return { index, tx, uri };
  }

  /** Kiba marca una wallet como ligada a quien publicó el servicio. */
  async exclude(service: string, w: string) {
    const owner = this.owners.get(this.identities.get(service)!.agentId)!;
    await db.prepare(`INSERT INTO reputation_exclusions (service, wallet, owner, created_at) VALUES (?, ?, ?, ?)`).run(service, w, owner, now());
  }

  // ── Las lecturas que hace el verificador ──

  private touch() {
    this.reads++;
    if (this.down) throw new Error('el RPC no responde');
  }
  async identity(service: string) {
    this.touch();
    const i = this.identities.get(service);
    return { agentId: i?.agentId ?? null, since: i?.since ?? null };
  }
  async currentWeek() {
    this.touch();
    return this.week;
  }
  async weeks(service: string, from: number, to: number) {
    this.touch();
    const out = [];
    for (let w = from; w <= to; w++) {
      const t = { paidCalls: 0, anonCalls: 0, refundedCalls: 0, anonRefundedCalls: 0 };
      for (const [k, v] of this.usage) {
        const [s, c, wk] = k.split('|');
        if (s !== service || Number(wk) !== w) continue;
        t.paidCalls += v.calls;
        t.refundedCalls += v.refunded;
        if (c === '') {
          t.anonCalls += v.calls;
          t.anonRefundedCalls += v.refunded;
        }
      }
      out.push(t);
    }
    return out;
  }
  async clientWeeks(service: string, w: string, from: number, to: number) {
    this.touch();
    const out = [];
    for (let wk = from; wk <= to; wk++) out.push({ ...(this.usage.get(`${service}|${w}|${wk}`) ?? { calls: 0, refunded: 0 }) });
    return out;
  }
  async owner(agentId: number) {
    this.touch();
    return this.owners.get(agentId) ?? null;
  }
  async clients(agentId: number, start: number, limit: number) {
    this.touch();
    return (this.raters.get(agentId) ?? []).slice(start, start + limit);
  }
  async lastIndex(agentId: number, w: string) {
    this.touch();
    return this.entries.get(`${agentId}|${w}`)?.length ?? 0;
  }
  async entry(agentId: number, w: string, index: number) {
    this.touch();
    const e = this.entries.get(`${agentId}|${w}`)?.[index - 1];
    return e ? { ...e } : null;
  }
  async tx(hash: string) {
    this.touch();
    return this.txs.get(hash) ?? null;
  }
  async fetchText(url: string) {
    this.touch();
    return this.docs.get(url) ?? null;
  }
}

let world: World;

before(async () => {
  process.env.KIBA_USAGE_REPORTER_SECRET = reporter.secret();
  process.env.KIBA_USAGE_CONTRACT_ID = CONTRACTS.usage;
  process.env.KIBA_8004_IDENTITY_ID = CONTRACTS.identity;
  process.env.KIBA_8004_REPUTATION_ID = CONTRACTS.reputation;
  await initDb();
});

after(async () => {
  setScoreEnabled(null);
  setRatingChain(null);
  setDirectChain(null);
  delete process.env.KIBA_USAGE_REPORTER_SECRET;
  delete process.env.KIBA_USAGE_CONTRACT_ID;
  delete process.env.KIBA_8004_IDENTITY_ID;
  delete process.env.KIBA_8004_REPUTATION_ID;
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  seq = 1;
  world = new World();
  setScoreEnabled(true);
  setRatingChain({ build: async () => '', lastIndex: async () => 0 });
});

// ─── Ayudas ─────────────────────────────────────────────────────────────────

/** Kiba calcula el puntaje (como en cada pasada) y publica su informe. */
async function publishReport(service: string): Promise<ReputationReport> {
  assert.ok(await computeService(service, NOW), 'el servicio no tiene identidad enlazada');
  const r = await reputationReport(service);
  assert.ok(r, 'no hay informe');
  // Lo que recibe quien lo pide por la red: JSON, sin nada que no sobreviva al viaje.
  return JSON.parse(JSON.stringify(r)) as ReputationReport;
}

/** Después de alterar los datos de un informe, deja el puntaje que les correspondería: así falla solo la comparación con la cadena. */
function recalc(r: ReputationReport): ReputationReport {
  const s = scoreFromReport(r);
  r.score = s.score;
  r.state = s.state;
  r.floors = { reliability: s.reliability.floor, usefulness: s.usefulness.floor, noClaim: s.noClaim.floor };
  return r;
}

const of = (checks: Check[], status: Check['status'], group?: Check['group']) => checks.filter((c) => c.status === status && (!group || c.group === group));
const texts = (checks: Check[], status: Check['status']) => of(checks, status).map((c) => `[${c.group}] ${c.text}`).join('\n');

/** Un servicio con de todo: clientes con y sin wallet, un reembolso, calificaciones por Kiba y directas, una wallet que no cuenta y una atestación. */
async function fullService(service = 'clima') {
  const owner = wallet();
  const [a, b, c, friend] = [wallet(), wallet(), wallet(), wallet()];
  const agentId = await world.publish(service, owner);
  await world.pay(service, a, W - 3, 12);
  await world.pay(service, a, W - 1, 4, { refunded: 1 });
  await world.pay(service, b, W - 2, 6);
  await world.pay(service, c, W, 2);
  await world.pay(service, friend, W - 1, 30);
  await world.pay(service, null, W - 1, 9, { refunded: 2 });
  await world.exclude(service, friend);
  const ra = await world.rate(service, a, true, { at: (W - 1) * WEEK + 5000 });
  const rb = await world.rate(service, b, false, { at: NOW - 7200, via: 'direct' });
  await world.rate(service, friend, true); // no cuenta: está ligada a quien publicó
  const att = await world.attest(service, W - 1, 9120);
  return { service, owner, agentId, a, b, c, friend, ra, rb, att };
}

// ─── El informe ─────────────────────────────────────────────────────────────

test('informe: trae el puntaje del catálogo y los datos exactos con los que se calculó', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  assert.equal(r.score, (await getReputation('clima')).score, 'el mismo número que muestra el catálogo');
  assert.equal(r.network, 'testnet');
  assert.deepEqual(r.contracts, CONTRACTS);
  assert.equal(r.attester, ATTESTER);
  assert.deepEqual(r.formula, { version: '1', params: JSON.parse(JSON.stringify(PARAMS)) });
  assert.deepEqual(r.identity, { agentId: s.agentId, owner: s.owner, since: 0 });
  assert.equal(r.week, W);
  assert.equal(r.state, 'established');

  const payer = (w: string) => r.inputs.payers.find((p) => p.wallet === w);
  assert.deepEqual(payer(s.a), { wallet: s.a, weeks: [{ week: W - 3, calls: 12, refunded: 0 }, { week: W - 1, calls: 4, refunded: 1 }] });
  assert.deepEqual(payer(''), { wallet: '', weeks: [{ week: W - 1, calls: 9, refunded: 2 }] });
  assert.equal(payer(s.friend)?.excluded, true);
  assert.deepEqual(r.inputs.excluded, [s.owner, s.friend].sort());
  assert.deepEqual(
    r.inputs.ratings.find((x) => x.wallet === s.a),
    { wallet: s.a, up: true, week: W - 1, at: (W - 1) * WEEK + 5000, index: 1, txHash: s.ra.tx, via: 'kiba' },
  );
  assert.deepEqual(
    r.inputs.ratings.find((x) => x.wallet === s.b),
    { wallet: s.b, up: false, week: W, at: NOW - 7200, index: 1, txHash: s.rb.tx, via: 'direct' },
  );
  assert.deepEqual(r.inputs.attestation, { week: W - 1, floor: 0.912, value: 9120, txHash: s.att.tx, index: 1, documentUrl: s.att.uri });
  assert.equal(r.floors.reliability, 0.912);
  // Y con esos datos, la fórmula pública da ese mismo puntaje.
  assert.equal(scoreFromReport(r).score, r.score);
});

test('informe: no lleva correos, cuentas de Kiba ni lo que el gateway midió llamada por llamada', async () => {
  const s = await fullService();
  const uid = Number((await db.prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES ('persona@correo.test', 'x', 0, ?) RETURNING id`).run(now())).lastInsertRowid);
  await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run('clima', uid, now());
  for (let i = 0; i < 5; i++) {
    await db
      .prepare(`INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at) VALUES ('clima', 'gateway', 'reliability', 1, NULL, ?, ?, 120, ?)`)
      .run(4000 + i, `c${i}`, NOW - 100);
  }
  const text = JSON.stringify(await publishReport('clima'));
  assert.ok(!text.includes('correo.test'));
  assert.ok(!text.includes('u:400'), 'no salen las cuentas de quienes llamaron');
  assert.ok(!/"callers"|"user_id"|"userId"|"p95/.test(text));
  assert.ok(text.includes(s.a), 'las wallets sí: ya son públicas en el contrato de uso');
});

test('informe: un servicio que no existe, uno externo o uno sin identidad en 8004 no tienen informe', async () => {
  assert.equal(await reputationReport('no-existe'), null);
  assert.equal(await reputationReport('ext:otro'), null);
  assert.equal(await reputationReport(''), null);
  assert.equal(await reputationReport('x'.repeat(200)), null);
  await db.prepare(`INSERT INTO service_identities (service, owner, since, uri_key, status, created_at) VALUES ('pendiente', ?, 0, 'k'::text, 'pending', ?)`).run(wallet(), now());
  assert.equal(await reputationReport('pendiente'), null);
});

test('informe: si el puntaje se calculó antes de guardar sus datos (versión anterior del gateway), se calcula al pedirlo', async () => {
  const s = await fullService();
  await computeService('clima', NOW);
  await db.prepare('UPDATE service_scores SET inputs = NULL').run();
  const r = await reputationReport('clima');
  assert.ok(r);
  assert.equal(r.inputs.payers.length, 5);
  assert.equal(r.identity.agentId, s.agentId);
});

test('informe: un servicio recién publicado, del que no se sabe nada, tiene el puntaje de partida', async () => {
  const owner = wallet();
  await world.publish('nuevo', owner);
  const r = await publishReport('nuevo');
  assert.equal(r.state, 'new');
  assert.equal(r.score, computeScore({ week: W, since: 0, payers: [], callers: [] }).score);
  assert.deepEqual(r.inputs.payers, []);
  assert.deepEqual(r.inputs.excluded, [owner]);
  assert.equal(r.inputs.attestation, null);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch'));
});

test('informe: el índice público lista los servicios que se pueden verificar', async () => {
  await fullService('clima');
  await world.publish('musica', wallet());
  await computeService('clima', NOW);
  await computeService('musica', NOW);
  const index = await reputationIndex();
  assert.deepEqual(index.map((i) => i.service), ['clima', 'musica']);
  assert.equal(index[0].score, (await getReputation('clima')).score);
});

test('informe: tras un cambio de dueño, el informe es de la identidad nueva y no hereda nada', async () => {
  const s = await fullService();
  await publishReport('clima');
  const newOwner = wallet();
  const newAgent = await world.publish('clima', newOwner, { since: W });
  const r = await publishReport('clima');
  assert.deepEqual(r.identity, { agentId: newAgent, owner: newOwner, since: W });
  assert.deepEqual(r.inputs.ratings, []);
  assert.equal(r.inputs.attestation, null);
  assert.ok(!r.inputs.excluded.includes(s.friend), 'las marcas del dueño anterior no pasan');
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch') + texts(v.checks, 'behind'));
});

// ─── Todo coincide ──────────────────────────────────────────────────────────

test('verificación: un servicio con de todo coincide, dato por dato, con la cadena', async () => {
  await fullService();
  const r = await publishReport('clima');
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', `${texts(v.checks, 'mismatch')}\n${texts(v.checks, 'behind')}`);
  assert.equal(v.reported, v.recomputed);
  assert.deepEqual({ mismatch: v.counts.mismatch, behind: v.counts.behind, unverifiable: v.counts.unverifiable }, { mismatch: 0, behind: 0, unverifiable: 0 });
  // Cada grupo dejó constancia de lo que comprobó.
  for (const g of ['formula', 'identidad', 'llamadas', 'calificaciones', 'fiabilidad', 'exclusiones'] as const) {
    assert.ok(of(v.checks, 'ok', g).length >= 1, `falta la comprobación de ${g}`);
  }
  assert.match(of(v.checks, 'ok', 'llamadas')[0].text, /63 llamadas pagadas y 3 reembolsos/);
  assert.match(of(v.checks, 'ok', 'calificaciones')[0].text, /3 calificaciones vigentes/);
  assert.match(of(v.checks, 'info', 'exclusiones')[0].text, /afirmación de Kiba/);
});

test('verificación: la misma wallet calificó por Kiba y después directo; cuenta la directa y coincide', async () => {
  const owner = wallet();
  const a = wallet();
  await world.publish('clima', owner);
  await world.pay('clima', a, W - 1, 5);
  await world.rate('clima', a, true, { at: NOW - 9000 });
  await world.rate('clima', a, false, { at: NOW - 3000, via: 'direct' });
  const r = await publishReport('clima');
  assert.deepEqual(r.inputs.ratings.map((x) => ({ up: x.up, index: x.index, via: x.via })), [{ up: false, index: 2, via: 'direct' }]);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch') + texts(v.checks, 'behind'));
});

test('verificación: una calificación revocada que Kiba ya dejó de contar coincide (vuelve a contar la anterior)', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.rate('clima', a, true, { at: NOW - 9000 });
  const second = await world.rate('clima', a, false, { at: NOW - 3000 });
  await world.revoke('clima', a, second.index, { seen: true });
  const r = await publishReport('clima');
  assert.deepEqual(r.inputs.ratings.map((x) => ({ up: x.up, index: x.index })), [{ up: true, index: 1 }]);
  assert.equal((await verifyReport(r, world, OPTS)).verdict, 'coincide');
});

test('verificación: cien wallets que no pagaron califican directo; salen en el informe, no mueven el puntaje y todo coincide', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  const before = (await publishReport('clima')).score;
  for (let i = 0; i < 100; i++) await world.rate('clima', wallet(), true, { via: 'direct' });
  const r = await publishReport('clima');
  assert.equal(r.inputs.ratings.length, 100);
  assert.equal(r.score, before);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch') + texts(v.checks, 'behind'));
  assert.ok(world.reads > 200, 'recorrió las tres páginas de wallets que han calificado');
});

test('verificación: un reembolso que llegó a la cadena antes que el lote de su llamada coincide', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 0, { refunded: 1 });
  await world.pay('clima', a, W - 2, 3);
  const r = await publishReport('clima');
  assert.equal((await verifyReport(r, world, OPTS)).verdict, 'coincide');
});

test('verificación: otra wallet escribe en 8004 una «fiabilidad-v1» haciéndose pasar por Kiba; no cuenta ni rompe nada', async () => {
  const s = await fullService();
  const { agentId } = world.identities.get('clima')!;
  const fake = wallet();
  world.entries.set(`${agentId}|${fake}`, [{ value: 9999n, decimals: 4, tag1: 'kiba', tag2: 'fiabilidad-v1', revoked: false }]);
  world.raters.get(agentId)!.push(fake);
  const r = await publishReport('clima');
  assert.equal(r.inputs.attestation?.value, 9120);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch') + texts(v.checks, 'behind'));
  assert.ok(s);
});

// ─── La fórmula no da ese número ────────────────────────────────────────────

test('Kiba publica un puntaje más alto que el que dan sus propios datos: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.score = 0.95;
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /\[formula\] puntaje: el informe dice 0.95 y la fórmula da/);
  assert.equal(of(v.checks, 'mismatch').length, 1, 'los datos sí están en la cadena: solo falla la fórmula');
});

test('Kiba dice usar otros parámetros u otra versión de la fórmula: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.formula.params.payerCap = 30;
  assert.match(texts((await verifyReport(r, world, OPTS)).checks, 'mismatch'), /parámetros de la fórmula/);
  const r2 = await publishReport('clima');
  r2.formula.version = '2';
  assert.match(texts((await verifyReport(r2, world, OPTS)).checks, 'mismatch'), /versión 2/);
});

test('Kiba sube un piso sin tocar el puntaje, o deja los datos incoherentes: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.floors.usefulness = 0.99;
  assert.match(texts((await verifyReport(r, world, OPTS)).checks, 'mismatch'), /piso de utilidad/);
  // Una wallet marcada como excluida entre los pagadores pero no en la lista pública.
  const r2 = await publishReport('clima');
  r2.inputs.excluded = r2.inputs.excluded.filter((w) => w !== s.friend);
  assert.match(texts((await verifyReport(r2, world, OPTS)).checks, 'mismatch'), /marcada de una forma/);
  // La misma wallet con dos calificaciones vigentes.
  const r3 = await publishReport('clima');
  r3.inputs.ratings.push({ ...r3.inputs.ratings[0] });
  assert.match(texts((await verifyReport(r3, world, OPTS)).checks, 'mismatch'), /dos calificaciones vigentes/);
});

// ─── Los datos no son los de la cadena ──────────────────────────────────────

test('Kiba infla las llamadas de un cliente: no coincide con el contrato de uso', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.payers.find((p) => p.wallet === s.b)!.weeks[0].calls = 60;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el informe dice 60 llamadas pagadas y la cadena solo tiene 6/);
});

test('Kiba inventa un cliente que nunca pagó: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.inputs.payers.push({ wallet: wallet(), weeks: [{ week: W - 1, calls: 8, refunded: 0 }] });
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el informe dice 8 llamadas pagadas y la cadena solo tiene 0/);
});

test('Kiba esconde un reembolso: se nota porque la cadena tiene más reembolsos que el informe', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.payers.find((p) => p.wallet === s.a)!.weeks[1].refunded = 0;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.notEqual(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'behind'), /la cadena ya tiene 1 reembolsos y el informe trae 0/);
});

test('Kiba deja por fuera a un cliente: se nota porque la suma no da el total de la semana', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.payers = r.inputs.payers.filter((p) => p.wallet !== s.b);
  r.inputs.ratings = r.inputs.ratings.filter((x) => x.wallet !== s.b);
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.notEqual(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'behind'), new RegExp(`semana ${W - 2}: la cadena tiene 6 llamadas pagadas de wallets que el informe no trae`));
});

test('Kiba le pasa llamadas de los usuarios sin wallet a una wallet (o al revés): no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.payers.find((p) => p.wallet === '')!.weeks[0].calls = 5;
  r.inputs.payers.find((p) => p.wallet === s.c)!.weeks.push({ week: W - 1, calls: 4, refunded: 0 });
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el informe dice 4 llamadas pagadas y la cadena solo tiene 0/);
});

test('Kiba cuenta llamadas de antes de la ventana del puntaje: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.payers.find((p) => p.wallet === s.a)!.weeks.unshift({ week: W - 30, calls: 100, refunded: 0 });
  const v = await verifyReport(r, world, OPTS);
  assert.match(texts(v.checks, 'mismatch'), /fuera de la ventana del puntaje/);
});

test('Kiba inventa una calificación que no está en 8004: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.ratings.push({ wallet: s.c, up: true, week: W, at: NOW - 100, index: 1, txHash: sha('inventada'), via: 'kiba' });
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /una calificación de .* que no está en 8004/);
});

test('Kiba esconde un pulgar abajo: se nota porque 8004 tiene una calificación vigente que el informe no trae', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.ratings = r.inputs.ratings.filter((x) => x.wallet !== s.b);
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.notEqual(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'behind'), /calificación vigente en 8004 \(número 1, pulgar abajo\) que el informe no trae/);
});

test('Kiba voltea un pulgar abajo a pulgar arriba: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.ratings.find((x) => x.wallet === s.b)!.up = true;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el informe dice pulgar arriba y 8004 dice pulgar abajo/);
});

test('Kiba sigue contando una calificación que su autor ya revocó: se nota', async () => {
  const s = await fullService();
  await world.revoke('clima', s.a, s.ra.index); // Kiba todavía no se enteró
  const v = await verifyReport(await publishReport('clima'), world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.match(texts(v.checks, 'behind'), /ya está revocada en 8004 y el informe todavía la cuenta/);
});

test('Kiba le cambia la semana a una calificación para que pese más: no coincide con la fecha de su transacción', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  const mine = r.inputs.ratings.find((x) => x.wallet === s.a)!;
  mine.week = W;
  mine.at = NOW - 50;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), new RegExp(`su transacción es de la semana ${W - 1} y el informe la cuenta en la ${W}`));
});

test('Kiba pone el hash de otra transacción para respaldar una calificación: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.ratings.find((x) => x.wallet === s.a)!.txHash = s.rb.tx; // la transacción de otra wallet
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /no es esa calificación/);
  // Tampoco sirve una transacción que falló, o una a otro contrato.
  const r2 = await publishReport('clima');
  world.txs.get(s.ra.tx)!.successful = false;
  assert.match(texts((await verifyReport(r2, world, OPTS)).checks, 'mismatch'), /no es esa calificación/);
  world.txs.get(s.ra.tx)!.successful = true;
  world.txs.get(s.ra.tx)!.call!.contract = 'COTRO';
  assert.match(texts((await verifyReport(r2, world, OPTS)).checks, 'mismatch'), /no es esa calificación/);
});

test('Kiba se queda con el número de una calificación vieja cuando ya hay una más nueva en 8004: se nota', async () => {
  const s = await fullService();
  await world.rate('clima', s.a, false, { via: 'none' }); // la wallet cambió de opinión directo en 8004 y Kiba no la ha visto
  const v = await verifyReport(await publishReport('clima'), world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.match(texts(v.checks, 'behind'), /tiene una calificación más nueva en 8004 \(número 2\) que la del informe \(número 1\)/);
});

test('Kiba publica un número de calificación que 8004 no tiene: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.ratings.find((x) => x.wallet === s.a)!.index = 9;
  const v = await verifyReport(r, world, OPTS);
  assert.match(texts(v.checks, 'mismatch'), /calificación número 9 .* no existe o no es una calificación de Kiba/);
});

test('la wallet dueña del servicio no aparece entre las que no cuentan: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  r.inputs.excluded = r.inputs.excluded.filter((w) => w !== s.owner);
  const v = await verifyReport(r, world, OPTS);
  assert.match(texts(v.checks, 'mismatch'), /\[exclusiones\] la wallet dueña del servicio no está/);
});

test('el informe dice que el servicio es de otra wallet, o apunta a otra identidad: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.identity.owner = wallet();
  assert.match(texts((await verifyReport(r, world, OPTS)).checks, 'mismatch'), /dueño de la identidad/);
  const r2 = await publishReport('clima');
  r2.identity.since = W - 2;
  assert.match(texts((await verifyReport(r2, world, OPTS)).checks, 'mismatch'), /identidad: el informe dice/);
});

test('el informe apunta a contratos distintos de los conocidos: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.contracts.usage = 'CFALSO';
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el contrato de uso es CFALSO y el conocido es CUSAGE/);
});

// ─── La fiabilidad ──────────────────────────────────────────────────────────

test('Kiba publica una fiabilidad más alta que la que atestó en 8004: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.inputs.attestation!.value = 9900;
  r.inputs.attestation!.floor = 0.99;
  r.inputs.attestations[0].value = 9900;
  r.inputs.attestations[0].floor = 0.99;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el informe dice 9900 \(número 1\) y en 8004 ese número vale 9120/);
});

test('el documento de la atestación fue cambiado después de firmarla: no coincide', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  world.docs.set(s.att.uri, world.docs.get(s.att.uri)!.replace(`"week":${W - 1}`, `"week":${W - 1} `));
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /el documento publicado no es el que se firmó/);
});

test('Kiba dice que una atestación es de otra semana para que siga valiendo: su documento firmado dice otra cosa', async () => {
  const owner = wallet();
  const a = wallet();
  await world.publish('clima', owner);
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 20, 9800); // demasiado vieja: ya no vale
  const honest = await publishReport('clima');
  assert.equal(honest.inputs.attestation, null);
  assert.equal(honest.floors.reliability, noDataReliabilityFloor());
  assert.equal((await verifyReport(honest, world, OPTS)).verdict, 'coincide');
  // La presenta como de la semana pasada.
  const r = await publishReport('clima');
  r.inputs.attestations[0].week = W - 1;
  r.inputs.attestation = { ...r.inputs.attestations[0] };
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), new RegExp(`su documento dice semana ${W - 20}`));
});

test('Kiba usa una atestación que ya no vale (fuera de la ventana): la fórmula no da ese número', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 20, 9800);
  const r = await publishReport('clima');
  r.inputs.attestation = { ...r.inputs.attestations[0] };
  r.floors.reliability = 0.98;
  r.score = 0.48;
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /\[formula\] puntaje/);
});

test('Kiba no usa una atestación mala que sí vale: no coincide', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 1, 3000); // el servicio falló mucho
  const r = await publishReport('clima');
  assert.equal(r.floors.reliability, 0.3);
  r.inputs.attestation = null;
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), new RegExp(`Kiba atestó la fiabilidad de la semana ${W - 1} \\(0.3\\) y el informe no la usa`));
});

test('Kiba esconde su atestación mala del informe: se nota porque está en 8004', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 1, 3000);
  const r = await publishReport('clima');
  r.inputs.attestation = null;
  r.inputs.attestations = [];
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.notEqual(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'behind'), /Kiba tiene en 8004 una atestación \(número 1\) que el informe todavía no trae/);
});

test('con dos atestaciones, vale la de la semana más reciente ya cerrada', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 2, 9500);
  await world.attest('clima', W - 1, 8800);
  const r = await publishReport('clima');
  assert.equal(r.inputs.attestation?.week, W - 1);
  assert.equal((await verifyReport(r, world, OPTS)).verdict, 'coincide');
  // Si Kiba prefiere la más alta, que es la vieja, no coincide.
  r.inputs.attestation = { ...r.inputs.attestations.find((x) => x.week === W - 2)! };
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), new RegExp(`la que vale para esta semana es la de la semana ${W - 1}`));
});

test('un servicio con 70 semanas de atestaciones (más de un año): coincide, sin falsas alarmas por las viejas', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  for (let w = W - 70; w <= W - 1; w++) await world.attest('clima', w, 9000 + (w % 7) * 10);
  const r = await publishReport('clima');
  assert.equal(r.inputs.attestations.length, 60, 'el informe lista las 60 más recientes');
  assert.equal(r.inputs.attestation?.week, W - 1);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide', texts(v.checks, 'mismatch') + texts(v.checks, 'behind'));
  assert.equal(v.counts.unverifiable, 0);
});

test('con historia larga, Kiba esconde la atestación mala más reciente y usa la anterior: se nota', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  for (let w = W - 70; w <= W - 2; w++) await world.attest('clima', w, 9500);
  await world.attest('clima', W - 1, 2000);
  const r = await publishReport('clima');
  r.inputs.attestations = r.inputs.attestations.filter((x) => x.week !== W - 1);
  r.inputs.attestation = { ...r.inputs.attestations[0] };
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.notEqual(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'behind'), /una atestación \(número 70\) que el informe todavía no trae/);
});

test('Kiba usa una atestación vieja habiendo una más reciente comprobada, aunque otra no se pueda comprobar: no coincide', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  const old = await world.attest('clima', W - 4, 9100);
  await world.attest('clima', W - 2, 9700);
  await world.attest('clima', W - 1, 4000);
  world.docs.delete(old.uri); // el documento de la más vieja ya no está
  const r = await publishReport('clima');
  r.inputs.attestation = { ...r.inputs.attestations.find((x) => x.week === W - 2)! };
  const v = await verifyReport(recalc(r), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), new RegExp(`la que vale para esta semana es la de la semana ${W - 1}`));
});

test('una atestación publicada antes de que cerrara su semana no vale', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 1, 9900, { at: (W - 1) * WEEK + 100 });
  const v = await verifyReport(await publishReport('clima'), world, OPTS);
  assert.equal(v.verdict, 'no_coincide');
  assert.match(texts(v.checks, 'mismatch'), /se publicó antes de que esa semana cerrara/);
});

test('el informe dice que Kiba atesta con otra dirección: no coincide', async () => {
  await fullService();
  const r = await publishReport('clima');
  r.attester = wallet();
  assert.match(texts((await verifyReport(r, world, OPTS)).checks, 'mismatch'), /la dirección conocida es/);
});

// ─── La cadena va más adelante que el informe ───────────────────────────────

test('entra un lote nuevo después de calcular: el informe sigue igual al catálogo y la verificación dice «atrasado», no «no coincide»', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  await world.pay('clima', s.c, W, 3, { chainOnly: true });
  await world.pay('clima', wallet(), W, 2, { chainOnly: true });
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.equal(v.counts.mismatch, 0);
  assert.match(texts(v.checks, 'behind'), /la cadena ya tiene 5 llamadas pagadas y el informe trae 2/);
  assert.match(texts(v.checks, 'behind'), /2 llamadas pagadas de wallets que el informe no trae/);
  // Cuando Kiba anota el lote y recalcula, vuelve a coincidir.
  await world.pay('clima', s.c, W, 3, { dbOnly: true });
  const r2 = await publishReport('clima');
  assert.equal((await verifyReport(r2, world, OPTS)).counts.behind, 1, 'falta el cliente nuevo');
});

test('alguien califica directo en 8004 y Kiba todavía no lo ha visto: «atrasado»', async () => {
  const s = await fullService();
  await world.rate('clima', s.c, false, { via: 'none' });
  const v = await verifyReport(await publishReport('clima'), world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.equal(v.counts.mismatch, 0);
});

test('Kiba acaba de atestar la semana que cerró y el informe todavía no lo trae: «atrasado»', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.attest('clima', W - 2, 9300);
  const r = await publishReport('clima');
  await world.attest('clima', W - 1, 9000, { chainOnly: true });
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'atrasado', texts(v.checks, 'mismatch'));
  assert.equal(v.counts.mismatch, 0);
  assert.match(texts(v.checks, 'behind'), /una atestación \(número 2\) que el informe todavía no trae/);
});

test('cambia la semana y el catálogo todavía muestra la anterior: «atrasado»', async () => {
  await fullService();
  const r = await publishReport('clima');
  world.week = W + 1;
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.match(texts(v.checks, 'behind'), new RegExp(`ya empezó la semana ${W + 1}`));
  world.week = W + 3;
  assert.equal((await verifyReport(r, world, OPTS)).verdict, 'no_coincide');
});

test('una calificación recién confirmada, todavía sin la fecha de su ledger, justo en el cambio de semana: «atrasado»', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  // La transacción cerró 20 segundos antes del cambio de semana y Kiba la anotó 40 segundos después.
  const given = await world.rate('clima', a, true, { at: W * WEEK - 20, landed: false });
  await db.prepare('UPDATE service_ratings SET confirmed_at = ? WHERE tx_hash = ?').run(W * WEEK + 20, given.tx);
  const r = await publishReport('clima');
  assert.equal(r.inputs.ratings[0].week, W);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'atrasado');
  assert.match(texts(v.checks, 'behind'), new RegExp(`su transacción cayó en la semana ${W - 1}`));
});

test('el servicio acaba de cambiar de dueño en la cadena y el informe trae la identidad anterior: «atrasado»', async () => {
  await fullService();
  const r = await publishReport('clima');
  world.identities.set('clima', { agentId: 777, since: W });
  const v = await verifyReport(r, world, OPTS);
  assert.match(texts(v.checks, 'behind'), /ya enlaza el servicio a otra identidad \(777\)/);
});

// ─── Lo que no se puede comprobar ───────────────────────────────────────────

test('una calificación que Kiba encontró en el repaso, sin transacción: coincide, y se dice que su fecha no se puede comprobar', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  await world.rate('clima', a, false, { via: 'sweep' });
  const r = await publishReport('clima');
  assert.equal(r.inputs.ratings[0].txHash, null);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide');
  assert.equal(v.counts.unverifiable, 1);
  assert.match(texts(v.checks, 'unverifiable'), /es la semana en que Kiba la vio/);
});

test('la red ya no guarda la transacción de una calificación vieja: coincide, con la fecha sin comprobar', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  world.txs.delete(s.ra.tx);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'unverifiable'), /la red ya no tiene la transacción/);
});

test('no se puede traer el documento de la atestación: no se afirma que no coincide, se dice que no se pudo comprobar', async () => {
  const s = await fullService();
  const r = await publishReport('clima');
  world.docs.delete(s.att.uri);
  const v = await verifyReport(r, world, OPTS);
  assert.equal(v.counts.mismatch, 0);
  assert.equal(v.counts.unverifiable, 2);
  assert.match(texts(v.checks, 'unverifiable'), /no se pudo traer su documento/);
});

test('una calificación de Kiba sin su número de 8004: se compara el pulgar y se avisa', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  const given = await world.rate('clima', a, true);
  await db.prepare('UPDATE service_ratings SET feedback_index = NULL WHERE tx_hash = ?').run(given.tx);
  const v = await verifyReport(await publishReport('clima'), world, OPTS);
  assert.equal(v.verdict, 'coincide');
  assert.match(texts(v.checks, 'unverifiable'), /no trae su número en 8004/);
});

test('la red no responde: la verificación falla con el error, no dice «no coincide»', async () => {
  await fullService();
  const r = await publishReport('clima');
  world.down = true;
  await assert.rejects(() => verifyReport(r, world, OPTS), /el RPC no responde/);
});

test('más wallets de las que se revisan: se avisa que la revisión quedó incompleta', async () => {
  const a = wallet();
  await world.publish('clima', wallet());
  await world.pay('clima', a, W - 1, 5);
  for (let i = 0; i < 120; i++) await world.rate('clima', wallet(), true, { via: 'direct' });
  const v = await verifyReport(await publishReport('clima'), world, { ...OPTS, maxClients: 100 });
  assert.match(texts(v.checks, 'unverifiable'), /solo se revisaron las primeras 100/);
  assert.equal(v.counts.mismatch, 0);
});

// ─── Leer una transacción real ──────────────────────────────────────────────

/** Una transacción firmada como las que quedan en la red. */
function envelope(ops: xdr.Operation[], signer = Keypair.random()) {
  const b = new TransactionBuilder(new Account(signer.publicKey(), '7'), { fee: '1000', networkPassphrase: Networks.TESTNET });
  for (const op of ops) b.addOperation(op);
  const tx = b.setTimeout(300).build();
  tx.sign(signer);
  return tx;
}

const giveFeedback = (client: string, agentId: number, value: bigint, hash: string) =>
  new Contract('CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55').call(
    'give_feedback',
    nativeToScVal(client, { type: 'address' }),
    xdr.ScVal.scvU32(agentId),
    nativeToScVal(value, { type: 'i128' }),
    xdr.ScVal.scvU32(0),
    nativeToScVal('kiba', { type: 'string' }),
    nativeToScVal('utilidad', { type: 'string' }),
    nativeToScVal('https://kiba/mcp', { type: 'string' }),
    nativeToScVal('https://kiba/doc.json', { type: 'string' }),
    xdr.ScVal.scvBytes(Buffer.from(hash, 'hex')),
  );

test('transacción: de una calificación se sacan el contrato, la función y cada argumento', () => {
  const client = wallet();
  const hash = sha('doc');
  const call = decodeCall(envelope([giveFeedback(client, 292, 100n, hash)]).toXDR(), Networks.TESTNET);
  assert.equal(call?.contract, 'CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55');
  assert.equal(call?.fn, 'give_feedback');
  assert.deepEqual(call?.args.slice(0, 8), [client, 292, 100n, 0, 'kiba', 'utilidad', 'https://kiba/mcp', 'https://kiba/doc.json']);
  assert.equal(Buffer.from(call?.args[8] as Uint8Array).toString('hex'), hash);
});

test('transacción: si Kiba pagó la comisión (fee bump), se lee la calificación que va por dentro', () => {
  const client = Keypair.random();
  const inner = envelope([giveFeedback(client.publicKey(), 301, 0n, sha('x'))], client);
  const payer = Keypair.random();
  const bump = TransactionBuilder.buildFeeBumpTransaction(payer, '2000', inner, Networks.TESTNET);
  bump.sign(payer);
  const call = decodeCall(bump.toXDR(), Networks.TESTNET);
  assert.equal(call?.fn, 'give_feedback');
  assert.deepEqual(call?.args.slice(0, 3), [client.publicKey(), 301, 0n]);
});

test('transacción: un pago, o una con dos operaciones, no es una llamada a contrato', () => {
  const pay = Operation.payment({ destination: wallet(), asset: Asset.native(), amount: '1' });
  assert.equal(decodeCall(envelope([pay]).toXDR(), Networks.TESTNET), null);
  assert.equal(decodeCall(envelope([pay, pay]).toXDR(), Networks.TESTNET), null);
  assert.throws(() => decodeCall('esto no es una transacción', Networks.TESTNET));
});
