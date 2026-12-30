/**
 * Cotizaciones y límite de confirmación.
 *
 * Antes de pagar una llamada, el asistente pide su precio (`createQuote`) y se lo dice a la persona.
 * La cotización vale para ese pedido, esa cuenta y esa conexión, dura unos minutos y se usa una sola
 * vez. La llamada que la trae paga exactamente lo cotizado, ni más ni menos.
 *
 * Por encima del límite de confirmación de la cuenta, la llamada no se paga hasta que la persona
 * diga que sí. El límite lo pone la persona desde el panel: uno general y, si quiere, otro para un
 * servicio concreto, que manda sobre el general. Quien no puso el suyo usa el valor por defecto
 * (CONFIRM_LIMIT_DEFAULT_USD).
 *
 * La persona contesta en la conversación y el asistente trae la respuesta (`confirmed`). Kiba no ve
 * esa conversación: comprueba que hubo una cotización con ese precio y deja anotado cuándo se
 * confirmó y por qué conexión, pero no puede probar que la persona contestó. Lo que sí cierra Kiba,
 * diga lo que diga el asistente, es el total del día (limits.ts).
 *
 * No piden confirmación:
 *   - la persona desde el panel (sin conexión): es ella quien pulsa;
 *   - lo que un servicio paga a otro mientras sirve la llamada de OTRA cuenta: ahí no hay nadie a
 *     quien preguntarle, y lo frena el límite diario de su publicador.
 */
import { createHash, randomBytes } from 'node:crypto';
import { ASSET_USD_RATE, BASE_UNITS_PER_TOKEN } from './chain';
import { isConnectionId, type ConnectionId } from './connections';
import { db, withTransaction, type Tx } from './db';
import { fmtUsd } from './limits';

const nowS = () => Math.floor(Date.now() / 1000);

/** El límite de confirmación más alto que se puede poner (USD por llamada). */
export const CONFIRM_LIMIT_MAX_USD = 1000;
/** Límite de una cuenta que no puso el suyo, si CONFIRM_LIMIT_DEFAULT_USD no dice otra cosa. */
const CONFIRM_LIMIT_FALLBACK_USD = 0.1;
/** Cuánto dura una cotización, si QUOTE_TTL_SECONDS no dice otra cosa (segundos). */
const QUOTE_TTL_FALLBACK_S = 300;
const QUOTE_TTL_MIN_S = 10;
const QUOTE_TTL_MAX_S = 3600;
/** Las cotizaciones que nadie usó se borran pasado este tiempo. Las usadas y las rechazadas se quedan. */
const UNUSED_KEEP_S = 86_400;

const toLamports = (usd: number) => Math.round((usd / ASSET_USD_RATE) * BASE_UNITS_PER_TOKEN);
const toUsd = (lamports: number) => (lamports / BASE_UNITS_PER_TOKEN) * ASSET_USD_RATE;

// ─── Configuración ──────────────────────────────────────────────────────────

/** Un número del entorno: su valor, o el de reserva y por qué no vale. */
function numberFromEnv(name: string, fallback: number, min: number, max: number): { value: number; problem: string | null } {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return { value: fallback, problem: null };
  const n = Number(raw);
  if (Number.isFinite(n) && n >= min && n <= max) return { value: n, problem: null };
  return { value: fallback, problem: `${name}="${raw}" no es un número entre ${min} y ${max} (con punto decimal): se usa ${fallback}` };
}

const defaultLimit = () => numberFromEnv('CONFIRM_LIMIT_DEFAULT_USD', CONFIRM_LIMIT_FALLBACK_USD, 0, CONFIRM_LIMIT_MAX_USD);
const ttl = () => numberFromEnv('QUOTE_TTL_SECONDS', QUOTE_TTL_FALLBACK_S, QUOTE_TTL_MIN_S, QUOTE_TTL_MAX_S);

/** Se lee en cada llamada: el umbral se puede cambiar sin tocar el código. */
export function defaultConfirmLimitLamports(): number {
  return toLamports(defaultLimit().value);
}
export function quoteTtlSeconds(): number {
  return Math.floor(ttl().value);
}
/** Avisos para quien arranca el servidor: variables puestas con un valor que no vale. */
export function quoteConfigProblems(): string[] {
  return [defaultLimit().problem, ttl().problem].filter((p): p is string => p !== null);
}

