/**
 * La fórmula del puntaje de reputación de Kiba, versión 1 (D2 del Instaward 1).
 *
 * Módulo puro: no lee la base de datos ni la red y no depende de ninguna librería, para que el
 * catálogo y cualquiera que quiera recalcular el puntaje usen exactamente el mismo código. Con
 * los mismos datos de entrada da siempre el mismo número.
 *
 * El puntaje es la probabilidad de que una llamada al servicio salga bien, en su valor
 * pesimista. Sale de tres preguntas (DR-06):
 *
 *   - sin reclamo: ¿la llamada pagada terminó sin un reembolso aprobado?
 *   - utilidad:    ¿quien pagó dijo que el resultado le sirvió?
 *   - fiabilidad:  ¿el servicio respondió sin error?
 *
 * Cada una se estima con un modelo Beta: se parte de un promedio fijo (lo que se supone de un
 * servicio del que no se sabe nada) y cada observación lo va moviendo. Del resultado se toma el
 * percentil 10, el «piso»: el valor que el servicio supera 9 de cada 10 veces. Con pocos datos
 * el piso es bajo aunque todo haya salido bien, y sube a medida que hay más. El puntaje es el
 * producto de los tres pisos.
 *
 * Cuánto pesa cada observación:
 *
 *   - Solo cuentan las últimas `windowWeeks` semanas, y nunca antes de la semana desde la que
 *     vale la identidad del servicio (un dueño nuevo no hereda la reputación del anterior, DR-16).
 *   - Lo viejo pesa menos: cada semana de edad multiplica por 2^(−7/30), es decir, a los 30 días
 *     pesa la mitad. La edad va en semanas enteras (UTC, `timestamp / 604800`), así que el
 *     puntaje no cambia durante la semana si no llegan datos nuevos (DR-11).
 *   - Un mismo pagador no pesa más de `payerCap` en un servicio, haga las llamadas que haga: si
 *     se pasa, sus llamadas buenas y malas se reducen en la misma proporción.
 *   - Un pagador pesa la mitad durante la primera semana en que le paga a ese servicio (la
 *     primera dentro de la ventana), también si llegó al tope.
 *   - No cuentan la wallet que cobra el servicio ni las que Kiba marcó como ligadas a quien lo
 *     publicó (DR-10). Quien llama a esta función decide cuáles son (`excluded`).
 *   - Las llamadas de usuarios sin wallet vinculada están sumadas en la cadena, así que cuentan
 *     todas juntas como un solo pagador (`id` vacío).
 *   - De cada pagador cuenta una sola calificación, la vigente, y solo si pagó al menos una
 *     llamada dentro de la ventana (DR-04).
 *
 * De dónde sale cada piso (DR-07): los de «sin reclamo» y «utilidad» se calculan con lo que ya
 * está en la cadena. El de fiabilidad es el último que Kiba atestó en Stellar 8004 para el
 * servicio (`attested`): una llamada que falla no deja nada en la cadena, así que Kiba la mide,
 * publica el piso una vez por semana y el puntaje usa ese número publicado. Mientras no haya
 * una atestación que valga, se usa el piso de un servicio sin datos. Lo que el gateway lleva
 * medido hasta ahora va aparte (`measured`) y no entra al puntaje hasta que se atesta.
 */

export const FORMULA_VERSION = '1';

/** Segundos de una semana: la semana de un instante es `Math.floor(timestamp / WEEK_SECONDS)`. */
export const WEEK_SECONDS = 604_800;

export interface ScoreParams {
  /** Cuántas semanas cuentan, incluida la actual. */
  windowWeeks: number;
  /**
   * Peso según las semanas de edad: `decay[0]` es la semana actual. Es 2^(−7·k/30) redondeado a
   * 6 decimales y escrito como tabla, para que dé igual en cualquier lenguaje.
   */
  decay: readonly number[];
  /** Cuánto pesa el promedio de partida, en observaciones (la `m` del modelo). */
  priorWeight: number;
  /** Promedio de partida de cada pregunta (la `p̄` del modelo). */
  priors: { reliability: number; usefulness: number; noClaim: number };
  /** Peso máximo de un mismo pagador en un servicio (la `K` del modelo). */
  payerCap: number;
  /** Peso de un pagador en su primera semana con el servicio. */
  newPayerWeight: number;
  /** Percentil que se toma como piso. */
  quantile: number;
  /** Llamadas pagadas que cuentan a partir de las cuales el servicio deja de ser «nuevo». */
  minPaidCalls: number;
}

