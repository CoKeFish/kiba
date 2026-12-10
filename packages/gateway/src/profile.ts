/**
 * Puntaje y perfil de reputación de cada servicio (D2 del Instaward 1).
 *
 * La fórmula está en `score.ts`, que es pura. Aquí se juntan sus datos de entrada, se guarda el
 * resultado con la versión de la fórmula y la semana, y se le agrega a cada servicio del
 * catálogo para que el agente que va a llamarlo decida con sus propios umbrales.
 *
 * El puntaje se calcula solo con lo que ya quedó en la cadena, para que cualquiera pueda
 * recalcularlo y le dé lo mismo:
 *
 *   - llamadas pagadas y reembolsos: los lotes y reembolsos que ya se enviaron al contrato de
 *     uso (`usage_batches`, `usage_refunds` en estado 'sent'), por cliente y por semana;
 *   - calificaciones: las confirmadas en Stellar 8004 sobre la identidad vigente del servicio.
 *
 * La fiabilidad (si el servicio respondió) la mide el gateway: una llamada que falla se le
 * devuelve al usuario y no deja nada en la cadena. Por eso Kiba publica cada semana en 8004 el
 * piso de fiabilidad de cada servicio (attest.ts, DR-07) y el puntaje usa el último publicado:
 * así las tres partes del puntaje se leen de la cadena. El perfil trae las dos cosas, el piso
 * atestado que entra al puntaje y lo que el gateway lleva medido hasta ahora (`measured`).
 *
 * Quién no cuenta (DR-10): la wallet que cobra el servicio y las wallets que pagaron desde la
 * misma cuenta de Kiba que lo publicó (`reputation_exclusions`).
 *
 * Un trabajo periódico recalcula el puntaje de un servicio cuando cambian sus datos o empieza
 * otra semana. Nada de esto hace fallar el catálogo: si el perfil no se puede leer, el catálogo
 * responde sin él.
 */
import { createHash } from 'node:crypto';
import { explorerTxUrl } from './chain';
import { db } from './db';
import { identityEnabled } from './identity';
import { checkDirectRevocations } from './direct';
import { checkRatingRevocations, fillRatingLedgerTimes } from './ratings';
import { FORMULA_VERSION, PARAMS, WEEK_SECONDS, computeScore, weekRange, type Caller, type Payer, type ScoreResult } from './score';

/** Servicios que se recalculan como mucho en una pasada. */
const maxPerRun = () => Math.max(1, Math.floor(Number(process.env.KIBA_SCORE_MAX_PER_RUN) || 500));
/**
 * Un dato puede quedar guardado un instante después de la hora que lleva anotada. Por eso el
 * trabajo vuelve a mirar lo de los últimos segundos antes del cálculo anterior, y de todas
 * formas rehace cada puntaje cada pocas horas: nada se queda sin contar hasta la semana siguiente.
 */
const RECHECK_SECONDS = 120;
const REFRESH_SECONDS = 6 * 3600;

const nowS = () => Math.floor(Date.now() / 1000);
const weekOf = (unixSeconds: number): number => Math.floor(unixSeconds / WEEK_SECONDS);

let forced: boolean | null = null;
/** Tests: enciende o apaga el puntaje sin depender de las variables de entorno (null = según ellas). */
export function setScoreEnabled(on: boolean | null): void {
  forced = on;
}
/** ¿Se calcula el puntaje? Necesita las identidades de los servicios (identity.ts). */
export function scoreEnabled(): boolean {
  return forced ?? identityEnabled();
}

// ─── Datos de entrada ───────────────────────────────────────────────────────

export interface CurrentIdentity {
  agentId: number;
  owner: string;
  since: number;
}

const PUBLIC_URL = (process.env.PUBLIC_URL || 'http://localhost:8000').replace(/\/+$/, '');

/** Decimales con los que se publica el piso de fiabilidad en 8004 (8640 = 0,8640). */
export const ATTEST_DECIMALS = 4;
export const ATTEST_SCALE = 10 ** ATTEST_DECIMALS;

