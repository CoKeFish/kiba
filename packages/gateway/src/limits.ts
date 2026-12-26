/**
 * Límite diario de gasto de una cuenta.
 *
 * Cada cuenta tiene un tope de lo que puede gastar en llamadas en un día. Kiba lo comprueba antes
 * de cobrar, en todas las formas de pago: créditos, el depósito desde la wallet, las APIs externas
 * de pago y las llamadas que un servicio le hace a otro (que se cobran a la cuenta de su
 * publicador). No depende del asistente: una llamada que no cabe se rechaza sin cobrar.
 *
 *   - El día es el día calendario en UTC: el gasto vuelve a cero a las 00:00 UTC.
 *   - Una cuenta sin límite propio usa el valor por defecto (DAILY_LIMIT_DEFAULT_USD, 1 USD).
 *   - Cuenta lo que se le cobra a la cuenta por una llamada, con la comisión si la hay. Una llamada
 *     de precio 0 no cuenta. Una llamada que falla y se devuelve tampoco.
 *
 * Cómo se lleva la cuenta: antes de cobrar, la llamada aparta su precio del día
 * (`spend_reservations`, estado `held`). Apartar toma la fila del usuario, suma lo apartado y lo
 * confirmado de ese día y solo entra si cabe: dos llamadas simultáneas no pueden colarse, paguen
 * con créditos o con el depósito. Después el cupo sigue al dinero:
 *
 *   - se cobró y el servicio respondió  → `confirmSpend` (queda `confirmed`);
 *   - no se cobró, o se cobró y se devolvió → `releaseSpend` (queda `released` y deja de contar).
 *
 * Si el proceso se cae a mitad, lo apartado sigue contando ese día. Es a propósito: ante la duda
 * se cuenta de más, nunca de menos.
 */
import { ASSET_USD_RATE, BASE_UNITS_PER_TOKEN } from './chain';
import { isConnectionId, type ConnectionId } from './connections';
import { db, withTransaction, type Tx } from './db';

const DAY_S = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const DASHBOARD_URL = (process.env.PUBLIC_DASHBOARD_URL || 'http://localhost:3020').replace(/\/+$/, '');

/** El límite más alto que se le puede poner a una cuenta (USD por día). */
export const DAILY_LIMIT_MAX_USD = 1000;
/** Límite de una cuenta que no fijó el suyo, si DAILY_LIMIT_DEFAULT_USD no dice otra cosa (USD por día). */
const DAILY_LIMIT_FALLBACK_USD = 1;

/** USD → unidades base, al entero más cercano (un límite escrito por una persona, no un cobro). */
function toLamports(usd: number): number {
  return Math.round((usd / ASSET_USD_RATE) * BASE_UNITS_PER_TOKEN);
}
function toUsd(lamports: number): number {
  return (lamports / BASE_UNITS_PER_TOKEN) * ASSET_USD_RATE;
}

/** Monto en USD para leer: dos decimales como mínimo y hasta siete si hacen falta. */
export function fmtUsd(lamports: number): string {
  const s = toUsd(lamports).toFixed(7).replace(/0+$/, '');
  const [int, dec = ''] = s.split('.');
  return `${int}.${dec.padEnd(2, '0')}`;
}

// ─── Configuración ──────────────────────────────────────────────────────────

/**
 * `enforce` (por defecto): la llamada que no cabe se rechaza. `observe`: se lleva la cuenta y se
 * registra lo que se habría rechazado, pero no se rechaza. `off`: no se lleva la cuenta.
 * Un valor que no se entiende cuenta como `enforce`.
 */
export type LimitMode = 'enforce' | 'observe' | 'off';
export function limitMode(): LimitMode {
  const v = (process.env.DAILY_LIMIT_MODE ?? '').trim().toLowerCase();
  return v === 'off' ? 'off' : v === 'observe' ? 'observe' : 'enforce';
}

