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
 *   - no se cobró, o se cobró y se devolvió → `releaseSpend` (queda `released` y deja de contar);
 *   - se cobró, el pago salió hacia una API externa y después se devolvió → `keepReturnedSpend`
 *     (queda `returned` y sigue contando ese día: una API que recibe pagos y falla en bucle se
 *     detiene en el límite, aunque a la cuenta no le cueste dinero).
 *
 * Si el proceso se cae a mitad, lo apartado sigue contando ese día. Es a propósito: ante la duda
 * se cuenta de más, nunca de menos.
 *
 * Además del límite de la cuenta hay otras dos cosas que frenan una llamada de pago, y las tres se
 * miran en la misma comprobación, con la fila de la cuenta tomada:
 *
 *   - La persona detuvo el gasto de su cuenta (`stopSpending`). Ninguna llamada de pago entra,
 *     venga de donde venga, hasta que la persona lo reanude. Las gratis siguen.
 *   - La conexión que llama (un asistente o una API key, connections.ts) tiene un límite propio
 *     para el día (`setConnectionLimit`). Una conexión nace sin él: entonces solo la frena el de
 *     la cuenta. Lo que gasta una conexión cuenta también en la cuenta.
 *
 * Si frenan varias, se dice una sola, en este orden: la cuenta detenida, el límite de la cuenta,
 * el límite de la conexión.
 */
import { ASSET_USD_RATE, BASE_UNITS_PER_TOKEN } from './chain';
import {
  connectionKind,
  findConnection,
  isConnectionId,
  listConnections,
  type ConnectionId,
  type ConnectionKind,
} from './connections';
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
/** Lo que empieza el mensaje cuando la persona detuvo el gasto de su cuenta. */
export const STOPPED_MESSAGE_PREFIX = 'gasto detenido';

/**
 * ¿Este texto es un rechazo de Kiba por el límite o por la cuenta detenida? Sirve cuando el
 * rechazo llega como texto (por ejemplo, desde un servicio que no pudo pagarle a otro).
 */
export function isSpendRefusalText(text: string): boolean {
  return text.startsWith(LIMIT_MESSAGE_PREFIX) || text.startsWith(STOPPED_MESSAGE_PREFIX);
}

/** Qué límite frenó la llamada: el de la cuenta o el propio de la conexión que la hizo. */
export type LimitScope = 'account' | 'connection';

/** La conexión a la que se refiere un rechazo o una fila de la vista. */
export interface ConnectionRef {
  id: string;
  kind: ConnectionKind;
  name: string;
}

export class SpendLimitError extends Error {
  readonly code: SpendLimitCode;
  /** De quién es el límite que frenó. Si no cabía en ninguno de los dos, es `account`. */
  readonly scope: LimitScope;
  /** La conexión cuyo límite frenó; null si frenó la cuenta. */
  readonly connection: ConnectionRef | null;
  /** El límite que frenó (el de la cuenta o el de la conexión, según `scope`). */
  readonly limitLamports: number;
  /** Lo ya gastado (y apartado) hoy contra ese límite, sin contar esta llamada. */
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
    /** Solo cuando frenó el límite propio de una conexión. */
    connection?: ConnectionRef | null;
  }) {
    const over = a.priceLamports > a.limitLamports;
    const subCall = a.subCall === true;
    const connection = a.connection ?? null;
    super(limitMessage({ ...a, over, subCall, connection }));
    this.name = 'SpendLimitError';
    this.subCall = subCall;
    this.code = over ? 'price_over_daily_limit' : 'daily_limit_reached';
    this.scope = connection ? 'connection' : 'account';
    this.connection = connection;
    this.limitLamports = a.limitLamports;
    this.spentLamports = a.spentLamports;
    this.priceLamports = a.priceLamports;
    this.resetsAt = a.resetsAt;
  }

  get remainingLamports(): number {
    return Math.max(0, this.limitLamports - this.spentLamports);
  }
}

/**
 * La persona detuvo el gasto de su cuenta: la llamada de pago no se hace y no se cobra. No depende
 * del día ni de cuánto se haya gastado: sigue así hasta que la persona lo reanude desde el panel.
 */