/** Dirección pública del documento de una atestación de fiabilidad: es su `feedback_uri` en 8004. */
export function attestationUrl(docKey: string): string {
  return `${PUBLIC_URL}/v1/8004/reliability/${docKey}.json`;
}

/** Una atestación de fiabilidad ya confirmada en 8004. */
export interface StoredAttestation {
  /** El piso publicado (0 a 1). */
  floor: number;
  /** Semana que resume. */
  week: number;
  txHash: string | null;
  docKey: string;
}

/**
 * La última atestación confirmada sobre una identidad que resume una semana anterior a `week`.
 * Si todavía vale para el puntaje lo decide la fórmula (`validAttestation`).
 */
export async function latestAttestation(agentId: number, week: number): Promise<StoredAttestation | null> {
  const r = (await db
    .prepare(
      `SELECT week, value, tx_hash, doc_key FROM reliability_attestations
       WHERE agent_id = ? AND version = ? AND status = 'confirmed' AND week < ? ORDER BY week DESC LIMIT 1`,
    )
    .get(agentId, FORMULA_VERSION, week)) as { week: number | string; value: number | string; tx_hash: string | null; doc_key: string } | undefined;
  return r ? { floor: Number(r.value) / ATTEST_SCALE, week: Number(r.week), txHash: r.tx_hash, docKey: r.doc_key } : null;
}

/** La identidad vigente y ya enlazada de un servicio; null si todavía no la tiene. */
export async function linkedIdentity(service: string): Promise<CurrentIdentity | null> {
  const r = (await db
    .prepare(`SELECT agent_id, owner, since FROM service_identities WHERE service = ? AND superseded_at IS NULL AND status = 'linked' AND agent_id IS NOT NULL`)
    .get(service)) as { agent_id: number | string; owner: string; since: number | string } | undefined;
  return r ? { agentId: Number(r.agent_id), owner: r.owner, since: Number(r.since) } : null;
}

/**
 * Wallets que no cuentan para un servicio (DR-10): la que lo cobra y las que Kiba marcó por
 * pagar desde la cuenta que lo publicó. Las marcas de un dueño anterior no pasan al nuevo.
 */
export async function excludedWallets(service: string, owner: string): Promise<string[]> {
  const rows = (await db
    .prepare(`SELECT DISTINCT wallet FROM reputation_exclusions WHERE service = ? AND owner IN ('', ?) ORDER BY wallet`)
    .all(service, owner)) as Array<{ wallet: string }>;
  return [...new Set([owner, ...rows.map((r) => r.wallet)])].sort();
}

/** La calificación que cuenta de una wallet sobre una identidad, con lo que hace falta para comprobarla en la cadena. */
export interface CurrentRating {
  wallet: string;
  thumb: number;
  /** Cuándo cerró el ledger de su transacción (o, si no se sabe, cuándo la anotó Kiba), en segundos. */
  at: number;
  /** Su número en 8004 entre las de esa wallet sobre esa identidad; null si Kiba no lo pudo leer. */
  index: number | null;
  txHash: string | null;
  /** `kiba`: se hizo por Kiba. `direct`: directo en el contrato. */
  via: 'kiba' | 'direct';
}

/**
 * La calificación vigente de cada wallet sobre la identidad de un servicio: la última confirmada
 * y no revocada, anterior a `before`. Revocar deja la calificación como si no se hubiera dado:
 * vuelve a contar la anterior, si hay. Incluye las hechas directo en 8004.
 */