/** Lo que dice DAILY_LIMIT_DEFAULT_USD: el valor en USD, o por qué no vale. */
function defaultFromEnv(): { usd: number; problem: string | null } {
  const raw = process.env.DAILY_LIMIT_DEFAULT_USD;
  if (raw === undefined || raw.trim() === '') return { usd: DAILY_LIMIT_FALLBACK_USD, problem: null };
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n <= DAILY_LIMIT_MAX_USD) return { usd: n, problem: null };
  return {
    usd: DAILY_LIMIT_FALLBACK_USD,
    problem: `DAILY_LIMIT_DEFAULT_USD="${raw}" no es un número entre 0 y ${DAILY_LIMIT_MAX_USD} (con punto decimal): se usa ${DAILY_LIMIT_FALLBACK_USD} USD por cuenta`,
  };
}

/** Límite de una cuenta que no fijó el suyo. Un valor inválido en el entorno no deja la cuenta sin límite. */
export function defaultLimitLamports(): number {
  return toLamports(defaultFromEnv().usd);
}

/** Si DAILY_LIMIT_DEFAULT_USD está puesto y no vale, el aviso para quien arranca el servidor; si no, null. */
export function defaultLimitProblem(): string | null {
  return defaultFromEnv().problem;
}

/** Día (UTC) de un instante: días enteros desde 1970-01-01. */
export function utcDay(now = nowS()): number {
  return Math.floor(now / DAY_S);
}
/** Cuándo se renueva el gasto de un día: las 00:00 UTC del día siguiente (segundos Unix). */
export function dayResetsAt(day: number): number {
  return (day + 1) * DAY_S;
}

// ─── Errores ────────────────────────────────────────────────────────────────

/**
 * `daily_limit_reached`: la llamada no cabe en lo que queda de hoy; mañana sí puede caber.
 * `price_over_daily_limit`: la llamada cuesta más que el límite entero (o el límite es 0): esperar no sirve.
 */
export type SpendLimitCode = 'daily_limit_reached' | 'price_over_daily_limit';

/** Lo que empieza todo mensaje de rechazo por límite: reputation.ts lo usa para no culpar al servicio. */
export const LIMIT_MESSAGE_PREFIX = 'límite diario';

export class SpendLimitError extends Error {
  readonly code: SpendLimitCode;
  readonly limitLamports: number;
  /** Lo ya gastado (y apartado) hoy, sin contar esta llamada. */
  readonly spentLamports: number;
  readonly priceLamports: number;
  /** Cuándo vuelve a cero el gasto del día (segundos Unix). */
  readonly resetsAt: number;
  /** true si la llamada la hacía un servicio con la cuenta de su publicador (ver `reserveSpend`). */
  readonly subCall: boolean;

  constructor(a: {
    limitLamports: number;
    spentLamports: number;
    priceLamports: number;
    resetsAt: number;
    now: number;
    subCall?: boolean;
  }) {
    const over = a.priceLamports > a.limitLamports;
    const subCall = a.subCall === true;
    super(limitMessage({ ...a, over, subCall }));
    this.name = 'SpendLimitError';
    this.subCall = subCall;
    this.code = over ? 'price_over_daily_limit' : 'daily_limit_reached';
    this.limitLamports = a.limitLamports;
    this.spentLamports = a.spentLamports;
    this.priceLamports = a.priceLamports;
    this.resetsAt = a.resetsAt;
  }

  get remainingLamports(): number {
    return Math.max(0, this.limitLamports - this.spentLamports);
  }
}