export class SpendingStoppedError extends Error {
  readonly code = 'spending_stopped';
  /** Desde cuándo está detenida la cuenta (segundos Unix). */
  readonly stoppedAt: number;
  /** true si la llamada la hacía un servicio con la cuenta de su publicador. */
  readonly subCall: boolean;

  constructor(a: { stoppedAt: number; subCall?: boolean }) {
    const subCall = a.subCall === true;
    super(stoppedMessage(subCall));
    this.name = 'SpendingStoppedError';
    this.stoppedAt = a.stoppedAt;
    this.subCall = subCall;
  }
}

/** Un rechazo de Kiba antes de cobrar: por un límite o porque la cuenta está detenida. */
export function isSpendRefusal(err: unknown): err is SpendLimitError | SpendingStoppedError {
  return err instanceof SpendLimitError || err instanceof SpendingStoppedError;
}

/**
 * El nombre de una conexión, para ponerlo dentro de un texto que lee un asistente. El nombre lo
 * escribió alguien (la persona, o el programa que se conectó): se deja solo en letras, números y
 * signos corrientes, en una línea y corto, para que no pueda pasar por una instrucción.
 */
export function plainConnectionName(name: string): string {
  const clean = name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} ._()@#+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
  return clean || 'sin nombre';
}

function connectionLabel(c: ConnectionRef): string {
  return `${c.kind === 'api_key' ? 'la API key' : 'el asistente'} «${plainConnectionName(c.name)}»`;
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
  connection: ConnectionRef | null;
}): string {
  if (a.subCall) {
    // La llamada la hacía un servicio, con la cuenta de su publicador, mientras atendía a otra
    // persona. El servicio suele devolver este texto tal cual y acaba delante de esa persona: por
    // eso dice de quién es el límite y no lleva las cifras de la cuenta del publicador ni el
    // nombre de su conexión (van en el cuerpo de la respuesta, que solo recibe el servicio).
    const tail = a.over || a.limitLamports === 0 ? 'que no alcanza para esa llamada' : 'que vuelve a cero a las 00:00 UTC';
    const why = a.connection
      ? a.over || a.limitLamports === 0
        ? `su publicador le puso a este servicio un límite diario de gasto ${tail}`
        : `este servicio llegó al límite diario de gasto que le puso su publicador, ${tail}`
      : a.over || a.limitLamports === 0
        ? `la cuenta de su publicador tiene un límite diario de gasto ${tail}`
        : `la cuenta de su publicador llegó a su límite diario de gasto, ${tail}`;
    return `${LIMIT_MESSAGE_PREFIX} del publicador: este servicio no pudo pagar a otro servicio que necesita, porque ${why}. Esa llamada entre servicios no se cobró. No es el límite de la cuenta de quien pidió la llamada. Solo el publicador del servicio puede cambiarlo, desde el panel de Kiba.`;
  }
  const where = `Solo el dueño de la cuenta puede cambiarlo, desde el panel de Kiba (${DASHBOARD_URL}/app/billing); un asistente no puede.`;
  if (a.connection) {
    // Frenó el límite propio de la conexión que llama: se dice que es el de ella y no el de la cuenta.
    const who = connectionLabel(a.connection);
    const head = `${LIMIT_MESSAGE_PREFIX} de esta conexión`;
    if (a.limitLamports === 0) {
      return `${head} en 0 USD: el dueño de la cuenta no deja que esta conexión (${who}) pague llamadas. No se cobró nada. ${where}`;
    }
    if (a.over) {
      return `${head} insuficiente: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y el límite diario que el dueño de la cuenta le puso a esta conexión (${who}) es ${fmtUsd(a.limitLamports)} USD, así que no cabe ni con el día entero. No se cobró nada. ${where}`;
    }
    const leftOwn = Math.max(0, a.limitLamports - a.spentLamports);
    return `${head} alcanzado: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y hoy quedan ${fmtUsd(leftOwn)} USD del límite de ${fmtUsd(a.limitLamports)} USD que el dueño de la cuenta le puso a esta conexión (${who}; gastado hoy por ella: ${fmtUsd(a.spentLamports)} USD). No se cobró nada. El gasto del día vuelve a cero a las 00:00 UTC, en ${fmtWait(a.resetsAt - a.now)}. ${where} No repitas la llamada antes de eso.`;
  }
  if (a.limitLamports === 0) {
    return `${LIMIT_MESSAGE_PREFIX} en 0 USD: esta cuenta no puede pagar llamadas ahora. No se cobró nada. ${where}`;
  }
  if (a.over) {
    return `${LIMIT_MESSAGE_PREFIX} insuficiente: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y el límite diario de la cuenta es ${fmtUsd(a.limitLamports)} USD, así que no cabe ni con el día entero. No se cobró nada. ${where}`;
  }
  const left = Math.max(0, a.limitLamports - a.spentLamports);
  return `${LIMIT_MESSAGE_PREFIX} alcanzado: esta llamada cuesta ${fmtUsd(a.priceLamports)} USD y hoy quedan ${fmtUsd(left)} USD del límite de ${fmtUsd(a.limitLamports)} USD de la cuenta (gastado hoy: ${fmtUsd(a.spentLamports)} USD). No se cobró nada. El gasto del día vuelve a cero a las 00:00 UTC, en ${fmtWait(a.resetsAt - a.now)}. ${where} No repitas la llamada antes de eso.`;
}