export async function currentRatings(service: string, agentId: number, before: number): Promise<CurrentRating[]> {
  const rows = (await db
    .prepare(
      `SELECT DISTINCT ON (wallet) wallet, thumb, at, feedback_index, tx_hash, via FROM (
         SELECT wallet, thumb, COALESCE(landed_at, confirmed_at) AS at, feedback_index, tx_hash, 'kiba' AS via, id AS tie FROM service_ratings
         WHERE service = ? AND status = 'confirmed' AND revoked_at IS NULL AND agent_id = ? AND wallet IS NOT NULL
         UNION ALL
         SELECT wallet, thumb, landed_at AS at, feedback_index, tx_hash, 'direct' AS via, '' AS tie FROM direct_ratings
         WHERE agent_id = ? AND revoked_at IS NULL
       ) x WHERE at < ?
       ORDER BY wallet, at DESC, feedback_index DESC NULLS LAST, via DESC, tie DESC`,
    )
    .all(service, agentId, agentId, before)) as Array<{ wallet: string; thumb: number; at: number | string; feedback_index: number | string | null; tx_hash: string | null; via: 'kiba' | 'direct' }>;
  return rows.map((r) => ({ wallet: r.wallet, thumb: Number(r.thumb), at: Number(r.at), index: r.feedback_index == null ? null : Number(r.feedback_index), txHash: r.tx_hash, via: r.via }));
}

export interface ServiceInputs {
  service: string;
  agentId: number;
  owner: string;
  week: number;
  since: number;
  payers: Payer[];
  callers: Caller[];
  /** Percentil 95 del tiempo de respuesta de las llamadas que salieron bien, en milisegundos. */
  p95Ms: number | null;
  /** La última atestación de fiabilidad en 8004 sobre esta identidad, de una semana ya cerrada. */
  attested: StoredAttestation | null;
  /** La calificación vigente de cada wallet, con su número en 8004 y su transacción (para quien quiera comprobarla). */
  ratings: CurrentRating[];
  /** Las wallets que no cuentan para este servicio (DR-10), hayan pagado o no. */
  excluded: string[];
}