// ─── Errores ────────────────────────────────────────────────────────────────

/** Lo que empieza todo mensaje de este módulo: reputation.ts lo usa para no culpar al servicio. */
export const CONFIRM_MESSAGE_PREFIX = 'confirmación necesaria';
export const QUOTE_MESSAGE_PREFIX = 'cotización';

export type QuoteErrorCode =
  | 'quote_not_found'
  | 'quote_expired'
  | 'quote_used'
  | 'quote_declined'
  | 'quote_mismatch'
  | 'quote_price_changed'
  | 'invalid_confirmation';

/** La cotización que trae la llamada no sirve. La llamada no se hizo y no se cobró nada. */
export class QuoteError extends Error {
  constructor(
    readonly code: QuoteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'QuoteError';
  }
}

/** De dónde sale el límite que se aplicó: el de ese servicio, el general de la cuenta o el valor por defecto. */
export type ConfirmScope = 'service' | 'account' | 'default';

/** El precio pasa del límite de confirmación y la persona todavía no dijo que sí. No se cobró nada. */
export class ConfirmationRequiredError extends Error {
  readonly code = 'confirmation_required';
  constructor(
    readonly quote: Quote,
    readonly limit: { lamports: number; scope: ConfirmScope },
    now = nowS(),
  ) {
    const which = limit.scope === 'service' ? 'el límite de confirmación de este servicio' : 'el límite de confirmación de la cuenta';
    super(
      `${CONFIRM_MESSAGE_PREFIX}: esta llamada a «${quote.service}» cuesta ${fmtUsd(quote.lamports)} USD y ${which} es ${fmtUsd(limit.lamports)} USD. ` +
        `No se cobró nada. Dile el precio a la persona, pregúntale si lo acepta y espera su respuesta: no contestes por ella. ` +
        `Si acepta, repite la misma llamada con quoteId "${quote.id}" y confirmed true; si no, con confirmed false. ` +
        `La cotización vence en ${Math.max(1, Math.ceil((quote.expiresAt - now) / 60))} min.`,
    );
    this.name = 'ConfirmationRequiredError';
  }
}

/** Un rechazo de este módulo, antes de cobrar. */
export function isQuoteRefusal(err: unknown): err is QuoteError | ConfirmationRequiredError {
  return err instanceof QuoteError || err instanceof ConfirmationRequiredError;
}
/** Lo mismo cuando el rechazo llega como texto. */
export function isQuoteRefusalText(text: string): boolean {
  return text.startsWith(CONFIRM_MESSAGE_PREFIX) || text.startsWith(QUOTE_MESSAGE_PREFIX);
}

// ─── La cotización ──────────────────────────────────────────────────────────

export type QuoteStatus = 'open' | 'used' | 'declined';

export interface Quote {
  id: string;
  service: string;
  /** Lo que paga la persona si usa esta cotización. */
  lamports: number;
  payTo: string;
  createdAt: number;
  expiresAt: number;
}

interface QuoteRow {
  id: string;
  user_id: number;
  connection_id: string | null;
  service: string;
  payload_hash: string;
  amount: number;
  pay_to: string;
  status: QuoteStatus;
  created_at: number;
  expires_at: number;
}

const rowQuote = (r: QuoteRow): Quote => ({
  id: r.id,
  service: r.service,
  lamports: Number(r.amount),
  payTo: r.pay_to,
  createdAt: Number(r.created_at),
  expiresAt: Number(r.expires_at),
});

/** JSON con las claves de cada objeto en orden: el mismo pedido escrito en otro orden es el mismo pedido. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
/** Huella del pedido: lo que se cotizó es lo que se llama. */
export function payloadHash(payload: unknown): string {
  // El viaje por JSON deja el pedido como lo recibe el servicio (sin `undefined`).
  const plain: unknown = JSON.parse(JSON.stringify(payload ?? {}));
  return createHash('sha256').update(canonicalJson(plain)).digest('hex');
}

