/**
 * Arbitraje de reclamos: lo que dicen las reglas publicadas (docs/reglas-de-arbitraje.md), encima
 * de la retención (retention.ts), que es la que mueve el dinero.
 *
 *   1. Presentar. La persona escoge un motivo y cuenta qué pasó. Queda anotado quién publicaba el
 *      servicio ese día, con su plazo para responder.
 *   2. Responder. El publicador acepta la devolución total (y entonces queda decidida sin más
 *      trámite), propone una parte, o no acepta. Una sola vez y dentro de su plazo.
 *   3. Plazos. Si el publicador no responde a tiempo queda «no respondió» y empieza a correr el
 *      plazo de Kiba. Si Kiba se pasa del suyo, el reclamo sigue abierto y la ganancia retenida.
 *   4. Decidir. Una cuenta administradora que no sea parte del caso, con una explicación.
 *   5. Registro. Cada decisión fija sus datos públicos, calcula su huella y la deja en una
 *      transacción propia en Stellar. El registro público muestra esos datos y nada que
 *      identifique a nadie: ni cuentas, ni correos, ni wallets, ni la llamada, ni lo que escribió
 *      cada parte.
 */
import { createHash } from 'node:crypto';
import { db, withTransaction, type Tx } from './db';
import { BASE_UNITS_PER_TOKEN, explorerTxUrl } from './chain';
import {
  ClaimError,
  claimInfoForTransactions,
  claimView,
  createClaim,
  publisherOutcome,
  resolveClaim,
  type ClaimRow,
  type ClaimView,
  type PublisherOutcome,
  type PublisherResponse,
} from './retention';
import { getTreasuryPayment, onTreasuryPaid, queueTreasuryPayment, sendTreasuryPayment, treasuryAddress } from './treasury-pay';
import { walletHolderSql } from './wallet-links';

// ─── Lo que fijan las reglas ────────────────────────────────────────────────

/** Versión de las reglas publicadas. Un reclamo se decide con la del día en que se presentó. */
export const RULES_VERSION = '0.2';

/** Los cuatro motivos de la sección 2 de las reglas, en el mismo orden. */
export const CLAIM_CATEGORIES = ['not_delivered', 'not_as_described', 'incomplete_or_damaged', 'instructs_assistant'] as const;
export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];
const isCategory = (v: unknown): v is ClaimCategory => typeof v === 'string' && (CLAIM_CATEGORIES as readonly string[]).includes(v);

const HOUR_S = 3600;
/** Horas que tiene el publicador para responder, desde que el reclamo aparece en su panel. */
export const PUBLISHER_RESPONSE_HOURS = 48;
/** Horas que tiene Kiba para decidir, desde que el publicador responde o se le acaba el plazo. */
export const KIBA_DECISION_HOURS = 72;
/** Lo que se escribe en un reclamo, en una respuesta o en una decisión: de 10 a 2.000 caracteres. */
export const CLAIM_TEXT_MIN = 10;
export const CLAIM_TEXT_MAX = 2000;
/** Reclamos abiertos que una cuenta puede tener a la vez. */
export const MAX_OPEN_CLAIMS = 20;
/** El rechazo sin más trámite es para reclamos repetidos: la cuenta tiene que tener al menos estos otros. */
export const SUMMARY_MIN_OTHER_CLAIMS = 2;

/**
 * ¿Una cuenta controla, o controló, la wallet que cobró la ganancia `e` o la que era dueña del
 * servicio cuando se hizo la llamada? Quien sí, es parte del caso. Lleva dos `?`, los dos con el
 * id de la cuenta.
 */
const PARTY_BY_WALLET_SQL = `(
  EXISTS (SELECT 1 FROM users w WHERE w.id = ? AND (w.spend_address = e.pay_to OR w.spend_address = e.owner_address))
  OR EXISTS (SELECT 1 FROM wallet_links h WHERE h.user_id = ? AND (h.address = e.pay_to OR h.address = e.owner_address))
)`;

/** Lo que se le deja ver de la llamada a quien responde o decide: hasta aquí de cada texto. */
const EVIDENCE_MAX_CHARS = 6000;

const nowS = () => Math.floor(Date.now() / 1000);
const num = (v: unknown) => (v == null ? null : Number(v));

/**
 * Un texto escrito por una persona, entre `min` y `max` caracteres. Se cuentan caracteres y no
 * unidades de código: un emoji vale uno. Otras personas van a leer este texto, y también los
 * programas que trabajan para ellas, así que no puede traer nada escondido. Se quita lo que no se
 * ve:
 *   - los caracteres de control, salvo el salto de línea y la tabulación (entre ellos está el que
 *     la base de datos no admite);
 *   - todo lo que Unicode marca como «se ignora al mostrar»: las marcas que cambian el sentido de
 *     lectura, los rellenos, los selectores de variación y los caracteres «tag», que pueden llevar
 *     un texto entero que una persona no ve y un programa sí;
 *   - el espacio en blanco del braille, que se usa para rellenar;
 *   - las marcas de anotación entre líneas, el carácter que ocupa el lugar de un objeto, los
 *     códigos que Unicode reserva para no usarse nunca y las mitades sueltas de un carácter: no
 *     dicen nada y tampoco se ven.
 * Se conservan cuatro, que sí cambian lo que se ve: las dos uniones (persa, emojis compuestos) y
 * los dos selectores que dicen si un símbolo se pinta como emoji. Nunca más de dos seguidos, que
 * es lo más que pide un emoji; al principio del texto no unen nada.
 * Para el mínimo cuenta lo que se lee: no cuentan esos cuatro, ni los códigos de uso privado o sin
 * asignar (se ven como un recuadro), y varios espacios o saltos de línea seguidos cuentan como uno.
 * Un texto que tiene que explicar algo lleva al menos una letra o un número.
 */
const KEPT_MARKS = '\\u200c\\u200d\\ufe0e\\ufe0f';
const HIDDEN = new RegExp(
  `[\\u2800\\ufff9-\\ufffc]|\\p{Cs}|\\p{Noncharacter_Code_Point}|(?![${KEPT_MARKS}])\\p{Default_Ignorable_Code_Point}`,
  'gu',
);
/** Lo que queda en el texto pero no se lee: no cuenta para el mínimo. */
const UNREAD = new RegExp(`[${KEPT_MARKS}\\p{Co}\\p{Cn}]`, 'gu');
const MARKS_AT_START = new RegExp(`^[${KEPT_MARKS}\\s]+`, 'u');
const MARKS_IN_A_ROW = new RegExp(`([${KEPT_MARKS}]{2})[${KEPT_MARKS}]+`, 'gu');