/** Junta todo lo que la fórmula necesita de un servicio para la semana de `now`. */
export async function collectInputs(service: string, identity: CurrentIdentity, now: number): Promise<ServiceInputs> {
  const week = weekOf(now);
  const range = weekRange(week, identity.since);
  const inRange = (w: number) => Number.isInteger(w) && w >= range.from && w <= range.to;

  // La wallet vinculada hoy a la cuenta que publicó el servicio tampoco cuenta, haya pagado o no.
  await db
    .prepare(
      `INSERT INTO reputation_exclusions (service, wallet, owner, created_at)
       SELECT ua.service, u.spend_address, ?, ?::bigint FROM user_agents ua JOIN users u ON u.id = ua.user_id
       WHERE ua.service = ? AND u.spend_address IS NOT NULL
       ON CONFLICT DO NOTHING`,
    )
    .run(identity.owner, nowS(), service);
  const excluded = new Set(await excludedWallets(service, identity.owner));

  const payers = new Map<string, { weeks: Map<number, { calls: number; refunded: number }>; rating: Payer['rating'] }>();
  const slot = (id: string, w: number) => {
    let p = payers.get(id);
    if (!p) payers.set(id, (p = { weeks: new Map(), rating: null }));
    let s = p.weeks.get(w);
    if (!s) p.weeks.set(w, (s = { calls: 0, refunded: 0 }));
    return s;
  };

  // Llamadas pagadas: lo que dicen los lotes que ya entraron al contrato de uso. Un lote se arma
  // después de sus llamadas, así que ninguno anterior a la ventana puede traer semanas de ella.
  const batches = (await db
    .prepare(`SELECT entries FROM usage_batches WHERE service = ? AND status = 'sent' AND created_at >= ?`)
    .all(service, range.from * WEEK_SECONDS)) as Array<{ entries: string }>;
  for (const b of batches) {
    let entries: Array<{ client?: string | null; week?: number; calls?: number }> = [];
    try {
      entries = JSON.parse(b.entries);
    } catch {
      continue;
    }
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e || typeof e !== 'object') continue;
      const w = Number(e.week);
      const calls = Number(e.calls);
      if (!inRange(w) || !(calls > 0)) continue;
      slot(typeof e.client === 'string' ? e.client : '', w).calls += Math.floor(calls);
    }
  }

  // Reembolsos aprobados que ya entraron al contrato de uso: uno por reclamo.
  const refunds = (await db
    .prepare(
      `SELECT COALESCE(client, '') AS client, week, COUNT(*)::int AS n FROM usage_refunds
       WHERE service = ? AND status = 'sent' AND week BETWEEN ? AND ? GROUP BY 1, 2`,
    )
    .all(service, range.from, range.to)) as Array<{ client: string; week: number | string; n: number }>;
  for (const r of refunds) slot(r.client, Number(r.week)).refunded += Number(r.n);

  // Calificaciones: la última confirmada y no revocada de cada wallet sobre la identidad vigente.
  // Revocar deja la calificación como si no se hubiera dado: vuelve a contar la anterior, si hay.
  // Cuentan igual las hechas por Kiba y las hechas directo en 8004 (direct.ts).
  const ratings = await currentRatings(service, identity.agentId, (week + 1) * WEEK_SECONDS);
  for (const r of ratings) {
    let p = payers.get(r.wallet);
    if (!p) payers.set(r.wallet, (p = { weeks: new Map(), rating: null }));
    p.rating = { week: weekOf(r.at), up: r.thumb === 1 };
  }

  // Fiabilidad: lo que vio el gateway, por cuenta de Kiba (o por wallet si no hay cuenta).
  const publisher = (await db.prepare('SELECT user_id FROM user_agents WHERE service = ?').get(service)) as { user_id: number | string } | undefined;
  const from = range.from * WEEK_SECONDS;
  const until = (week + 1) * WEEK_SECONDS;
  const seen = (await db
    .prepare(
      `SELECT user_id, payer_address, (created_at / ${WEEK_SECONDS})::int AS week, SUM(outcome)::int AS ok, SUM(1 - outcome)::int AS failed
       FROM reputation_observations
       WHERE service = ? AND dimension = 'reliability' AND created_at >= ? AND created_at < ?
       GROUP BY 1, 2, 3`,
    )
    .all(service, from, until)) as Array<{ user_id: number | string | null; payer_address: string | null; week: number; ok: number; failed: number }>;
  const callers = new Map<string, { excluded: boolean; weeks: Map<number, { ok: number; failed: number }> }>();
  for (const o of seen) {
    const id = o.user_id != null ? `u:${o.user_id}` : (o.payer_address ?? '');
    let c = callers.get(id);
    if (!c) callers.set(id, (c = { excluded: false, weeks: new Map() }));
    if ((o.user_id != null && publisher && Number(o.user_id) === Number(publisher.user_id)) || (o.payer_address && excluded.has(o.payer_address))) c.excluded = true;
    const w = Number(o.week);
    const s = c.weeks.get(w) ?? { ok: 0, failed: 0 };
    s.ok += Number(o.ok);
    s.failed += Number(o.failed);
    c.weeks.set(w, s);
  }
  const p95 = (await db
    .prepare(
      `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95 FROM reputation_observations
       WHERE service = ? AND dimension = 'reliability' AND outcome = 1 AND latency_ms IS NOT NULL AND created_at >= ? AND created_at < ?`,
    )
    .get(service, from, until)) as { p95: number | string | null } | undefined;

  // Siempre en el mismo orden: el hash de los datos no depende de cómo los devuelva la base.
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    service,
    agentId: identity.agentId,
    owner: identity.owner,
    week,
    since: identity.since,
    payers: [...payers.entries()]
      .map(([id, p]) => ({
        id,
        ...(excluded.has(id) ? { excluded: true } : {}),
        weeks: [...p.weeks.entries()].sort((a, b) => a[0] - b[0]).map(([w, s]) => ({ week: w, calls: s.calls, refunded: s.refunded })),
        ...(p.rating ? { rating: p.rating } : {}),
      }))
      .sort(byId),
    callers: [...callers.entries()]
      .map(([id, c]) => ({
        id,
        ...(c.excluded ? { excluded: true } : {}),
        weeks: [...c.weeks.entries()].sort((a, b) => a[0] - b[0]).map(([w, s]) => ({ week: w, ok: s.ok, failed: s.failed })),
      }))
      .sort(byId),
    p95Ms: p95?.p95 == null ? null : Math.round(Number(p95.p95)),
    attested: await latestAttestation(identity.agentId, week),
    ratings,
    excluded: [...excluded].sort(),
  };
}