export interface QuoteRequest {
  userId: number;
  connectionId: ConnectionId;
  service: string;
  payload: unknown;
}

function checkConnection(connectionId: unknown): ConnectionId {
  const c = connectionId ?? null;
  if (!isConnectionId(c)) throw new Error('conexión inválida: no se cotizó ni se cobró nada');
  return c;
}

/** Guarda el precio de un pedido. `lamports` es lo que paga la persona, con la comisión si la hay. */
export async function createQuote(req: QuoteRequest & { lamports: number; payTo: string }, now = nowS()): Promise<Quote> {
  if (!Number.isSafeInteger(req.lamports) || req.lamports < 0) throw new Error(`monto inválido para cotizar: ${req.lamports}`);
  const connectionId = checkConnection(req.connectionId);
  const id = `quo_${randomBytes(12).toString('hex')}`;
  await db
    .prepare(`DELETE FROM call_quotes WHERE user_id = ? AND status = 'open' AND expires_at < ?`)
    .run(req.userId, now - UNUSED_KEEP_S)
    .catch(() => undefined);
  const row = await db
    .prepare(
      `INSERT INTO call_quotes (id, user_id, connection_id, service, payload_hash, amount, pay_to, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING *`,
    )
    .get<QuoteRow>(id, req.userId, connectionId, req.service, payloadHash(req.payload), req.lamports, req.payTo, now, now + quoteTtlSeconds());
  return rowQuote(row!);
}

/** Una cotización abierta de esa cuenta y esa conexión, con su fila tomada. Lanza si no sirve. */
async function openQuote(tx: Tx, req: { userId: number; connectionId: ConnectionId; quoteId: string }, now: number): Promise<QuoteRow> {
  const row = /^quo_[0-9a-f]{24}$/.test(req.quoteId)
    ? await tx.prepare('SELECT * FROM call_quotes WHERE id = ? AND user_id = ? FOR UPDATE').get<QuoteRow>(req.quoteId, req.userId)
    : undefined;
  // La de otra conexión se trata igual que la que no existe: no se dice que está ahí.
  if (!row || (row.connection_id ?? null) !== checkConnection(req.connectionId)) {
    throw new QuoteError('quote_not_found', `${QUOTE_MESSAGE_PREFIX} no encontrada: ese quoteId no existe para esta conexión. No se cobró nada. Pide otra con quote_agent.`);
  }
  if (row.status === 'used') {
    throw new QuoteError('quote_used', `${QUOTE_MESSAGE_PREFIX} ya usada: cada una sirve para una sola llamada. Esta vez no se cobró nada. Si necesitas repetirla, pide otra con quote_agent.`);
  }
  if (row.status === 'declined') {
    throw new QuoteError('quote_declined', `${QUOTE_MESSAGE_PREFIX} rechazada: la persona dijo que no a este precio. No se cobró nada.`);
  }
  if (now >= Number(row.expires_at)) {
    throw new QuoteError('quote_expired', `${QUOTE_MESSAGE_PREFIX} vencida: el precio ya no vale. No se cobró nada. Pide otra con quote_agent y dile el precio nuevo a la persona.`);
  }
  return row;
}

/** Lo que una llamada paga: el monto y el destinatario que se cotizaron. */
export interface ClaimedQuote {
  id: string;
  lamports: number;
  payTo: string;
  expiresAt: number;
}

/**
 * Usa una cotización para una llamada. Comprueba que es de esa cuenta, esa conexión y ese pedido,
 * que no venció ni se usó, y que la persona dijo que sí si el precio pasa del límite de confirmación
 * que la cuenta tiene AHORA (no el que tenía al cotizar). Si algo falla, lanza y no se cobra nada.
 *
 * Toma la fila mientras mira y escribe: dos llamadas simultáneas con la misma cotización pagan una vez.
 */