function writtenText(value: unknown, what: string, min = CLAIM_TEXT_MIN): string {
  if (typeof value !== 'string') throw new ClaimError(400, 'invalid_text', `${what} (entre ${min} y ${CLAIM_TEXT_MAX} caracteres)`);
  const text = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(HIDDEN, '')
    .replace(MARKS_IN_A_ROW, '$1')
    .replace(MARKS_AT_START, '')
    .trim();
  const length = [...text].length;
  const seen = [...text.replace(UNREAD, '').replace(/\s+/gu, ' ').trim()].length;
  const says = min <= 1 || /[\p{L}\p{N}]/u.test(text);
  if (seen < min || !says) {
    throw new ClaimError(400, 'invalid_text', `${what} (al menos ${min} caracteres, con alguna letra o algún número)`);
  }
  if (length > CLAIM_TEXT_MAX) throw new ClaimError(400, 'invalid_text', `${what} (máximo ${CLAIM_TEXT_MAX} caracteres; van ${length})`);
  return text;
}

async function event(tx: Tx, claimId: number, kind: string, actor: 'user' | 'publisher' | 'kiba' | 'system', actorId: number | null, at: number, data?: object) {
  await tx
    .prepare('INSERT INTO claim_events (claim_id, kind, actor, actor_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(claimId, kind, actor, actorId, data ? JSON.stringify(data) : null, at);
}

// ─── Presentar ──────────────────────────────────────────────────────────────

/**
 * Lo que las reglas dejan fuera (sección 3), dicho con su porqué. Si la llamada tiene una ganancia
 * anotada sigue adelante: lo demás (plazo, segundo reclamo, ya devuelta) lo mira `createClaim`.
 */
async function assertClaimableKind(userId: number, transactionId: number): Promise<void> {
  const e = (await db.prepare('SELECT call_id FROM agent_earnings WHERE tx_id = ? AND user_id = ?').get(transactionId, userId)) as
    | { call_id: string | null }
    | undefined;
  if (e) {
    // Una compra con licencia se paga en el momento: esa transacción es la prueba de la licencia.
    if (e.call_id && (await db.prepare('SELECT 1 FROM licenses WHERE call_id = ?').get(e.call_id))) {
      throw new ClaimError(
        422,
        'license_purchase',
        'una compra con licencia no se puede reclamar en esta versión: el pago le llega al publicador en el momento y no queda nada retenido',
      );
    }
    return;
  }
  // Sin ganancia anotada no hay nada retenido. Se dice por qué, si la llamada es de esta cuenta.
  const t = (await db.prepare('SELECT type, amount_lamports, metadata FROM transactions WHERE id = ? AND user_id = ?').get(transactionId, userId)) as
    | { type: string; amount_lamports: number; metadata: string | null }
    | undefined;
  if (!t) throw new ClaimError(404, 'not_found', 'esa llamada no está en tu historial');
  if (t.type !== 'call') throw new ClaimError(422, 'not_a_call', 'eso no es una llamada: solo se puede reclamar una llamada pagada');
  let mode: unknown;
  try {
    mode = (JSON.parse(t.metadata || '{}') as { mode?: unknown }).mode;
  } catch {
    mode = undefined;
  }
  if (mode === 'x402' || mode === 'mpp') {
    throw new ClaimError(
      422,
      'external_api',
      'un pago a una API externa no se puede reclamar: el pago le llega a la API en el momento y Kiba no retiene nada',
    );
  }
  if (Number(t.amount_lamports) === 0) throw new ClaimError(422, 'free_call', 'una llamada gratis no se puede reclamar');
  throw new ClaimError(
    422,
    'nothing_held',
    'esa llamada no se puede reclamar: no dejó nada retenido (por ejemplo, porque falló y Kiba ya la devolvió)',
  );
}

/** El número de una llamada del historial, como llega en una petición. */
function transactionIdOf(v: unknown): number {
  const id = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new ClaimError(400, 'invalid_transaction', 'indica qué llamada reclamas');
  return id;
}

/**
 * La persona reclama una llamada de su historial: un motivo de los cuatro y qué pasó. El reclamo
 * queda esperando a la cuenta que publicaba el servicio cuando se hizo la llamada, con 48 horas
 * para responder. Si no hay una cuenta a la que preguntarle, pasa directo a Kiba.
 */
export async function fileClaim(
  userId: number,
  input: { transactionId: unknown; category: unknown; reason: unknown },
  at = nowS(),
): Promise<ClaimView> {
  const transactionId = transactionIdOf(input.transactionId);
  if (!isCategory(input.category)) throw new ClaimError(400, 'invalid_category', 'escoge uno de los cuatro motivos');
  const category = input.category;
  const text = writtenText(input.reason, 'cuenta qué pasó');
  await assertClaimableKind(userId, transactionId);
  /** Por qué no hay etapa del publicador, cuando no la hay. */
  let why: 'no_publisher_account' | 'self_claim' | null = null;
  return createClaim(
    userId,
    transactionId,
    text,
    {
      filing: async (tx, e) => {
        // De a un reclamo por cuenta a la vez: así el tope de abiertos no se pasa con dos pestañas.
        await tx.prepare('SELECT id FROM users WHERE id = ? FOR UPDATE').get(userId);
        // No cuentan los que Kiba ya debería haber decidido: nadie pierde por el retraso de Kiba, y
        // el plazo para reclamar otras llamadas sigue corriendo.
        const open = (await tx
          .prepare(`SELECT COUNT(*)::int AS n FROM claims WHERE user_id = ? AND status = 'open' AND (kiba_due_at IS NULL OR kiba_due_at > ?)`)
          .get(userId, at)) as { n: number };
        if (Number(open.n) >= MAX_OPEN_CLAIMS) {
          throw new ClaimError(409, 'too_many_open', `tienes ${MAX_OPEN_CLAIMS} reclamos abiertos: cuando se decida alguno puedes presentar otro`);
        }
        // Responde la cuenta que publicaba el servicio cuando se hizo la llamada. Quedó anotada en
        // el cobro en ese momento: la que controlaba la wallet dueña del servicio en el registro
        // (la tenía vinculada o, si ninguna, fue la última en tenerla: quien vincula otra wallet
        // sigue siendo quien publica lo que registró con la anterior). Lo que pase después con el
        // nombre del servicio o con la wallet de esa cuenta no cambia a quién se le pregunta. Si
        // entonces la wallet dueña no era de ninguna cuenta, responde la que hoy la controle, y si
        // no, la que controle la wallet que cobró la llamada, que es de cuya ganancia saldría la
        // devolución. Vincular una wallet pide firmar con ella, así que es de quien dice serlo.
        // La lista de servicios de cada cuenta (`user_agents`) no sirve para esto: no se entera de
        // lo que se registra o se da de baja por fuera del panel, y mostraría el reclamo y la
        // llamada a una cuenta que no la sirvió.
        const asked = (await tx
          .prepare(
            `SELECT COALESCE(
               (SELECT u.id FROM users u WHERE u.id = e.publisher_id),
               ${walletHolderSql('e.owner_address')},
               ${walletHolderSql('e.pay_to')}
             ) AS publisher
             FROM agent_earnings e WHERE e.id = ?`,
          )
          .get(e.id)) as { publisher: number | string | null };
        const publisher = asked.publisher == null ? null : Number(asked.publisher);
        if (publisher == null) {
          why = 'no_publisher_account';
          return {
            category,
            rulesVersion: RULES_VERSION,
            publisherId: null,
            publisherDueAt: null,
            publisherResponse: 'none',
            // Nadie respondió nada: no hay fecha de respuesta.
            publisherRespondedAt: null,
            kibaDueAt: at + KIBA_DECISION_HOURS * HOUR_S,
          };
        }
        if (publisher === userId) {
          // Un reclamo sobre un servicio propio no tiene a quién preguntarle: pasa directo a Kiba.
          why = 'self_claim';
          return {
            category,
            rulesVersion: RULES_VERSION,
            publisherId: publisher,
            publisherDueAt: null,
            publisherResponse: null,
            publisherRespondedAt: null,
            kibaDueAt: at + KIBA_DECISION_HOURS * HOUR_S,
          };
        }
        return {
          category,
          rulesVersion: RULES_VERSION,
          publisherId: publisher,
          publisherDueAt: at + PUBLISHER_RESPONSE_HOURS * HOUR_S,
          publisherResponse: null,
          publisherRespondedAt: null,
          kibaDueAt: null,
        };
      },
      filed: async (tx, claim) => {
        await event(tx, Number(claim.id), 'filed', 'user', userId, at, { category });
        if (why === 'self_claim') await event(tx, Number(claim.id), 'publisher_skipped', 'system', null, at, { why });
        else if (why) await event(tx, Number(claim.id), 'publisher_none', 'system', null, at, { why });
      },
    },
    at,
  );
}

/**
 * Qué llamadas de estas se pueden reclamar todavía y cuáles ya tienen reclamo. Igual que en la
 * retención, y además las compras con licencia salen como no reclamables desde el primer momento.
 */
export async function claimInfo(
  userId: number,
  transactionIds: number[],
): Promise<Record<number, { claimable: boolean; until: number | null; claim: ClaimView | null; why?: string }>> {
  const info: Record<number, { claimable: boolean; until: number | null; claim: ClaimView | null; why?: string }> = await claimInfoForTransactions(
    userId,
    transactionIds,
  );
  const candidates = Object.keys(info)
    .map(Number)
    .filter((id) => info[id].claimable);
  if (candidates.length === 0) return info;
  const marks = candidates.map(() => '?').join(',');
  const licensed = (await db
    .prepare(
      `SELECT e.tx_id FROM agent_earnings e JOIN licenses l ON l.call_id = e.call_id
       WHERE e.user_id = ? AND e.tx_id IN (${marks})`,
    )
    .all(userId, ...candidates)) as Array<{ tx_id: number }>;
  for (const row of licensed) info[Number(row.tx_id)] = { ...info[Number(row.tx_id)], claimable: false, why: 'license_purchase' };
  return info;
}

// ─── Vistas ─────────────────────────────────────────────────────────────────

export type ClaimStage = 'publisher' | 'kiba' | 'decided';

/** En manos de quién está un reclamo ahora. */
function stageOf(c: ClaimRow, at: number): ClaimStage {
  if (c.status !== 'open') return 'decided';
  if (c.publisher_response == null && c.publisher_due_at != null && at < Number(c.publisher_due_at)) return 'publisher';
  return 'kiba';
}

export type AnchorStatus = 'anchored' | 'pending' | 'none';
export interface DecisionTxView {
  /** `anchored`: ya está en la red. `pending`: en camino. `none`: esa decisión no lleva transacción propia. */
  status: AnchorStatus;
  hash?: string;
  url?: string;
}
function decisionTxOf(c: { decision_tx: string | null; anchor_status?: string | null }): DecisionTxView {
  if (c.decision_tx) return { status: 'anchored', hash: c.decision_tx, url: explorerTxUrl(c.decision_tx) };
  return { status: c.anchor_status ? 'pending' : 'none' };
}

export interface CallEvidence {
  /** Cuándo se hizo la llamada (unix s). */
  at: number;
  /** Cómo terminó, según lo que Kiba guardó. */
  status: string;
  /** Lo que se le envió al servicio. */
  request: string;
  /** Lo que respondió (o el error), hasta un tope de caracteres. */
  response: string | null;
  error: string | null;
  truncated: boolean;
}

/** Lo que Kiba guardó de cada llamada (sección 6 de las reglas), por id de reclamo. */
async function evidenceFor(claimIds: number[]): Promise<Map<number, CallEvidence>> {
  const out = new Map<number, CallEvidence>();
  if (claimIds.length === 0) return out;
  const marks = claimIds.map(() => '?').join(',');
  const rows = (await db
    .prepare(
      // El recorte lo hace la base: una respuesta de varios megas no llega entera a la memoria del gateway.
      `SELECT c.id AS claim_id, r.status, r.created_at,
              LEFT(r.payload, ${EVIDENCE_MAX_CHARS}) AS payload, LEFT(r.result, ${EVIDENCE_MAX_CHARS}) AS result, LEFT(r.error, ${EVIDENCE_MAX_CHARS}) AS error,
              GREATEST(LENGTH(r.payload), COALESCE(LENGTH(r.result), 0), COALESCE(LENGTH(r.error), 0)) > ${EVIDENCE_MAX_CHARS} AS truncated
       FROM claims c JOIN agent_earnings e ON e.id = c.earning_id JOIN call_results r ON r.id = e.call_id
       WHERE c.id IN (${marks})`,
    )
    .all(...claimIds)) as Array<{
    claim_id: number;
    payload: string;
    status: string;
    result: string | null;
    error: string | null;
    created_at: number;
    truncated: boolean;
  }>;
  for (const r of rows) {
    out.set(Number(r.claim_id), {
      at: Number(r.created_at),
      status: r.status,
      request: r.payload ?? '',
      response: r.result,
      error: r.error,
      truncated: !!r.truncated,
    });
  }
  return out;
}

/** Un reclamo como lo ve quien lo presentó. */
export interface UserClaimView extends ClaimView {
  stage: ClaimStage;
  decisionTx: DecisionTxView;
}

type ClaimRowWithAnchor = ClaimRow & { anchor_status?: string | null };
const ANCHOR_JOIN = `LEFT JOIN treasury_payments tp ON tp.kind = 'claim-decision' AND tp.ref = c.id::text`;

export async function listClaimsOfUser(userId: number, limit = 50, at = nowS()): Promise<UserClaimView[]> {
  const rows = (await db
    .prepare(`SELECT c.*, tp.status AS anchor_status FROM claims c ${ANCHOR_JOIN} WHERE c.user_id = ? ORDER BY c.id DESC LIMIT ?`)
    .all(userId, limit)) as ClaimRowWithAnchor[];
  return rows.map((c) => ({ ...claimView(c), stage: stageOf(c, at), decisionTx: decisionTxOf(c) }));
}

/** Un reclamo como lo ve el publicador: sin nada que diga quién reclama. */
export interface PublisherClaimView {
  id: number;
  service: string;
  amountBaseUnits: number;
  category: string | null;
  reason: string;
  status: ClaimRow['status'];
  stage: ClaimStage;
  createdAt: number;
  publisherDueAt: number | null;
  publisherResponse: PublisherOutcome | null;
  publisherAmountBaseUnits: number | null;
  publisherNote: string | null;
  publisherRespondedAt: number | null;
  kibaDueAt: number | null;
  /** ¿Todavía puede responder? */
  canRespond: boolean;
  refundedBaseUnits: number;
  /** La explicación de la decisión. */
  note: string | null;
  resolvedAt: number | null;
  decidedBy: string | null;
  summaryRejection: boolean;
  decisionTx: DecisionTxView;
  call: CallEvidence | null;
}

/** Bandeja del publicador: los reclamos de los servicios que publicaba cuando se presentaron. */
export async function listClaimsForPublisher(publisherId: number, limit = 100, at = nowS(), onlyClaimId?: number): Promise<PublisherClaimView[]> {
  const rows = (await db
    .prepare(
      `SELECT c.*, tp.status AS anchor_status FROM claims c ${ANCHOR_JOIN}
       WHERE c.publisher_id = ? AND (?::bigint IS NULL OR c.id = ?)
       ORDER BY (c.status = 'open' AND c.publisher_response IS NULL AND c.publisher_due_at IS NOT NULL) DESC, c.id DESC LIMIT ?`,
    )
    .all(publisherId, onlyClaimId ?? null, onlyClaimId ?? null, limit)) as ClaimRowWithAnchor[];
  const evidence = await evidenceFor(rows.map((c) => Number(c.id)));
  return rows.map((c) => {
    const stage = stageOf(c, at);
    return {
      id: Number(c.id),
      service: c.service,
      amountBaseUnits: Number(c.amount),
      category: c.category ?? null,
      reason: c.reason,
      status: c.status,
      stage,
      createdAt: Number(c.created_at),
      publisherDueAt: num(c.publisher_due_at),
      publisherResponse: publisherOutcome(c),
      publisherAmountBaseUnits: num(c.publisher_amount),
      publisherNote: c.publisher_note ?? null,
      publisherRespondedAt: num(c.publisher_responded_at),
      kibaDueAt: num(c.kiba_due_at),
      canRespond: stage === 'publisher',
      refundedBaseUnits: Number(c.refund_amount),
      note: c.note,
      resolvedAt: num(c.resolved_at),
      decidedBy: c.decided_by ?? null,
      summaryRejection: !!c.summary_rejection,
      decisionTx: decisionTxOf(c),
      call: evidence.get(Number(c.id)) ?? null,
    };
  });
}

/** Un reclamo como lo ve quien decide. */
export interface AdminClaimView extends ClaimView {
  stage: ClaimStage;
  /** Quien reclama es también quien publica el servicio. */
  selfClaim: boolean;
  /** La cuenta que mira es parte del caso: no puede decidirlo. */
  youAreParty: boolean;
  /** Se puede decidir ya. Mientras corre el plazo del publicador solo cabe el rechazo sin más trámite. */
  canDecide: boolean;
  /** Kiba se pasó de su plazo. El reclamo sigue abierto y la ganancia retenida. */
  kibaOverdue: boolean;
  publisherEmail: string | null;
  decisionTx: DecisionTxView;
  /** La transacción lleva varios intentos sin entrar: hay que mirarla a mano. */
  decisionTxStuck: boolean;
  call: CallEvidence | null;
}

/** Cola de administración: primero los abiertos, del más antiguo al más nuevo. */
export async function listClaimsForAdmin(adminId: number | null = null, limit = 100, at = nowS()): Promise<AdminClaimView[]> {
  const rows = (await db
    .prepare(
      `SELECT c.*, u.email, p.email AS publisher_email, tp.status AS anchor_status,
              (SELECT ua.user_id FROM user_agents ua WHERE ua.service = c.service) AS owner_now,
              EXISTS (SELECT 1 FROM agent_earnings e WHERE e.id = c.earning_id AND ${PARTY_BY_WALLET_SQL}) AS paid_me
       FROM claims c JOIN users u ON u.id = c.user_id LEFT JOIN users p ON p.id = c.publisher_id ${ANCHOR_JOIN}
       ORDER BY (c.status = 'open') DESC, CASE WHEN c.status = 'open' THEN c.id END ASC, c.id DESC LIMIT ?`,
    )
    .all(adminId, adminId, limit)) as Array<ClaimRowWithAnchor & { email: string; publisher_email: string | null; owner_now: number | null; paid_me: boolean }>;
  const evidence = await evidenceFor(rows.filter((c) => c.status === 'open').map((c) => Number(c.id)));
  return rows.map((c) => {
    const stage = stageOf(c, at);
    const me = adminId == null ? null : Number(adminId);
    const youAreParty = me != null && (!!c.paid_me || [c.user_id, c.publisher_id, c.owner_now].some((v) => v != null && Number(v) === me));
    return {
      ...claimView(c),
      // A quien es parte del caso no se le dice quién es la otra parte: no lo va a decidir.
      ...(youAreParty ? { userEmail: undefined } : {}),
      stage,
      // Reclamo sobre un servicio propio: quien reclama es la cuenta que responde por esa llamada.
      selfClaim: c.publisher_id != null && Number(c.publisher_id) === Number(c.user_id),
      youAreParty,
      canDecide: stage === 'kiba',
      kibaOverdue: stage === 'kiba' && c.kiba_due_at != null && at > Number(c.kiba_due_at),
      publisherEmail: youAreParty ? null : (c.publisher_email ?? null),
      decisionTx: decisionTxOf(c),
      decisionTxStuck: !c.decision_tx && c.anchor_status === 'stuck',
      call: evidence.get(Number(c.id)) ?? null,
    };
  });
}

// ─── Plazos ─────────────────────────────────────────────────────────────────

/**
 * Marca «no respondió» los reclamos a los que se les acabó el plazo del publicador, y pone a
 * correr el de Kiba. El plazo de Kiba cuenta desde ese vencimiento, no desde que esto corre: si el
 * gateway estuvo caído, no se le regala tiempo a nadie. Devuelve cuántos marcó.
 */
export async function runClaimDeadlines(at = nowS()): Promise<number> {
  return withTransaction(async (tx) => {
    const rows = (await tx
      .prepare(
        `UPDATE claims
         SET publisher_response = 'none', publisher_responded_at = publisher_due_at, kiba_due_at = publisher_due_at + ?
         WHERE status = 'open' AND publisher_response IS NULL AND publisher_due_at IS NOT NULL AND publisher_due_at <= ?
         RETURNING id, publisher_due_at`,
      )
      .all(KIBA_DECISION_HOURS * HOUR_S, at)) as Array<{ id: number; publisher_due_at: number }>;
    for (const r of rows) await event(tx, Number(r.id), 'publisher_none', 'system', null, at, { dueAt: Number(r.publisher_due_at) });
    return rows.length;
  });
}

// ─── Respuesta del publicador ───────────────────────────────────────────────

/** Lo que queda escrito como explicación cuando el publicador acepta la devolución total. */
export const PUBLISHER_ACCEPTED_NOTE = 'El publicador aceptó la devolución total.';

/**
 * El publicador responde un reclamo, una sola vez y dentro de su plazo:
 *   - `accept`: acepta la devolución total. Queda decidida así, sin más trámite.
 *   - `partial`: propone devolver una parte (`amount`, en unidades base) y explica por qué.
 *   - `reject`: no acepta, y explica por qué la llamada se entregó bien.
 */
export async function respondToClaim(
  publisherId: number,
  claimId: number,
  input: { response: unknown; amount?: number; note?: unknown },
  at = nowS(),
): Promise<PublisherClaimView> {
  const response = input.response;
  if (response !== 'accept' && response !== 'partial' && response !== 'reject') {
    throw new ClaimError(400, 'invalid_response', 'respuesta inválida: acepta, propone una parte o no acepta');
  }
  // Al aceptar la explicación es opcional; al proponer una parte o no aceptar, obligatoria.
  const hasNote = typeof input.note === 'string' && input.note.trim() !== '';
  const note = response === 'accept' && !hasNote ? null : writtenText(input.note, 'explica tu respuesta', response === 'accept' ? 1 : CLAIM_TEXT_MIN);
  if (!Number.isSafeInteger(claimId) || claimId <= 0) throw new ClaimError(404, 'not_found', 'ese reclamo no existe');

  // Solo el publicador de ese reclamo lo encuentra. A cualquier otra cuenta se le dice que no existe.
  const claim = (await db.prepare('SELECT * FROM claims WHERE id = ? AND publisher_id = ?').get(claimId, publisherId)) as ClaimRow | undefined;
  if (!claim) throw new ClaimError(404, 'not_found', 'ese reclamo no existe');
  if (claim.status !== 'open') throw new ClaimError(409, 'not_open', 'ese reclamo ya se decidió');
  // Quien reclama no puede ser quien acepta la devolución: un reclamo sobre un servicio propio lo decide Kiba.
  if (Number(claim.user_id) === publisherId) throw new ClaimError(409, 'self_claim', 'es un reclamo sobre un servicio tuyo: lo decide Kiba');
  if (claim.publisher_response === 'none') throw new ClaimError(409, 'deadline_passed', 'el plazo para responder ya pasó');
  if (claim.publisher_response != null) throw new ClaimError(409, 'already_responded', 'ya respondiste este reclamo');
  if (claim.publisher_due_at == null || at >= Number(claim.publisher_due_at)) {
    // Llegó tarde y el trabajo periódico todavía no lo había marcado: queda «no respondió».
    await runClaimDeadlines(at);
    throw new ClaimError(409, 'deadline_passed', 'el plazo para responder ya pasó');
  }

  if (response === 'accept') {
    await resolveClaim(
      null,
      claimId,
      { decision: 'refund', note: PUBLISHER_ACCEPTED_NOTE },
      {
        taken: async (tx, c) => {
          // Con el reclamo ya tomado se vuelve a mirar: otra respuesta pudo entrar entre tanto.
          if (c.publisher_response != null && c.publisher_response !== 'none') throw new ClaimError(409, 'already_responded', 'ya respondiste este reclamo');
          if (c.publisher_response === 'none' || c.publisher_due_at == null || at >= Number(c.publisher_due_at)) {
            throw new ClaimError(409, 'deadline_passed', 'el plazo para responder ya pasó');
          }
          await tx
            .prepare(`UPDATE claims SET publisher_response = 'accepted', publisher_note = ?, publisher_responded_at = ?, decided_by = 'publisher' WHERE id = ?`)
            .run(note, at, claimId);
          await event(tx, claimId, 'publisher_accepted', 'publisher', publisherId, at);
        },
        done: (tx, c) => finishDecision(tx, Number(c.id), at, 'publisher', publisherId),
      },
      at,
    );
    dispatchAnchor(claimId);
  } else {
    let amount: number | null = null;
    if (response === 'partial') {
      amount = input.amount ?? NaN;
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= Number(claim.amount)) {
        throw new ClaimError(400, 'invalid_amount', 'una devolución parcial es mayor que cero y menor que lo que costó la llamada');
      }
    }
    await withTransaction(async (tx) => {
      const updated = await tx
        .prepare(
          `UPDATE claims SET publisher_response = ?, publisher_amount = ?, publisher_note = ?, publisher_responded_at = ?, kiba_due_at = ?
           WHERE id = ? AND publisher_id = ? AND status = 'open' AND publisher_response IS NULL AND publisher_due_at > ?
           RETURNING id`,
        )
        .get(response === 'partial' ? 'partial' : 'rejected', amount, note, at, at + KIBA_DECISION_HOURS * HOUR_S, claimId, publisherId, at);
      // Otra respuesta, la decisión o el vencimiento entraron entre la lectura y esto.
      if (!updated) throw new ClaimError(409, 'already_responded', 'este reclamo ya no espera tu respuesta');
      await event(tx, claimId, response === 'partial' ? 'publisher_partial' : 'publisher_rejected', 'publisher', publisherId, at, amount == null ? undefined : { amount });
    });
  }
  const [view] = await listClaimsForPublisher(publisherId, 1, at, claimId);
  if (!view) throw new ClaimError(404, 'not_found', 'ese reclamo no existe');
  return view;
}