// ─── Calcular y guardar ─────────────────────────────────────────────────────

interface StoredProfile {
  result: ScoreResult;
  p95Ms: number | null;
  /** Terminó mal para sus clientes (ver `isLowQuality`). Ausente = no. */
  lowQuality?: boolean;
  /** La atestación de la que salió la fiabilidad del puntaje, si salió de una. */
  attestation?: { week: number; txHash: string | null; docKey: string };
}

/**
 * Cuándo un servicio «terminó mal» y va al final del catálogo (DR-17): en la ventana del puntaje
 * tiene al menos 10 llamadas pagadas y más de la mitad se reembolsaron, o el gateway le vio al
 * menos 10 llamadas y más de la mitad fallaron. Las llamadas malas tienen que venir de al menos
 * dos clientes distintos: un solo cliente (o un competidor) no hunde a nadie. Las del publicador
 * no cuentan, igual que en el puntaje.
 */
export const LOW_QUALITY = { minCalls: 10, badShare: 0.5, minClients: 2 } as const;

export function isLowQuality(inputs: Pick<ServiceInputs, 'week' | 'since' | 'payers' | 'callers'>): boolean {
  const range = weekRange(inputs.week, inputs.since);
  const inRange = (w: number) => Number.isInteger(w) && w >= range.from && w <= range.to;
  const sunk = <W extends { week: number }>(clients: Array<{ excluded?: boolean; weeks: W[] }>, read: (w: W) => [total: number, bad: number]): boolean => {
    let total = 0;
    let bad = 0;
    let unhappy = 0;
    for (const c of clients) {
      if (c.excluded) continue;
      let mine = 0;
      for (const w of c.weeks ?? []) {
        if (!inRange(Number(w.week))) continue;
        const [t, b] = read(w);
        total += t;
        mine += b;
      }
      bad += mine;
      if (mine > 0) unhappy++;
    }
    return total >= LOW_QUALITY.minCalls && bad / total > LOW_QUALITY.badShare && unhappy >= LOW_QUALITY.minClients;
  };
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return (
    // Un reembolso puede llegar antes que el lote de su llamada: el total es el mayor de los dos.
    sunk(inputs.payers, (w) => [Math.max(n(w.calls), n(w.refunded)), n(w.refunded)]) ||
    sunk(inputs.callers, (w) => [n(w.ok) + n(w.failed), n(w.failed)])
  );
}

/**
 * Los datos con los que se calculó un puntaje, tal como se publican (report.ts, DR-19): lo que
 * cualquiera puede comprobar en la cadena. No lleva lo que el gateway midió por cuenta de Kiba
 * (las llamadas vistas): eso entra al puntaje solo a través de la atestación.
 */
export interface PublicInputs {
  since: number;
  payers: Payer[];
  ratings: CurrentRating[];
  excluded: string[];
  attested: StoredAttestation | null;
}

export function publicInputs(inputs: ServiceInputs): PublicInputs {
  return { since: inputs.since, payers: inputs.payers, ratings: inputs.ratings, excluded: inputs.excluded, attested: inputs.attested };
}

/** El puntaje de un servicio del que todavía no se sabe nada. Sirve para ordenar a los que no tienen puntaje. */
export const BASE_SCORE = computeScore({ week: 0, since: 0, payers: [], callers: [] }).score;

export interface ComputedScore {
  result: ScoreResult;
  inputs: ServiceInputs;
  /** Si el puntaje guardado cambió con este cálculo. */
  changed: boolean;
}

/**
 * Calcula el puntaje de un servicio para la semana de `now` y lo guarda. Devuelve null si el
 * servicio todavía no tiene su identidad enlazada: sin ella no hay calificaciones ni desde
 * cuándo contar.
 */
