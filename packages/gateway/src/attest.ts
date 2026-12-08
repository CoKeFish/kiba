/**
 * Atestación semanal de fiabilidad en Stellar 8004 (D2 del Instaward 1, decisión DR-07).
 *
 * Si un servicio respondió o falló solo lo ve el gateway: una llamada que falla se le devuelve
 * al usuario y no deja nada en la cadena. Para que esa parte del puntaje también se pueda leer
 * de la cadena, al cerrar cada semana Kiba publica en el registro de reputación de 8004 el piso
 * de fiabilidad de cada servicio, firmado con la clave del reporter:
 *
 *   give_feedback(kiba, agent_id, piso × 10.000, 4, "kiba", "fiabilidad-v1", …, enlace, hash)
 *
 * El enlace lleva a un documento público con el detalle (semana, llamadas, fallas, clientes) y
 * el hash es el de ese documento. El puntaje usa el último piso publicado (score.ts, profile.ts).
 *
 * Reglas:
 *   - Se atesta la última semana cerrada (las semanas van de jueves a jueves, UTC), una vez por
 *     identidad. Si el trabajo estuvo caído, no se rellenan las semanas viejas: vale la última.
 *   - Se atesta a los servicios con identidad enlazada y alguna llamada que cuente en la ventana
 *     de la fórmula. Cuando toda su actividad sale de la ventana se publica una última vez el
 *     piso de un servicio sin datos, y no se publica más hasta que vuelva a tener llamadas.
 *   - `give_feedback` agrega una entrada nueva cada vez que entra. Por eso la transacción se
 *     firma y se guarda ANTES de enviarla, y de una enviada solo se sale por tres puertas: entró,
 *     falló, o venció sin entrar. Un error al enviar no dice nada (pudo entrar igual), así que
 *     nunca se decide por él. Mientras una identidad tenga una en camino no se le arma otra.
 *   - Si 8004 no la acepta (la identidad es de Kiba, o no existe) no se insiste esa semana.
 *   - Nada de esto frena al catálogo ni al puntaje: sin atestación, el puntaje usa el piso de un
 *     servicio sin datos.
 *
 * Se activa con lo mismo que las identidades más KIBA_8004_REPUTATION_ID. KIBA_ATTEST=off la apaga.
 */