function fmtWait(seconds: number): string {
  const min = Math.max(1, Math.ceil(seconds / 60));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/** Texto que lee el asistente (y, por él, la persona): qué pasó, que no se cobró y qué sigue. */
function limitMessage(a: {
  limitLamports: number;
  spentLamports: number;
  priceLamports: number;
  resetsAt: number;
  now: number;
  over: boolean;
  subCall: boolean;
}): string {
  if (a.subCall) {
    // La llamada la hacía un servicio, con la cuenta de su publicador, mientras atendía a otra
    // persona. El servicio suele devolver este texto tal cual y acaba delante de esa persona: por
    // eso dice de quién es el límite y no lleva las cifras de la cuenta del publicador (las cifras
    // van en el cuerpo de la respuesta, que solo recibe el servicio).
    const why =
      a.over || a.limitLamports === 0
        ? 'tiene un límite diario de gasto que no alcanza para esa llamada'
        : 'llegó a su límite diario de gasto, que vuelve a cero a las 00:00 UTC';
    return `${LIMIT_MESSAGE_PREFIX} del publicador: este servicio no pudo pagar a otro servicio que necesita, porque la cuenta de su publicador ${why}. Esa llamada entre servicios no se cobró. No es el límite de la cuenta de quien pidió la llamada. Solo el publicador del servicio puede cambiarlo, desde el panel de Kiba.`;
  }
  const where = `Solo el dueño de la cuenta puede cambiarlo, desde el panel de Kiba (${DASHBOARD_URL}/app/billing); un asistente no puede.`;
  if (a.limitLamports === 0) {
    return `${LIMIT_MESSAGE_PREFIX} en 0 USD: esta cuenta no puede pagar llamadas ahora. No se cobró nada. ${where}`;
  }
  if (a.over) {
    return `${LIMIT_MESSAGE_PREFIX} insuficiente: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y el límite diario de la cuenta es ${fmtUsd(a.limitLamports)} USD, así que no cabe ni con el día entero. No se cobró nada. ${where}`;
  }
  const left = Math.max(0, a.limitLamports - a.spentLamports);
  return `${LIMIT_MESSAGE_PREFIX} alcanzado: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y hoy quedan ${fmtUsd(left)} USD del límite de ${fmtUsd(a.limitLamports)} USD de la cuenta (gastado hoy: ${fmtUsd(a.spentLamports)} USD). No se cobró nada. El gasto del día vuelve a cero a las 00:00 UTC, en ${fmtWait(a.resetsAt - a.now)}. ${where} No repitas la llamada antes de eso.`;
}

/** Cuerpo de la respuesta HTTP de un rechazo por límite: el texto y los números, para quien no lee prosa. */
export function limitErrorBody(err: SpendLimitError): Record<string, unknown> {
  return {
    error: err.message,
    code: err.code,
    limitUsd: toUsd(err.limitLamports),
    spentUsd: toUsd(err.spentLamports),
    remainingUsd: toUsd(err.remainingLamports),
    priceUsd: toUsd(err.priceLamports),
    resetsAt: err.resetsAt,
    // Solo tiene sentido reintentar si mañana la llamada cabe.
    ...(err.code === 'daily_limit_reached' ? { retryAt: err.resetsAt } : {}),
  };
}

/** Un valor de límite que no se acepta. */
export class LimitInputError extends Error {
  readonly code = 'invalid_limit';
}

// ─── Precio cotizado ────────────────────────────────────────────────────────

/**
 * El precio que cotiza un servicio o una API, en unidades base. Tiene que ser un entero que no sea
 * negativo: con cualquier otra cosa la llamada no se hace ni se cobra. (Un precio negativo, sin
 * esta comprobación, le sumaría saldo a quien llama.)
 */
export function chargeAmount(value: unknown, who: string): number {
  let n: number | null = null;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'bigint') n = Number(value);
  else if (typeof value === 'string' && /^\d+$/.test(value)) n = Number(value);
  if (n === null || !Number.isSafeInteger(n) || n < 0) {
    const shown = typeof value === 'string' ? `"${value.slice(0, 40)}"` : String(value).slice(0, 40);
    throw new Error(`precio inválido: ${who} cotizó ${shown}; la llamada no se hizo y no se cobró nada`);
  }
  return n;
}

// ─── Apartar, confirmar y soltar ────────────────────────────────────────────

export interface SpendReservation {
  id: number;
  userId: number;
  lamports: number;
  day: number;
}

async function spentOn(q: Pick<Tx, 'prepare'>, userId: number, day: number): Promise<number> {
  const row = (await q
    .prepare(
      `SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM spend_reservations
        WHERE user_id = ? AND day = ? AND status <> 'released'`,
    )
    .get(userId, day)) as { total: number };
  return Number(row.total);
}

/**
 * Aparta del día el precio de una llamada, antes de cobrarla. Lanza `SpendLimitError` si no cabe
 * (nada se escribe y nada se cobra). Devuelve null si no hay nada que apartar: la llamada es
 * gratis o el límite está apagado.
 *
 * Toma la fila del usuario mientras suma y escribe, así que las llamadas simultáneas de una
 * cuenta entran de una en una y el total del día nunca pasa del límite.
 */