export async function claimQuote(
  req: QuoteRequest & { quoteId: string; confirmed?: boolean; callId?: string; parentId?: string | null },
  now?: number,
): Promise<ClaimedQuote> {
  return withTransaction(async (tx) => {
    const at = now ?? nowS();
    const row = await openQuote(tx, req, at);
    if (row.service !== req.service || row.payload_hash !== payloadHash(req.payload)) {
      throw new QuoteError('quote_mismatch', `${QUOTE_MESSAGE_PREFIX} de otro pedido: se cotizó otro servicio u otros datos. No se cobró nada. Pide el precio de este pedido con quote_agent.`);
    }
    const quote = rowQuote(row);
    const limit = await confirmLimitFor(req.userId, req.service, tx);
    const needs = quote.lamports > limit.lamports && (await asksPerson(req, tx));
    if (needs && req.confirmed !== true) throw new ConfirmationRequiredError(quote, limit, at);
    await tx
      .prepare(`UPDATE call_quotes SET status = 'used', settled_at = ?, call_id = ?, confirm_limit = ?, confirmed_at = ? WHERE id = ?`)
      .run(at, req.callId ?? null, limit.lamports, needs ? at : null, quote.id);
    return { id: quote.id, lamports: quote.lamports, payTo: quote.payTo, expiresAt: quote.expiresAt };
  });
}

/** La persona dijo que no: la cotización se cierra y no se cobra nada. */
export async function declineQuote(req: { userId: number; connectionId: ConnectionId; quoteId: string }, now?: number): Promise<Quote> {
  return withTransaction(async (tx) => {
    const at = now ?? nowS();
    const row = await openQuote(tx, req, at);
    await tx.prepare(`UPDATE call_quotes SET status = 'declined', settled_at = ? WHERE id = ?`).run(at, row.id);
    return rowQuote(row);
  });
}

/**
 * ¿Hay una persona a quien preguntarle, y no es ella misma quien llama?
 *
 * Una llamada hija (con `parentId`) solo se libra si la madre es de otra cuenta: es un servicio
 * atendiendo a un cliente. Dentro de una misma cuenta no vale, porque un asistente ve el id de sus
 * llamadas en curso y podría señalar una como madre para saltarse la pregunta.
 */
async function asksPerson(
  req: { userId: number; connectionId: ConnectionId; parentId?: string | null },
  q: Pick<Tx, 'prepare'> = db,
): Promise<boolean> {
  if ((req.connectionId ?? null) === null) return false;
  if (!req.parentId) return true;
  const parent = await q.prepare('SELECT user_id FROM call_results WHERE id = ?').get<{ user_id: number }>(req.parentId);
  return !parent || Number(parent.user_id) === req.userId;
}

/**
 * Para una llamada que llega sin cotización: si su precio pasa del límite de confirmación, guarda la
 * cotización y lanza `ConfirmationRequiredError` con ella. Si no pasa, no hace nada.
 */
export async function requireConfirmation(req: QuoteRequest & { lamports: number; payTo: string; parentId?: string | null }): Promise<void> {
  if (req.lamports === 0 || !(await asksPerson(req))) return;
  const limit = await confirmLimitFor(req.userId, req.service);
  if (req.lamports <= limit.lamports) return;
  throw new ConfirmationRequiredError(await createQuote(req), limit);
}

// ─── Lo que trae la llamada ─────────────────────────────────────────────────

/** `quoteId` y `confirmed` tal como llegan de fuera. Lanza si no tienen sentido, antes de hacer nada. */
export function parseQuoteFields(input: { quoteId?: unknown; confirmed?: unknown }): { quoteId?: string; confirmed?: boolean } {
  const { quoteId, confirmed } = input;
  const bad = (message: string) => new QuoteError('invalid_confirmation', `${QUOTE_MESSAGE_PREFIX} inválida: ${message}. No se cobró nada.`);
  if (quoteId !== undefined && (typeof quoteId !== 'string' || !quoteId)) throw bad('quoteId tiene que ser el texto que devolvió quote_agent');
  // Nada de "true" como texto: un sí se dice con un booleano.
  if (confirmed !== undefined && typeof confirmed !== 'boolean') throw bad('confirmed tiene que ser true o false');
  if (confirmed !== undefined && quoteId === undefined) throw bad('confirmed solo vale junto al quoteId del precio que la persona vio');
  return { quoteId: quoteId as string | undefined, confirmed };
}

// ─── El límite de confirmación ──────────────────────────────────────────────

