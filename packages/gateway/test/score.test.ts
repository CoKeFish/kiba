// La fórmula del puntaje (src/score.ts) es pura: estos tests no necesitan base de datos ni red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FORMULA_VERSION,
  PARAMS,
  WEEK_SECONDS,
  betaCdf,
  betaQuantile,
  computeScore,
  dimension,
  lnGamma,
  measureReliability,
  noDataReliabilityFloor,
  validAttestation,
  weekRange,
  type Caller,
  type Payer,
  type ScoreInput,
  type ScoreParams,
} from '../src/score';

/** Semana «actual» de los ejemplos. */
const W = 2970;
/** Sin olvido: para reproducir a mano los ejemplos del modelo. */
const NO_DECAY: ScoreParams = { ...PARAMS, decay: PARAMS.decay.map(() => 1) };

const wallet = (i: number) => `G${String(i).padStart(55, 'A')}`;
const payer = (id: string, weeks: Array<[week: number, calls: number, refunded?: number]>, extra: Partial<Payer> = {}): Payer => ({
  id,
  weeks: weeks.map(([week, calls, refunded = 0]) => ({ week, calls, refunded })),
  ...extra,
});
const caller = (id: string, weeks: Array<[week: number, ok: number, failed?: number]>, extra: Partial<Caller> = {}): Caller => ({
  id,
  weeks: weeks.map(([week, ok, failed = 0]) => ({ week, ok, failed })),
  ...extra,
});
const score = (payers: Payer[], callers: Caller[] = [], over: Partial<ScoreInput> = {}, params: ScoreParams = PARAMS) =>
  computeScore({ week: W, since: 0, payers, callers, ...over }, params);
const near = (got: number, want: number, tol = 1e-6, msg?: string) =>
  assert.ok(Math.abs(got - want) <= tol, msg ?? `esperaba ${want} y dio ${got}`);