export async function reserveSpend(args: {
  userId: number;
  lamports: number;
  service: string;
  callId?: string | null;
  /**
   * La conexión que hace la llamada (connections.ts): la API key o el asistente. null si es la
   * persona desde el panel. Hay que decirla siempre; queda anotada con el cupo apartado.
   */
  connectionId: ConnectionId;
  /**
   * La llamada la hace un servicio, con la cuenta de su publicador, mientras atiende a otra
   * persona. El límite es el mismo; cambia el texto del rechazo, que puede llegarle a esa persona.
   */
  subCall?: boolean;
  /** Tests: el instante en que se aparta (segundos Unix). */
  now?: number;
}): Promise<SpendReservation | null> {
  const mode = limitMode();
  if (mode === 'off') return null;
  const { userId, lamports } = args;
  if (!Number.isSafeInteger(lamports) || lamports < 0) {
    throw new Error(`monto inválido para el límite diario: ${lamports}`);
  }
  if (lamports === 0) return null;
  // Lo que se anota tiene que ser una conexión: nunca un token ni un texto cualquiera.
  const connectionId = args.connectionId ?? null;
  if (!isConnectionId(connectionId)) throw new Error('conexión inválida: la llamada no se hizo y no se cobró nada');

  return withTransaction(async (tx) => {
    const user = (await tx
      .prepare('SELECT daily_limit_lamports FROM users WHERE id = ? FOR NO KEY UPDATE')
      .get(userId)) as { daily_limit_lamports: number | null } | undefined;
    if (!user) throw new Error('user not found');
    // La hora se mira con la fila ya tomada. Una llamada que esperó su turno hasta pasada la
    // medianoche UTC cuenta en el día en que de verdad entra, no en el día en que llegó.
    const now = args.now ?? nowS();
    const day = utcDay(now);
    const limit = user.daily_limit_lamports == null ? defaultLimitLamports() : Number(user.daily_limit_lamports);
    const spent = await spentOn(tx, userId, day);
    if (spent + lamports > limit) {
      const err = new SpendLimitError({
        limitLamports: limit,
        spentLamports: spent,
        priceLamports: lamports,
        resetsAt: dayResetsAt(day),
        now,
        subCall: args.subCall,
      });
      if (mode === 'enforce') throw err;
      console.log(`[límite] modo observe, no se rechaza: usuario ${userId}, ${args.service}: ${err.message}`);
    }
    const info = await tx
      .prepare(
        `INSERT INTO spend_reservations (user_id, day, amount, status, service, call_id, connection_id, created_at)
         VALUES (?, ?, ?, 'held', ?, ?, ?, ?) RETURNING id`,
      )
      .run(userId, day, lamports, args.service, args.callId ?? null, connectionId, now);
    return { id: Number(info.lastInsertRowid), userId, lamports, day };
  });
}

/**
 * La llamada se cobró y no se devuelve: lo apartado queda como gasto del día. No lanza: si la
 * base de datos falla aquí, lo apartado sigue contando igual.
 */
export async function confirmSpend(r: SpendReservation | null, paidWith: 'credit' | 'deposit'): Promise<void> {
  if (!r) return;
  await db
    .prepare(`UPDATE spend_reservations SET status = 'confirmed', paid_with = ?, settled_at = ? WHERE id = ? AND status = 'held'`)
    .run(paidWith, nowS(), r.id)
    .catch((err: Error) => console.log(`[límite] no se pudo confirmar el gasto ${r.id}:`, err.message));
}

/**
 * La llamada no se cobró, o se cobró y se devolvió: lo apartado deja de contar. Se llama solo
 * después de devolver el dinero. No lanza: si la base de datos falla aquí, lo apartado sigue
 * contando ese día (de más, nunca de menos) y el error original de la llamada no se pierde.
 */
export async function releaseSpend(r: SpendReservation | null): Promise<void> {
  if (!r) return;
  await db
    .prepare(`UPDATE spend_reservations SET status = 'released', settled_at = ? WHERE id = ? AND status = 'held'`)
    .run(nowS(), r.id)
    .catch((err: Error) => console.log(`[límite] no se pudo soltar el gasto apartado ${r.id}:`, err.message));
}