import { createHash } from 'node:crypto';
import { TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';
import { db } from './db';
import { identityEnabled } from './identity';
import { ATTEST_DECIMALS, ATTEST_SCALE, attestationUrl, collectInputs } from './profile';
import { ContractError, firstLine, getReporter, type Reporter } from './reporter';
import { FORMULA_VERSION, PARAMS, WEEK_SECONDS, measureReliability, weekRange, type MeasuredReliability } from './score';

export const ATTEST_TAG1 = 'kiba';
/** La versión de la fórmula va en la etiqueta: si la fórmula cambia, las atestaciones no se mezclan. */
export const ATTEST_TAG2 = `fiabilidad-v${FORMULA_VERSION}`;

/** Atestaciones nuevas que se envían como mucho en una pasada (cada una tarda unos segundos). */
const maxPerRun = () => Math.max(1, Math.floor(Number(process.env.KIBA_ATTEST_MAX_PER_RUN) || 10));
/** Lo máximo que se paga por la comisión de una atestación, en XLM. */
const maxFeeXlm = () => Number(process.env.KIBA_ATTEST_MAX_FEE_XLM) || 1;
/** Margen después del cierre de la semana antes de atestarla. */
const GRACE_S = 120;
/** Entre un intento y el siguiente: 10 minutos por intento, hasta 6 horas. */
const RETRY_STEP_S = 600;
const RETRY_MAX_S = 6 * 3600;
/** Transacciones que entran a la red y fallan allí (cada una paga comisión) antes de dejarla por esa semana. */
const MAX_CHAIN_FAILURES = 3;
/** Cuántas entradas hacia atrás se miran al buscar una atestación en 8004. */
const SCAN_BACK = 20;
/** Enviadas que se revisan como mucho en una pasada. */
const MAX_SETTLE_PER_RUN = 50;

const PUBLIC_URL = (process.env.PUBLIC_URL || 'http://localhost:8000').replace(/\/+$/, '');

const nowS = () => Math.floor(Date.now() / 1000);
const weekOf = (unixSeconds: number): number => Math.floor(unixSeconds / WEEK_SECONDS);

// ─── La red (inyectable en tests) ───────────────────────────────────────────

export interface AttestCall {
  agentId: number;
  /** El piso como entero con `ATTEST_DECIMALS` decimales. */
  value: number;
  uri: string;
  /** sha256 del documento, en hexadecimal. */
  hash: string;
}

/** Una atestación firmada y todavía sin enviar. */
export interface SignedAttestation {
  hash: string;
  xdr: string;
  /** Hasta cuándo puede entrar en la red (segundos). Después ya no entra nunca. */
  expiresAt: number;
  /** Lo máximo que puede costar, en XLM. */
  feeXlm: number;
}

export type AttestOutcome =
  | { status: 'success' }
  | { status: 'failed' }
  /** La red no la tiene. `latestLedgerTime` y `oldestLedgerTime`: lo último y lo más viejo que recuerda el RPC. */
  | { status: 'not_found'; latestLedgerTime: number; oldestLedgerTime: number };

/** Una entrada del registro de reputación de 8004. */
export interface ChainFeedback {
  value: number;
  decimals: number;
  tag1: string;
  tag2: string;
  revoked: boolean;
}

export interface AttestChain {
  /** La dirección con la que Kiba atesta: la del reporter. */
  kiba(): string;
  /** Arma y firma la atestación, sin enviarla. Lanza `ContractError` si 8004 la rechazaría. */
  build(call: AttestCall): Promise<SignedAttestation>;
  /** Envía una transacción ya firmada. Enviar dos veces la misma no la aplica dos veces. */
  submit(signedXdr: string): Promise<void>;
  /** Qué pasó con una atestación enviada. */
  outcome(hash: string): Promise<AttestOutcome>;
  /** Cuántas entradas lleva `client` sobre esa identidad. */
  lastIndex(agentId: number, client: string): Promise<number>;
  /** Una entrada de `client` sobre esa identidad; null si 8004 no la tiene. */
  feedback(agentId: number, client: string, index: number): Promise<ChainFeedback | null>;
}

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });

class StellarAttestChain implements AttestChain {
  private readonly reporter: Reporter = getReporter();
  private readonly reputationId = process.env.KIBA_8004_REPUTATION_ID!;
  private readonly passphrase = resolveChainConfig().networkPassphrase;

  kiba(): string {
    return this.reporter.address;
  }

  async build(call: AttestCall): Promise<SignedAttestation> {
    const tx: Transaction = await this.reporter.sign(this.reputationId, 'give_feedback', [
      addr(this.kiba()),
      u32(call.agentId),
      nativeToScVal(BigInt(call.value), { type: 'i128' }),
      u32(ATTEST_DECIMALS),
      str(ATTEST_TAG1),
      str(ATTEST_TAG2),
      str(`${PUBLIC_URL}/mcp`),
      str(call.uri),
      xdr.ScVal.scvBytes(Buffer.from(call.hash, 'hex')),
    ]);
    return { hash: tx.hash().toString('hex'), xdr: tx.toXDR(), expiresAt: Number(tx.timeBounds?.maxTime ?? 0), feeXlm: Number(tx.fee) / 1e7 };
  }

  async submit(signedXdr: string): Promise<void> {
    await this.reporter.send(TransactionBuilder.fromXDR(signedXdr, this.passphrase) as Transaction, 'give_feedback');
  }

  async outcome(hash: string): Promise<AttestOutcome> {
    const res = await this.reporter.server.getTransaction(hash);
    if (res.status === 'SUCCESS') return { status: 'success' };
    if (res.status === 'FAILED') return { status: 'failed' };
    return { status: 'not_found', latestLedgerTime: Number(res.latestLedgerCloseTime), oldestLedgerTime: Number(res.oldestLedgerCloseTime) };
  }

  async lastIndex(agentId: number, client: string): Promise<number> {
    return Number(await this.reporter.read(this.reputationId, 'get_last_index', [u32(agentId), addr(client)]));
  }