export async function computeService(service: string, now: number = nowS()): Promise<ComputedScore | null> {
  const identity = await linkedIdentity(service);
  if (!identity) return null;
  // La hora se toma antes de leer: lo que llegue mientras se calcula queda para la pasada siguiente.
  const stamp = nowS();
  const inputs = await collectInputs(service, identity, now);
  const result = computeScore({ week: inputs.week, since: inputs.since, payers: inputs.payers, callers: inputs.callers, attested: inputs.attested });
  const hash = createHash('sha256').update(JSON.stringify({ version: FORMULA_VERSION, params: PARAMS, inputs })).digest('hex');
  const used = result.reliability.attested ? inputs.attested : null;
  const profile: StoredProfile = {
    result,
    p95Ms: inputs.p95Ms,
    ...(isLowQuality(inputs) ? { lowQuality: true } : {}),
    ...(used ? { attestation: { week: used.week, txHash: used.txHash, docKey: used.docKey } } : {}),
  };
  const before = (await db
    .prepare('SELECT inputs_hash FROM service_scores WHERE service = ? AND version = ? AND week = ?')
    .get(service, FORMULA_VERSION, inputs.week)) as { inputs_hash: string } | undefined;
  await db
    .prepare(
      `INSERT INTO service_scores (service, version, week, agent_id, owner, state, score, profile, inputs_hash, computed_at, changed_at, inputs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (service, version, week) DO UPDATE SET
         agent_id = EXCLUDED.agent_id, owner = EXCLUDED.owner, state = EXCLUDED.state, score = EXCLUDED.score, profile = EXCLUDED.profile,
         computed_at = EXCLUDED.computed_at, inputs = EXCLUDED.inputs,
         changed_at = CASE WHEN service_scores.inputs_hash = EXCLUDED.inputs_hash THEN service_scores.changed_at ELSE EXCLUDED.changed_at END,
         inputs_hash = EXCLUDED.inputs_hash`,
    )
    .run(
      service,
      FORMULA_VERSION,
      inputs.week,
      identity.agentId,
      identity.owner,
      result.state,
      result.score,
      JSON.stringify(profile),
      hash,
      stamp,
      stamp,
      JSON.stringify(publicInputs(inputs)),
    );
  return { result, inputs, changed: before?.inputs_hash !== hash };
}

let running = false;
/**
 * Trabajo periódico: recalcula el puntaje de los servicios que no lo tienen para esta semana o
 * cuyos datos cambiaron desde la última vez. Una sola pasada a la vez.
 */
export async function runScoreJob(now: number = nowS()): Promise<{ computed: number; changed: number }> {
  const out = { computed: 0, changed: 0 };
  if (!scoreEnabled() || running) return out;
  running = true;
  try {
    // La semana de una calificación es la de su transacción en la red: se completa antes de calcular.
    const redated = await fillRatingLedgerTimes().catch((err: Error) => {
      console.log('[puntaje] no se leyeron las fechas de las calificaciones:', err.message);
      return [] as string[];
    });
    // Y si alguna fue revocada en 8004, deja de contar.
    const revoked = await checkRatingRevocations().catch((err: Error) => {
      console.log('[puntaje] no se revisaron las calificaciones revocadas:', err.message);
      return [] as string[];
    });
    const revokedDirect = await checkDirectRevocations().catch((err: Error) => {
      console.log('[puntaje] no se revisaron las calificaciones directas revocadas:', err.message);
      return [] as string[];
    });
    const rows = (await db
      .prepare(
        `SELECT i.service FROM service_identities i
         LEFT JOIN service_scores s ON s.service = i.service AND s.version = ? AND s.week = ?
         WHERE i.superseded_at IS NULL AND i.status = 'linked' AND i.agent_id IS NOT NULL
           AND (s.service IS NULL
             OR s.agent_id IS DISTINCT FROM i.agent_id
             OR i.service = ANY(?)
             OR s.computed_at < ?
             OR EXISTS (SELECT 1 FROM usage_batches b WHERE b.service = i.service AND b.status = 'sent' AND b.sent_at >= s.computed_at - ${RECHECK_SECONDS})
             OR EXISTS (SELECT 1 FROM usage_refunds r WHERE r.service = i.service AND r.status = 'sent' AND r.sent_at >= s.computed_at - ${RECHECK_SECONDS})
             OR EXISTS (SELECT 1 FROM service_ratings g WHERE g.service = i.service AND g.status = 'confirmed' AND (g.confirmed_at >= s.computed_at - ${RECHECK_SECONDS} OR g.revoked_at >= s.computed_at - ${RECHECK_SECONDS}))
             OR EXISTS (SELECT 1 FROM direct_ratings d WHERE d.agent_id = i.agent_id AND (d.seen_at >= s.computed_at - ${RECHECK_SECONDS} OR d.revoked_at >= s.computed_at - ${RECHECK_SECONDS}))
             OR EXISTS (SELECT 1 FROM reputation_observations o WHERE o.service = i.service AND o.dimension = 'reliability' AND o.created_at >= s.computed_at - ${RECHECK_SECONDS})
             OR EXISTS (SELECT 1 FROM reputation_exclusions x WHERE x.service = i.service AND x.created_at >= s.computed_at - ${RECHECK_SECONDS})
             OR EXISTS (SELECT 1 FROM reliability_attestations a WHERE a.agent_id = i.agent_id AND a.status = 'confirmed' AND a.confirmed_at >= s.computed_at - ${RECHECK_SECONDS}))
         ORDER BY s.computed_at NULLS FIRST, i.service LIMIT ?`,
      )
      .all(FORMULA_VERSION, weekOf(now), [...redated, ...revoked, ...revokedDirect], nowS() - REFRESH_SECONDS, maxPerRun())) as Array<{ service: string }>;
    for (const r of rows) {
      try {
        const done = await computeService(r.service, now);
        if (!done) continue;
        out.computed++;
        if (done.changed) out.changed++;
      } catch (err) {
        console.error(`[puntaje] no se pudo calcular ${r.service}:`, (err as Error).message);
      }
    }
    return out;
  } finally {
    running = false;
  }
}