/** El límite que vale para un servicio: el suyo, si lo tiene; si no, el general; si no, el valor por defecto. */
export async function confirmLimitFor(
  userId: number,
  service: string,
  q: Pick<Tx, 'prepare'> = db,
): Promise<{ lamports: number; scope: ConfirmScope }> {
  const row = await q
    .prepare(
      `SELECT u.confirm_limit_lamports AS account, c.limit_lamports AS service
         FROM users u LEFT JOIN confirm_limits c ON c.user_id = u.id AND c.service = ?
        WHERE u.id = ?`,
    )
    .get<{ account: number | null; service: number | null }>(service, userId);
  if (!row) throw new Error('user not found');
  if (row.service != null) return { lamports: Number(row.service), scope: 'service' };
  if (row.account != null) return { lamports: Number(row.account), scope: 'account' };
  return { lamports: defaultConfirmLimitLamports(), scope: 'default' };
}

/** Un valor que no se acepta como límite de confirmación. */
export class ConfirmLimitInputError extends Error {
  readonly code = 'invalid_confirm_limit';
}

/** USD escritos por la persona → unidades base. null = quitar el límite propio. 0 = preguntar siempre. */
export function parseConfirmLimitUsd(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfirmLimitInputError('el límite de confirmación tiene que ser un número en USD, o null para quitarlo');
  }
  if (value < 0) throw new ConfirmLimitInputError('el límite de confirmación no puede ser negativo');
  if (value > CONFIRM_LIMIT_MAX_USD) throw new ConfirmLimitInputError(`el límite de confirmación no puede pasar de ${CONFIRM_LIMIT_MAX_USD} USD`);
  const lamports = toLamports(value);
  if (value > 0 && lamports === 0) throw new ConfirmLimitInputError('el límite de confirmación es demasiado pequeño: escribe 0 para que se pregunte siempre');
  return lamports;
}

const SERVICE_MAX = 200;
/** Cuántos servicios con límite propio puede tener una cuenta. */
const SERVICES_MAX = 200;

export async function setConfirmLimit(userId: number, lamports: number | null): Promise<void> {
  const r = await db.prepare('UPDATE users SET confirm_limit_lamports = ? WHERE id = ?').run(lamports, userId);
  if (r.changes === 0) throw new Error('user not found');
}

export async function setServiceConfirmLimit(userId: number, service: string, lamports: number | null, now = nowS()): Promise<void> {
  if (!service || service.length > SERVICE_MAX) throw new ConfirmLimitInputError('servicio inválido');
  if (lamports === null) {
    await db.prepare('DELETE FROM confirm_limits WHERE user_id = ? AND service = ?').run(userId, service);
    return;
  }
  const n = await db.prepare('SELECT COUNT(*) AS n FROM confirm_limits WHERE user_id = ? AND service <> ?').get<{ n: number }>(userId, service);
  if (Number(n?.n ?? 0) >= SERVICES_MAX) throw new ConfirmLimitInputError(`no puede haber más de ${SERVICES_MAX} servicios con límite propio`);
  await db
    .prepare(
      `INSERT INTO confirm_limits (user_id, service, limit_lamports, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, service) DO UPDATE SET limit_lamports = EXCLUDED.limit_lamports, updated_at = EXCLUDED.updated_at`,
    )
    .run(userId, service, lamports, now);
}

/** Lo que responde /v1/confirm-limits. */
export async function confirmLimitsDto(userId: number): Promise<Record<string, unknown>> {
  const user = await db.prepare('SELECT confirm_limit_lamports FROM users WHERE id = ?').get<{ confirm_limit_lamports: number | null }>(userId);
  if (!user) throw new Error('user not found');
  const rows = await db
    .prepare('SELECT service, limit_lamports FROM confirm_limits WHERE user_id = ? ORDER BY service')
    .all<{ service: string; limit_lamports: number }>(userId);
  const own = user.confirm_limit_lamports;
  return {
    confirm_limit_usd: toUsd(own == null ? defaultConfirmLimitLamports() : Number(own)),
    is_default: own == null,
    default_usd: toUsd(defaultConfirmLimitLamports()),
    services: rows.map((r) => ({ service: r.service, confirm_limit_usd: toUsd(Number(r.limit_lamports)) })),
  };
}