  async feedback(agentId: number, client: string, index: number): Promise<ChainFeedback | null> {
    let fb: Record<string, unknown> | null;
    try {
      fb = (await this.reporter.read(this.reputationId, 'read_feedback', [u32(agentId), addr(client), nativeToScVal(BigInt(index), { type: 'u64' })])) as Record<
        string,
        unknown
      > | null;
    } catch (err) {
      // El contrato responde con un error numerado cuando no tiene esa entrada.
      if (err instanceof ContractError) return null;
      throw err;
    }
    if (!fb) return null;
    return {
      value: Number(fb.value),
      decimals: Number(fb.value_decimals),
      tag1: String(fb.tag1 ?? ''),
      tag2: String(fb.tag2 ?? ''),
      revoked: fb.is_revoked === true,
    };
  }
}

let chain: AttestChain | null = null;
let injected = false;
/** Tests: sustituye la red (null = la real). */
export function setAttestChain(c: AttestChain | null): void {
  chain = c;
  injected = c !== null;
}
function getChain(): AttestChain {
  return (chain ??= new StellarAttestChain());
}
/** La red de verdad, para la prueba contra testnet (test/e2e-attest.mts), que la envuelve para simular cortes. */
export function stellarAttestChain(): AttestChain {
  return new StellarAttestChain();
}

/** ¿Se atesta? Hacen falta las identidades (identity.ts) y el registro de reputación de 8004. */
export function attestEnabled(): boolean {
  if ((process.env.KIBA_ATTEST ?? '').trim().toLowerCase() === 'off') return false;
  return injected || (identityEnabled() && Boolean(process.env.KIBA_8004_REPUTATION_ID));
}

// ─── Filas ──────────────────────────────────────────────────────────────────

export type AttestationStatus = 'pending' | 'confirmed' | 'none' | 'rejected' | 'failed' | 'skipped';

interface Row {
  id: number;
  service: string;
  agent_id: number;
  week: number;
  value: number;
  doc_key: string;
  doc_hash: string;
  status: AttestationStatus;
  attester: string | null;
  index_before: number | null;
  pending_xdr: string | null;
  pending_hash: string | null;
  pending_expires: number | null;
  pending_sent_at: number | null;
  attempts: number;
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));
function toRow(r: Record<string, unknown>): Row {
  return {
    id: Number(r.id),
    service: String(r.service),
    agent_id: Number(r.agent_id),
    week: Number(r.week),
    value: Number(r.value),
    doc_key: String(r.doc_key),
    doc_hash: String(r.doc_hash),
    status: r.status as AttestationStatus,
    attester: (r.attester as string | null) ?? null,
    index_before: num(r.index_before),
    pending_xdr: (r.pending_xdr as string | null) ?? null,
    pending_hash: (r.pending_hash as string | null) ?? null,
    pending_expires: num(r.pending_expires),
    pending_sent_at: num(r.pending_sent_at),
    attempts: Number(r.attempts),
  };
}

const retryAt = (attempts: number) => nowS() + Math.min(RETRY_STEP_S * Math.max(1, attempts), RETRY_MAX_S);

// ─── El documento público ───────────────────────────────────────────────────

/** Clave del documento de una atestación: versión de la fórmula, identidad y semana. */
export function attestationKey(agentId: number, week: number): string {
  return `v${FORMULA_VERSION}-${agentId}-${week}`;
}

function networkName(): string {
  try {
    if (resolveChainConfig().networkPassphrase.startsWith('Public Global')) return 'pubnet';
  } catch {
    /* sin red configurada: testnet */
  }
  return 'testnet';
}

/**
 * El documento público de una atestación (formato del archivo de feedback de ERC-8004, con un
 * bloque `kiba` que trae el detalle). Solo lleva totales: no dice quién llamó.
 */