export const PARAMS: ScoreParams = Object.freeze({
  windowWeeks: 12,
  decay: Object.freeze([1, 0.850667, 0.723635, 0.615572, 0.523647, 0.445449, 0.378929, 0.322343, 0.274206, 0.233258, 0.198425, 0.168794]),
  priorWeight: 10,
  priors: Object.freeze({ reliability: 0.95, usefulness: 0.7, noClaim: 0.98 }),
  payerCap: 3,
  newPayerWeight: 0.5,
  quantile: 0.1,
  minPaidCalls: 3,
});

// ─── La distribución Beta ───────────────────────────────────────────────────

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** Logaritmo de la función gamma (aproximación de Lanczos), para x > 0. */
export function lnGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const y = x - 1;
  let sum = LANCZOS[0];
  for (let i = 1; i < LANCZOS.length; i++) sum += LANCZOS[i] / (y + i);
  const t = y + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Fracción continua de la Beta incompleta (método de Lentz). */
function betaFraction(a: number, b: number, x: number): number {
  const TINY = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 20_000; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const step = d * c;
    h *= step;
    if (Math.abs(step - 1) < 1e-15) break;
  }
  return h;
}

/** Beta incompleta regularizada I_x(a, b): probabilidad de que una Beta(a, b) sea menor que x. */
export function betaCdf(x: number, a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) throw new Error('la Beta necesita parámetros positivos');
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
  return x < (a + 1) / (a + b + 2) ? (front * betaFraction(a, b, x)) / a : 1 - (front * betaFraction(b, a, 1 - x)) / b;
}