// ─── Decisión ───────────────────────────────────────────────────────────────

export interface DecisionInput {
  decision: unknown;
  /** Monto a devolver, en unidades base. Sin él ni `percent`, se devuelve todo. */
  amount?: number;
  /** Porcentaje de lo reclamado que se devuelve (hasta dos decimales). Se redondea a favor del usuario. */
  percent?: unknown;
  /** La explicación corta que ven el usuario y el publicador. Obligatoria. */
  note: unknown;
  /** Rechazo sin más trámite (sección 8): no espera la respuesta del publicador. */
  summary?: unknown;
}

/** El porcentaje como centésimas enteras (33,33 % → 3333), o lanza. */
function percentHundredths(v: unknown): number {
  // Escrito, solo con cifras y punto decimal: nada de exponentes ni de otras bases.
  const p = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,3}(\.\d{1,2})?$/.test(v.trim()) ? Number(v.trim()) : NaN;
  const hundredths = Math.round(p * 100);
  if (!Number.isFinite(p) || hundredths < 1 || p > 100 || Math.abs(p * 100 - hundredths) > 1e-6) {
    throw new ClaimError(400, 'invalid_percent', 'el porcentaje va de más de 0 a 100, con dos decimales como mucho');
  }
  return hundredths;
}

/**
 * Una cuenta administradora decide un reclamo: lo rechaza, o devuelve todo o una parte.
 *   - La explicación es obligatoria.
 *   - Quien decide no puede ser quien reclama ni quien publica ese servicio.
 *   - Mientras corre el plazo del publicador no se decide, salvo el rechazo sin más trámite.
 *   - Una parte dada en porcentaje se redondea hacia arriba, a favor del usuario.
 */