function buildDocument(a: { service: string; agentId: number; week: number; from: number; value: number; measured: MeasuredReliability; p95Ms: number | null }): string {
  return JSON.stringify({
    agentRegistry: `stellar:${networkName()}:${process.env.KIBA_8004_IDENTITY_ID ?? ''}`,
    agentId: a.agentId,
    clientAddress: getChain().kiba(),
    createdAt: new Date(nowS() * 1000).toISOString(),
    value: a.value,
    valueDecimals: ATTEST_DECIMALS,
    tag1: ATTEST_TAG1,
    tag2: ATTEST_TAG2,
    endpoint: `${PUBLIC_URL}/mcp`,
    kiba: {
      service: a.service,
      what: 'reliability',
      formulaVersion: FORMULA_VERSION,
      // Semana que resume (timestamp / 604800), la primera que se contó y cuándo cerró.
      week: a.week,
      fromWeek: a.from,
      weekEndedAt: new Date((a.week + 1) * WEEK_SECONDS * 1000).toISOString(),
      // Probabilidad de que una llamada responda sin error: valor esperado y valor pesimista
      // (percentil 10). El pesimista es el que se publica y el que entra al puntaje.
      mean: a.measured.mean,
      floor: a.measured.floor,
      // Lo que vio el gateway en la ventana, sin las llamadas de quien publicó el servicio.
      callers: a.measured.callers,
      calls: a.measured.calls,
      failed: a.measured.failed,
      p95Ms: a.p95Ms,
    },
  });
}

/**
 * El documento público de una atestación (su `feedback_uri`), tal como se firmó su hash. null si
 * no existe o si esa atestación no llegó a la red.
 */
export async function attestationDocument(docKey: string): Promise<string | null> {
  if (!/^v[0-9a-z]{1,8}-\d{1,10}-\d{1,10}$/.test(docKey)) return null;
  const r = (await db.prepare(`SELECT doc FROM reliability_attestations WHERE doc_key = ? AND status = 'confirmed'`).get(docKey)) as { doc: string } | undefined;
  return r?.doc ?? null;
}

// ─── Lo enviado: entró, falló o venció ──────────────────────────────────────

/** Busca en 8004 la entrada de una atestación entre las que `attester` agregó después de armarla. */
async function findOnChain(r: Row): Promise<number | null> {
  const c = getChain();
  const client = r.attester ?? c.kiba();
  const last = await c.lastIndex(r.agent_id, client);
  const stop = Math.max(r.index_before ?? 0, last - SCAN_BACK);
  for (let i = last; i > stop; i--) {
    const fb = await c.feedback(r.agent_id, client, i);
    if (fb && !fb.revoked && fb.tag1 === ATTEST_TAG1 && fb.tag2 === ATTEST_TAG2 && fb.decimals === ATTEST_DECIMALS && fb.value === r.value) return i;
  }
  return null;
}

async function confirm(r: Row, hash: string, index: number | null): Promise<void> {
  await db
    .prepare(
      `UPDATE reliability_attestations
       SET status = 'confirmed', tx_hash = ?, feedback_index = ?, confirmed_at = ?, error = NULL, retry_at = NULL,
           pending_xdr = NULL, pending_hash = NULL, pending_expires = NULL, pending_sent_at = NULL
       WHERE id = ? AND status = 'pending' AND pending_hash = ?`,
    )
    .run(hash, index, nowS(), r.id, hash);
}

/**
 * La transacción ya no puede entrar: la fila queda libre para armar otra, salvo que su semana ya
 * no sea la última cerrada (no se rellenan semanas viejas) o que haya fallado demasiadas veces
 * dentro de la red.
 */
async function release(r: Row, hash: string, lastClosed: number, o: { chainFailed: boolean; error: string }): Promise<void> {
  await db
    .prepare(
      `UPDATE reliability_attestations
       SET pending_xdr = NULL, pending_hash = NULL, pending_expires = NULL, pending_sent_at = NULL,
           attempts = attempts + 1, chain_failures = chain_failures + ?, error = ?, retry_at = ?,
           status = CASE WHEN week < ? THEN 'skipped' WHEN chain_failures + ? >= ? THEN 'failed' ELSE 'pending' END
       WHERE id = ? AND status = 'pending' AND pending_hash = ?`,
    )
    .run(o.chainFailed ? 1 : 0, o.error, retryAt(r.attempts + 1), lastClosed, o.chainFailed ? 1 : 0, MAX_CHAIN_FAILURES, r.id, hash);
}

type Settled = 'confirmed' | 'waiting' | 'released';

