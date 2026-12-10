/**
 * El informe público del puntaje de un servicio (D2 del Instaward 1, DR-19).
 *
 * Publica, sin iniciar sesión, el puntaje que muestra el catálogo y los datos exactos con los
 * que se calculó, para que cualquiera pueda hacer dos comprobaciones (scripts/verificar-puntaje.mts):
 *
 *   - que la fórmula pública, con estos datos, da el mismo número; y
 *   - que cada dato es el que está en la cadena: las llamadas y los reembolsos en el contrato de
 *     uso, las calificaciones y la atestación de fiabilidad en Stellar 8004.
 *
 * Dos cosas de aquí no salen de la cadena y se publican como afirmaciones de Kiba: la lista de
 * wallets que no cuentan (DR-10; se publica cuáles son, no cómo se detectó cada una) y el piso de
 * fiabilidad, que Kiba mide y atesta en 8004 una vez por semana (DR-07).
 *
 * No lleva nada privado: las wallets ya están en el contrato de uso, y no salen correos, cuentas
 * de Kiba ni lo que el gateway midió llamada por llamada.
 */
import { db } from './db';
import { ATTEST_SCALE, attestationUrl, computeService, scoreEnabled, type CurrentRating, type PublicInputs } from './profile';
import { FORMULA_VERSION, PARAMS, WEEK_SECONDS, type ScoreParams, type ScoreResult } from './score';
import { usageReporterAddress } from './usage';

const NETWORK = (process.env.STELLAR_NETWORK || 'testnet').toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
const DOCS_URL = (process.env.PUBLIC_DOCS_URL || 'https://docs.kiba.tools').replace(/\/+$/, '');

/** Dónde se explica el puntaje en lenguaje sencillo. */
export const SCORE_DOCS_URL = `${DOCS_URL}/conceptos/reputacion`;

export interface ReportRating {
  wallet: string;
  up: boolean;
  /** Semana que se le cuenta (timestamp / 604800) y el instante del que sale, en segundos. */
  week: number;
  at: number;
  /** Su número en 8004 entre las de esa wallet sobre esta identidad; null si Kiba no lo pudo leer. */
  index: number | null;
  /** La transacción que la dejó en 8004; null si Kiba la encontró sin poder saber cuál fue. */
  txHash: string | null;
  /** `kiba`: se hizo por Kiba. `direct`: directo en el contrato de 8004. */
  via: 'kiba' | 'direct';
}

export interface ReportAttestation {
  /** Semana que resume. */
  week: number;
  /** El piso publicado, de 0 a 1, y el mismo número como entero con 4 decimales, que es como va en 8004. */
  floor: number;
  value: number;
  txHash: string | null;
  /** Su número en 8004 entre las de Kiba sobre esta identidad. */
  index: number | null;
  documentUrl: string;
}

export interface ReputationReport {
  service: string;
  network: 'testnet' | 'mainnet';
  /** Los contratos de los que salen los datos. Quien verifica debe usar los que conoce por la documentación, no estos. */
  contracts: { usage: string | null; identity: string | null; reputation: string | null };
  /** La dirección con la que Kiba firma sus atestaciones de fiabilidad. */
  attester: string | null;
  formula: { version: string; params: ScoreParams };
  /** La identidad del servicio en 8004, su dueño y la semana desde la que vale. */
  identity: { agentId: number; owner: string; since: number };
  /** Semana para la que vale el puntaje y cuándo se calculó. */
  week: number;
  computedAt: number;
  state: 'new' | 'established';
  score: number;
  /** Los tres pisos de los que sale el puntaje. */
  floors: { reliability: number; usefulness: number; noClaim: number };
  inputs: {
    /** Llamadas pagadas y reembolsos por wallet y por semana. La wallet vacía son los usuarios sin wallet vinculada, sumados. */
    payers: Array<{ wallet: string; excluded?: true; weeks: Array<{ week: number; calls: number; refunded: number }> }>;
    /** La calificación vigente de cada wallet. */
    ratings: ReportRating[];
    /** Wallets que no cuentan para este servicio. Es una afirmación de Kiba. */
    excluded: string[];
    /** La atestación de fiabilidad que entra al puntaje, si hay una que valga. */
    attestation: ReportAttestation | null;
    /** Todas las atestaciones confirmadas de Kiba sobre esta identidad, de la más reciente a la más vieja. */
    attestations: ReportAttestation[];
  };
  /** La nota pública de la fórmula y el programa que hace esta verificación. */
  docs: string;
  verifier: string;
}

type Row = { service: string; week: number | string; agent_id: number | string; owner: string; state: string; score: number | string; profile: string; inputs: string | null; computed_at: number | string };