// ─── Lo que se responde ─────────────────────────────────────────────────────

/** La cotización para el asistente: el precio, si hay que preguntar y qué sigue. */
export async function quoteDto(req: { userId: number; connectionId: ConnectionId }, q: Quote, now = nowS()): Promise<Record<string, unknown>> {
  const limit = await confirmLimitFor(req.userId, q.service);
  const needs = q.lamports > limit.lamports && (await asksPerson(req));
  return {
    quoteId: q.id,
    service: q.service,
    price: { baseUnits: q.lamports, usd: toUsd(q.lamports) },
    expiresAt: q.expiresAt,
    expiresInSeconds: Math.max(0, q.expiresAt - now),
    confirmationRequired: needs,
    confirmLimitUsd: toUsd(limit.lamports),
    confirmLimitScope: limit.scope,
    nextStep: needs
      ? `Este precio pasa del límite de confirmación. Dile a la persona que cuesta ${fmtUsd(q.lamports)} USD, pregúntale si lo acepta y espera su respuesta: no contestes por ella. Si acepta, llama con este quoteId y confirmed true; si no, con confirmed false.`
      : `Dile a la persona que cuesta ${fmtUsd(q.lamports)} USD y llama con este quoteId. No hace falta esperar su confirmación.`,
  };
}

/** Cuerpo de la respuesta cuando falta la confirmación: el texto y los números, para quien no lee prosa. */
export function confirmationBody(err: ConfirmationRequiredError): Record<string, unknown> {
  return {
    code: err.code,
    quoteId: err.quote.id,
    service: err.quote.service,
    price: { baseUnits: err.quote.lamports, usd: toUsd(err.quote.lamports) },
    confirmLimitUsd: toUsd(err.limit.lamports),
    confirmLimitScope: err.limit.scope,
    expiresAt: err.quote.expiresAt,
  };
}

/** Respuesta a un «no»: la cotización quedó cerrada. */
export function declinedDto(q: Quote): Record<string, unknown> {
  return {
    status: 'declined',
    quoteId: q.id,
    service: q.service,
    price: { baseUnits: q.lamports, usd: toUsd(q.lamports) },
    message: 'La persona no aceptó el precio. La llamada no se hizo y no se cobró nada.',
  };
}

/** Las cotizaciones de una cuenta que se usaron o se rechazaron, con lo cotizado y lo cobrado. */
export async function listQuotes(userId: number, limit = 50): Promise<Array<Record<string, unknown>>> {
  const rows = await db
    .prepare(
      `SELECT q.id, q.service, q.amount, q.status, q.created_at, q.settled_at, q.confirmed_at, q.confirm_limit, q.call_id,
              r.status AS call_status, r.cost_lamports
         FROM call_quotes q LEFT JOIN call_results r ON r.id = q.call_id
        WHERE q.user_id = ? AND q.status <> 'open'
        ORDER BY q.settled_at DESC, q.id DESC LIMIT ?`,
    )
    .all<{
      id: string;
      service: string;
      amount: number;
      status: QuoteStatus;
      created_at: number;
      settled_at: number;
      confirmed_at: number | null;
      confirm_limit: number | null;
      call_id: string | null;
      call_status: string | null;
      cost_lamports: number | null;
    }>(userId, Math.min(Math.max(1, Math.floor(limit) || 50), 500));
  return rows.map((r) => ({
    quoteId: r.id,
    service: r.service,
    status: r.status,
    quotedUsd: toUsd(Number(r.amount)),
    // null mientras la llamada sigue en curso. Si falló o se rechazó, no costó nada.
    chargedUsd: r.status === 'declined' || r.call_status === 'error' ? 0 : r.cost_lamports == null ? null : toUsd(Number(r.cost_lamports)),
    confirmLimitUsd: r.confirm_limit == null ? null : toUsd(Number(r.confirm_limit)),
    quotedAt: r.created_at,
    settledAt: r.settled_at,
    confirmedAt: r.confirmed_at,
    resultId: r.call_id,
  }));
}