/** Averigua qué pasó con una atestación enviada y la deja confirmada, en espera o libre. */
async function settle(r: Row, lastClosed: number): Promise<Settled> {
  const c = getChain();
  const hash = r.pending_hash!;
  let o = await c.outcome(hash);
  if (o.status === 'not_found' && o.latestLedgerTime <= Number(r.pending_expires)) {
    // Todavía puede entrar. Reenviar la MISMA transacción firmada no agrega otra entrada.
    await c.submit(r.pending_xdr!).catch(() => undefined);
    o = await c.outcome(hash);
    if (o.status === 'not_found') return 'waiting';
  }
  if (o.status === 'success') {
    // El número de la entrada es un dato de más: si no se puede leer ahora, la atestación vale igual.
    await confirm(r, hash, await findOnChain(r).catch(() => null));
    return 'confirmed';
  }
  if (o.status === 'not_found' && o.oldestLedgerTime > Number(r.pending_sent_at)) {
    // Pasó tanto tiempo que el RPC ya no recuerda las transacciones de entonces: «no la tengo»
    // no prueba que no haya entrado. Se busca la entrada en 8004. Si esa lectura falla, la fila
    // sigue en espera: no se arma otra sin saber.
    const found = await findOnChain(r);
    if (found != null) {
      await confirm(r, hash, found);
      return 'confirmed';
    }
  }
  await release(r, hash, lastClosed, {
    chainFailed: o.status === 'failed',
    error: o.status === 'failed' ? `la transacción ${hash} entró a la red y falló` : `la transacción ${hash} venció sin entrar`,
  });
  return 'released';
}

// ─── Lo nuevo: qué se atesta y cómo se envía ────────────────────────────────

interface Candidate {
  service: string;
  agentId: number;
  owner: string;
  since: number;
}

type Attempt = 'attested' | 'pending' | 'none' | 'rejected' | 'failed';

/**
 * Deja al servicio con su fila de la semana: calcula el piso con lo que el gateway vio hasta el
 * cierre y decide si hay algo que publicar. Devuelve la fila si queda por enviar.
 */