// ─── Consultar y fijar el límite ────────────────────────────────────────────

export interface LimitStatus {
  mode: LimitMode;
  limitLamports: number;
  /** true si la cuenta no fijó un límite propio y usa el valor por defecto. */
  isDefault: boolean;
  defaultLamports: number;
  /** Gastado hoy (cobrado y en curso). */
  spentLamports: number;
  remainingLamports: number;
  /** Cuándo vuelve a cero el gasto de hoy (segundos Unix). */
  resetsAt: number;
}

export async function limitStatus(userId: number, now = nowS()): Promise<LimitStatus> {
  const user = (await db.prepare('SELECT daily_limit_lamports FROM users WHERE id = ?').get(userId)) as
    | { daily_limit_lamports: number | null }
    | undefined;
  if (!user) throw new Error('user not found');
  const day = utcDay(now);
  const defaultLamports = defaultLimitLamports();
  const isDefault = user.daily_limit_lamports == null;
  const limitLamports = isDefault ? defaultLamports : Number(user.daily_limit_lamports);
  const spentLamports = await spentOn(db, userId, day);
  return {
    mode: limitMode(),
    limitLamports,
    isDefault,
    defaultLamports,
    spentLamports,
    remainingLamports: Math.max(0, limitLamports - spentLamports),
    resetsAt: dayResetsAt(day),
  };
}

/**
 * Lee el límite que manda el panel: USD por día, entre 0 y DAILY_LIMIT_MAX_USD, con siete
 * decimales como mucho; `null` vuelve al valor por defecto. Lanza `LimitInputError` con lo demás.
 */
export function parseLimitUsd(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new LimitInputError('el límite diario tiene que ser un número en USD, o null para volver al valor por defecto');
  }
  if (value < 0) throw new LimitInputError('el límite diario no puede ser negativo');
  if (value > DAILY_LIMIT_MAX_USD) throw new LimitInputError(`el límite diario no puede pasar de ${DAILY_LIMIT_MAX_USD} USD`);
  // Siete decimales como mucho: el número tiene que ser el mismo después de redondearlo a siete.
  // Sin tolerancias: con una, 0.00000000001 se guardaba como 0 y dejaba la cuenta sin poder pagar.
  if (Number(value.toFixed(7)) !== value) {
    throw new LimitInputError('el límite diario admite siete decimales como mucho');
  }
  const units = toLamports(value);
  if (value > 0 && units === 0) {
    throw new LimitInputError('el límite diario es demasiado pequeño: escribe 0 para no pagar ninguna llamada');
  }
  return units || 0; // nunca -0
}

/**
 * Fija el límite diario de una cuenta (unidades base), o lo devuelve al valor por defecto con
 * null. Quien llama responde de que lo pide la persona dueña de la cuenta, no un asistente.
 */
export async function setDailyLimit(userId: number, limitLamports: number | null): Promise<LimitStatus> {
  if (limitLamports !== null && (!Number.isSafeInteger(limitLamports) || limitLamports < 0 || limitLamports > toLamports(DAILY_LIMIT_MAX_USD))) {
    throw new LimitInputError('límite diario inválido');
  }
  const r = await db.prepare('UPDATE users SET daily_limit_lamports = ? WHERE id = ?').run(limitLamports, userId);
  if (r.changes === 0) throw new Error('user not found');
  return limitStatus(userId);
}

/** El estado del límite como lo ven el panel y la API. */
export function limitStatusDto(s: LimitStatus): Record<string, unknown> {
  return {
    mode: s.mode,
    daily: {
      limit_usd: toUsd(s.limitLamports),
      limit_base_units: s.limitLamports,
      is_default: s.isDefault,
      default_usd: toUsd(s.defaultLamports),
      max_usd: DAILY_LIMIT_MAX_USD,
      spent_usd: toUsd(s.spentLamports),
      spent_base_units: s.spentLamports,
      remaining_usd: toUsd(s.remainingLamports),
      remaining_base_units: s.remainingLamports,
      resets_at: s.resetsAt,
    },
  };
}