export async function decideClaim(adminId: number, claimId: number, input: DecisionInput, at = nowS()): Promise<ClaimView> {
  const decision = input.decision;
  if (decision !== 'reject' && decision !== 'refund') throw new ClaimError(400, 'invalid_decision', 'decisión inválida: rechazo o devolución');
  const note = writtenText(input.note, 'explica la decisión');
  const summary = input.summary === true;
  if (summary && decision !== 'reject') throw new ClaimError(400, 'invalid_decision', 'sin más trámite solo se puede rechazar');
  const hasPercent = input.percent !== undefined && input.percent !== null;
  if (decision === 'reject' && (hasPercent || input.amount !== undefined)) {
    throw new ClaimError(400, 'invalid_decision', 'un rechazo no lleva monto');
  }
  if (hasPercent && input.amount !== undefined) throw new ClaimError(400, 'invalid_amount', 'indica el monto o el porcentaje, no los dos');
  const hundredths = hasPercent ? percentHundredths(input.percent) : null;
  if (!Number.isSafeInteger(claimId) || claimId <= 0) throw new ClaimError(404, 'not_found', 'ese reclamo no existe');
  if (!(await db.prepare('SELECT 1 FROM claims WHERE id = ?').get(claimId))) throw new ClaimError(404, 'not_found', 'ese reclamo no existe');

  const view = await resolveClaim(
    adminId,
    claimId,
    { decision, amount: decision === 'refund' ? input.amount : undefined, note },
    {
      taken: async (tx, c) => {
        // Parte del caso: quien reclama, quien responde por el servicio, quien lo tiene hoy en su
        // lista, quien tiene la wallet que era dueña del servicio cuando se hizo la llamada y quien
        // la cobró.
        const owner = (await tx.prepare('SELECT user_id FROM user_agents WHERE service = ?').get(c.service)) as { user_id: number } | undefined;
        const parties = [c.user_id, c.publisher_id, owner?.user_id].filter((v) => v != null).map(Number);
        const paid = await tx
          .prepare(`SELECT 1 FROM agent_earnings e WHERE e.id = ? AND ${PARTY_BY_WALLET_SQL}`)
          .get(c.earning_id, adminId, adminId);
        if (parties.includes(Number(adminId)) || paid) throw new ClaimError(403, 'party_cannot_decide', 'no puedes decidir un reclamo del que eres parte');
        /** ¿Se decide sin esperar la respuesta del publicador? */
        let skipped = false;
        if (c.publisher_response == null && c.publisher_due_at != null) {
          if (at < Number(c.publisher_due_at)) {
            if (!summary) {
              throw new ClaimError(409, 'publisher_deadline_running', 'todavía corre el plazo del publicador para responder: no se puede decidir aún');
            }
            // Sin más trámite es para reclamos repetidos de una misma cuenta (sección 8 de las reglas).
            const others = (await tx.prepare('SELECT COUNT(*)::int AS n FROM claims WHERE user_id = ? AND id <> ?').get(c.user_id, claimId)) as { n: number };
            if (Number(others.n) < SUMMARY_MIN_OTHER_CLAIMS) {
              throw new ClaimError(409, 'summary_not_allowed', 'sin más trámite solo se rechazan reclamos repetidos de una misma cuenta, y esta no tiene otros dos');
            }
            skipped = true;
          } else {
            // El plazo ya venció y el trabajo periódico aún no lo había marcado: queda «no respondió».
            await tx
              .prepare(`UPDATE claims SET publisher_response = 'none', publisher_responded_at = publisher_due_at, kiba_due_at = publisher_due_at + ? WHERE id = ?`)
              .run(KIBA_DECISION_HOURS * HOUR_S, claimId);
            await event(tx, claimId, 'publisher_none', 'system', null, at, { dueAt: Number(c.publisher_due_at) });
          }
        }
        await tx.prepare(`UPDATE claims SET decided_by = 'kiba', summary_rejection = ? WHERE id = ?`).run(skipped, claimId);
      },
      // Proporcional y redondeado hacia arriba: lo que no da un número exacto de unidades se le da al usuario.
      amountOf: hundredths == null ? undefined : (c) => Number((BigInt(c.amount) * BigInt(hundredths) + 9999n) / 10000n),
      done: (tx, c) => finishDecision(tx, Number(c.id), at, 'kiba', adminId),
    },
    at,
  );
  dispatchAnchor(claimId);
  return view;
}