/** El puntaje que muestra el catálogo: el más reciente de la identidad vigente. */
async function currentRow(service: string): Promise<Row | undefined> {
  return (await db
    .prepare(
      `SELECT s.service, s.week, s.agent_id, s.owner, s.state, s.score, s.profile, s.inputs, s.computed_at
       FROM service_scores s
       JOIN service_identities i ON i.service = s.service AND i.superseded_at IS NULL AND i.agent_id = s.agent_id
       WHERE s.version = ? AND s.service = ? ORDER BY s.week DESC LIMIT 1`,
    )
    .get(FORMULA_VERSION, service)) as Row | undefined;
}

/**
 * El informe de un servicio; null si no tiene puntaje (no existe, es externo o todavía no tiene
 * su identidad en 8004).
 */
export async function reputationReport(service: string): Promise<ReputationReport | null> {
  if (!scoreEnabled() || typeof service !== 'string' || !service || service.length > 128 || service.startsWith('ext:')) return null;
  let row = await currentRow(service);
  if (!row || !row.inputs) {
    // Todavía sin calcular, o calculado antes de que se guardaran los datos: se calcula ahora.
    if (!(await computeService(service))) return null;
    row = await currentRow(service);
  }
  if (!row?.inputs) return null;
  const inputs = JSON.parse(row.inputs) as PublicInputs;
  const result = (JSON.parse(row.profile) as { result: ScoreResult }).result;
  const agentId = Number(row.agent_id);

  const confirmed = (await db
    .prepare(
      `SELECT week, value, tx_hash, feedback_index, doc_key FROM reliability_attestations
       WHERE agent_id = ? AND version = ? AND status = 'confirmed' ORDER BY week DESC LIMIT 60`,
    )
    .all(agentId, FORMULA_VERSION)) as Array<{ week: number | string; value: number | string; tx_hash: string | null; feedback_index: number | string | null; doc_key: string }>;
  const attestations: ReportAttestation[] = confirmed.map((a) => ({
    week: Number(a.week),
    floor: Number(a.value) / ATTEST_SCALE,
    value: Number(a.value),
    txHash: a.tx_hash,
    index: a.feedback_index == null ? null : Number(a.feedback_index),
    documentUrl: attestationUrl(a.doc_key),
  }));
  const used = result.reliability.attested && inputs.attested ? inputs.attested : null;

  return {
    service,
    network: NETWORK,
    contracts: {
      usage: process.env.KIBA_USAGE_CONTRACT_ID || null,
      identity: process.env.KIBA_8004_IDENTITY_ID || null,
      reputation: process.env.KIBA_8004_REPUTATION_ID || null,
    },
    attester: usageReporterAddress(),
    formula: { version: FORMULA_VERSION, params: PARAMS },
    identity: { agentId, owner: row.owner, since: Number(inputs.since) },
    week: Number(row.week),
    computedAt: Number(row.computed_at),
    state: result.state,
    score: result.score,
    floors: { reliability: result.reliability.floor, usefulness: result.usefulness.floor, noClaim: result.noClaim.floor },
    inputs: {
      payers: inputs.payers.map((p) => ({ wallet: String(p.id ?? ''), ...(p.excluded ? { excluded: true as const } : {}), weeks: p.weeks.map((w) => ({ week: w.week, calls: w.calls, refunded: w.refunded })) })),
      ratings: (inputs.ratings ?? []).map((r: CurrentRating) => ({ wallet: r.wallet, up: r.thumb === 1, week: Math.floor(r.at / WEEK_SECONDS), at: r.at, index: r.index, txHash: r.txHash, via: r.via })),
      excluded: inputs.excluded ?? [],
      attestation: used ? (attestations.find((a) => a.week === used.week) ?? { week: used.week, floor: used.floor, value: Math.round(used.floor * ATTEST_SCALE), txHash: used.txHash, index: null, documentUrl: attestationUrl(used.docKey) }) : null,
      attestations,
    },
    docs: SCORE_DOCS_URL,
    verifier: 'https://github.com/CoKeFish/kiba/blob/main/packages/gateway/scripts/verificar-puntaje.mts',
  };
}

export interface ReportIndexEntry {
  service: string;
  agentId: number;
  week: number;
  state: string;
  score: number;
}

/** Los servicios que tienen puntaje, para saber cuáles se pueden verificar. */
export async function reputationIndex(limit = 500): Promise<ReportIndexEntry[]> {
  if (!scoreEnabled()) return [];
  const rows = (await db
    .prepare(
      `SELECT DISTINCT ON (s.service) s.service, s.agent_id, s.week, s.state, s.score
       FROM service_scores s
       JOIN service_identities i ON i.service = s.service AND i.superseded_at IS NULL AND i.agent_id = s.agent_id
       WHERE s.version = ? ORDER BY s.service, s.week DESC LIMIT ?`,
    )
    .all(FORMULA_VERSION, Math.max(1, Math.min(2000, Math.floor(limit))))) as Array<{ service: string; agent_id: number | string; week: number | string; state: string; score: number | string }>;
  return rows.map((r) => ({ service: r.service, agentId: Number(r.agent_id), week: Number(r.week), state: r.state, score: Number(r.score) }));
}