/** Números al azar repetibles (mulberry32), para los tests de propiedades. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── La distribución Beta ───────────────────────────────────────────────────

// Valores de `jStat.beta.inv` (jstat 1.9.6), una implementación independiente. [p, a, b, percentil].
const REFERENCE: Array<[number, number, number, number]> = [
  [0.1, 300.5, 9.5, 0.956344853995],
  [0.1, 24, 6, 0.703497617011],
  [0.1, 307.8, 2.2, 0.98652289703],
  [0.1, 17.5, 0.5, 0.924589066144],
  [0.1, 8, 3, 0.550396111326],
  [0.1, 17.8, 0.2, 0.96583950726],
  [0.1, 15.5, 3.5, 0.697589035008],
  [0.1, 7, 3, 0.509918805554],
  [0.1, 18.8, 0.2, 0.967665034861],
  [0.1, 9.5, 0.5, 0.864033024933],
  [0.1, 9.8, 0.2, 0.937716505282],
  [0.1, 0.2, 9.8, 6.93890039702e-7],
  [0.1, 1, 1, 0.1],
  [0.1, 2, 5, 0.0925952589134],
  [0.1, 50, 50, 0.436026418525],
  [0.1, 1000.5, 3.5, 0.994019923926],
  [0.1, 10009.5, 100.5, 0.988775985827],
  [0.1, 7, 1003, 0.00386406415013],
  [0.1, 0.5, 0.5, 0.0244717418524],
  [0.5, 24, 6, 0.806720526925],
  [0.05, 24, 6, 0.671127307565],
  [0.9, 24, 6, 0.887541655415],
  [0.1, 100009.8, 50.2, 0.999405709523],
  [0.1, 1000009.5, 500.5, 0.999470900938],
  [0.1, 12.5, 0.5, 0.895487810093],
  [0.1, 9.8, 3.2, 0.595968953692],
];

test('la inversa de la Beta coincide con una implementación independiente', () => {
  for (const [p, a, b, want] of REFERENCE) {
    const got = betaQuantile(p, a, b);
    assert.ok(Math.abs(got - want) <= 1e-8 + 1e-6 * want, `Beta(${a}, ${b}) al ${p}: esperaba ${want} y dio ${got}`);
  }
});

test('la Beta acumulada y su inversa se deshacen la una a la otra', () => {
  const r = rng(1);
  for (let i = 0; i < 300; i++) {
    const a = 0.2 + r() * 400;
    const b = 0.2 + r() * 60;
    const p = 0.02 + r() * 0.96;
    near(betaCdf(betaQuantile(p, a, b), a, b), p, 1e-9);
  }
});

test('la Beta acumulada: casos conocidos', () => {
  near(betaCdf(0.3, 1, 1), 0.3, 1e-12); // uniforme
  near(betaCdf(0.5, 2, 2), 0.5, 1e-12); // simétrica
  near(betaCdf(0.25, 2, 1), 0.0625, 1e-12); // x²
  near(betaCdf(0.25, 1, 2), 1 - 0.75 ** 2, 1e-12);
  assert.equal(betaCdf(0, 3, 4), 0);
  assert.equal(betaCdf(1, 3, 4), 1);
  assert.equal(betaCdf(-1, 3, 4), 0);
  assert.equal(betaCdf(2, 3, 4), 1);
  assert.throws(() => betaCdf(0.5, 0, 1));
  assert.throws(() => betaQuantile(0, 1, 1));
  assert.throws(() => betaQuantile(1, 1, 1));
});

test('lnGamma: factoriales y un valor fraccionario', () => {
  near(lnGamma(1), 0, 1e-12);
  near(lnGamma(5), Math.log(24), 1e-12);
  near(lnGamma(11), Math.log(3628800), 1e-11);
  near(lnGamma(0.5), Math.log(Math.sqrt(Math.PI)), 1e-12);
  near(lnGamma(0.2), Math.log(4.590843711998803), 1e-11);
});

// ─── Parámetros ─────────────────────────────────────────────────────────────

test('la tabla de olvido es 2^(−7·k/30) a 6 decimales y cubre toda la ventana', () => {
  assert.equal(PARAMS.decay.length, PARAMS.windowWeeks);
  PARAMS.decay.forEach((d, k) => assert.equal(d, Math.round(2 ** ((-7 * k) / 30) * 1e6) / 1e6, `semana ${k}`));
  assert.equal(PARAMS.decay[0], 1);
  for (let k = 1; k < PARAMS.decay.length; k++) assert.ok(PARAMS.decay[k] < PARAMS.decay[k - 1]);
});

test('los parámetros de la versión 1 son los publicados y no se pueden cambiar por accidente', () => {
  assert.equal(FORMULA_VERSION, '1');
  assert.equal(WEEK_SECONDS, 7 * 24 * 3600);
  assert.deepEqual(
    { ...PARAMS, decay: undefined, priors: { ...PARAMS.priors } },
    {
      windowWeeks: 12,
      decay: undefined,
      priorWeight: 10,
      priors: { reliability: 0.95, usefulness: 0.7, noClaim: 0.98 },
      payerCap: 3,
      newPayerWeight: 0.5,
      quantile: 0.1,
      minPaidCalls: 3,
    },
  );
  assert.ok(Object.isFrozen(PARAMS) && Object.isFrozen(PARAMS.priors) && Object.isFrozen(PARAMS.decay));
});

// ─── Los tres ejemplos del modelo ───────────────────────────────────────────

test('ejemplos del modelo: A establecido 0,66 · B nuevo 0,49 · C inflado 0,34', () => {
  const cases = [
    { name: 'A', rel: [291, 9], use: [17, 3], nc: [298, 2], floors: [0.956, 0.703, 0.987], means: [0.969, 0.8, 0.993], total: 0.66 },
    { name: 'B', rel: [8, 0], use: [1, 0], nc: [8, 0], floors: [0.925, 0.55, 0.966], means: [0.972, 0.727, 0.989], total: 0.49 },
    { name: 'C', rel: [6, 3], use: [0, 0], nc: [9, 0], floors: [0.698, 0.51, 0.968], means: [0.816, 0.7, 0.989], total: 0.34 },
  ];
  for (const c of cases) {
    const d = [
      dimension(PARAMS.priors.reliability, c.rel[0], c.rel[1]),
      dimension(PARAMS.priors.usefulness, c.use[0], c.use[1]),
      dimension(PARAMS.priors.noClaim, c.nc[0], c.nc[1]),
    ];
    d.forEach((x, i) => {
      near(x.floor, c.floors[i], 0.00051, `${c.name}: piso ${i} dio ${x.floor}`);
      near(x.mean, c.means[i], 0.00051, `${c.name}: media ${i} dio ${x.mean}`);
    });
    assert.equal((d[0].floor * d[1].floor * d[2].floor).toFixed(2), c.total.toFixed(2), c.name);
  }
});

test('el ejemplo A sale igual desde los datos crudos (pagadores, calificaciones y llamadas)', () => {
  // 100 pagadores con 3 llamadas cada uno en semanas pasadas; dos tuvieron un reembolso.
  const payers: Payer[] = [];
  for (let i = 0; i < 100; i++) {
    const p = payer(wallet(i), [[W - 3, 3, i < 2 ? 1 : 0]]);
    if (i < 17) p.rating = { week: W - 2, up: true };
    else if (i < 20) p.rating = { week: W - 2, up: false };
    payers.push(p);
  }
  // 100 clientes con 3 llamadas vistas por el gateway; a tres les falló todo.
  const callers = Array.from({ length: 100 }, (_, i) => caller(`u:${i}`, [[W - 3, i < 3 ? 0 : 3, i < 3 ? 3 : 0]]));
  // Al cerrar la semana pasada Kiba atestó en 8004 lo que el gateway había medido.
  const measured = measureReliability({ week: W - 1, since: 0, callers }, NO_DECAY);
  const r = score(payers, callers, { attested: { floor: measured.floor, week: W - 1 } }, NO_DECAY);
  assert.deepEqual([r.reliability.measured.good, r.reliability.measured.bad], [291, 9]);
  assert.deepEqual([r.reliability.floor, r.reliability.attested, r.reliability.week], [measured.floor, true, W - 1]);
  assert.deepEqual([r.usefulness.good, r.usefulness.bad], [17, 3]);
  assert.deepEqual([r.noClaim.good, r.noClaim.bad], [298, 2]);
  assert.equal(r.score.toFixed(2), '0.66');
  assert.equal(r.score, Math.round(r.reliability.floor * r.usefulness.floor * r.noClaim.floor * 1e4) / 1e4);
  assert.equal(r.state, 'established');
  assert.deepEqual(
    { payers: r.noClaim.payers, paidCalls: r.noClaim.paidCalls, refunded: r.noClaim.refundedCalls, ratings: r.usefulness.ratings, up: r.usefulness.up, down: r.usefulness.down },
    { payers: 100, paidCalls: 300, refunded: 2, ratings: 20, up: 17, down: 3 },
  );
  const m = r.reliability.measured;
  assert.deepEqual({ callers: m.callers, calls: m.calls, failed: m.failed }, { callers: 100, calls: 300, failed: 9 });
});

// ─── Sin datos ──────────────────────────────────────────────────────────────

test('un servicio sin ningún dato queda con el promedio de partida, en su valor pesimista, y es «nuevo»', () => {
  const r = score([]);
  assert.equal(r.state, 'new');
  assert.deepEqual([r.reliability.floor, r.usefulness.floor, r.noClaim.floor], [0.864, 0.5099, 0.9377]);
  assert.deepEqual([r.reliability.measured.mean, r.usefulness.mean, r.noClaim.mean], [0.95, 0.7, 0.98]);
  assert.deepEqual([r.reliability.attested, r.reliability.week, r.reliability.measured.floor], [false, undefined, 0.864]);
  assert.equal(r.score, 0.4131);
  assert.equal(r.version, '1');
  assert.equal(r.week, W);
  assert.equal(r.from, W - 11);
});

// ─── Tope por pagador ───────────────────────────────────────────────────────

test('mil llamadas de una sola wallet pesan 3, y diez mil pesan lo mismo', () => {
  const mil = score([payer(wallet(1), [[W - 1, 1000]])]);
  const diezMil = score([payer(wallet(1), [[W - 1, 10_000]])]);
  near(mil.noClaim.good, 3);
  assert.equal(mil.noClaim.bad, 0);
  assert.equal(mil.score, diezMil.score);
  assert.equal(mil.noClaim.floor, diezMil.noClaim.floor);
  assert.equal(mil.noClaim.paidCalls, 1000);
  // Repartidas en varias semanas, el tope es el mismo: es por pagador, no por semana.
  const repartidas = score([payer(wallet(1), Array.from({ length: 12 }, (_, k) => [W - k, 500] as [number, number]))]);
  near(repartidas.noClaim.good, 3);
});

test('tres pagadores con una llamada pesan más que uno con mil', () => {
  const tres = score([0, 1, 2, 3].map((i) => payer(wallet(i), [[W - 1, 1]])));
  const uno = score([payer(wallet(9), [[W - 1, 1000]])]);
  assert.ok(tres.noClaim.good > uno.noClaim.good);
  assert.ok(tres.noClaim.floor > uno.noClaim.floor);
});

test('al llegar al tope, las llamadas buenas y malas se reducen en la misma proporción', () => {
  const r = score([payer(wallet(1), [[W - 1, 1000, 10]])], [], {}, NO_DECAY);
  near(r.noClaim.good, 2.97);
  near(r.noClaim.bad, 0.03);
  // Un solo reembolso de quien hizo una sola llamada pesa mucho más que uno entre mil.
  const unaSola = score([payer(wallet(1), [[W - 1, 1, 1]])], [], {}, NO_DECAY);
  near(unaSola.noClaim.bad, 1);
  assert.equal(unaSola.noClaim.good, 0);
});

test('el tope también vale para las llamadas que ve el gateway', () => {
  const r = score([], [caller('u:1', [[W - 1, 5000, 5000]])], {}, NO_DECAY);
  near(r.reliability.measured.good, 1.5);
  near(r.reliability.measured.bad, 1.5);
  assert.equal(r.reliability.measured.calls, 10_000);
  assert.equal(r.reliability.measured.failed, 5000);
});

// ─── Pagadores que no cuentan (DR-10) ───────────────────────────────────────

test('la wallet que cobra, o una marcada por Kiba, no mueve nada: ni sus llamadas, ni sus reembolsos, ni su calificación', () => {
  const reales = [payer(wallet(1), [[W - 2, 2]], { rating: { week: W - 1, up: true } }), payer(wallet(2), [[W - 1, 1, 1]])];
  const llamadas = [caller('u:1', [[W - 2, 2]])];
  const base = score(reales, llamadas);
  const conTrampa = score(
    [...reales, payer(wallet(99), [[W - 3, 5000], [W - 1, 5000, 40]], { excluded: true, rating: { week: W, up: true } })],
    [...llamadas, caller('u:99', [[W - 1, 9000, 0]], { excluded: true })],
  );
  assert.deepEqual(conTrampa, base);
});

test('un servicio que solo se compró a sí mismo sigue como uno sin datos y «nuevo»', () => {
  const r = score([payer(wallet(99), [[W - 1, 1000]], { excluded: true, rating: { week: W, up: true } })], [caller('u:99', [[W - 1, 1000]], { excluded: true })]);
  assert.deepEqual(r, score([]));
});

test('basta con que una de las entradas repetidas de un pagador venga marcada para que no cuente', () => {
  const r = score([payer(wallet(1), [[W - 1, 10]]), payer(wallet(1), [[W - 2, 10]], { excluded: true })]);
  assert.deepEqual(r, score([]));
});

// ─── Reembolsos ─────────────────────────────────────────────────────────────

test('un reembolso que llega antes que el lote de su llamada cuenta, y no deja números negativos', () => {
  const antes = score([payer(wallet(1), [[W - 1, 0, 1]])]);
  near(antes.noClaim.bad, PARAMS.decay[1]);
  assert.equal(antes.noClaim.good, 0);
  assert.equal(antes.noClaim.paidCalls, 0);
  assert.equal(antes.noClaim.refundedCalls, 1);
  assert.equal(antes.state, 'new');
  // Cuando llega el lote, la llamada es la misma: sigue siendo una mala, no una buena y una mala.
  const despues = score([payer(wallet(1), [[W - 1, 1, 1]])]);
  near(despues.noClaim.bad, PARAMS.decay[1]);
  assert.equal(despues.noClaim.good, 0);
  assert.equal(despues.noClaim.paidCalls, 1);
});

test('más reembolsos que llamadas en una semana: todas malas, ninguna buena negativa', () => {
  const r = score([payer(wallet(1), [[W - 1, 2, 5]])], [], {}, NO_DECAY);
  assert.equal(r.noClaim.good, 0);
  near(r.noClaim.bad, 3); // 5, con tope 3
  assert.ok(r.noClaim.floor > 0 && r.noClaim.floor < 1);
});

test('cada reembolso baja el piso de «sin reclamo»', () => {
  let last = 1;
  for (let refunded = 0; refunded <= 5; refunded++) {
    const r = score(Array.from({ length: 5 }, (_, i) => payer(wallet(i), [[W - 1, 1, i < refunded ? 1 : 0]])));
    assert.ok(r.noClaim.floor < last, `${refunded} reembolsos`);
    last = r.noClaim.floor;
  }
});

// ─── Olvido y ventana ───────────────────────────────────────────────────────

test('lo viejo pesa menos: a las 4 semanas más o menos la mitad, y fuera de la ventana nada', () => {
  const at = (ago: number) => score([payer(wallet(1), [[W - 4, 1]]), payer(wallet(2), [[W - ago, 1]])]).noClaim.good - PARAMS.decay[4];
  near(at(1), 0.850667);
  near(at(4), 0.523647);
  near(at(11), 0.168794);
  near(at(12), 0);
  near(at(40), 0);
});

test('una semana futura no cuenta', () => {
  const r = score([payer(wallet(1), [[W + 1, 50, 10]], { rating: { week: W + 1, up: false } })], [caller('u:1', [[W + 2, 0, 50]])]);
  assert.deepEqual(r, score([]));
});

test('el mismo servicio, visto doce semanas después sin datos nuevos, vuelve al punto de partida', () => {
  const payers = [0, 1, 2, 3, 4].map((i) => payer(wallet(i), [[W - 1, 2]], { rating: { week: W - 1, up: true } }));
  const callers = [caller('u:1', [[W - 1, 10]])];
  let last = score(payers, callers).score;
  for (let later = 1; later <= 10; later++) {
    const s = score(payers, callers, { week: W + later }).score;
    assert.ok(s < last, `semana +${later}: ${s} no bajó de ${last}`);
    last = s;
  }
  assert.deepEqual({ ...score(payers, callers, { week: W + 11 }), week: 0, from: 0 }, { ...score([]), week: 0, from: 0 });
});

test('la identidad vale desde una semana: lo anterior es del dueño anterior y no cuenta', () => {
  const payers = [
    payer(wallet(1), [[W - 6, 500, 400]], { rating: { week: W - 6, up: false } }), // todo del dueño anterior
    payer(wallet(2), [[W - 6, 3], [W - 1, 2]], { rating: { week: W - 1, up: true } }),
  ];
  const callers = [caller('u:1', [[W - 6, 0, 500]]), caller('u:2', [[W - 1, 2]])];
  const r = score(payers, callers, { since: W - 2 });
  assert.equal(r.from, W - 2);
  assert.equal(r.noClaim.paidCalls, 2);
  assert.equal(r.noClaim.refundedCalls, 0);
  assert.equal(r.noClaim.payers, 1);
  assert.equal(r.usefulness.ratings, 1);
  assert.equal(r.usefulness.down, 0);
  assert.equal(r.reliability.measured.failed, 0);
  assert.equal(r.state, 'new');
});

test('una identidad que vale desde la semana que viene todavía no tiene datos', () => {
  const r = score([payer(wallet(1), [[W, 100]], { rating: { week: W, up: true } })], [caller('u:1', [[W, 100]])], { since: W + 1 });
  assert.deepEqual({ ...r, from: 0 }, { ...score([]), from: 0 });
  assert.equal(r.from, W + 1);
});

test('weekRange: la ventana nunca empieza antes de la identidad', () => {
  assert.deepEqual(weekRange(W, 0), { from: W - 11, to: W });
  assert.deepEqual(weekRange(W, W - 3), { from: W - 3, to: W });
  assert.deepEqual(weekRange(W, W), { from: W, to: W });
});

// ─── Pagador nuevo ──────────────────────────────────────────────────────────

test('un pagador pesa la mitad en su primera semana y completo desde la siguiente', () => {
  const p = [payer(wallet(1), [[W, 1]])];
  near(score(p).noClaim.good, 0.5);
  near(score(p, [], { week: W + 1 }).noClaim.good, 0.850667);
  // Si ya había pagado antes dentro de la ventana, no es nuevo.
  near(score([payer(wallet(1), [[W - 5, 1], [W, 1]])]).noClaim.good, 1 + PARAMS.decay[5]);
});

test('un pagador nuevo no pasa de la mitad del tope aunque haga mil llamadas', () => {
  near(score([payer(wallet(1), [[W, 1000]])]).noClaim.good, 1.5);
  near(score([payer(wallet(1), [[W, 1000]])], [], { week: W + 1 }).noClaim.good, 3);
});

test('la calificación de un pagador nuevo también pesa la mitad', () => {
  near(score([payer(wallet(1), [[W, 1]], { rating: { week: W, up: true } })]).usefulness.good, 0.5);
  near(score([payer(wallet(1), [[W - 1, 1]], { rating: { week: W, up: true } })]).usefulness.good, 1);
});

test('lo mismo para las llamadas que ve el gateway', () => {
  near(score([], [caller('u:1', [[W, 1]])]).reliability.measured.good, 0.5);
  near(score([], [caller('u:1', [[W - 1, 1], [W, 1]])]).reliability.measured.good, 1 + PARAMS.decay[1]);
});

// ─── Calificaciones (DR-04) ─────────────────────────────────────────────────

test('solo cuenta la calificación de quien pagó dentro de la ventana', () => {
  const sinPagar = score([payer(wallet(1), [], { rating: { week: W, up: false } })]);
  assert.equal(sinPagar.usefulness.ratings, 0);
  assert.equal(sinPagar.usefulness.floor, score([]).usefulness.floor);
  // Pagó, pero hace más de 12 semanas.
  assert.equal(score([payer(wallet(1), [[W - 12, 5]], { rating: { week: W, up: false } })]).usefulness.ratings, 0);
  // Tiene un reembolso anotado pero su llamada todavía no está en la cadena: aún no pagó.
  assert.equal(score([payer(wallet(1), [[W - 1, 0, 1]], { rating: { week: W, up: false } })]).usefulness.ratings, 0);
  // Pagó solo al dueño anterior.
  assert.equal(score([payer(wallet(1), [[W - 5, 5]], { rating: { week: W, up: false } })], [], { since: W - 2 }).usefulness.ratings, 0);
  // Pagó: cuenta.
  assert.equal(score([payer(wallet(1), [[W - 1, 1]], { rating: { week: W, up: false } })]).usefulness.down, 1);
});

test('la calificación empieza a contar cuando la llamada pagada llega a la cadena', () => {
  const antes = score([payer(wallet(1), [], { rating: { week: W - 1, up: true } })]);
  const despues = score([payer(wallet(1), [[W - 1, 1]], { rating: { week: W - 1, up: true } })]);
  assert.equal(antes.usefulness.ratings, 0);
  assert.equal(despues.usefulness.ratings, 1);
  assert.ok(despues.usefulness.floor > antes.usefulness.floor);
});

test('una calificación pesa según su semana y deja de contar al salir de la ventana', () => {
  const at = (ago: number) => score([payer(wallet(1), [[W - 11, 1], [W - 1, 1]], { rating: { week: W - ago, up: true } })]).usefulness;
  near(at(0).good, 1);
  near(at(3).good, PARAMS.decay[3]);
  near(at(11).good, PARAMS.decay[11]);
  assert.equal(at(12).ratings, 0);
  // Fechada en el futuro (un reloj adelantado): cuenta como de esta semana, no más.
  near(at(-2).good, 1);
});

test('un pulgar abajo baja la utilidad y uno arriba la sube; cada pagador vota una vez', () => {
  const base = score([payer(wallet(1), [[W - 1, 1]])]).usefulness.floor;
  const arriba = score([payer(wallet(1), [[W - 1, 1]], { rating: { week: W - 1, up: true } })]).usefulness;
  const abajo = score([payer(wallet(1), [[W - 1, 1]], { rating: { week: W - 1, up: false } })]).usefulness;
  assert.ok(arriba.floor > base && abajo.floor < base);
  // Quien hizo mil llamadas vota igual que quien hizo una.
  const mil = score([payer(wallet(1), [[W - 1, 1000]], { rating: { week: W - 1, up: true } })]).usefulness;
  assert.equal(mil.good, arriba.good);
  // Si el pagador viene repetido en la entrada, su calificación no se cuenta dos veces.
  const repetido = score([
    payer(wallet(1), [[W - 1, 1]], { rating: { week: W - 1, up: true } }),
    payer(wallet(1), [[W - 2, 1]], { rating: { week: W - 1, up: true } }),
  ]).usefulness;
  assert.equal(repetido.ratings, 1);
});

test('los usuarios sin wallet no califican', () => {
  const r = score([payer('', [[W - 1, 50]], { rating: { week: W - 1, up: false } })]);
  assert.equal(r.usefulness.ratings, 0);
});

test('veinte pulgares abajo de wallets que no pagaron no le hacen nada al servicio', () => {
  const buenos = [0, 1, 2].map((i) => payer(wallet(i), [[W - 1, 2]], { rating: { week: W - 1, up: true } }));
  const ataque = Array.from({ length: 20 }, (_, i) => payer(wallet(100 + i), [], { rating: { week: W, up: false } }));
  assert.deepEqual(score([...buenos, ...ataque]), score(buenos));
});

// ─── Usuarios sin wallet ────────────────────────────────────────────────────

test('todas las llamadas sin wallet cuentan juntas como un solo pagador', () => {
  const r = score([payer('', [[W - 1, 500, 5]])], [], {}, NO_DECAY);
  near(r.noClaim.good + r.noClaim.bad, 3);
  near(r.noClaim.bad, 0.03);
  assert.equal(r.noClaim.callsWithoutWallet, 500);
  assert.equal(r.noClaim.paidCalls, 500);
  assert.equal(r.noClaim.payers, 0);
  assert.equal(r.state, 'established');
});

test('el grupo sin wallet no es «pagador nuevo»: en la cadena no se sabe quién es quién', () => {
  near(score([payer('', [[W, 2]])]).noClaim.good, 2);
});

// ─── Nuevo o establecido ────────────────────────────────────────────────────

test('«nuevo» hasta juntar 3 llamadas pagadas que cuenten', () => {
  assert.equal(score([payer(wallet(1), [[W - 1, 2]])]).state, 'new');
  assert.equal(score([payer(wallet(1), [[W - 1, 3]])]).state, 'established');
  assert.equal(score([payer(wallet(1), [[W - 1, 1]]), payer(wallet(2), [[W, 1]]), payer('', [[W - 2, 1]])]).state, 'established');
  // Las del propio publicador, las viejas y las del dueño anterior no cuentan.
  assert.equal(score([payer(wallet(1), [[W - 1, 300]], { excluded: true })]).state, 'new');
  assert.equal(score([payer(wallet(1), [[W - 12, 300]])]).state, 'new');
  assert.equal(score([payer(wallet(1), [[W - 5, 300]])], [], { since: W - 1 }).state, 'new');
  // Un reembolso sin su llamada no es una llamada pagada.
  assert.equal(score([payer(wallet(1), [[W - 1, 2, 3]])]).state, 'new');
  // Lo que ve el gateway no es una llamada pagada.
  assert.equal(score([], [caller('u:1', [[W - 1, 300]])]).state, 'new');
});

// ─── Fiabilidad ─────────────────────────────────────────────────────────────

test('cada cliente al que le falla el servicio baja la fiabilidad', () => {
  let last = 1;
  for (let failing = 0; failing <= 6; failing++) {
    const callers = Array.from({ length: 6 }, (_, i) => caller(`u:${i}`, [[W - 1, i < failing ? 0 : 2, i < failing ? 2 : 0]]));
    const r = score([], callers);
    assert.ok(r.reliability.measured.floor < last, `${failing} clientes con fallos`);
    last = r.reliability.measured.floor;
    // Lo medido es exactamente lo que se atestaría, y todavía no mueve el puntaje.
    assert.deepEqual(r.reliability.measured, measureReliability({ week: W, since: 0, callers }));
    assert.equal(r.score, score([]).score);
  }
});

test('un servicio que le falla a la mitad de sus clientes queda muy por debajo de uno que responde', () => {
  const payers = [0, 1, 2, 3, 4, 5].map((i) => payer(wallet(i), [[W - 1, 2]]));
  const okCalls = payers.map((_, i) => caller(`u:${i}`, [[W - 1, 4]]));
  const flakyCalls = payers.map((_, i) => caller(`u:${i}`, [[W - 1, 2, 2]]));
  // Sin la atestación, en la cadena los dos se ven iguales: es lo que DR-07 viene a resolver.
  assert.equal(score(payers, okCalls).score, score(payers, flakyCalls).score);
  // Con lo que Kiba atestó al cerrar la semana pasada, ya no.
  const attest = (callers: Caller[]) => ({ attested: { floor: measureReliability({ week: W - 1, since: 0, callers }).floor, week: W - 1 } });
  const ok = score(payers, okCalls, attest(okCalls));
  const flaky = score(payers, flakyCalls, attest(flakyCalls));
  assert.equal(ok.noClaim.floor, flaky.noClaim.floor);
  assert.ok(flaky.score < ok.score * 0.8, `${flaky.score} contra ${ok.score}`);
});

// ─── Fiabilidad atestada (DR-07) ────────────────────────────────────────────

test('con una atestación, el piso de fiabilidad del puntaje es el atestado y no lo que el gateway lleva medido', () => {
  const payers = [0, 1, 2].map((i) => payer(wallet(i), [[W - 1, 2]]));
  // El gateway vio que esta semana todo falla; lo atestado al cierre anterior decía 0,95.
  const callers = [0, 1, 2, 3].map((i) => caller(`u:${i}`, [[W, 0, 50]]));
  const r = score(payers, callers, { attested: { floor: 0.95, week: W - 1 } });
  assert.deepEqual([r.reliability.floor, r.reliability.attested, r.reliability.week], [0.95, true, W - 1]);
  assert.ok(r.reliability.measured.floor < 0.6, `medido ${r.reliability.measured.floor}`);
  assert.equal(r.reliability.measured.failed, 200);
  assert.equal(r.score, Math.round(0.95 * r.usefulness.floor * r.noClaim.floor * 1e4) / 1e4);
});

test('sin atestación, la fiabilidad del puntaje es la de un servicio sin datos, vea lo que vea el gateway', () => {
  assert.equal(noDataReliabilityFloor(), 0.864);
  const bien = score([], [0, 1, 2, 3, 4].map((i) => caller(`u:${i}`, [[W - 1, 100]])));
  const mal = score([], [0, 1, 2, 3, 4].map((i) => caller(`u:${i}`, [[W - 1, 0, 100]])));
  for (const r of [bien, mal]) {
    assert.deepEqual([r.reliability.floor, r.reliability.attested, r.score], [0.864, false, 0.4131]);
    assert.equal('week' in r.reliability, false);
  }
  assert.ok(bien.reliability.measured.floor > 0.9 && mal.reliability.measured.floor < 0.5);
  for (const none of [null, undefined]) assert.equal(score([], [], { attested: none }).reliability.attested, false);
});

test('el ejemplo C del modelo (servicio inflado que falla) da 0,34 con su fiabilidad atestada y 0,49 sin ella', () => {
  const rel = dimension(PARAMS.priors.reliability, 6, 3).floor;
  const nc = dimension(PARAMS.priors.noClaim, 9, 0).floor;
  const us = dimension(PARAMS.priors.usefulness, 0, 0).floor;
  assert.equal((rel * us * nc).toFixed(2), '0.34');
  assert.equal((noDataReliabilityFloor() * us * nc).toFixed(2), '0.43');
  // Sin fiabilidad en absoluto (lo que se veía antes de DR-07): casi lo mismo que un servicio nuevo.
  assert.equal((us * nc).toFixed(2), '0.49');
});

test('una atestación vale si resume una semana ya cerrada y dentro de la ventana', () => {
  const at = (week: number, over: Partial<ScoreInput> = {}) => score([], [], { attested: { floor: 0.5, week }, ...over }).reliability;
  // La semana pasada y la más vieja de la ventana (11 semanas atrás) valen.
  assert.deepEqual([at(W - 1).floor, at(W - 1).attested], [0.5, true]);
  assert.deepEqual([at(W - 11).floor, at(W - 11).attested], [0.5, true]);
  // La de la semana en curso (todavía abierta) y una futura, no.
  for (const w of [W, W + 1, W + 50]) assert.deepEqual([at(w).floor, at(w).attested], [0.864, false], `semana ${w - W}`);
  // Una más vieja que la ventana habla de llamadas que ya no cuentan.
  for (const w of [W - 12, W - 40, 0, -1]) assert.deepEqual([at(w).floor, at(w).attested], [0.864, false], `semana ${w - W}`);
});

test('una atestación anterior a la identidad vigente no vale: es del dueño anterior', () => {
  const at = (week: number, since: number) => score([], [], { attested: { floor: 0.2, week }, since }).reliability.attested;
  assert.equal(at(W - 3, W - 2), false);
  assert.equal(at(W - 2, W - 2), true);
  assert.equal(at(W - 1, W - 2), true);
  // Una identidad que empieza esta semana, o la que viene, todavía no tiene ninguna semana cerrada.
  assert.equal(at(W - 1, W), false);
  assert.equal(at(W - 1, W + 1), false);
});

test('una atestación con un valor imposible no se usa, y un valor válido se lleva a 4 decimales', () => {
  const con = (attested: unknown) => score([], [], { attested: attested as ScoreInput['attested'] }).reliability;
  for (const floor of [Number.NaN, Number.POSITIVE_INFINITY, -0.01, 1.0001, 8640, 'x', null, undefined, {}]) {
    assert.deepEqual([con({ floor, week: W - 1 }).floor, con({ floor, week: W - 1 }).attested], [0.864, false], `piso ${String(floor)}`);
  }
  for (const week of [Number.NaN, W - 1.5, null, undefined, 'ayer']) {
    assert.equal(con({ floor: 0.9, week }).attested, false, `semana ${String(week)}`);
  }
  for (const raro of ['0.9', 7, [], true]) assert.equal(con(raro).attested, false);
  // Los extremos son válidos: 0 (siempre falla) y 1.
  assert.deepEqual([con({ floor: 0, week: W - 1 }).floor, con({ floor: 0, week: W - 1 }).attested], [0, true]);
  assert.equal(score([], [], { attested: { floor: 0, week: W - 1 } }).score, 0);
  assert.equal(con({ floor: 1, week: W - 1 }).floor, 1);
  assert.equal(con({ floor: 0.123449, week: W - 1 }).floor, 0.1234);
  // Llegan como texto (JSON de la base): valen igual.
  assert.deepEqual([con({ floor: '0.75', week: String(W - 1) }).floor, con({ floor: '0.75', week: String(W - 1) }).week], [0.75, W - 1]);
  assert.deepEqual(validAttestation({ floor: 0.5, week: 5 }, { from: 5, to: 6 }), { floor: 0.5, week: 5 });
  assert.equal(validAttestation({ floor: 0.5, week: 6 }, { from: 5, to: 6 }), null);
  assert.equal(validAttestation({ floor: 0.5, week: 5 }, { from: 6, to: 5 }), null);
});

test('la atestación solo mueve la fiabilidad: lo demás del resultado queda igual', () => {
  const payers = [0, 1, 2, 3].map((i) => payer(wallet(i), [[W - 2, 3, i === 0 ? 1 : 0]], { rating: { week: W - 1, up: i !== 1 } }));
  const callers = [caller('u:1', [[W - 1, 9, 1]])];
  const sin = score(payers, callers);
  const con = score(payers, callers, { attested: { floor: 0.7, week: W - 1 } });
  assert.deepEqual({ ...con, score: 0, reliability: null }, { ...sin, score: 0, reliability: null });
  assert.deepEqual(con.reliability.measured, sin.reliability.measured);
  assert.ok(con.score < sin.score);
  // Mejor atestación, mejor puntaje, siempre.
  let last = -1;
  for (const floor of [0, 0.1, 0.5, 0.864, 0.95, 1]) {
    const s = score(payers, callers, { attested: { floor, week: W - 1 } }).score;
    assert.ok(s > last, `piso ${floor}`);
    last = s;
  }
});

test('measureReliability: lo que se atesta al cerrar una semana no incluye la siguiente ni lo del publicador', () => {
  const callers = [
    caller('u:1', [[W - 1, 8, 2], [W, 0, 500]]),
    caller('u:2', [[W - 1, 5]]),
    caller('u:dueño', [[W - 1, 0, 900]], { excluded: true }),
  ];
  const cierre = measureReliability({ week: W - 1, since: 0, callers });
  assert.deepEqual([cierre.callers, cierre.calls, cierre.failed], [2, 15, 2]);
  const hoy = measureReliability({ week: W, since: 0, callers });
  assert.deepEqual([hoy.callers, hoy.calls, hoy.failed], [2, 515, 502]);
  assert.ok(hoy.floor < cierre.floor);
  // Sin llamadas que cuenten: el piso de un servicio sin datos.
  const nada = measureReliability({ week: W - 1, since: 0, callers: [callers[2]] });
  assert.deepEqual([nada.callers, nada.calls, nada.floor, nada.mean], [0, 0, 0.864, 0.95]);
  // Lo anterior a la identidad no cuenta.
  assert.equal(measureReliability({ week: W - 1, since: W, callers }).callers, 0);
});

// ─── Entradas raras ─────────────────────────────────────────────────────────

test('no importa el orden en que lleguen los pagadores ni las semanas', () => {
  const payers: Payer[] = [];
  const callers: Caller[] = [];
  const r = rng(7);
  for (let i = 0; i < 40; i++) {
    const weeks: Array<[number, number, number]> = [];
    for (let k = 0; k < 12; k++) if (r() < 0.4) weeks.push([W - k, 1 + Math.floor(r() * 9), Math.floor(r() * 2)]);
    payers.push(payer(wallet(i), weeks, r() < 0.5 ? { rating: { week: W - Math.floor(r() * 12), up: r() < 0.7 } } : {}));
    callers.push(caller(`u:${i}`, weeks.map(([w, c]) => [w, c, Math.floor(r() * 3)] as [number, number, number])));
  }
  const base = score(payers, callers);
  const shuffled = <T,>(xs: T[]): T[] => xs.map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
  for (let n = 0; n < 5; n++) {
    const p2 = shuffled(payers).map((p) => ({ ...p, weeks: shuffled(p.weeks) }));
    const c2 = shuffled(callers).map((c) => ({ ...c, weeks: shuffled(c.weeks) }));
    const again = score(p2, c2);
    // La suma en otro orden puede cambiar el último decimal de un peso; lo publicado no cambia.
    assert.equal(again.score, base.score);
    assert.deepEqual(
      [again.reliability.measured.floor, again.usefulness.floor, again.noClaim.floor, again.state, again.noClaim.paidCalls],
      [base.reliability.measured.floor, base.usefulness.floor, base.noClaim.floor, base.state, base.noClaim.paidCalls],
    );
  }
});

test('un pagador o una semana repetidos en la entrada se suman, no se pisan', () => {
  const junto = score([payer(wallet(1), [[W - 1, 3, 1], [W - 2, 2]])]);
  const partido = score([payer(wallet(1), [[W - 1, 1]]), payer(wallet(1), [[W - 1, 2, 1], [W - 2, 1], [W - 2, 1]])]);
  assert.deepEqual(partido, junto);
});

test('números inválidos cuentan como cero y nada se rompe', () => {
  const basura = [
    { id: wallet(1), weeks: [{ week: W - 1, calls: -5, refunded: -2 }] },
    { id: wallet(2), weeks: [{ week: W - 1, calls: Number.NaN, refunded: Number.POSITIVE_INFINITY }] },
    { id: wallet(3), weeks: [{ week: 2969.5, calls: 100, refunded: 0 }] },
    { id: wallet(4), weeks: [{ week: Number.NaN, calls: 100, refunded: 0 }] },
    { id: wallet(5), weeks: [{ week: W - 1, calls: 'x' as unknown as number, refunded: null as unknown as number }] },
    { id: wallet(6), weeks: undefined as unknown as [] },
    { id: wallet(7), weeks: [], rating: { week: Number.NaN, up: true } },
  ] as Payer[];
  const r = score(basura, [{ id: 'u:1', weeks: [{ week: W, ok: -1, failed: Number.NaN }] }]);
  assert.deepEqual(r, score([]));
  // Las llamadas con decimales se truncan: en la cadena son enteros.
  assert.equal(score([payer(wallet(1), [[W - 1, 2.9]])]).noClaim.paidCalls, 2);
  // Una semana que llega como texto (JSON) vale igual.
  const texto = score([{ id: wallet(1), weeks: [{ week: String(W - 1) as unknown as number, calls: 2, refunded: 0 }] }]);
  assert.deepEqual(texto, score([payer(wallet(1), [[W - 1, 2]])]));
});

test('números enormes: mil millones de llamadas no desbordan nada', () => {
  const r = score(
    Array.from({ length: 50 }, (_, i) => payer(wallet(i), [[W - 1, 1_000_000_000, 7]])),
    Array.from({ length: 50 }, (_, i) => caller(`u:${i}`, [[W - 1, 1_000_000_000, 3]])),
  );
  for (const v of [r.score, r.reliability.floor, r.reliability.measured.floor, r.usefulness.floor, r.noClaim.floor]) assert.ok(Number.isFinite(v) && v > 0 && v < 1);
  assert.equal(r.noClaim.paidCalls, 50_000_000_000);
});

test('con los mismos datos da siempre exactamente lo mismo', () => {
  const payers = Array.from({ length: 30 }, (_, i) => payer(wallet(i), [[W - (i % 12), 1 + (i % 4), i % 7 === 0 ? 1 : 0]], i % 2 ? { rating: { week: W - (i % 5), up: i % 3 !== 0 } } : {}));
  const callers = payers.map((p, i) => caller(`u:${i}`, [[W - (i % 12), 3, i % 5 === 0 ? 1 : 0]]));
  const a = JSON.stringify(score(payers, callers));
  for (let i = 0; i < 5; i++) assert.equal(JSON.stringify(score(payers, callers)), a);
  // No modifica lo que recibe.
  const frozen = JSON.stringify({ payers, callers });
  score(payers, callers);
  assert.equal(JSON.stringify({ payers, callers }), frozen);
});

// ─── Propiedades ────────────────────────────────────────────────────────────

test('propiedad: una observación buena más nunca baja el piso, y una mala más nunca lo sube', () => {
  const r = rng(11);
  for (let i = 0; i < 400; i++) {
    const prior = [0.95, 0.7, 0.98][i % 3];
    const good = r() * (r() < 0.2 ? 5000 : 30);
    const bad = r() * (r() < 0.2 ? 500 : 10);
    const step = 0.05 + r() * 3;
    const d = dimension(prior, good, bad);
    assert.ok(dimension(prior, good + step, bad).floor >= d.floor, `buena: ${good}/${bad}+${step}`);
    assert.ok(dimension(prior, good, bad + step).floor <= d.floor, `mala: ${good}/${bad}+${step}`);
    assert.ok(d.floor <= d.mean + 1e-4, 'el piso no pasa de la media');
    assert.ok(d.floor > 0 && d.floor < 1 && d.mean > 0 && d.mean < 1);
  }
});

test('propiedad: con cualquier entrada el puntaje queda entre 0 y 1 y es el producto de los pisos', () => {
  const r = rng(23);
  for (let n = 0; n < 250; n++) {
    const payers: Payer[] = [];
    const callers: Caller[] = [];
    const count = Math.floor(r() * 25);
    for (let i = 0; i < count; i++) {
      const weeks: Array<[number, number, number]> = [];
      for (let k = -1; k < 14; k++) if (r() < 0.3) weeks.push([W - k, Math.floor(r() * (r() < 0.1 ? 5000 : 8)), Math.floor(r() * 4)]);
      payers.push(
        payer(r() < 0.1 ? '' : wallet(i), weeks, {
          excluded: r() < 0.1,
          rating: r() < 0.5 ? { week: W - Math.floor(r() * 15) + 1, up: r() < 0.6 } : null,
        }),
      );
      callers.push(caller(`u:${i}`, weeks.map(([w]) => [w, Math.floor(r() * 9), Math.floor(r() * 3)] as [number, number, number]), { excluded: r() < 0.1 }));
    }
    const attested = r() < 0.6 ? { floor: 0.05 + r() * 0.95, week: W - Math.floor(r() * 15) + 1 } : null;
    const s = computeScore({ week: W, since: r() < 0.3 ? W - Math.floor(r() * 14) : 0, payers, callers, attested });
    assert.ok(s.reliability.floor > 0 && s.reliability.floor <= 1);
    if (!s.reliability.attested) assert.equal(s.reliability.floor, 0.864);
    else assert.ok(s.reliability.week! < W && s.reliability.week! >= s.from);
    for (const d of [s.reliability.measured, s.usefulness, s.noClaim]) {
      assert.ok(d.floor > 0 && d.floor < 1 && d.mean > 0 && d.mean < 1 && d.good >= 0 && d.bad >= 0);
      assert.ok(d.floor <= d.mean + 1e-4);
    }
    assert.ok(s.score > 0 && s.score < 1);
    assert.equal(s.score, Math.round(s.reliability.floor * s.usefulness.floor * s.noClaim.floor * 1e4) / 1e4);
    // Nadie pesa más que su tope: el peso total no pasa de 3 por pagador.
    const wallets = new Set(payers.map((p) => p.id)).size;
    assert.ok(s.noClaim.good + s.noClaim.bad <= PARAMS.payerCap * wallets + 1e-9);
    assert.ok(s.usefulness.good + s.usefulness.bad <= wallets + 1e-9);
    assert.ok(s.reliability.measured.good + s.reliability.measured.bad <= PARAMS.payerCap * callers.length + 1e-9);
  }
});

test('propiedad: sumar llamadas pagadas sin reembolso a pagadores que ya contaban nunca baja «sin reclamo»', () => {
  const r = rng(31);
  for (let n = 0; n < 150; n++) {
    const payers = Array.from({ length: 1 + Math.floor(r() * 10) }, (_, i) =>
      payer(wallet(i), [[W - 1 - Math.floor(r() * 10), 1 + Math.floor(r() * 5), Math.floor(r() * 2)]]),
    );
    const before = score(payers).noClaim.floor;
    const i = Math.floor(r() * payers.length);
    const more = payers.map((p, k) => (k === i ? { ...p, weeks: [...p.weeks, { week: W - Math.floor(r() * 11), calls: 1 + Math.floor(r() * 20), refunded: 0 }] } : p));
    assert.ok(score(more).noClaim.floor >= before - 1e-9);
  }
});

// ─── Parámetros distintos ───────────────────────────────────────────────────

test('los parámetros se pueden cambiar sin tocar el código (otra versión de la fórmula)', () => {
  const payers = [payer(wallet(1), [[W - 1, 1000]]), payer(wallet(2), [[W - 6, 2]])];
  const base = score(payers);
  const topeAlto = score(payers, [], {}, { ...PARAMS, payerCap: 10 });
  assert.ok(topeAlto.noClaim.good > base.noClaim.good);
  const ventanaCorta = score(payers, [], {}, { ...PARAMS, windowWeeks: 4 });
  assert.equal(ventanaCorta.noClaim.payers, 1);
  const exigente = score(payers, [], {}, { ...PARAMS, quantile: 0.01 });
  assert.ok(exigente.score < base.score);
  assert.equal(score(payers, [], {}, { ...PARAMS, minPaidCalls: 5000 }).state, 'new');
});

// ─── Tamaño ─────────────────────────────────────────────────────────────────

test('un servicio con 5.000 pagadores y 12 semanas se calcula en menos de un segundo', () => {
  const payers = Array.from({ length: 5000 }, (_, i) =>
    payer(wallet(i), Array.from({ length: 12 }, (_, k) => [W - k, 1 + ((i + k) % 5), (i + k) % 37 === 0 ? 1 : 0] as [number, number, number]), {
      rating: i % 3 === 0 ? { week: W - (i % 12), up: i % 10 !== 0 } : null,
    }),
  );
  const callers = Array.from({ length: 5000 }, (_, i) =>
    caller(`u:${i}`, Array.from({ length: 12 }, (_, k) => [W - k, 2 + (i % 3), (i + k) % 29 === 0 ? 1 : 0] as [number, number, number])),
  );
  const t0 = performance.now();
  const r = score(payers, callers);
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `tardó ${ms.toFixed(0)} ms`);
  assert.equal(r.noClaim.payers, 5000);
  assert.equal(r.state, 'established');
  assert.ok(r.score > 0.5);
});