// ─── Los datos públicos de una decisión y su transacción ────────────────────

const ANCHOR_KIND = 'claim-decision';
/** Lo que mueve la transacción de la decisión: la unidad más pequeña, de la cuenta de Kiba a sí misma. */
const ANCHOR_AMOUNT = 1;

/** ¿Cada decisión deja su huella en la red? `CLAIM_ANCHOR=0` lo apaga (las pruebas que no miran eso). */
export function decisionAnchorsEnabled(): boolean {
  return process.env.CLAIM_ANCHOR !== '0';
}

const dayUtc = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
/** Unidades base como monto con sus 7 decimales, sin pasar por números con coma flotante. */
function usdc(units: number): string {
  const v = BigInt(units);
  const base = BigInt(BASE_UNITS_PER_TOKEN);
  return `${v / base}.${(v % base).toString().padStart(String(BASE_UNITS_PER_TOKEN).length - 1, '0')}`;
}

export type PublicPublisherAction = 'accepted' | 'partial' | 'rejected' | 'none' | 'not_asked';
export type PublicDecision = 'rejected' | 'refund_full' | 'refund_partial';

/** Los datos de una decisión que son públicos. Nada más entra en la huella ni en el registro. */
export interface PublicRecord {
  v: 1;
  number: number;
  service: string;
  /** Día en que se presentó y día en que se decidió (UTC), sin hora. */
  filed: string;
  decided: string;
  category: string | null;
  publisher: PublicPublisherAction;
  decision: PublicDecision;
  /** ¿Fue un rechazo sin más trámite, sin esperar al publicador? */
  summary: boolean;
  /** Lo reclamado y lo devuelto, en USDC. */
  claimed: string;
  refunded: string;
  asset: 'USDC';
  rules: string | null;
}

