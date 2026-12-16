/**
 * Calificaciones: el usuario dice si un servicio le sirvió, con pulgar arriba o abajo y un motivo,
 * y eso queda en el registro de reputación de Stellar 8004 firmado con SU wallet (D2 del
 * Instaward 1, decisiones DR-03, DR-04, DR-08 y DR-15).
 *
 * Kiba no firma por nadie. El recorrido es el mismo de las demás transacciones del usuario
 * (spend.ts): el gateway arma `give_feedback`, el usuario la firma en el dashboard y Kiba paga la
 * comisión con fee-bump. Desde el conector (Claude, Cursor) la calificación queda pendiente y el
 * asistente devuelve un enlace al dashboard para firmarla.
 *
 * Reglas:
 *   - Califica quien tiene wallet vinculada y al menos una llamada pagada a ese servicio.
 *   - La cuenta que publicó el servicio no lo califica; a la wallet dueña la rechaza 8004.
 *   - Una calificación por servicio cada 24 horas y un máximo por cuenta al día: cada una le
 *     cuesta a Kiba la comisión. En la fórmula cuenta la última de cada pagador.
 *   - El motivo sale de una lista fija y va en un documento público; en 8004 quedan su enlace y
 *     su hash.
 *
 * Cada transacción que se arma queda anotada (`service_rating_txs`) hasta saber si entró en la
 * red. Así, lo que puede salir mal después de firmar (la respuesta de la red se pierde, el
 * gateway se cae) lo resuelve `settle`: busca la transacción por su hash y deja la calificación
 * confirmada o libre para volver a firmar. Ninguna calificación que esté en 8004 se queda sin
 * anotar, y ninguna se anota dos veces.
 *
 * Se activa con KIBA_8004_REPUTATION_ID y KIBA_8004_IDENTITY_ID (los contratos de 8004).
 */