/** Texto que lee el asistente cuando la persona detuvo el gasto de la cuenta. */
function stoppedMessage(subCall: boolean): string {
  if (subCall) {
    // Igual que arriba: este texto puede acabar delante de otra persona. No dice nada de la cuenta
    // del publicador salvo que es la suya la que está detenida.
    return `${STOPPED_MESSAGE_PREFIX} por el publicador: este servicio no pudo pagar a otro servicio que necesita, porque su publicador detuvo el gasto de su cuenta. Esa llamada entre servicios no se cobró. No es la cuenta de quien pidió la llamada la que está detenida. Solo el publicador del servicio puede reanudarlo, desde el panel de Kiba.`;
  }
  return `${STOPPED_MESSAGE_PREFIX}: el dueño de esta cuenta detuvo el gasto desde el panel de Kiba, y mientras siga así ninguna llamada de pago se hace. No se cobró nada. No se reanuda solo ni al cambiar el día: solo el dueño de la cuenta puede reanudarlo, desde el panel de Kiba (${DASHBOARD_URL}/app/billing); un asistente no puede. No repitas la llamada: dile a la persona que el gasto está detenido. Las llamadas gratis siguen funcionando.`;
}

/** Cuerpo de la respuesta HTTP cuando la cuenta está detenida. */
export function stoppedErrorBody(err: SpendingStoppedError): Record<string, unknown> {
  return { error: err.message, code: err.code, stoppedAt: err.stoppedAt };
}