function publicRecordOf(c: ClaimRow): PublicRecord {
  const refunded = Number(c.refund_amount);
  // El orden de los campos es parte del dato: de aquí sale la huella.
  return {
    v: 1,
    number: Number(c.id),
    service: c.service,
    filed: dayUtc(Number(c.created_at)),
    decided: dayUtc(Number(c.resolved_at)),
    category: c.category ?? null,
    // Sin cuenta a la que preguntarle (o en un reclamo sobre un servicio propio) no hubo etapa del publicador.
    publisher: c.publisher_id == null ? 'not_asked' : (c.publisher_response ?? 'not_asked'),
    decision: c.status === 'rejected' ? 'rejected' : refunded >= Number(c.amount) ? 'refund_full' : 'refund_partial',
    summary: !!c.summary_rejection,
    claimed: usdc(Number(c.amount)),
    refunded: usdc(refunded),
    asset: 'USDC',
    rules: c.rules_version ?? null,
  };
}

/** La huella de los datos públicos: SHA-256 del texto exacto que guarda el registro. */
export const recordHashOf = (recordJson: string) => createHash('sha256').update(recordJson, 'utf8').digest('hex');

/**
 * Último paso de toda decisión, dentro de su transacción: fija los datos públicos tal como
 * quedaron, guarda su huella y deja anotada la transacción que la lleva a la red. Esa transacción
 * se envía después: la decisión y la devolución no esperan a la red.
 */