import { createHash, randomBytes } from 'node:crypto';
import { Account, Contract, Horizon, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';
import { fetchRegisteredAgent } from './agents';
import { explorerTxUrl } from './chain';
import { db } from './db';
import { getServiceIdentity } from './identity';
import { ContractError, firstLine, withResourceMargin } from './reporter';
import { recordObservation } from './reputation';
import { PREPARED_TTL_S, getSpendChain, onPreparedSent, storePrepared, type PreparedTx, type WalletKind } from './spend';

const PUBLIC_URL = (process.env.PUBLIC_URL || 'http://localhost:8000').replace(/\/+$/, '');
const DASHBOARD_URL = (process.env.PUBLIC_DASHBOARD_URL || 'http://localhost:3020').replace(/\/+$/, '');

/** Tiempo mínimo entre dos calificaciones de la misma cuenta al mismo servicio. */
const MIN_GAP_S = 24 * 3600;
/** Calificaciones por cuenta en 24 horas. */
const DAILY_MAX = Number(process.env.KIBA_RATING_DAILY_MAX) || 10;
/** Cuánto vale una calificación pendiente de firma (el enlace que devuelve el conector). */
const PENDING_TTL_S = 7 * 86_400;
/** Lo máximo que Kiba paga por la comisión de una calificación, en XLM. */
const MAX_FEE_XLM = Number(process.env.KIBA_RATING_MAX_FEE_XLM) || 1;
/** Una transacción armada se reutiliza mientras le quede al menos este tiempo de validez. */
const REUSE_MIN_LEFT_S = 120;
/** Tiempo mínimo entre dos preguntas a la misma cuenta: un pedido que usa varios servicios trae una sola. */
const PROMPT_GAP_S = 600;
/** Lo que la respuesta de una llamada espera por la pregunta, como mucho. */
const PROMPT_WAIT_MS = 2_000;
/** Un resultado que se consulta más tarde que esto ya no trae la pregunta. */
const PROMPT_MAX_AGE_S = 3600;

/** Formato de la calificación en 8004: 100 = sirvió, 0 = no sirvió. */
const VALUE_UP = 100n;
const VALUE_DOWN = 0n;
export const RATING_TAG1 = 'kiba';
export const RATING_TAG2 = 'utilidad';

/** Motivos que se pueden elegir con cada pulgar. */
export const RATING_REASONS = {
  up: ['accurate', 'fast', 'good_value'],
  down: ['wrong', 'incomplete', 'slow', 'not_as_described', 'overpriced'],
} as const;
export type Thumb = keyof typeof RATING_REASONS;

const REASON_LABELS: Record<string, string> = {
  accurate: 'Respondió bien lo que pedí',
  fast: 'Fue rápido',
  good_value: 'Vale lo que cuesta',
  wrong: 'La respuesta estaba mal',
  incomplete: 'La respuesta quedó incompleta',
  slow: 'Tardó demasiado',
  not_as_described: 'No hace lo que dice su descripción',
  overpriced: 'Cuesta más de lo que vale',
};

export type RatingErrorCode =
  | 'disabled'
  | 'invalid'
  | 'external'
  | 'not_published'
  | 'no_identity'
  | 'own_service'
  | 'not_paid'
  | 'no_wallet'
  | 'too_soon'
  | 'daily_limit'
  | 'not_found'
  | 'expired'
  | 'in_flight'
  | 'fee_too_high';

/** Una calificación que no se puede hacer, con el motivo en un código que el panel entiende. */
export class RatingError extends Error {
  constructor(
    readonly code: RatingErrorCode,
    message: string,
    /** Solo con `too_soon` y `daily_limit`: desde cuándo se puede (segundos Unix). */
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

const nowS = () => Math.floor(Date.now() / 1000);

// ─── Acceso a 8004 (inyectable en tests) ────────────────────────────────────

export interface FeedbackCall {
  /** Wallet del usuario: firma y es la fuente de la transacción. */
  wallet: string;
  agentId: number;
  value: bigint;
  uri: string;
  /** sha256 del documento del motivo, en hexadecimal. */
  hash: string;
}

export interface RatingChain {
  /**
   * Arma `give_feedback` lista para que la firme el usuario, en XDR. Lanza `ContractError` si
   * 8004 la rechazaría y `RatingError('fee_too_high')` si la comisión pasa del tope.
   */
  build(call: FeedbackCall): Promise<string>;
  /** Cuántas calificaciones lleva esa wallet sobre esa identidad. */
  lastIndex(agentId: number, wallet: string): Promise<number>;
  /**
   * Cuándo cerró el ledger de una transacción que entró en la red, en segundos; null si la red
   * no la conoce. De ahí sale la semana de la calificación para el puntaje (DR-11).
   */
  landedAt?(txHash: string): Promise<number | null>;
  /**
   * Si esa calificación está revocada en 8004 (quien la dio puede revocarla directo en el
   * contrato, sin pasar por Kiba). null si 8004 no la tiene.
   */
  isRevoked?(agentId: number, wallet: string, index: number): Promise<boolean | null>;
}

class StellarRatingChain implements RatingChain {
  private readonly cfg = resolveChainConfig();
  private readonly server = new rpc.Server(this.cfg.rpcUrl);
  private readonly reputation = new Contract(process.env.KIBA_8004_REPUTATION_ID!);

  async build(call: FeedbackCall): Promise<string> {
    const str = (s: string) => nativeToScVal(s, { type: 'string' });
    const tx = new TransactionBuilder(await this.server.getAccount(call.wallet), { fee: '100', networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(
        this.reputation.call(
          'give_feedback',
          nativeToScVal(call.wallet, { type: 'address' }),
          xdr.ScVal.scvU32(call.agentId),
          nativeToScVal(call.value, { type: 'i128' }),
          xdr.ScVal.scvU32(0),
          str(RATING_TAG1),
          str(RATING_TAG2),
          str(`${PUBLIC_URL}/mcp`),
          str(call.uri),
          xdr.ScVal.scvBytes(Buffer.from(call.hash, 'hex')),
        ),
      )
      .setTimeout(PREPARED_TTL_S)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const m = /Error\(Contract, #(\d+)\)/.exec(sim.error);
      if (m) throw new ContractError(Number(m[1]), `8004 rechazó la calificación: error #${m[1]}`);
      throw new Error(`no se pudo simular la calificación: ${firstLine(sim.error)}`);
    }
    if (BigInt(sim.minResourceFee) > BigInt(Math.round(MAX_FEE_XLM * 1e7))) {
      console.error(`[calificaciones] la comisión simulada (${Number(sim.minResourceFee) / 1e7} XLM) pasa del tope de ${MAX_FEE_XLM} XLM`);
      throw new RatingError('fee_too_high', 'la red está pidiendo una comisión más alta de lo normal; intenta de nuevo más tarde');
    }
    // Con margen sobre la comisión de recursos (reporter.ts): el usuario puede tardar hasta 10
    // minutos en firmar y el alquiler de las entradas que toca la llamada sube con cada bloque.
    // Lo que no se usa, la red lo devuelve.
    return withResourceMargin(tx, sim, this.cfg.networkPassphrase).toXDR();
  }

  async lastIndex(agentId: number, wallet: string): Promise<number> {
    const tx = new TransactionBuilder(new Account(wallet, '0'), { fee: '100', networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(this.reputation.call('get_last_index', xdr.ScVal.scvU32(agentId), nativeToScVal(wallet, { type: 'address' })))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`no se pudo leer get_last_index: ${firstLine((sim as { error?: string }).error)}`);
    return Number(scValToNative(sim.result.retval));
  }

  async isRevoked(agentId: number, wallet: string, index: number): Promise<boolean | null> {
    const tx = new TransactionBuilder(new Account(wallet, '0'), { fee: '100', networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(
        this.reputation.call('read_feedback', xdr.ScVal.scvU32(agentId), nativeToScVal(wallet, { type: 'address' }), nativeToScVal(BigInt(index), { type: 'u64' })),
      )
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    // El contrato responde con error cuando no tiene esa calificación.
    if (rpc.Api.isSimulationError(sim) || !sim.result) return null;
    const fb = scValToNative(sim.result.retval) as { is_revoked?: unknown };
    return typeof fb?.is_revoked === 'boolean' ? fb.is_revoked : null;
  }

  async landedAt(txHash: string): Promise<number | null> {
    try {
      const r = await new Horizon.Server(this.cfg.horizonUrl).transactions().transaction(txHash).call();
      const at = Math.floor(Date.parse(r.created_at) / 1000);
      return r.successful && Number.isFinite(at) ? at : null;
    } catch (err) {
      if ((err as { response?: { status?: number } }).response?.status === 404) return null;
      throw err;
    }
  }
}

let chain: RatingChain | null = null;
let injected = false;
function getChain(): RatingChain {
  return (chain ??= new StellarRatingChain());
}
/** Tests: sustituye el acceso a 8004 (null = la red). */
export function setRatingChain(c: RatingChain | null): void {
  chain = c;
  injected = c != null;
}

/** ¿Se puede calificar? Hacen falta los dos contratos de 8004. */
export function ratingsEnabled(): boolean {
  return injected || Boolean(process.env.KIBA_8004_REPUTATION_ID && process.env.KIBA_8004_IDENTITY_ID);
}

// ─── Filas ──────────────────────────────────────────────────────────────────

type Status = 'pending' | 'confirmed' | 'expired';

interface Row {
  id: string;
  user_id: number;
  service: string;
  thumb: number;
  reason: string;
  source: string;
  status: Status;
  wallet: string | null;
  agent_id: number | null;
  doc_key: string | null;
  prepared_hash: string | null;
  prepared_at: number | null;
  tx_hash: string | null;
  feedback_index: number | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  confirmed_at: number | null;
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));
function toRow(r: Record<string, unknown>): Row {
  return {
    id: String(r.id),
    user_id: Number(r.user_id),
    service: String(r.service),
    thumb: Number(r.thumb),
    reason: String(r.reason),
    source: String(r.source),
    status: r.status as Status,
    wallet: (r.wallet as string | null) ?? null,
    agent_id: num(r.agent_id),
    doc_key: (r.doc_key as string | null) ?? null,
    prepared_hash: (r.prepared_hash as string | null) ?? null,
    prepared_at: num(r.prepared_at),
    tx_hash: (r.tx_hash as string | null) ?? null,
    feedback_index: num(r.feedback_index),
    error: (r.error as string | null) ?? null,
    created_at: Number(r.created_at),
    expires_at: Number(r.expires_at),
    confirmed_at: num(r.confirmed_at),
  };
}

async function loadRow(id: string): Promise<Row | null> {
  const r = (await db.prepare('SELECT * FROM service_ratings WHERE id = ?').get(id)) as Record<string, unknown> | undefined;
  return r ? toRow(r) : null;
}

/** La calificación, si es de esa cuenta. Para los demás no existe. */
async function loadOwn(userId: number, id: string): Promise<Row> {
  const row = /^rat_[0-9a-f]{24}$/.test(id) ? await loadRow(id) : null;
  if (!row || row.user_id !== userId) throw new RatingError('not_found', 'esa calificación no existe');
  return row;
}

export interface RatingDto {
  ratingId: string;
  service: string;
  thumb: Thumb;
  reason: string;
  reasonLabel: string;
  /** `needs_signature`: falta que el usuario la firme. `confirmed`: ya está en 8004. */
  status: 'needs_signature' | 'confirmed' | 'expired';
  /** Dónde se firma, mientras esté pendiente. */
  signUrl: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  /** Número de esta calificación entre las de esa wallet sobre esa identidad en 8004. */
  feedbackIndex: number | null;
  agentId: number | null;
  wallet: string | null;
  documentUrl: string | null;
  /** Lo último que salió mal al enviarla, si algo salió mal. */
  error: string | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
}

const thumbOf = (n: number): Thumb => (n === 1 ? 'up' : 'down');

function dto(r: Row): RatingDto {
  return {
    ratingId: r.id,
    service: r.service,
    thumb: thumbOf(r.thumb),
    reason: r.reason,
    reasonLabel: REASON_LABELS[r.reason] ?? r.reason,
    status: r.status === 'pending' ? 'needs_signature' : r.status,
    signUrl: r.status === 'pending' ? `${DASHBOARD_URL}/app/rate/${r.id}` : null,
    txHash: r.tx_hash,
    explorerUrl: r.tx_hash ? explorerTxUrl(r.tx_hash) : null,
    feedbackIndex: r.feedback_index,
    agentId: r.agent_id,
    wallet: r.wallet,
    documentUrl: r.doc_key ? documentUrl(r.doc_key) : null,
    error: r.error,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    confirmedAt: r.confirmed_at,
  };
}

// ─── Quién puede calificar ──────────────────────────────────────────────────

async function linkedWallet(userId: number): Promise<{ address: string; kind: WalletKind } | null> {
  const row = (await db.prepare('SELECT spend_address, spend_kind FROM users WHERE id = ?').get(userId)) as
    | { spend_address: string | null; spend_kind: string | null }
    | undefined;
  return row?.spend_address ? { address: row.spend_address, kind: row.spend_kind === 'privy' ? 'privy' : 'external' } : null;
}

/**
 * Comprueba que esa cuenta puede calificar ese servicio ahora y devuelve la identidad a la que
 * iría la calificación. Lanza `RatingError` con el motivo si no puede.
 */
async function eligibility(userId: number, service: string, wallet: string | null): Promise<{ agentId: number }> {
  if (!ratingsEnabled()) throw new RatingError('disabled', 'las calificaciones no están activas');
  if (typeof service !== 'string' || !service || service.length > 64) throw new RatingError('invalid', 'servicio inválido');
  if (service.startsWith('ext:')) throw new RatingError('external', 'los servicios externos todavía no se pueden calificar');

  const mine = await db.prepare('SELECT 1 FROM user_agents WHERE service = ? AND user_id = ?').get(service, userId);
  if (mine) throw new RatingError('own_service', 'no puedes calificar un servicio que publicaste tú');

  const paid = await db
    .prepare('SELECT 1 FROM agent_earnings WHERE user_id = ? AND service = ? AND amount_lamports > 0 LIMIT 1')
    .get(userId, service);
  if (!paid) throw new RatingError('not_paid', 'solo puedes calificar un servicio que hayas pagado al menos una vez');

  const registered = await fetchRegisteredAgent(service);
  if (!registered) throw new RatingError('not_published', 'ese servicio ya no está publicado');
  const identity = await getServiceIdentity(service);
  // Si el servicio cambió de dueño, su identidad nueva tarda unos minutos en quedar lista (DR-16).
  if (!identity || identity.status !== 'linked' || identity.agentId == null || identity.owner !== registered.ownerAddress) {
    throw new RatingError('no_identity', 'ese servicio todavía no tiene lista su identidad de reputación; intenta en unos minutos');
  }
  if (wallet && wallet === identity.owner) throw new RatingError('own_service', 'no puedes calificar un servicio que publicaste tú');

  const now = nowS();
  const last = (await db
    .prepare(`SELECT MAX(confirmed_at) AS at FROM service_ratings WHERE user_id = ? AND service = ? AND status = 'confirmed'`)
    .get(userId, service)) as { at: number | string | null };
  if (last.at != null && now - Number(last.at) < MIN_GAP_S) {
    throw new RatingError('too_soon', 'ya calificaste este servicio hace menos de 24 horas', Number(last.at) + MIN_GAP_S);
  }
  const day = (await db
    .prepare(`SELECT COUNT(*)::int AS n, MIN(confirmed_at) AS first FROM service_ratings WHERE user_id = ? AND status = 'confirmed' AND confirmed_at > ?`)
    .get(userId, now - 86_400)) as { n: number; first: number | string | null };
  if (day.n >= DAILY_MAX) {
    throw new RatingError('daily_limit', `llegaste al máximo de ${DAILY_MAX} calificaciones en un día`, Number(day.first) + 86_400);
  }
  return { agentId: identity.agentId };
}

/**
 * ¿Hay alguna llamada pagada a ese servicio que esté (o vaya a quedar) registrada en el contrato
 * de uso a nombre de esa wallet? Si no, la calificación queda en 8004 pero la fórmula no la
 * cuenta hasta que la haya: quien pagó antes de vincular su wallet tiene sus llamadas viejas
 * registradas como «sin wallet» (usage.ts).
 */
async function countsFor(userId: number, service: string, wallet: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT 1 FROM agent_earnings e LEFT JOIN usage_batches b ON b.id = e.usage_batch_id
       WHERE e.user_id = ? AND e.service = ? AND e.amount_lamports > 0
         AND (e.payer_address = ? OR (e.payer_address IS NULL AND (e.usage_batch_id IS NULL OR b.entries::jsonb @> ?::jsonb)))
       LIMIT 1`,
    )
    .get(userId, service, wallet, JSON.stringify([{ client: wallet }]));
  return Boolean(r);
}

function validate(thumb: unknown, reason: unknown): { thumb: Thumb; reason: string } {
  if (thumb !== 'up' && thumb !== 'down') throw new RatingError('invalid', 'thumb debe ser "up" o "down"');
  const allowed = RATING_REASONS[thumb] as readonly string[];
  if (typeof reason !== 'string' || !allowed.includes(reason)) {
    throw new RatingError('invalid', `reason debe ser uno de: ${allowed.join(', ')}`);
  }
  return { thumb, reason };
}

// ─── Crear ──────────────────────────────────────────────────────────────────

export interface CreateRatingInput {
  service: string;
  thumb: unknown;
  reason: unknown;
  source?: 'dashboard' | 'connector';
}

export interface CreatedRating extends RatingDto {
  /** Falso si la cuenta todavía no tiene wallet: tiene que vincularla antes de firmar. */
  hasWallet: boolean;
  /** Falso si la fórmula no la contará hasta que haya una llamada pagada con esa wallet. */
  counts: boolean;
  /** Qué falta para que la calificación quede en 8004, en palabras para el usuario. */
  nextStep: string;
}

function nextStep(hasWallet: boolean, counts: boolean): string {
  const steps = [
    hasWallet
      ? 'La calificación quedó guardada, pero todavía no está en la red: el usuario tiene que abrir signUrl y firmarla con su wallet.'
      : 'La calificación quedó guardada, pero el usuario todavía no tiene una wallet vinculada a su cuenta de Kiba. Tiene que abrir signUrl: ahí se le indica cómo vincularla y después firma la calificación.',
    'La firma demuestra que la calificación es suya: nadie puede calificar por él, ni siquiera Kiba. No le cuesta nada: si su wallet muestra una comisión, la paga Kiba.',
  ];
  if (hasWallet && !counts) {
    steps.push('Sus llamadas anteriores a este servicio se registraron antes de que vinculara su wallet, así que la calificación empezará a contar en la reputación cuando haga una llamada pagada con la wallet ya vinculada.');
  }
  steps.push('El enlace vale 7 días. Cuando diga que ya firmó, confirma con get_rating(ratingId).');
  return steps.join(' ');
}

const IN_FLIGHT = 'tu firma anterior se está enviando; espera un momento y vuelve a intentarlo';

/**
 * Deja de servir la transacción armada de una calificación, para poder armar otra. Lanza
 * `in_flight` si esa transacción ya se envió y todavía no se sabe en qué quedó.
 */
async function dropPrepared(row: Row): Promise<void> {
  if (!row.prepared_hash) return;
  const p = (await db.prepare('SELECT used FROM spend_prepared WHERE hash = ?').get(row.prepared_hash)) as { used: number } | undefined;
  if (p) {
    if (p.used) throw new RatingError('in_flight', IN_FLIGHT);
    const claimed = await db.prepare('UPDATE spend_prepared SET used = 1 WHERE hash = ? AND used = 0 RETURNING hash').get(row.prepared_hash);
    if (!claimed) throw new RatingError('in_flight', IN_FLIGHT);
  }
  await db
    .prepare(`UPDATE service_ratings SET prepared_hash = NULL, prepared_at = NULL WHERE id = ? AND status = 'pending' AND prepared_hash = ?`)
    .run(row.id, row.prepared_hash);
  row.prepared_hash = null;
  row.prepared_at = null;
}

/**
 * Guarda la calificación como pendiente de firma. Si la cuenta ya tenía una pendiente para ese
 * servicio, la actualiza en vez de crear otra.
 */
export async function createRating(userId: number, input: CreateRatingInput, retried = false): Promise<CreatedRating> {
  const { thumb, reason } = validate(input.thumb, input.reason);
  const wallet = await linkedWallet(userId);
  const source = input.source === 'connector' ? 'connector' : 'dashboard';
  const value = thumb === 'up' ? 1 : 0;

  let open = (await db
    .prepare(`SELECT * FROM service_ratings WHERE user_id = ? AND service = ? AND status = 'pending'`)
    .get(userId, input.service)) as Record<string, unknown> | undefined;
  if (open && toRow(open).prepared_hash) {
    // Puede que la anterior ya esté firmada y en la red: primero se pone al día.
    await settleTxs(String(open.id));
    open = (await db.prepare(`SELECT * FROM service_ratings WHERE id = ? AND status = 'pending'`).get(String(open.id))) as
      | Record<string, unknown>
      | undefined;
  }
  await eligibility(userId, input.service, wallet?.address ?? null);
  const now = nowS();

  let id: string;
  if (open) {
    const row = toRow(open);
    id = row.id;
    // Si cambió de opinión, la transacción que ya estaba armada deja de servir.
    if (row.thumb !== value || row.reason !== reason) await dropPrepared(row);
    await db
      .prepare(`UPDATE service_ratings SET thumb = ?, reason = ?, source = ?, expires_at = ?, error = NULL WHERE id = ? AND status = 'pending'`)
      .run(value, reason, source, now + PENDING_TTL_S, id);
  } else {
    id = `rat_${randomBytes(12).toString('hex')}`;
    try {
      await db
        .prepare(
          `INSERT INTO service_ratings (id, user_id, service, thumb, reason, source, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(id, userId, input.service, value, reason, source, now, now + PENDING_TTL_S);
    } catch (err) {
      // Dos pedidos a la vez: el otro ya creó la pendiente. Se actualiza esa.
      if (retried || !/uq_service_ratings_open|duplicate key/i.test(String((err as Error).message))) throw err;
      return createRating(userId, input, true);
    }
  }
  const row = (await loadRow(id))!;
  const counts = wallet ? await countsFor(userId, input.service, wallet.address) : false;
  return { ...dto(row), hasWallet: Boolean(wallet), counts, nextStep: nextStep(Boolean(wallet), counts) };
}

// ─── Preguntar desde el asistente ───────────────────────────────────────────

/** Lo que acompaña a la respuesta de una llamada para que el asistente pregunte si sirvió. */
export interface RatingPrompt {
  service: string;
  question: string;
  /** Qué hace el asistente con la pregunta y con lo que conteste el usuario. */
  howTo: string;
  reasons: Record<Thumb, Record<string, string>>;
}

/** Un trabajo largo que el servicio todavía no termina (p. ej. un modelo 3D): aún no hay qué calificar. */
function stillWorking(result: unknown): boolean {
  const r = result as { taskId?: unknown; status?: unknown } | null;
  return typeof r?.taskId === 'string' && typeof r.status === 'string' && /^(pending|queued|in[_ -]?progress|processing|running)$/i.test(r.status);
}

/** `p`, o un error si tarda más de `ms`. */
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`sin respuesta en ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * La pregunta «¿te sirvió?» para la respuesta de una llamada hecha desde un asistente, o null si
 * no toca hacerla. Se hace una sola vez por cuenta y servicio, conteste o no, y solo a quien puede
 * calificar y no lo ha hecho. Va igual sea cual sea la respuesta del servicio: preguntar solo
 * cuando sale bien inflaría los puntajes.
 *
 * Nunca lanza ni demora la llamada más de PROMPT_WAIT_MS: la respuesta del servicio va primero.
 */
export async function ratingPrompt(userId: number, service: string, result: unknown, completedAt = nowS()): Promise<RatingPrompt | null> {
  try {
    const now = nowS();
    if (!ratingsEnabled() || stillWorking(result) || now - completedAt > PROMPT_MAX_AGE_S) return null;
    const done = await db
      .prepare(
        `SELECT 1 FROM service_rating_prompts WHERE user_id = ? AND service = ?
         UNION ALL SELECT 1 FROM service_ratings WHERE user_id = ? AND service = ? AND status IN ('pending', 'confirmed') LIMIT 1`,
      )
      .get(userId, service, userId, service);
    if (done) return null;
    const wallet = await linkedWallet(userId);
    await within(eligibility(userId, service, wallet?.address ?? null), PROMPT_WAIT_MS);
    // Con varias llamadas a la vez, solo una se lleva el turno.
    const turn = await db
      .prepare('UPDATE users SET rating_prompted_at = ? WHERE id = ? AND (rating_prompted_at IS NULL OR rating_prompted_at <= ?) RETURNING id')
      .get(now, userId, now - PROMPT_GAP_S);
    if (!turn) return null;
    const first = await db
      .prepare('INSERT INTO service_rating_prompts (user_id, service, asked_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING service')
      .get(userId, service, now);
    if (!first) return null;
  } catch (err) {
    if (!(err instanceof RatingError)) console.log(`[calificaciones] sin pregunta para ${service}:`, (err as Error).message);
    return null;
  }
  const labels = (codes: readonly string[]) => Object.fromEntries(codes.map((code) => [code, REASON_LABELS[code]]));
  return {
    service,
    question: `¿Te sirvió el resultado de ${service}? Dime si fue bueno o malo y por qué.`,
    howTo:
      'Después de darle el resultado al usuario, termina tu respuesta con esta pregunta, en su idioma. Cuando conteste, llama a rate_service con el motivo de `reasons` que corresponda a lo que dijo (si no dijo por qué, pregúntaselo) y dale el enlace signUrl para que firme y la publique. Califica solo con lo que diga el usuario: no contestes por él ni le sugieras una nota. Si no contesta o no quiere, no insistas.',
    reasons: { up: labels(RATING_REASONS.up), down: labels(RATING_REASONS.down) },
  };
}

// ─── Armar para firmar ──────────────────────────────────────────────────────

export function documentUrl(docKey: string): string {
  return `${PUBLIC_URL}/v1/8004/feedback/${docKey}.json`;
}

function networkName(): string {
  try {
    if (resolveChainConfig().networkPassphrase.startsWith('Public Global')) return 'pubnet';
  } catch {
    /* sin red configurada: testnet */
  }
  return 'testnet';
}

/** Lo que viaja con la transacción armada: con esto se anota la calificación cuando entra. */
interface PreparedMeta {
  ratingId: string;
  /** Hash de la transacción que firma el usuario. */
  txHash: string;
  agentId: number;
  thumb: number;
  reason: string;
  docKey: string;
}

/** El documento público del motivo (formato del archivo de feedback de ERC-8004). */
function buildDocument(row: Row, wallet: string, agentId: number): string {
  return JSON.stringify({
    agentRegistry: `stellar:${networkName()}:${process.env.KIBA_8004_IDENTITY_ID ?? ''}`,
    agentId,
    clientAddress: wallet,
    createdAt: new Date(nowS() * 1000).toISOString(),
    value: row.thumb === 1 ? Number(VALUE_UP) : Number(VALUE_DOWN),
    valueDecimals: 0,
    tag1: RATING_TAG1,
    tag2: RATING_TAG2,
    endpoint: `${PUBLIC_URL}/mcp`,
    kiba: {
      service: row.service,
      thumb: thumbOf(row.thumb),
      reason: row.reason,
      reasonLabel: REASON_LABELS[row.reason] ?? row.reason,
    },
  });
}

export interface PreparedRating {
  rating: RatingDto;
  /** Lo que hay que firmar. Sin `tx`, la calificación ya estaba confirmada. */
  tx?: PreparedTx;
  wallet?: { address: string; kind: WalletKind };
}

/**
 * Arma `give_feedback` para que el usuario la firme con su wallet. Se usan la wallet y la
 * identidad del servicio de este momento, no las de cuando se creó la calificación.
 *
 * Pedirla dos veces seguidas (dos pestañas) devuelve la misma transacción. Con `fresh` se arma
 * otra: es lo que pide el panel cuando la red rechazó la anterior (por ejemplo, porque el
 * usuario firmó otra cosa en medio y cambió el número de secuencia de su cuenta).
 */
export async function prepareRating(userId: number, id: string, opts: { fresh?: boolean } = {}, retried = false): Promise<PreparedRating> {
  let row = await loadOwn(userId, id);
  if (row.status === 'pending' && row.prepared_hash) {
    // Puede que ya esté firmada y en la red (la respuesta se perdió): primero se pone al día.
    await settleTxs(row.id);
    row = (await loadRow(id))!;
  }
  if (row.status === 'confirmed') return { rating: dto(row) };
  const now = nowS();
  if (row.status === 'expired' || now > row.expires_at) {
    await settle(row);
    throw new RatingError('expired', 'esta calificación venció; vuelve a calificar el servicio');
  }
  const wallet = await linkedWallet(userId);
  if (!wallet) throw new RatingError('no_wallet', 'para calificar necesitas vincular tu wallet: la calificación la firmas tú');
  const { agentId } = await eligibility(userId, row.service, wallet.address);

  if (row.prepared_hash) {
    const p = (await db.prepare('SELECT hash, xdr, used, created_at, address, meta FROM spend_prepared WHERE hash = ?').get(row.prepared_hash)) as
      | { hash: string; xdr: string; used: number; created_at: number; address: string; meta: string }
      | undefined;
    if (p && !p.used && !opts.fresh) {
      const meta = JSON.parse(p.meta || '{}') as Partial<PreparedMeta>;
      const same = p.address === wallet.address && meta.agentId === agentId && meta.thumb === row.thumb && meta.reason === row.reason;
      if (same && Number(p.created_at) + PREPARED_TTL_S - now >= REUSE_MIN_LEFT_S) {
        return {
          rating: dto(row),
          tx: { kind: 'rating', hash: p.hash, xdr: p.xdr, networkPassphrase: getSpendChain().passphrase() },
          wallet,
        };
      }
    }
    await dropPrepared(row);
  }

  const docKey = randomBytes(12).toString('hex');
  const doc = buildDocument(row, wallet.address, agentId);
  let built: string;
  try {
    built = await getChain().build({
      wallet: wallet.address,
      agentId,
      value: row.thumb === 1 ? VALUE_UP : VALUE_DOWN,
      uri: documentUrl(docKey),
      hash: createHash('sha256').update(doc).digest('hex'),
    });
  } catch (err) {
    if (err instanceof ContractError) {
      // Errores de 8004 (reputation-registry/src/errors.rs): 1 = quien califica es el dueño o un
      // operador de la identidad; 6 = la identidad no existe.
      if (err.code === 1) throw new RatingError('own_service', 'no puedes calificar un servicio que publicaste tú');
      if (err.code === 6) throw new RatingError('no_identity', 'ese servicio todavía no tiene lista su identidad de reputación; intenta en unos minutos');
    }
    throw err;
  }
  const txHash = TransactionBuilder.fromXDR(built, getSpendChain().passphrase()).hash().toString('hex');
  // Se anota antes de que exista nada que se pueda firmar: si esta transacción llega a la red,
  // por aquí se encuentra.
  await db
    .prepare('INSERT INTO service_rating_txs (hash, rating_id, doc_key, doc, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(txHash, row.id, docKey, doc, now);
  const meta: PreparedMeta = { ratingId: row.id, txHash, agentId, thumb: row.thumb, reason: row.reason, docKey };
  const tx = await storePrepared(userId, 'rating', wallet.address, built, meta);
  const mine = await db
    .prepare(
      `UPDATE service_ratings SET prepared_hash = ?, prepared_at = ?, wallet = ?, agent_id = ?, doc_key = ?, error = NULL
       WHERE id = ? AND status = 'pending' AND prepared_hash IS NULL AND thumb = ? AND reason = ?
       RETURNING id`,
    )
    .get(tx.hash, now, wallet.address, agentId, docKey, row.id, row.thumb, row.reason);
  if (!mine) {
    // Otro pedido (otra pestaña) armó o cambió la calificación mientras tanto: vale lo suyo. Esta
    // transacción no se le entregó a nadie, así que no puede llegar a la red.
    await db.prepare('UPDATE spend_prepared SET used = 1 WHERE hash = ?').run(tx.hash);
    await db.prepare(`UPDATE service_rating_txs SET outcome = 'dead' WHERE hash = ?`).run(tx.hash);
    if (retried) throw new RatingError('in_flight', 'la calificación cambió mientras se armaba; vuelve a intentarlo');
    return prepareRating(userId, id, {}, true);
  }
  return { rating: dto((await loadRow(id))!), tx, wallet };
}

// ─── Anotar lo que entró en la red ──────────────────────────────────────────

/**
 * Una transacción de calificación entró en la red: se anota la observación de utilidad y la
 * calificación queda confirmada con lo que de verdad se firmó (que viaja en `meta`). Se puede
 * llamar varias veces con la misma transacción: solo la primera cambia algo.
 */
async function absorb(meta: PreparedMeta, wallet: string, sentHash: string): Promise<void> {
  const row = await loadRow(meta.ratingId);
  if (!row) return;
  const known = await db.prepare('SELECT 1 FROM service_ratings WHERE tx_hash = ?').get(sentHash);
  if (!known) {
    const now = nowS();
    // La observación va primero: si el proceso se cae aquí, la siguiente pasada la repite sin
    // duplicarla (una por transacción) y termina de confirmar.
    await recordObservation({
      service: row.service,
      source: 'rating',
      dimension: 'usefulness',
      outcome: meta.thumb === 1 ? 1 : 0,
      userId: row.user_id,
      payerAddress: wallet,
      callId: `rating:${sentHash}`,
      createdAt: now,
    });
    let target: string | null = null;
    const updated = await db
      .prepare(
        `UPDATE service_ratings SET status = 'confirmed', tx_hash = ?, confirmed_at = ?, thumb = ?, reason = ?, wallet = ?, agent_id = ?,
                doc_key = ?, prepared_hash = ?, error = NULL
         WHERE id = ? AND status IN ('pending', 'expired') RETURNING id`,
      )
      .get(sentHash, now, meta.thumb, meta.reason, wallet, meta.agentId, meta.docKey, meta.txHash, row.id);
    if (updated) {
      target = row.id;
    } else {
      // Esa calificación ya quedó confirmada con otra transacción, así que en 8004 hay dos (el
      // usuario firmó una, la respuesta se perdió y firmó otra). La segunda se anota aparte.
      const extra = `rat_${randomBytes(12).toString('hex')}`;
      const inserted = await db
        .prepare(
          `INSERT INTO service_ratings (id, user_id, service, thumb, reason, source, status, wallet, agent_id, doc_key, prepared_hash,
                                        tx_hash, created_at, expires_at, confirmed_at)
           VALUES (?, ?, ?, ?, ?, 'recovered', 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING RETURNING id`,
        )
        .get(extra, row.user_id, row.service, meta.thumb, meta.reason, wallet, meta.agentId, meta.docKey, meta.txHash, sentHash, now, now, now);
      if (inserted) target = extra;
    }
    if (target) {
      // El número de la calificación en 8004 sirve para auditar; si no se puede leer ahora, no pasa nada.
      try {
        const index = await getChain().lastIndex(meta.agentId, wallet);
        await db.prepare('UPDATE service_ratings SET feedback_index = ? WHERE id = ?').run(index, target);
      } catch (err) {
        console.log(`[calificaciones] no se leyó el índice de ${target}:`, firstLine(err));
      }
    }
  }
  await db.prepare(`UPDATE service_rating_txs SET outcome = 'landed' WHERE hash = ?`).run(meta.txHash);
}

// Camino normal: la firma llegó a /v1/spend/submit y la red la aceptó.
onPreparedSent('rating', async ({ address, meta, hash }) => {
  try {
    await absorb(meta as unknown as PreparedMeta, address, hash);
  } catch (err) {
    // La transacción ya entró: no se le devuelve un error al usuario. La termina de anotar `settle`.
    console.error(`[calificaciones] no se pudo anotar ${String(meta.ratingId)}:`, firstLine(err));
  }
});

/**
 * Pone al día las transacciones armadas de una calificación cuyo resultado no se conoce: la que
 * entró en la red se anota; la que falló o ya no puede entrar se da por muerta, y si era la
 * vigente, la calificación queda libre para volver a firmar.
 */
async function settleTxs(ratingId: string): Promise<void> {
  const txs = (await db
    .prepare(
      `SELECT t.hash, t.created_at, p.address, p.meta
       FROM service_rating_txs t LEFT JOIN spend_prepared p ON p.hash = t.hash
       WHERE t.rating_id = ? AND t.outcome IS NULL ORDER BY t.created_at`,
    )
    .all(ratingId)) as Array<{ hash: string; created_at: number | string; address: string | null; meta: string | null }>;
  const now = nowS();
  for (const t of txs) {
    const st = await getSpendChain().txStatus(t.hash);
    if (st.status === 'success' && t.address && t.meta) {
      await absorb(JSON.parse(t.meta) as PreparedMeta, t.address, st.hash ?? t.hash);
      continue;
    }
    // Una transacción no puede entrar en la red después de su plazo de validez.
    const failed = st.status === 'failed';
    if (!failed && now - Number(t.created_at) <= PREPARED_TTL_S + 120) continue;
    await db.prepare(`UPDATE service_rating_txs SET outcome = 'dead' WHERE hash = ? AND outcome IS NULL`).run(t.hash);
    await db
      .prepare(
        `UPDATE service_ratings SET prepared_hash = NULL, prepared_at = NULL, error = COALESCE(?, error)
         WHERE id = ? AND status = 'pending' AND prepared_hash = ?`,
      )
      .run(failed ? 'la transacción falló en la red; vuelve a firmarla' : null, ratingId, t.hash);
  }
}

/** Pone al día una calificación pendiente y la vence si pasó su plazo sin firmarse. */
async function settle(row: Row): Promise<void> {
  await settleTxs(row.id);
  await db
    .prepare(
      `UPDATE service_ratings SET status = 'expired', prepared_hash = NULL, prepared_at = NULL
       WHERE id = ? AND status = 'pending' AND expires_at < ?
         AND NOT EXISTS (SELECT 1 FROM service_rating_txs t WHERE t.rating_id = service_ratings.id AND t.outcome IS NULL)`,
    )
    .run(row.id, nowS());
}

let running = false;
/** Trabajo periódico: pone al día las transacciones sin resultado y vence las calificaciones sin firmar. */
export async function runRatingsJob(): Promise<{ checked: number }> {
  if (!ratingsEnabled() || running) return { checked: 0 };
  running = true;
  try {
    const now = nowS();
    const rows = (await db
      .prepare(
        `SELECT r.* FROM service_ratings r
         WHERE EXISTS (SELECT 1 FROM service_rating_txs t WHERE t.rating_id = r.id AND t.outcome IS NULL AND t.created_at < ?)
            OR (r.status = 'pending' AND r.expires_at < ?)
         ORDER BY r.created_at LIMIT 200`,
      )
      .all(now - 30, now)) as Array<Record<string, unknown>>;
    for (const r of rows) {
      await settle(toRow(r)).catch((err: unknown) => console.error(`[calificaciones] no se pudo revisar ${String(r.id)}:`, firstLine(err)));
    }
    return { checked: rows.length };
  } finally {
    running = false;
  }
}

/**
 * Anota cuándo cerró el ledger de cada calificación confirmada que todavía no lo tiene. El
 * puntaje usa esa fecha, que es la que ve cualquiera en un explorador; mientras falta, usa la
 * fecha en que Kiba la anotó, que casi siempre cae en la misma semana. Devuelve los servicios
 * a los que les cambió alguna.
 */
export async function fillRatingLedgerTimes(limit = 100): Promise<string[]> {
  const chainNow = getChain();
  if (!chainNow.landedAt) return [];
  // Si a los dos días la red sigue sin conocer la transacción, se deja de preguntar.
  const rows = (await db
    .prepare(
      `SELECT id, service, tx_hash FROM service_ratings
       WHERE status = 'confirmed' AND landed_at IS NULL AND tx_hash IS NOT NULL AND confirmed_at > ?
       ORDER BY confirmed_at DESC LIMIT ?`,
    )
    .all(nowS() - 2 * 86_400, limit)) as Array<{ id: string; service: string; tx_hash: string }>;
  const services = new Set<string>();
  for (const r of rows) {
    try {
      const at = await chainNow.landedAt(r.tx_hash);
      if (at == null) continue;
      const done = await db.prepare('UPDATE service_ratings SET landed_at = ? WHERE id = ? AND landed_at IS NULL').run(at, r.id);
      if (done.changes > 0) services.add(r.service);
    } catch (err) {
      console.log(`[calificaciones] no se leyó la fecha de ${r.id}:`, firstLine(err));
    }
  }
  return [...services];
}

/** Cada cuánto se vuelve a mirar en 8004 una misma calificación. */
const REVOCATION_RECHECK_SECONDS = 6 * 3600;

/**
 * Revisa en 8004 si alguna calificación que cuenta para el puntaje fue revocada. Revocar se hace
 * directo en el contrato, con la wallet de quien calificó, así que Kiba solo se entera mirando.
 * Mira las confirmadas de los últimos 91 días sobre la identidad vigente de cada servicio, las
 * que llevan más tiempo sin revisar primero. Devuelve los servicios con alguna recién revocada.
 */
export async function checkRatingRevocations(limit = 50): Promise<string[]> {
  const chainNow = getChain();
  if (!chainNow.isRevoked) return [];
  const now = nowS();
  const rows = (await db
    .prepare(
      `SELECT r.id, r.service, r.agent_id, r.wallet, r.feedback_index FROM service_ratings r
       JOIN service_identities i ON i.service = r.service AND i.superseded_at IS NULL AND i.agent_id = r.agent_id
       WHERE r.status = 'confirmed' AND r.revoked_at IS NULL AND r.wallet IS NOT NULL AND r.feedback_index IS NOT NULL
         AND r.confirmed_at > ? AND (r.chain_checked_at IS NULL OR r.chain_checked_at <= ?)
       ORDER BY r.chain_checked_at NULLS FIRST, r.id LIMIT ?`,
    )
    .all(now - 91 * 86_400, now - REVOCATION_RECHECK_SECONDS, limit)) as Array<{
    id: string;
    service: string;
    agent_id: number | string;
    wallet: string;
    feedback_index: number | string;
  }>;
  const services = new Set<string>();
  for (const r of rows) {
    try {
      const revoked = await chainNow.isRevoked(Number(r.agent_id), r.wallet, Number(r.feedback_index));
      await db.prepare('UPDATE service_ratings SET chain_checked_at = ?, revoked_at = CASE WHEN ? THEN ?::bigint ELSE revoked_at END WHERE id = ?').run(now, revoked === true, now, r.id);
      if (revoked === true) {
        services.add(r.service);
        console.log(`[calificaciones] ${r.id} fue revocada en 8004: deja de contar`);
      }
    } catch (err) {
      console.log(`[calificaciones] no se pudo revisar en 8004 la calificación ${r.id}:`, firstLine(err));
    }
  }
  return [...services];
}

// ─── Consultas ──────────────────────────────────────────────────────────────

/** Una calificación de la cuenta, puesta al día. */
export async function getRating(userId: number, id: string): Promise<RatingDto> {
  const row = await loadOwn(userId, id);
  if (row.status === 'pending' && (row.prepared_hash || nowS() > row.expires_at)) {
    await settle(row).catch((err: unknown) => console.error(`[calificaciones] no se pudo revisar ${id}:`, firstLine(err)));
    return dto((await loadRow(id))!);
  }
  return dto(row);
}

export interface RatingState {
  service: string;
  canRate: boolean;
  /** Por qué no puede, si no puede. */
  blocked: { code: RatingErrorCode; message: string; retryAt?: number } | null;
  hasWallet: boolean;
  /** Falso si la fórmula no contará su calificación hasta que pague una llamada con esa wallet. */
  counts: boolean;
  pending: RatingDto | null;
  last: RatingDto | null;
  reasons: Record<Thumb, Array<{ code: string; label: string }>>;
}

/** Lo que el panel necesita para mostrar la tarjeta «¿Te sirvió?» de un servicio. */
export async function ratingState(userId: number, service: string): Promise<RatingState> {
  const wallet = await linkedWallet(userId);
  let blocked: RatingState['blocked'] = null;
  try {
    await eligibility(userId, service, wallet?.address ?? null);
  } catch (err) {
    if (!(err instanceof RatingError)) throw err;
    blocked = { code: err.code, message: err.message, ...(err.retryAt ? { retryAt: err.retryAt } : {}) };
  }
  const rows = (await db
    .prepare(`SELECT * FROM service_ratings WHERE user_id = ? AND service = ? AND status IN ('pending', 'confirmed') ORDER BY created_at DESC LIMIT 20`)
    .all(userId, typeof service === 'string' ? service : '')) as Array<Record<string, unknown>>;
  const all = rows.map(toRow);
  const pending = all.find((r) => r.status === 'pending' && nowS() <= r.expires_at);
  const last = all.filter((r) => r.status === 'confirmed').sort((a, b) => (b.confirmed_at ?? 0) - (a.confirmed_at ?? 0))[0];
  const labels = (codes: readonly string[]) => codes.map((code) => ({ code, label: REASON_LABELS[code] ?? code }));
  return {
    service,
    canRate: !blocked,
    blocked,
    hasWallet: Boolean(wallet),
    counts: wallet && typeof service === 'string' ? await countsFor(userId, service, wallet.address) : false,
    pending: pending ? dto(pending) : null,
    last: last ? dto(last) : null,
    reasons: { up: labels(RATING_REASONS.up), down: labels(RATING_REASONS.down) },
  };
}

/**
 * El documento público del motivo de una calificación (su `feedback_uri`), tal como se firmó su
 * hash. null si no existe o si esa calificación no llegó a la red.
 */
export async function feedbackDocument(docKey: string): Promise<string | null> {
  if (!/^[0-9a-f]{24}$/.test(docKey)) return null;
  const r = (await db.prepare(`SELECT doc FROM service_rating_txs WHERE doc_key = ? AND outcome = 'landed'`).get(docKey)) as
    | { doc: string }
    | undefined;
  return r?.doc ?? null;
}