async function prepare(c: Candidate, week: number): Promise<Row | null> {
  const load = async () => {
    const r = (await db
      .prepare('SELECT * FROM reliability_attestations WHERE agent_id = ? AND week = ? AND version = ?')
      .get(c.agentId, week, FORMULA_VERSION)) as Record<string, unknown> | undefined;
    return r ? toRow(r) : null;
  };
  // Un reintento usa el número y el documento que ya se guardaron: no se recalculan.
  let row = await load();
  if (!row) {
    // El último instante de la semana: `collectInputs` junta lo visto hasta ahí.
    const inputs = await collectInputs(c.service, { agentId: c.agentId, owner: c.owner, since: c.since }, (week + 1) * WEEK_SECONDS - 1);
    const measured = measureReliability({ week, since: c.since, callers: inputs.callers });
    const value = Math.round(measured.floor * ATTEST_SCALE);
    const last = (await db
      .prepare(`SELECT value FROM reliability_attestations WHERE agent_id = ? AND version = ? AND status = 'confirmed' ORDER BY week DESC LIMIT 1`)
      .get(c.agentId, FORMULA_VERSION)) as { value: number | string } | undefined;
    // Sin llamadas que cuenten no hay nada que decir, salvo que lo último publicado diga otra
    // cosa: entonces se publica una vez que el servicio volvió a estar «sin datos».
    const nothing = measured.callers === 0 && (!last || Number(last.value) === value);
    const doc = buildDocument({ service: c.service, agentId: c.agentId, week, from: weekRange(week, c.since).from, value, measured, p95Ms: inputs.p95Ms });
    await db
      .prepare(
        `INSERT INTO reliability_attestations (service, agent_id, week, version, value, doc_key, doc, doc_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        c.service,
        c.agentId,
        week,
        FORMULA_VERSION,
        value,
        attestationKey(c.agentId, week),
        doc,
        createHash('sha256').update(doc).digest('hex'),
        nothing ? 'none' : 'pending',
        nowS(),
      );
    row = await load();
  }
  return row && row.status === 'pending' && !row.pending_hash ? row : null;
}

/** Firma, guarda y envía la atestación de una fila. */
async function send(row: Row, lastClosed: number): Promise<Attempt> {
  const c = getChain();
  const indexBefore = await c.lastIndex(row.agent_id, c.kiba());
  let signed: SignedAttestation;
  try {
    signed = await c.build({ agentId: row.agent_id, value: row.value, uri: attestationUrl(row.doc_key), hash: row.doc_hash });
  } catch (err) {
    if (!(err instanceof ContractError)) throw err;
    // 8004 no la acepta (la identidad es de Kiba, o no existe): repetir daría lo mismo.
    await db
      .prepare(`UPDATE reliability_attestations SET status = 'rejected', error = ? WHERE id = ? AND status = 'pending' AND pending_hash IS NULL`)
      .run(firstLine(err), row.id);
    console.log(`[atestación] ${row.service}: 8004 no acepta la atestación (${firstLine(err)})`);
    return 'rejected';
  }
  if (signed.feeXlm > maxFeeXlm()) {
    throw new Error(`atestar costaría hasta ${signed.feeXlm} XLM (tope: ${maxFeeXlm()}); se reintenta más adelante`);
  }
  const claimed = await db
    .prepare(
      `UPDATE reliability_attestations
       SET pending_xdr = ?, pending_hash = ?, pending_expires = ?, pending_sent_at = ?, attester = ?, index_before = ?
       WHERE id = ? AND status = 'pending' AND pending_hash IS NULL`,
    )
    .run(signed.xdr, signed.hash, signed.expiresAt, nowS(), c.kiba(), indexBefore, row.id);
  // Otro proceso guardó la suya primero: la lleva él.
  if (claimed.changes === 0) return 'pending';
  const sent: Row = { ...row, pending_xdr: signed.xdr, pending_hash: signed.hash, pending_expires: signed.expiresAt, attester: c.kiba(), index_before: indexBefore };
  // Un error al enviar no decide nada: lo que vale es lo que diga la red.
  await c.submit(signed.xdr).catch((err: unknown) => console.log(`[atestación] ${row.service}: envío con error, se confirma con la red:`, firstLine(err)));
  const o = await c.outcome(signed.hash);
  if (o.status === 'success') {
    await confirm(sent, signed.hash, await findOnChain(sent).catch(() => null));
    return 'attested';
  }
  if (o.status === 'failed') {
    await release(sent, signed.hash, lastClosed, { chainFailed: true, error: `la transacción ${signed.hash} entró a la red y falló` });
    return 'failed';
  }
  return 'pending';
}

export interface AttestRun {
  /** Atestaciones que quedaron en 8004 en esta pasada. */
  attested: number;
  /** En camino: se sabrá en la siguiente pasada. */
  pending: number;
  /** Servicios sin nada que atestar esta semana. */
  none: number;
  rejected: number;
  failed: number;
}

let running = false;
/**
 * Trabajo periódico: revisa las atestaciones enviadas y publica las de la última semana cerrada
 * que falten. Una pasada a la vez. Corre dentro del trabajo de reputación, que firma todo con la
 * clave del reporter: nunca a la vez que otro envío de esa clave.
 */
export async function runAttestJob(now: number = nowS()): Promise<AttestRun> {
  const out: AttestRun = { attested: 0, pending: 0, none: 0, rejected: 0, failed: 0 };
  if (!attestEnabled() || running) return out;
  running = true;
  try {
    const week = weekOf(now) - 1;

    // Las que no alcanzaron a enviarse y son de una semana que ya no es la última: no se rellenan.
    await db.prepare(`UPDATE reliability_attestations SET status = 'skipped' WHERE status = 'pending' AND pending_hash IS NULL AND week < ?`).run(week);

    // Las enviadas: entró, falló o venció.
    const sent = (
      (await db
        .prepare(`SELECT * FROM reliability_attestations WHERE status = 'pending' AND pending_hash IS NOT NULL ORDER BY id LIMIT ?`)
        .all(MAX_SETTLE_PER_RUN)) as Array<Record<string, unknown>>
    ).map(toRow);
    for (const r of sent) {
      try {
        const s = await settle(r, week);
        if (s === 'confirmed') out.attested++;
        else if (s === 'waiting') out.pending++;
        else out.failed++;
      } catch (err) {
        out.pending++;
        console.error(`[atestación] no se pudo revisar la de ${r.service} (semana ${r.week}):`, firstLine(err));
      }
    }

    // Las nuevas, cuando la semana ya cerró del todo.
    if (now < (week + 1) * WEEK_SECONDS + GRACE_S) return out;
    const from = week - PARAMS.windowWeeks + 1;
    const candidates = (await db
      .prepare(
        `SELECT i.service, i.agent_id, i.owner, i.since FROM service_identities i
         WHERE i.superseded_at IS NULL AND i.status = 'linked' AND i.agent_id IS NOT NULL AND i.since <= ?
           AND NOT EXISTS (SELECT 1 FROM reliability_attestations a WHERE a.agent_id = i.agent_id AND a.pending_hash IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM reliability_attestations a
                           WHERE a.agent_id = i.agent_id AND a.version = ? AND a.week = ? AND (a.status <> 'pending' OR COALESCE(a.retry_at, 0) > ?))
           AND (EXISTS (SELECT 1 FROM reputation_observations o
                        WHERE o.service = i.service AND o.dimension = 'reliability'
                          AND o.created_at >= GREATEST(i.since, ?)::bigint * ${WEEK_SECONDS} AND o.created_at < ?::bigint * ${WEEK_SECONDS})
                OR EXISTS (SELECT 1 FROM reliability_attestations a WHERE a.agent_id = i.agent_id AND a.version = ? AND a.status = 'confirmed'))
         ORDER BY i.service LIMIT ?`,
      )
      .all(week, FORMULA_VERSION, week, nowS(), from, week + 1, FORMULA_VERSION, maxPerRun())) as Array<{
      service: string;
      agent_id: number | string;
      owner: string;
      since: number | string;
    }>;
    for (const cand of candidates) {
      const c: Candidate = { service: cand.service, agentId: Number(cand.agent_id), owner: cand.owner, since: Number(cand.since) };
      let row: Row | null = null;
      try {
        row = await prepare(c, week);
        if (!row) {
          out.none++;
          continue;
        }
        const r = await send(row, week);
        if (r === 'attested') out.attested++;
        else if (r === 'pending') out.pending++;
        else if (r === 'rejected') out.rejected++;
        else out.failed++;
      } catch (err) {
        out.failed++;
        console.error(`[atestación] ${c.service} (semana ${week}):`, firstLine(err));
        // No se envió nada: se reintenta más adelante, cada vez más espaciado.
        if (row) {
          await db
            .prepare(`UPDATE reliability_attestations SET error = ?, attempts = attempts + 1, retry_at = ? WHERE id = ? AND status = 'pending' AND pending_hash IS NULL`)
            .run(firstLine(err), retryAt(row.attempts + 1), row.id)
            .catch(() => undefined);
        }
      }
    }
    return out;
  } finally {
    running = false;
  }
}

// ─── Lecturas ───────────────────────────────────────────────────────────────

export interface AttestationInfo {
  service: string;
  agentId: number;
  week: number;
  /** El piso publicado (0 a 1). */
  floor: number;
  status: AttestationStatus;
  txHash: string | null;
  feedbackIndex: number | null;
  documentUrl: string;
  error: string | null;
}

/** Las atestaciones de un servicio, de la más reciente a la más vieja. */
export async function listAttestations(service: string, limit = 20): Promise<AttestationInfo[]> {
  const rows = (await db
    .prepare('SELECT * FROM reliability_attestations WHERE service = ? ORDER BY week DESC, id DESC LIMIT ?')
    .all(service, Math.max(1, Math.min(100, Math.floor(limit))))) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    service: String(r.service),
    agentId: Number(r.agent_id),
    week: Number(r.week),
    floor: Number(r.value) / ATTEST_SCALE,
    status: r.status as AttestationStatus,
    txHash: (r.tx_hash as string | null) ?? null,
    feedbackIndex: num(r.feedback_index),
    documentUrl: attestationUrl(String(r.doc_key)),
    error: (r.error as string | null) ?? null,
  }));
}