async function finishDecision(tx: Tx, claimId: number, at: number, actor: 'kiba' | 'publisher', actorId: number): Promise<void> {
  const c = (await tx.prepare('SELECT * FROM claims WHERE id = ?').get(claimId)) as ClaimRow;
  const json = JSON.stringify(publicRecordOf(c));
  const hash = recordHashOf(json);
  await tx.prepare('UPDATE claims SET record_json = ?, record_hash = ? WHERE id = ?').run(json, hash, claimId);
  await event(tx, claimId, c.status === 'rejected' ? 'decided_reject' : 'decided_refund', actor, actorId, at, {
    refunded: Number(c.refund_amount),
    ...(c.summary_rejection ? { summary: true } : {}),
  });
  if (decisionAnchorsEnabled()) {
    await queueTreasuryPayment({ kind: ANCHOR_KIND, ref: String(claimId), to: treasuryAddress(), amount: ANCHOR_AMOUNT, memoHash: hash }, tx);
  }
}

// Cuando la transacción queda en la red, su hash se guarda con el reclamo.
onTreasuryPaid(ANCHOR_KIND, async (p) => {
  await withTransaction(async (tx) => {
    const claimId = Number(p.ref);
    const row = await tx.prepare('UPDATE claims SET decision_tx = ? WHERE id = ? AND decision_tx IS NULL RETURNING id').get(p.txHash ?? p.hash, claimId);
    if (row) await event(tx, claimId, 'anchored', 'system', null, nowS(), { tx: p.txHash ?? p.hash });
  });
});

const waiting: number[] = [];
let draining: Promise<void> | null = null;
/**
 * Manda a la red, sin esperar, la transacción de una decisión. Si no entra, la reintenta el
 * trabajo periódico. Salen de a una: por muchas decisiones que haya seguidas, en la cola de la
 * tesorería nunca hay más de una de estas, y lo demás que firma la tesorería no espera detrás.
 */
function dispatchAnchor(claimId: number): void {
  if (!decisionAnchorsEnabled()) return;
  waiting.push(claimId);
  draining ??= (async () => {
    try {
      while (waiting.length > 0) {
        const id = waiting.shift()!;
        try {
          const p = await getTreasuryPayment(ANCHOR_KIND, String(id));
          if (p) await sendTreasuryPayment(p.id);
        } catch (err) {
          console.error(`[arbitraje] transacción de la decisión del reclamo ${id}:`, (err as Error).message);
        }
      }
    } finally {
      draining = null;
    }
  })();
}
/** Espera a que terminen los envíos en curso (pruebas y apagado ordenado). */
export async function decisionAnchorsIdle(): Promise<void> {
  while (draining) await draining;
}

/** Cada cuánto se vuelve a intentar una transacción de decisión que agotó sus intentos. */
const ANCHOR_RETRY_S = 3600;
/**
 * Repara las transacciones de decisión que quedaron sin terminar:
 *   - La transacción entró pero el aviso se perdió (el proceso cayó en medio): el hash está en
 *     el pago y se copia al reclamo.
 *   - Agotó sus intentos porque la red estuvo caída un rato: se vuelve a intentar cada hora. Un
 *     pago en ese estado no tiene nada suyo en la red, así que rearmarlo no duplica nada.
 */
export async function mendDecisionAnchors(at = nowS()): Promise<{ recovered: number; rearmed: number }> {
  const recovered = await withTransaction(async (tx) => {
    const rows = (await tx
      .prepare(
        `UPDATE claims c SET decision_tx = COALESCE(p.tx_hash, p.hash)
         FROM treasury_payments p
         WHERE p.kind = ? AND p.ref = c.id::text AND p.status = 'done' AND p.updated_at <= ?
           AND COALESCE(p.tx_hash, p.hash) IS NOT NULL AND c.decision_tx IS NULL
         RETURNING c.id, c.decision_tx`,
      )
      // Con un par de minutos de margen: el aviso normal de un pago recién hecho llega solo.
      .all(ANCHOR_KIND, at - 120)) as Array<{ id: number; decision_tx: string }>;
    for (const r of rows) await event(tx, Number(r.id), 'anchored', 'system', null, at, { tx: r.decision_tx, recovered: true });
    return rows.length;
  });
  const rearmed = (await db
    .prepare(`UPDATE treasury_payments SET status = 'failed', attempts = 0, updated_at = ? WHERE kind = ? AND status = 'stuck' AND updated_at <= ? RETURNING id`)
    .all(at, ANCHOR_KIND, at - ANCHOR_RETRY_S)) as unknown[];
  return { recovered, rearmed: rearmed.length };
}