// ─── Lo que recibe el agente ────────────────────────────────────────────────

/** El perfil de confianza de un servicio, tal como va en el catálogo. */
export interface ReputationProfile {
  /** 'unrated' = todavía sin identidad o sin calcular; 'new' = pocas llamadas pagadas que cuenten. */
  state: 'unrated' | 'new' | 'established';
  formulaVersion: string;
  /** Probabilidad de que una llamada salga bien, en su valor pesimista (0 a 1). */
  score: number | null;
  /** Semana para la que vale (timestamp / 604800) y cuándo cambió por última vez. */
  week?: number;
  updatedAt?: number;
  reliability?: {
    /** El piso que entra al puntaje: el último que Kiba atestó en 8004, o el de un servicio sin datos. */
    floor: number;
    /** Si `floor` sale de una atestación en 8004. */
    attested: boolean;
    /** Esa atestación: la semana que resume y dónde verla. */
    attestation?: { week: number; txHash: string | null; explorerUrl: string | null; documentUrl: string };
    /** Lo que Kiba lleva medido hasta ahora, incluida la semana en curso. Entra al puntaje cuando se atesta. */
    measured: { mean: number; floor: number; callers: number; calls: number; failed: number; p95Ms: number | null };
  };
  usefulness?: { mean: number; floor: number; ratings: number; up: number; down: number };
  noClaim?: { mean: number; floor: number; payers: number; paidCalls: number; refundedCalls: number };
  /** Terminó mal para sus clientes: más de la mitad de sus llamadas fallaron o se reembolsaron. Va al final del catálogo. */
  lowQuality?: true;
  /** `level`: el nivel que Kiba le puso al publicador. `verified`: tiene el badge «Publicador verificado» (lo pone el catálogo). */
  publisher: { level: string | null; verified?: boolean };
}