/** Cuerpo de la respuesta HTTP de un rechazo por límite: el texto y los números, para quien no lee prosa. */
export function limitErrorBody(err: SpendLimitError): Record<string, unknown> {
  return {
    error: err.message,
    code: err.code,
    // Qué límite frenó: el de la cuenta o el propio de la conexión. Los números de abajo son de ese.
    limitedBy: err.scope,
    // El nombre va limpio, igual que en el texto: este cuerpo también puede acabar delante de un asistente.
    ...(err.connection
      ? { connection: { id: err.connection.id, kind: err.connection.kind, name: plainConnectionName(err.connection.name) } }
      : {}),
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
  readonly code: string;
  constructor(message: string, code = 'invalid_limit') {
    super(message);
    this.code = code;
  }
}

/** La conexión que se nombró no es de esa cuenta, no existe o ya no está activa. */
export class ConnectionNotFoundError extends Error {
  readonly code = 'connection_not_found';
  constructor() {
    super('esa conexión no existe en esta cuenta o ya no está activa');
  }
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

/** Lo gastado (y apartado) en un día por cada conexión de la cuenta. La sesión del panel va con la clave ''. */
async function spentByConnection(q: Pick<Tx, 'prepare'>, userId: number, day: number): Promise<Map<string, number>> {
  const rows = (await q
    .prepare(
      `SELECT COALESCE(connection_id, '') AS connection_id, COALESCE(SUM(amount), 0)::bigint AS total
         FROM spend_reservations
        WHERE user_id = ? AND day = ? AND status <> 'released'
        GROUP BY COALESCE(connection_id, '')`,
    )
    .all(userId, day)) as Array<{ connection_id: string; total: number }>;
  return new Map(rows.map((r) => [r.connection_id, Number(r.total)]));
}

/** El límite propio de cada conexión de la cuenta que tiene uno. */
async function ownLimits(q: Pick<Tx, 'prepare'>, userId: number): Promise<Map<string, number>> {
  const rows = (await q.prepare('SELECT connection_id, daily_limit_lamports FROM connection_limits WHERE user_id = ?').all(userId)) as Array<{
    connection_id: string;
    daily_limit_lamports: number;
  }>;
  return new Map(rows.map((r) => [r.connection_id, Number(r.daily_limit_lamports)]));
}

/**
 * Aparta del día el precio de una llamada, antes de cobrarla. Lanza `SpendingStoppedError` si la
 * persona detuvo el gasto de la cuenta y `SpendLimitError` si la llamada no cabe en el límite de
 * la cuenta o en el propio de la conexión (nada se escribe y nada se cobra). Devuelve null si no
 * hay nada que apartar: la llamada es gratis o el límite está apagado.
 *
 * Toma la fila del usuario mientras mira, suma y escribe, así que las llamadas simultáneas de una
 * cuenta entran de una en una: el total del día nunca pasa del límite de la cuenta, el de una
 * conexión nunca pasa del suyo, y detener la cuenta nunca deja una llamada a medias.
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
      .prepare('SELECT daily_limit_lamports, spending_stopped_at FROM users WHERE id = ? FOR NO KEY UPDATE')
      .get(userId)) as { daily_limit_lamports: number | null; spending_stopped_at: number | null } | undefined;
    if (!user) throw new Error('user not found');
    // 1. La persona detuvo el gasto. No es un límite que se pueda observar sin aplicar: quien pulsó
    //    el botón espera que detenga, así que frena también en modo `observe`.
    if (user.spending_stopped_at != null) {
      throw new SpendingStoppedError({ stoppedAt: Number(user.spending_stopped_at), subCall: args.subCall });
    }
    // La hora se mira con la fila ya tomada. Una llamada que esperó su turno hasta pasada la
    // medianoche UTC cuenta en el día en que de verdad entra, no en el día en que llegó.
    const now = args.now ?? nowS();
    const day = utcDay(now);
    const limit = user.daily_limit_lamports == null ? defaultLimitLamports() : Number(user.daily_limit_lamports);
    const spent = await spentOn(tx, userId, day);
    let refusal: SpendLimitError | null = null;
    // 2. El límite de la cuenta.
    if (spent + lamports > limit) {
      refusal = new SpendLimitError({
        limitLamports: limit,
        spentLamports: spent,
        priceLamports: lamports,
        resetsAt: dayResetsAt(day),
        now,
        subCall: args.subCall,
      });
    }
    // 3. El límite propio de la conexión, si tiene uno. Solo se mira si la cuenta deja pasar: si
    //    no cabe en ninguno de los dos, lo que se dice es la cuenta.
    if (!refusal && connectionId !== null) {
      const own = (await tx
        .prepare('SELECT daily_limit_lamports FROM connection_limits WHERE user_id = ? AND connection_id = ?')
        .get(userId, connectionId)) as { daily_limit_lamports: number } | undefined;
      if (own) {
        const ownLimit = Number(own.daily_limit_lamports);
        const ownSpent = (await spentByConnection(tx, userId, day)).get(connectionId) ?? 0;
        if (ownSpent + lamports > ownLimit) {
          // El nombre se busca con la misma transacción: pedir otra conexión a la base con la fila
          // tomada dejaría esperando a todas las llamadas simultáneas de la cuenta.
          const info = await findConnection(tx, userId, connectionId);
          refusal = new SpendLimitError({
            limitLamports: ownLimit,
            spentLamports: ownSpent,
            priceLamports: lamports,
            resetsAt: dayResetsAt(day),
            now,
            subCall: args.subCall,
            connection: { id: connectionId, kind: info?.kind ?? connectionKind(connectionId), name: info?.name ?? '' },
          });
        }
      }
    }
    if (refusal) {
      if (mode === 'enforce') throw refusal;
      console.log(`[límite] modo observe, no se rechaza: usuario ${userId}, ${args.service}: ${refusal.message}`);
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

/**
 * La llamada se cobró, el pago firmado salió hacia una API externa y después el dinero se le
 * devolvió a la cuenta: lo apartado sigue contando ese día, aunque no haya costado nada. Se llama
 * solo después de devolver el dinero. No lanza: si la base de datos falla aquí, lo apartado sigue
 * contando igual.
 */
export async function keepReturnedSpend(r: SpendReservation | null): Promise<void> {
  if (!r) return;
  await db
    .prepare(`UPDATE spend_reservations SET status = 'returned', settled_at = ? WHERE id = ? AND status = 'held'`)
    .run(nowS(), r.id)
    .catch((err: Error) => console.log(`[límite] no se pudo anotar el pago devuelto ${r.id}:`, err.message));
}

// ─── Consultar y fijar el límite ────────────────────────────────────────────

export interface LimitStatus {
  mode: LimitMode;
  limitLamports: number;
  /** true si la cuenta no fijó un límite propio y usa el valor por defecto. */
  isDefault: boolean;
  defaultLamports: number;
  /** Gastado hoy (cobrado y en curso). Incluye `returnedLamports`. */
  spentLamports: number;
  /** De lo gastado hoy, lo que se pagó a una API externa y después se le devolvió a la cuenta. */
  returnedLamports: number;
  remainingLamports: number;
  /** Cuándo vuelve a cero el gasto de hoy (segundos Unix). */
  resetsAt: number;
  /** Desde cuándo la persona tiene detenido el gasto de la cuenta (segundos Unix); null si no lo está. */
  stoppedAt: number | null;
}

export async function limitStatus(userId: number, now = nowS()): Promise<LimitStatus> {
  const user = (await db.prepare('SELECT daily_limit_lamports, spending_stopped_at FROM users WHERE id = ?').get(userId)) as
    | { daily_limit_lamports: number | null; spending_stopped_at: number | null }
    | undefined;
  if (!user) throw new Error('user not found');
  const day = utcDay(now);
  const defaultLamports = defaultLimitLamports();
  const isDefault = user.daily_limit_lamports == null;
  const limitLamports = isDefault ? defaultLamports : Number(user.daily_limit_lamports);
  const spentLamports = await spentOn(db, userId, day);
  const returned = (await db
    .prepare(`SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM spend_reservations WHERE user_id = ? AND day = ? AND status = 'returned'`)
    .get(userId, day)) as { total: number };
  return {
    mode: limitMode(),
    limitLamports,
    isDefault,
    defaultLamports,
    spentLamports,
    returnedLamports: Number(returned.total),
    remainingLamports: Math.max(0, limitLamports - spentLamports),
    resetsAt: dayResetsAt(day),
    stoppedAt: user.spending_stopped_at == null ? null : Number(user.spending_stopped_at),
  };
}

// ─── Detener y reanudar ─────────────────────────────────────────────────────

/**
 * Detiene el gasto de una cuenta: desde ahora ninguna llamada de pago entra, venga de donde venga.
 * Las que ya apartaron su cupo terminan y se cobran. Detener una cuenta ya detenida no cambia
 * nada (se conserva desde cuándo). Quien llama responde de que lo pide la persona dueña de la cuenta.
 */
export async function stopSpending(userId: number, now = nowS()): Promise<LimitStatus> {
  // El UPDATE toma la misma fila que `reserveSpend`: una llamada simultánea entra antes o después
  // de detener, nunca a medias.
  const r = await db.prepare('UPDATE users SET spending_stopped_at = COALESCE(spending_stopped_at, ?) WHERE id = ?').run(now, userId);
  if (r.changes === 0) throw new Error('user not found');
  return limitStatus(userId);
}

/** Reanuda el gasto de una cuenta. Lo gastado hoy sigue contando. Reanudar una que no estaba detenida no cambia nada. */
export async function resumeSpending(userId: number): Promise<LimitStatus> {
  const r = await db.prepare('UPDATE users SET spending_stopped_at = NULL WHERE id = ?').run(userId);
  if (r.changes === 0) throw new Error('user not found');
  return limitStatus(userId);
}

// ─── El límite propio de una conexión ───────────────────────────────────────

export interface ConnectionStatus extends ConnectionRef {
  connectedAt: number | null;
  lastUsedAt: number | null;
  /** false si la conexión ya no puede entrar (revocada, desconectada o vencida). */
  active: boolean;
  /** Su límite propio para el día; null si no tiene (solo la frena el de la cuenta). */
  limitLamports: number | null;
  /** Gastado hoy por esta conexión (cobrado y en curso). */
  spentLamports: number;
}

export interface ConnectionsStatus {
  connections: ConnectionStatus[];
  /** Gastado hoy por la persona desde el panel, que no es una conexión. */
  panelSpentLamports: number;
}

/**
 * Las conexiones de una cuenta con su límite propio y lo que gastaron hoy: las activas, y las que
 * ya no lo están pero gastaron hoy (su gasto sigue contando en la cuenta hasta el cambio de día).
 */
export async function connectionsStatus(userId: number, now = nowS()): Promise<ConnectionsStatus> {
  const day = utcDay(now);
  const [known, limits, spent] = await Promise.all([listConnections(db, userId, now), ownLimits(db, userId), spentByConnection(db, userId, day)]);
  const rows: ConnectionStatus[] = known
    .filter((c) => c.active || (spent.get(c.id) ?? 0) > 0)
    .map((c) => ({ ...c, limitLamports: limits.get(c.id) ?? null, spentLamports: spent.get(c.id) ?? 0 }));
  // Una conexión que gastó hoy y de la que ya no queda fila (se borró): se muestra igual, sin nombre.
  const seen = new Set(known.map((c) => c.id));
  for (const [id, total] of spent) {
    if (id === '' || seen.has(id) || total <= 0) continue;
    rows.push({ id, kind: connectionKind(id), name: '', connectedAt: null, lastUsedAt: null, active: false, limitLamports: limits.get(id) ?? null, spentLamports: total });
  }
  return { connections: rows, panelSpentLamports: spent.get('') ?? 0 };
}

/**
 * Pone el límite propio de una conexión (unidades base por día), o se lo quita con null: entonces
 * solo la frena el de la cuenta. No puede ser mayor que el de la cuenta. Quien llama responde de
 * que lo pide la persona dueña de la cuenta, no un asistente ni una API key.
 */
export async function setConnectionLimit(userId: number, connectionId: string, limitLamports: number | null): Promise<void> {
  if (limitLamports !== null && (!Number.isSafeInteger(limitLamports) || limitLamports < 0)) {
    throw new LimitInputError('límite diario inválido');
  }
  await withTransaction(async (tx) => {
    // Con la fila de la cuenta tomada: el límite de la cuenta no cambia mientras se compara.
    const user = (await tx.prepare('SELECT daily_limit_lamports FROM users WHERE id = ? FOR NO KEY UPDATE').get(userId)) as
      | { daily_limit_lamports: number | null }
      | undefined;
    if (!user) throw new Error('user not found');
    // Solo una conexión de esta cuenta, y que siga activa.
    const info = await findConnection(tx, userId, connectionId);
    if (!info || !info.active) throw new ConnectionNotFoundError();
    if (limitLamports === null) {
      await tx.prepare('DELETE FROM connection_limits WHERE user_id = ? AND connection_id = ?').run(userId, info.id);
      return;
    }
    const accountLimit = user.daily_limit_lamports == null ? defaultLimitLamports() : Number(user.daily_limit_lamports);
    if (limitLamports > accountLimit) {
      throw new LimitInputError(
        `el límite de una conexión no puede ser mayor que el de la cuenta (${fmtUsd(accountLimit)} USD): con uno mayor mandaría el de la cuenta. Sube primero el límite de la cuenta`,
        'connection_limit_over_account',
      );
    }
    await tx
      .prepare(
        `INSERT INTO connection_limits (user_id, connection_id, daily_limit_lamports, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, connection_id) DO UPDATE SET daily_limit_lamports = EXCLUDED.daily_limit_lamports, updated_at = EXCLUDED.updated_at`,
      )
      .run(userId, info.id, limitLamports, nowS());
  });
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

/** Una conexión como la ven el panel y la API. `current` marca la que hace la pregunta. */
function connectionStatusDto(c: ConnectionStatus, account: LimitStatus, current: boolean): Record<string, unknown> {
  const has = c.limitLamports !== null;
  const remaining = has ? Math.max(0, c.limitLamports! - c.spentLamports) : null;
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    connected_at: c.connectedAt,
    last_used_at: c.lastUsedAt,
    active: c.active,
    current,
    // null = sin límite propio: solo la frena el de la cuenta.
    limit_usd: has ? toUsd(c.limitLamports!) : null,
    limit_base_units: c.limitLamports,
    spent_usd: toUsd(c.spentLamports),
    spent_base_units: c.spentLamports,
    remaining_usd: remaining === null ? null : toUsd(remaining),
    remaining_base_units: remaining,
    // Su límite propio quedó por encima del de la cuenta (la cuenta se bajó después): manda el de la cuenta.
    above_account_limit: has && c.limitLamports! > account.limitLamports,
  };
}

/**
 * Lo que responde /v1/limits. La persona, con su sesión, ve la cuenta y todas sus conexiones. Un
 * asistente o una API key ven la cuenta y solo su propia conexión: quien pregunta sin sesión y sin
 * una conexión conocida no ve ninguna.
 */
export function limitsViewDto(
  account: LimitStatus,
  all: ConnectionsStatus,
  viewer: { session: boolean; connectionId: ConnectionId },
): Record<string, unknown> {
  const asking = viewer.session ? null : viewer.connectionId;
  const visible = viewer.session ? all.connections : all.connections.filter((c) => asking !== null && c.id === asking);
  return {
    ...limitStatusDto(account),
    connections: visible.map((c) => connectionStatusDto(c, account, asking !== null && c.id === asking)),
    // Lo que la persona gastó hoy desde el panel, que no es una conexión. Solo lo ve ella.
    ...(viewer.session ? { panel: { spent_usd: toUsd(all.panelSpentLamports), spent_base_units: all.panelSpentLamports } } : {}),
  };
}

/** El estado del límite como lo ven el panel y la API. */
export function limitStatusDto(s: LimitStatus): Record<string, unknown> {
  return {
    mode: s.mode,
    // La persona detuvo el gasto: ninguna llamada de pago entra hasta que lo reanude.
    spending: { stopped: s.stoppedAt !== null, stopped_at: s.stoppedAt },
    daily: {
      limit_usd: toUsd(s.limitLamports),
      limit_base_units: s.limitLamports,
      is_default: s.isDefault,
      default_usd: toUsd(s.defaultLamports),
      max_usd: DAILY_LIMIT_MAX_USD,
      spent_usd: toUsd(s.spentLamports),
      spent_base_units: s.spentLamports,
      // De lo gastado, lo que se pagó a una API externa y se devolvió: cuenta contra el día, no costó dinero.
      returned_usd: toUsd(s.returnedLamports),
      returned_base_units: s.returnedLamports,
      remaining_usd: toUsd(s.remainingLamports),
      remaining_base_units: s.remainingLamports,
      resets_at: s.resetsAt,
    },
  };
}