/** Trabajo periódico del arbitraje: los plazos y las transacciones de decisión sin terminar. */
export async function runArbitrationJob(at = nowS()): Promise<void> {
  await runClaimDeadlines(at);
  await mendDecisionAnchors(at);
}

// ─── Registro público ───────────────────────────────────────────────────────

export interface EscrowLink {
  /**
   * `held`: la ganancia sigue retenida. `released`: se liberó al publicador. `split`: se repartió
   * entre el publicador y lo devuelto. `void`: todo se devolvió antes de fondear, no hubo escrow.
   * `pending`: todavía no entra a un escrow. `none`: esa ganancia no pasó por una retención.
   */
  status: 'held' | 'released' | 'split' | 'void' | 'pending' | 'none';
  contract?: string;
  url?: string;
  /** Día en que se liberó o se repartió (UTC). */
  day?: string;
}

export interface PublicDecisionRow {
  number: number;
  service: string;
  filed: string;
  decided: string;
  category: string | null;
  /** null en una decisión anterior al arbitraje: no hubo etapa del publicador. */
  publisher: PublicPublisherAction | null;
  decision: PublicDecision;
  summary: boolean;
  claimed: string;
  refunded: string;
  asset: 'USDC';
  rules: string | null;
  /** El texto exacto del que sale la huella; null en una decisión anterior a este registro. */
  record: string | null;
  recordHash: string | null;
  decisionTx: DecisionTxView;
  escrow: EscrowLink;
}

const explorerContractUrl = (contract: string) => explorerTxUrl('').replace(/\/tx\/$/, `/contract/${contract}`);

function escrowLinkOf(h: { hold_status: string | null; escrow_id: string | null; released_at: number | null; has_hold: boolean }): EscrowLink {
  if (!h.has_hold) return { status: 'pending' };
  if (h.hold_status === 'void') return { status: 'void' };
  // Con Trustless Work la retención es un tramo (`contrato#tramo`): se enlaza el contrato.
  const contract = h.escrow_id ? h.escrow_id.split('#')[0] : undefined;
  const link = contract ? { contract, url: explorerContractUrl(contract) } : {};
  if (h.hold_status === 'released') return { status: 'released', ...link, ...(h.released_at ? { day: dayUtc(Number(h.released_at)) } : {}) };
  if (h.hold_status === 'resolved') return { status: 'split', ...link, ...(h.released_at ? { day: dayUtc(Number(h.released_at)) } : {}) };
  if (h.hold_status === 'held' || h.hold_status === 'releasing') return { status: 'held', ...link };
  return { status: 'pending' };
}

export const PUBLIC_PAGE_SIZE = 20;
export const PUBLIC_PAGE_SIZE_MAX = 50;

/**
 * El registro público: los reclamos ya decididos, del más reciente al más antiguo. Se lee sin
 * sesión. Cada fila sale de los datos que se fijaron al decidir; lo único que cambia después son
 * sus dos enlaces (la transacción de la decisión, cuando entra a la red, y el escrow, cuando la
 * retención se libera o se reparte).
 */
export async function publicDecisions(opts: { page?: number; pageSize?: number } = {}): Promise<{
  rulesVersion: string;
  page: number;
  pageSize: number;
  total: number;
  decisions: PublicDecisionRow[];
}> {
  const pageSize = Math.min(PUBLIC_PAGE_SIZE_MAX, Math.max(1, Math.floor(opts.pageSize ?? PUBLIC_PAGE_SIZE) || PUBLIC_PAGE_SIZE));
  const page = Math.min(100_000, Math.max(1, Math.floor(opts.page ?? 1) || 1));
  const total = Number(((await db.prepare(`SELECT COUNT(*)::bigint AS total FROM claims WHERE status <> 'open'`).get()) as { total: number }).total);
  const rows = (await db
    .prepare(
      `SELECT c.*, tp.status AS anchor_status, e.settled_at AS earning_settled_at, e.hold_id,
              (e.amount_lamports - e.refunded) AS earning_left,
              h.status AS hold_status, h.escrow_id AS hold_escrow_id, h.released_at AS hold_released_at
       FROM claims c ${ANCHOR_JOIN}
       LEFT JOIN agent_earnings e ON e.id = c.earning_id
       LEFT JOIN earning_holds h ON h.id = e.hold_id
       WHERE c.status <> 'open'
       ORDER BY c.resolved_at DESC, c.id DESC LIMIT ? OFFSET ?`,
    )
    .all(pageSize, (page - 1) * pageSize)) as Array<
    ClaimRowWithAnchor & {
      earning_settled_at: number | null;
      earning_left: number | null;
      hold_id: number | null;
      hold_status: string | null;
      hold_escrow_id: string | null;
      hold_released_at: number | null;
    }
  >;
  const decisions = rows.map((c): PublicDecisionRow => {
    // Con datos fijados, la fila es exactamente lo que entró en la huella. Sin ellos (una decisión
    // anterior a este registro) se arma con lo que hay, y se dice que no lleva transacción propia.
    const fixed = c.record_json ? (JSON.parse(c.record_json) as PublicRecord) : null;
    const r = fixed ?? publicRecordOf(c);
    // Sin retención todavía: si ya se devolvió todo no va a haber escrow; si se pagó por otra vía
    // tampoco; si no, está por entrar a uno.
    const escrow: EscrowLink =
      c.hold_id == null
        ? { status: c.earning_left != null && Number(c.earning_left) <= 0 ? 'void' : c.earning_settled_at != null ? 'none' : 'pending' }
        : escrowLinkOf({ hold_status: c.hold_status, escrow_id: c.hold_escrow_id, released_at: c.hold_released_at, has_hold: true });
    return {
      number: r.number,
      service: r.service,
      filed: r.filed,
      decided: r.decided,
      category: r.category,
      publisher: fixed ? r.publisher : null,
      decision: r.decision,
      summary: !!r.summary,
      claimed: r.claimed,
      refunded: r.refunded,
      asset: 'USDC',
      rules: r.rules,
      record: c.record_json ?? null,
      recordHash: c.record_hash ?? null,
      decisionTx: decisionTxOf(c),
      escrow,
    };
  });
  return { rulesVersion: RULES_VERSION, page, pageSize, total, decisions };
}