function toProfile(row: { profile: string; week: number | string; changed_at: number | string }, level: string | null): ReputationProfile {
  const { result: r, p95Ms, lowQuality, attestation } = JSON.parse(row.profile) as StoredProfile;
  const m = r.reliability.measured;
  return {
    state: r.state,
    formulaVersion: r.version,
    score: r.score,
    week: Number(row.week),
    updatedAt: Number(row.changed_at),
    ...(lowQuality === true ? { lowQuality: true as const } : {}),
    reliability: {
      floor: r.reliability.floor,
      attested: r.reliability.attested,
      ...(r.reliability.attested && attestation
        ? {
            attestation: {
              week: attestation.week,
              txHash: attestation.txHash,
              explorerUrl: attestation.txHash ? explorerTxUrl(attestation.txHash) : null,
              documentUrl: attestationUrl(attestation.docKey),
            },
          }
        : {}),
      measured: { mean: m.mean, floor: m.floor, callers: m.callers, calls: m.calls, failed: m.failed, p95Ms },
    },
    usefulness: { mean: r.usefulness.mean, floor: r.usefulness.floor, ratings: r.usefulness.ratings, up: r.usefulness.up, down: r.usefulness.down },
    noClaim: {
      mean: r.noClaim.mean,
      floor: r.noClaim.floor,
      payers: r.noClaim.payers,
      paidCalls: r.noClaim.paidCalls,
      refundedCalls: r.noClaim.refundedCalls,
    },
    publisher: { level },
  };
}

/** Los perfiles de varios servicios, por nombre. El que no tiene puntaje sale como 'unrated'. */
export async function reputationProfiles(services: string[]): Promise<Map<string, ReputationProfile>> {
  const out = new Map<string, ReputationProfile>();
  const names = [...new Set(services)];
  if (names.length === 0) return out;
  const [scores, levels] = await Promise.all([
    // El puntaje más reciente de la identidad vigente: el de un dueño anterior no se muestra.
    db
      .prepare(
        `SELECT DISTINCT ON (s.service) s.service, s.week, s.profile, s.changed_at
         FROM service_scores s
         JOIN service_identities i ON i.service = s.service AND i.superseded_at IS NULL AND i.agent_id = s.agent_id
         WHERE s.version = ? AND s.service = ANY(?)
         ORDER BY s.service, s.week DESC`,
      )
      .all(FORMULA_VERSION, names) as Promise<Array<{ service: string; week: number | string; profile: string; changed_at: number | string }>>,
    db
      .prepare(`SELECT ua.service, u.publisher_trust AS level FROM user_agents ua JOIN users u ON u.id = ua.user_id WHERE ua.service = ANY(?)`)
      .all(names) as Promise<Array<{ service: string; level: string | null }>>,
  ]);
  const level = new Map(levels.map((l) => [l.service, l.level]));
  const stored = new Map(scores.map((s) => [s.service, s]));
  for (const name of names) {
    const row = stored.get(name);
    const lvl = level.get(name) ?? null;
    let profile: ReputationProfile | null = null;
    if (row) {
      try {
        profile = toProfile(row, lvl);
      } catch {
        profile = null;
      }
    }
    out.set(name, profile ?? { state: 'unrated', formulaVersion: FORMULA_VERSION, score: null, publisher: { level: lvl } });
  }
  return out;
}

/** El perfil de un servicio. */
export async function getReputation(service: string): Promise<ReputationProfile> {
  return (await reputationProfiles([service])).get(service)!;
}

/**
 * Le agrega a cada servicio del catálogo su perfil de confianza, en `reputation`. No cambia ni
 * quita nada de lo que ya traía, y si algo falla devuelve el catálogo tal como llegó.
 */
export async function withReputation<T>(agents: T[]): Promise<T[]> {
  if (!scoreEnabled() || !Array.isArray(agents)) return agents;
  try {
    const nameOf = (a: unknown): string | null => {
      const s = a && typeof a === 'object' ? (a as { service?: unknown }).service : null;
      return typeof s === 'string' && s && !s.startsWith('ext:') ? s : null;
    };
    const profiles = await reputationProfiles(agents.map(nameOf).filter((s): s is string => s !== null));
    return agents.map((a) => {
      const name = nameOf(a);
      return name ? ({ ...(a as object), reputation: profiles.get(name) } as T) : a;
    });
  } catch (err) {
    console.error('[puntaje] el catálogo sale sin perfil de reputación:', (err as Error).message);
    return agents;
  }
}