/** Inversa de la anterior: el valor que una Beta(a, b) supera con probabilidad 1 − p. Por bisección. */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!(p > 0 && p < 1)) throw new Error('el percentil va entre 0 y 1');
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (betaCdf(mid, a, b) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ─── Una pregunta ───────────────────────────────────────────────────────────

const round = (n: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

export interface Dimension {
  /** Valor esperado, con 4 decimales. */
  mean: number;
  /** Valor pesimista (percentil `quantile`), con 4 decimales. Es el que entra al puntaje. */
  floor: number;
  /** Peso de las observaciones buenas y malas, ya con olvido y tope. */
  good: number;
  bad: number;
}

/** Estima una pregunta a partir del peso de sus observaciones buenas y malas. */
export function dimension(prior: number, good: number, bad: number, params: ScoreParams = PARAMS): Dimension {
  const g = clean(good);
  const b = clean(bad);
  const alpha = params.priorWeight * prior + g;
  const beta = params.priorWeight * (1 - prior) + b;
  return {
    mean: round(alpha / (alpha + beta), 4),
    floor: round(betaQuantile(params.quantile, alpha, beta), 4),
    good: round(g, 6),
    bad: round(b, 6),
  };
}

// ─── Pesos ──────────────────────────────────────────────────────────────────

/** Un número de entrada que no sea un número finito y positivo cuenta como 0. */
function clean(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Semanas que cuentan: de `from` a `to`, las dos incluidas. Si `from > to`, ninguna. */
export interface WeekRange {
  from: number;
  to: number;
}

export function weekRange(week: number, since: number, params: ScoreParams = PARAMS): WeekRange {
  return { from: Math.max(Math.trunc(since), week - params.windowWeeks + 1), to: week };
}

interface Tally {
  week: number;
  good: number;
  bad: number;
}

/**
 * El peso de las observaciones de un pagador: lo que aporta de bueno y de malo después del
 * olvido, del descuento de pagador nuevo y del tope.
 */
function payerWeight(tallies: Tally[], range: WeekRange, pooled: boolean, params: ScoreParams): { good: number; bad: number; first: number | null } {
  let good = 0;
  let bad = 0;
  let first: number | null = null;
  for (const t of tallies) {
    if (!Number.isInteger(t.week) || t.week < range.from || t.week > range.to) continue;
    if (t.good + t.bad <= 0) continue;
    const d = params.decay[range.to - t.week] ?? 0;
    good += t.good * d;
    bad += t.bad * d;
    if (first === null || t.week < first) first = t.week;
  }
  if (first === null) return { good: 0, bad: 0, first };
  // Primero el tope y después el descuento de pagador nuevo: un pagador nuevo nunca pesa más de
  // la mitad del tope, haga las llamadas que haga.
  const total = good + bad;
  const factor = Math.min(1, params.payerCap / total) * (!pooled && first === range.to ? params.newPayerWeight : 1);
  return { good: good * factor, bad: bad * factor, first };
}

// ─── El puntaje de un servicio ──────────────────────────────────────────────

/** Lo que pagó un cliente en una semana, tal como está en el contrato de uso. */
export interface PaidWeek {
  week: number;
  calls: number;
  /** Llamadas de esa semana con un reembolso aprobado. */
  refunded: number;
}

export interface Payer {
  /** La wallet del pagador. Vacío = todas las llamadas de usuarios sin wallet, juntas. */
  id: string;
  /** No cuenta para este servicio: es la wallet que cobra, o Kiba la marcó (DR-10). */
  excluded?: boolean;
  weeks: PaidWeek[];
  /** Su calificación vigente en 8004 sobre la identidad actual del servicio, si tiene. */
  rating?: { week: number; up: boolean } | null;
}

/** Lo que el gateway vio de las llamadas de un cliente en una semana. */
export interface CallWeek {
  week: number;
  ok: number;
  failed: number;
}

export interface Caller {
  id: string;
  excluded?: boolean;
  weeks: CallWeek[];
}

/** El piso de fiabilidad que Kiba atestó en 8004 y la semana (ya cerrada) que resume. */
export interface AttestedReliability {
  floor: number;
  week: number;
}

export interface ScoreInput {
  /** Semana para la que se calcula. */
  week: number;
  /** Semana desde la que vale la identidad del servicio. */
  since: number;
  payers: Payer[];
  /** Llamadas vistas por el gateway. Es una medición de Kiba, no un dato de la cadena. */
  callers: Caller[];
  /** La última atestación de fiabilidad sobre la identidad vigente del servicio, si hay. */
  attested?: AttestedReliability | null;
}

/** Lo que el gateway midió de la fiabilidad de un servicio. */
export type MeasuredReliability = Dimension & { callers: number; calls: number; failed: number };

export interface ScoreResult {
  version: string;
  week: number;
  /** Primera semana que se contó. */
  from: number;
  /** 'new' mientras no junte `minPaidCalls` llamadas pagadas que cuenten. */
  state: 'new' | 'established';
  /** Producto de los tres pisos, con 4 decimales. */
  score: number;
  reliability: {
    /** El piso que entra al puntaje: el atestado, o el de un servicio sin datos si no hay. */
    floor: number;
    /** Si `floor` sale de una atestación en 8004. */
    attested: boolean;
    /** Semana que resume esa atestación. */
    week?: number;
    /** Lo medido hasta la semana del cálculo. No entra al puntaje hasta que se atesta. */
    measured: MeasuredReliability;
  };
  usefulness: Dimension & { ratings: number; up: number; down: number };
  noClaim: Dimension & { payers: number; paidCalls: number; refundedCalls: number; callsWithoutWallet: number };
}

/** Junta por pagador y por semana, por si la entrada trae un pagador o una semana repetidos. */
function group<T extends { week: number }>(rows: Array<{ id: string; weeks: T[] }>, add: (into: Tally, w: T) => void): Map<string, Map<number, Tally>> {
  const out = new Map<string, Map<number, Tally>>();
  for (const r of rows) {
    const id = String(r.id ?? '');
    let weeks = out.get(id);
    if (!weeks) out.set(id, (weeks = new Map()));
    for (const w of r.weeks ?? []) {
      const week = Number(w.week);
      let t = weeks.get(week);
      if (!t) weeks.set(week, (t = { week, good: 0, bad: 0 }));
      add(t, w);
    }
  }
  return out;
}

/**
 * La fiabilidad que midió el gateway hasta la semana `week`: lo que vio de las llamadas de cada
 * cliente, con los mismos pesos que las demás preguntas. De aquí sale el número que Kiba atesta
 * al cerrar cada semana.
 */
export function measureReliability(input: Pick<ScoreInput, 'week' | 'since' | 'callers'>, params: ScoreParams = PARAMS): MeasuredReliability {
  const range = weekRange(input.week, input.since, params);
  const inRange = (w: number) => Number.isInteger(w) && w >= range.from && w <= range.to;
  const seen = group(input.callers, (t, w: CallWeek) => {
    t.good += Math.floor(clean(w.ok));
    t.bad += Math.floor(clean(w.failed));
  });
  const excluded = new Set(input.callers.filter((c) => c.excluded).map((c) => String(c.id ?? '')));
  let good = 0;
  let bad = 0;
  let callers = 0;
  let calls = 0;
  let failed = 0;
  for (const [id, weeks] of seen) {
    if (excluded.has(id)) continue;
    const w = payerWeight([...weeks.values()], range, false, params);
    if (w.first === null) continue;
    good += w.good;
    bad += w.bad;
    callers++;
    for (const t of weeks.values()) {
      if (!inRange(t.week)) continue;
      calls += t.good + t.bad;
      failed += t.bad;
    }
  }
  return { ...dimension(params.priors.reliability, good, bad, params), callers, calls, failed };
}

/** El piso de fiabilidad de un servicio del que no se ha visto ninguna llamada. */
export function noDataReliabilityFloor(params: ScoreParams = PARAMS): number {
  return dimension(params.priors.reliability, 0, 0, params).floor;
}

/**
 * La atestación que vale para el puntaje de la semana `week`, o null. Tiene que resumir una
 * semana ya cerrada y dentro de la ventana: una más vieja habla solo de llamadas que ya no
 * cuentan, y una anterior a la identidad vigente no es de este dueño.
 */
export function validAttestation(attested: AttestedReliability | null | undefined, range: WeekRange): AttestedReliability | null {
  if (!attested || typeof attested !== 'object') return null;
  // Solo números, o texto que sea un número: un valor vacío no puede leerse como un piso de 0.
  const numeric = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN);
  const floor = numeric(attested.floor);
  const week = numeric(attested.week);
  if (!Number.isFinite(floor) || floor < 0 || floor > 1) return null;
  if (!Number.isInteger(week) || week < range.from || week >= range.to) return null;
  return { floor: round(floor, 4), week };
}

export function computeScore(input: ScoreInput, params: ScoreParams = PARAMS): ScoreResult {
  const range = weekRange(input.week, input.since, params);
  const inRange = (w: number) => Number.isInteger(w) && w >= range.from && w <= range.to;

  // ── Sin reclamo: las llamadas pagadas y sus reembolsos, por pagador ──
  // Un reembolso puede llegar a la cadena antes que el lote de su llamada (DR-13): por eso el
  // total de la semana es el mayor de los dos números, y nunca sale una cuenta negativa.
  const excluded = new Set(input.payers.filter((p) => p.excluded).map((p) => String(p.id ?? '')));
  const paid = group(input.payers, (t, w: PaidWeek) => {
    const calls = Math.floor(clean(w.calls));
    const refunded = Math.floor(clean(w.refunded));
    t.good += Math.max(calls, refunded) - refunded;
    t.bad += refunded;
  });
  const callsOf = new Map<string, number>();
  for (const p of input.payers) {
    const id = String(p.id ?? '');
    let n = callsOf.get(id) ?? 0;
    for (const w of p.weeks ?? []) if (inRange(Number(w.week))) n += Math.floor(clean(w.calls));
    callsOf.set(id, n);
  }

  let ncGood = 0;
  let ncBad = 0;
  let payers = 0;
  let paidCalls = 0;
  let refundedCalls = 0;
  let callsWithoutWallet = 0;
  /** Primera semana de cada pagador que cuenta, para saber si es nuevo al pesar su calificación. */
  const firstWeek = new Map<string, number>();
  for (const [id, weeks] of paid) {
    if (excluded.has(id)) continue;
    const w = payerWeight([...weeks.values()], range, id === '', params);
    if (w.first === null) continue;
    ncGood += w.good;
    ncBad += w.bad;
    firstWeek.set(id, w.first);
    const calls = callsOf.get(id) ?? 0;
    paidCalls += calls;
    for (const t of weeks.values()) if (inRange(t.week)) refundedCalls += t.bad;
    if (id === '') callsWithoutWallet += calls;
    else payers++;
  }

  // ── Utilidad: la calificación vigente de cada pagador que cuenta ──
  let usGood = 0;
  let usBad = 0;
  let up = 0;
  let down = 0;
  const rated = new Set<string>();
  for (const p of input.payers) {
    const id = String(p.id ?? '');
    if (!p.rating || id === '' || excluded.has(id) || rated.has(id)) continue;
    if ((callsOf.get(id) ?? 0) < 1) continue; // califica quien pagó dentro de la ventana
    const week = Math.min(Number(p.rating.week), range.to);
    if (!Number.isInteger(week) || week < input.week - params.windowWeeks + 1) continue;
    rated.add(id);
    const weight = (firstWeek.get(id) === range.to ? params.newPayerWeight : 1) * (params.decay[range.to - week] ?? 0);
    if (p.rating.up) {
      usGood += weight;
      up++;
    } else {
      usBad += weight;
      down++;
    }
  }

  // ── Fiabilidad: el último piso atestado; lo que el gateway lleva medido va aparte ──
  const attested = validAttestation(input.attested, range);
  const reliability = {
    floor: attested ? attested.floor : noDataReliabilityFloor(params),
    attested: attested !== null,
    ...(attested ? { week: attested.week } : {}),
    measured: measureReliability(input, params),
  };

  const usefulness = dimension(params.priors.usefulness, usGood, usBad, params);
  const noClaim = dimension(params.priors.noClaim, ncGood, ncBad, params);
  return {
    version: FORMULA_VERSION,
    week: input.week,
    from: range.from,
    state: paidCalls >= params.minPaidCalls ? 'established' : 'new',
    score: round(reliability.floor * usefulness.floor * noClaim.floor, 4),
    reliability,
    usefulness: { ...usefulness, ratings: up + down, up, down },
    noClaim: { ...noClaim, payers, paidCalls, refundedCalls, callsWithoutWallet },
  };
}
