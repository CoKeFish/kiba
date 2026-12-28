// Límite diario de gasto: el módulo solo (limits.ts). El cobro de punta a punta, por cada forma de
// pago, está en limits-calls.test.ts.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
import { TRUNCATE_SQL } from './_setup-env';
// Si faltan menos de diez minutos para las 00:00 UTC, espera al cambio de día antes de empezar.
import { secondsToWaitForNextUtcDay } from './_dia-utc';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { db, initDb, pool, withTransaction } from '../src/db';
import {
  DAILY_LIMIT_MAX_USD,
  LIMIT_MESSAGE_PREFIX,
  LimitInputError,
  SpendLimitError,
  chargeAmount,
  confirmSpend,
  dayResetsAt,
  defaultLimitLamports,
  defaultLimitProblem,
  fmtUsd,
  limitErrorBody,
  limitMode,
  limitStatus,
  limitStatusDto,
  parseLimitUsd,
  releaseSpend,
  reserveSpend,
  setDailyLimit,
  utcDay,
} from '../src/limits';

const USD = (n: number) => Math.round(n * 1e7);
const DAY = 86_400;
/** Un día fijo (UTC) para no depender del reloj: las 12:00 del día 20 000 desde 1970. */
const D = 20_000;
const NOON = D * DAY + 12 * 3600;

before(async () => {
  await initDb();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  delete process.env.DAILY_LIMIT_MODE;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
});

async function user(email: string, limitUsd?: number): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`)
    .run(email, NOON);
  const id = Number(r.lastInsertRowid);
  if (limitUsd !== undefined) await setDailyLimit(id, USD(limitUsd));
  return id;
}
const reserve = (userId: number, usd: number, now = NOON) => reserveSpend({ userId, connectionId: null, lamports: USD(usd), service: 'svc', now });
const spent = async (userId: number, now = NOON) => (await limitStatus(userId, now)).spentLamports;
const rows = async (userId: number) =>
  (await db.prepare('SELECT status, amount, day, paid_with FROM spend_reservations WHERE user_id = ? ORDER BY id').all(userId)) as Array<{
    status: string;
    amount: number;
    day: number;
    paid_with: string | null;
  }>;
async function rejects(p: Promise<unknown>): Promise<SpendLimitError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof SpendLimitError, `se esperaba SpendLimitError y llegó: ${(err as Error).message}`);
    return err;
  }
  assert.fail('la llamada pasó y debía rechazarse por el límite');
}

// ─── El límite de la cuenta ─────────────────────────────────────────────────

test('una cuenta nueva usa el límite por defecto: 1 USD al día', async () => {
  const u = await user('nueva@test');
  const s = await limitStatus(u, NOON);
  assert.equal(s.limitLamports, USD(1));
  assert.equal(s.isDefault, true);
  assert.equal(s.spentLamports, 0);
  assert.equal(s.remainingLamports, USD(1));
  assert.equal(s.mode, 'enforce');
});

test('cambiar el valor por defecto mueve a quien no fijó su límite y no a quien sí', async () => {
  const sinLimite = await user('defecto@test');
  const conLimite = await user('propio@test', 0.3);
  process.env.DAILY_LIMIT_DEFAULT_USD = '2.5';
  assert.equal((await limitStatus(sinLimite, NOON)).limitLamports, USD(2.5));
  assert.equal((await limitStatus(conLimite, NOON)).limitLamports, USD(0.3));
  assert.equal((await limitStatus(conLimite, NOON)).isDefault, false);
  // Y el nuevo valor es el que se aplica al apartar.
  await reserve(sinLimite, 2.5);
  await rejects(reserve(sinLimite, 0.0000001));
});

test('un valor por defecto inválido en el entorno no deja la cuenta sin límite', () => {
  for (const bad of ['abc', '-1', '', '   ', 'Infinity', 'NaN', String(DAILY_LIMIT_MAX_USD + 1)]) {
    process.env.DAILY_LIMIT_DEFAULT_USD = bad;
    assert.equal(defaultLimitLamports(), USD(1), `con DAILY_LIMIT_DEFAULT_USD=${JSON.stringify(bad)}`);
  }
  process.env.DAILY_LIMIT_DEFAULT_USD = '0';
  assert.equal(defaultLimitLamports(), 0);
  process.env.DAILY_LIMIT_DEFAULT_USD = '0.05';
  assert.equal(defaultLimitLamports(), USD(0.05));
});

test('volver al valor por defecto con null', async () => {
  const u = await user('vuelve@test', 7);
  assert.equal((await limitStatus(u, NOON)).isDefault, false);
  const s = await setDailyLimit(u, null);
  assert.equal(s.isDefault, true);
  assert.equal(s.limitLamports, USD(1));
});

test('parseLimitUsd acepta de 0 al máximo con siete decimales y rechaza lo demás', () => {
  assert.equal(parseLimitUsd(null), null);
  assert.equal(parseLimitUsd(0), 0);
  assert.equal(parseLimitUsd(0.05), USD(0.05));
  assert.equal(parseLimitUsd(0.29), USD(0.29));
  assert.equal(parseLimitUsd(0.0000001), 1);
  assert.equal(parseLimitUsd(DAILY_LIMIT_MAX_USD), USD(DAILY_LIMIT_MAX_USD));
  for (const bad of [-0.01, -1, NaN, Infinity, -Infinity, DAILY_LIMIT_MAX_USD + 0.01, 1e12, 0.00000001, 0.123456789, '5', '', undefined, {}, [], true]) {
    assert.throws(() => parseLimitUsd(bad), LimitInputError, `debía rechazar ${JSON.stringify(bad)} (${String(bad)})`);
  }
});

test('setDailyLimit no guarda un valor fuera de rango aunque le llegue directo', async () => {
  const u = await user('directo@test', 2);
  for (const bad of [-1, 1.5, NaN, USD(DAILY_LIMIT_MAX_USD) + 1]) {
    await assert.rejects(setDailyLimit(u, bad), LimitInputError);
  }
  assert.equal((await limitStatus(u, NOON)).limitLamports, USD(2));
  await assert.rejects(setDailyLimit(999_999, USD(1)), /user not found/);
});

// ─── Apartar: lo que cabe y lo que no ───────────────────────────────────────

test('llegar exacto al límite pasa; la unidad más pequeña por encima, no', async () => {
  const u = await user('exacto@test', 1);
  await reserve(u, 0.95);
  await reserve(u, 0.05);
  assert.equal(await spent(u), USD(1));
  const err = await rejects(reserveSpend({ userId: u, connectionId: null, lamports: 1, service: 'svc', now: NOON }));
  assert.equal(err.code, 'daily_limit_reached');
  assert.equal(err.remainingLamports, 0);
  assert.equal(await spent(u), USD(1));
});

test('la llamada que cruzaría el límite se rechaza entera y no deja nada apartado', async () => {
  const u = await user('cruza@test', 1);
  await reserve(u, 0.95);
  const err = await rejects(reserve(u, 0.1));
  assert.equal(err.code, 'daily_limit_reached');
  assert.equal(err.spentLamports, USD(0.95));
  assert.equal(err.remainingLamports, USD(0.05));
  assert.equal(err.priceLamports, USD(0.1));
  assert.equal(await spent(u), USD(0.95));
  assert.equal((await rows(u)).length, 1);
  // Una más barata todavía cabe.
  await reserve(u, 0.05);
});

test('una llamada de precio 0 pasa con el límite agotado y no cuenta', async () => {
  const u = await user('gratis@test', 0.1);
  await reserve(u, 0.1);
  assert.equal(await reserve(u, 0), null);
  assert.equal(await spent(u), USD(0.1));
  assert.equal((await rows(u)).length, 1);
});

test('con el límite en 0 no pasa ninguna llamada de pago', async () => {
  const u = await user('cero@test', 0);
  const err = await rejects(reserveSpend({ userId: u, connectionId: null, lamports: 1, service: 'svc', now: NOON }));
  assert.equal(err.code, 'price_over_daily_limit');
  assert.match(err.message, /^límite diario en 0 USD/);
  assert.match(err.message, /No se cobró nada/);
  assert.equal(limitErrorBody(err).retryAt, undefined);
  assert.equal(await reserve(u, 0), null); // lo gratis sigue pasando
});

test('una llamada más cara que el límite entero se rechaza con otro código: esperar no sirve', async () => {
  const u = await user('cara@test', 0.05);
  const err = await rejects(reserve(u, 0.65));
  assert.equal(err.code, 'price_over_daily_limit');
  assert.match(err.message, /^límite diario insuficiente/);
  assert.match(err.message, /0\.65 USD/);
  assert.match(err.message, /0\.05 USD/);
  const body = limitErrorBody(err);
  assert.equal(body.code, 'price_over_daily_limit');
  assert.equal(body.retryAt, undefined);
  assert.equal(body.resetsAt, dayResetsAt(D));
});

test('el rechazo dice el precio, lo que queda, el límite, que no se cobró, cuándo se renueva y quién lo cambia', async () => {
  const u = await user('texto@test', 0.05);
  await reserve(u, 0.045);
  const err = await rejects(reserve(u, 0.01));
  assert.ok(err.message.startsWith(LIMIT_MESSAGE_PREFIX));
  assert.match(err.message, /^límite diario alcanzado/);
  assert.match(err.message, /cuesta 0\.01 USD/);
  assert.match(err.message, /quedan 0\.005 USD del límite de 0\.05 USD/);
  assert.match(err.message, /gastado hoy: 0\.045 USD/);
  assert.match(err.message, /No se cobró nada/);
  assert.match(err.message, /00:00 UTC, en 12 h 0 min/);
  assert.match(err.message, /Solo el dueño de la cuenta puede cambiarlo, desde el panel de Kiba/);
  assert.match(err.message, /un asistente no puede/);
  assert.match(err.message, /\/app\/billing/);
  assert.deepEqual(limitErrorBody(err), {
    error: err.message,
    code: 'daily_limit_reached',
    limitedBy: 'account',
    limitUsd: 0.05,
    spentUsd: 0.045,
    remainingUsd: 0.005,
    priceUsd: 0.01,
    resetsAt: (D + 1) * DAY,
    retryAt: (D + 1) * DAY,
  });
});

test('los montos se leen con dos decimales como mínimo y hasta siete', () => {
  assert.equal(fmtUsd(USD(1)), '1.00');
  assert.equal(fmtUsd(USD(0.05)), '0.05');
  assert.equal(fmtUsd(USD(0.005)), '0.005');
  assert.equal(fmtUsd(USD(0.0003)), '0.0003');
  assert.equal(fmtUsd(0), '0.00');
  assert.equal(fmtUsd(1), '0.0000001');
  assert.equal(fmtUsd(USD(1000)), '1000.00');
});

test('un usuario que no existe no aparta nada', async () => {
  await assert.rejects(reserveSpend({ userId: 424_242, connectionId: null, lamports: 5, service: 'svc', now: NOON }), /user not found/);
});

test('un monto que no es un entero no negativo no se aparta', async () => {
  const u = await user('monto@test', 1);
  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2]) {
    await assert.rejects(reserveSpend({ userId: u, connectionId: null, lamports: bad, service: 'svc', now: NOON }), /monto inválido/);
  }
  assert.equal((await rows(u)).length, 0);
});

test('el gasto de una cuenta no toca el de otra', async () => {
  const a = await user('a@test', 0.1);
  const b = await user('b@test', 0.1);
  await reserve(a, 0.1);
  await rejects(reserve(a, 0.01));
  await reserve(b, 0.1);
  assert.equal(await spent(a), USD(0.1));
  assert.equal(await spent(b), USD(0.1));
});

// ─── Llamadas simultáneas ───────────────────────────────────────────────────

test('20 llamadas a la vez contra un límite que solo permite 5: pasan 5 exactas', async () => {
  const u = await user('veinte@test', 0.05);
  const out = await Promise.allSettled(Array.from({ length: 20 }, () => reserve(u, 0.01)));
  const ok = out.filter((r) => r.status === 'fulfilled');
  const no = out.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(ok.length, 5);
  assert.equal(no.length, 15);
  assert.ok(no.every((r) => r.reason instanceof SpendLimitError && r.reason.code === 'daily_limit_reached'));
  assert.equal(await spent(u), USD(0.05));
  assert.equal((await rows(u)).length, 5);
});

test('llamadas simultáneas de precios distintos: el total nunca pasa del límite', async () => {
  const u = await user('mezcla@test', 1);
  const prices = Array.from({ length: 60 }, (_, i) => USD(0.01) * ((i % 9) + 1)); // de 0,01 a 0,09
  const out = await Promise.allSettled(prices.map((lamports) => reserveSpend({ userId: u, connectionId: null, lamports, service: 'svc', now: NOON })));
  const passed = out.flatMap((r, i) => (r.status === 'fulfilled' ? [prices[i]] : []));
  const total = passed.reduce((s, p) => s + p, 0);
  assert.ok(total <= USD(1), `pasaron ${total} y el límite es ${USD(1)}`);
  assert.equal(await spent(u), total);
  // Lo rechazado de verdad no cabía en lo que quedaba cuando le tocó: al menos, lo más barato rechazado no cabe ahora.
  const rejected = out.flatMap((r, i) => (r.status === 'rejected' ? [prices[i]] : []));
  assert.ok(rejected.length > 0);
  assert.ok(Math.min(...rejected) > USD(1) - total);
});

test('apartar, soltar y volver a apartar a la vez: lo que queda al final cuadra', async () => {
  const u = await user('vaiven@test', 0.1);
  for (let round = 0; round < 5; round++) {
    const out = await Promise.allSettled(Array.from({ length: 12 }, () => reserve(u, 0.02)));
    const held = out.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
    assert.equal(held.length, 5, `ronda ${round}`);
    await Promise.all(held.map((h) => releaseSpend(h)));
    assert.equal(await spent(u), 0);
  }
});

// ─── El cupo sigue al dinero ────────────────────────────────────────────────

test('soltar devuelve el cupo; confirmar lo deja gastado', async () => {
  const u = await user('sigue@test', 0.1);
  const a = await reserve(u, 0.1);
  await rejects(reserve(u, 0.01));
  await releaseSpend(a);
  assert.equal(await spent(u), 0);
  const b = await reserve(u, 0.1);
  await confirmSpend(b, 'deposit');
  assert.equal(await spent(u), USD(0.1));
  assert.deepEqual(
    (await rows(u)).map((r) => [r.status, r.paid_with]),
    [
      ['released', null],
      ['confirmed', 'deposit'],
    ],
  );
});

test('soltar dos veces, o soltar algo ya confirmado, no devuelve cupo de más', async () => {
  const u = await user('doble@test', 0.1);
  const a = await reserve(u, 0.04);
  const b = await reserve(u, 0.04);
  await releaseSpend(a);
  await releaseSpend(a);
  assert.equal(await spent(u), USD(0.04));
  await confirmSpend(b, 'credit');
  await releaseSpend(b);
  assert.equal(await spent(u), USD(0.04));
  await confirmSpend(a, 'credit'); // lo soltado no vuelve a contar
  assert.equal(await spent(u), USD(0.04));
  await confirmSpend(null, 'credit');
  await releaseSpend(null);
});

test('lo apartado por una llamada que nunca terminó sigue contando ese día', async () => {
  const u = await user('caida@test', 0.1);
  await reserve(u, 0.1); // el proceso muere aquí: nadie confirma ni suelta
  await rejects(reserve(u, 0.01));
  assert.equal(await spent(u), USD(0.1));
});

test('un reclamo aceptado días después no devuelve cupo: lo confirmado no se suelta', async () => {
  const u = await user('reclamo@test', 0.1);
  const a = await reserve(u, 0.1);
  await confirmSpend(a, 'credit');
  // La devolución del reclamo suma saldo, pero no pasa por el límite: el día sigue igual.
  await db.prepare('UPDATE users SET balance_lamports = balance_lamports + ? WHERE id = ?').run(USD(0.1), u);
  await rejects(reserve(u, 0.01));
});

// ─── El cambio de día ───────────────────────────────────────────────────────

test('rechazada a las 23:59:59 UTC, pasa a las 00:00:00: al día siguiente se puede pagar otra vez', async () => {
  const u = await user('medianoche@test', 0.05);
  const last = (D + 1) * DAY - 1;
  await reserve(u, 0.05, last);
  const err = await rejects(reserve(u, 0.01, last));
  assert.equal(err.resetsAt, (D + 1) * DAY);
  assert.match(err.message, /en 1 min/);
  const next = await reserve(u, 0.01, (D + 1) * DAY);
  assert.equal(next?.day, D + 1);
  assert.equal(await spent(u, (D + 1) * DAY), USD(0.01));
  assert.equal(await spent(u, last), USD(0.05));
});

test('el día se corta a las 00:00 UTC y la hora de renovación es la del día siguiente', () => {
  assert.equal(utcDay(D * DAY), D);
  assert.equal(utcDay(D * DAY + DAY - 1), D);
  assert.equal(utcDay((D + 1) * DAY), D + 1);
  assert.equal(dayResetsAt(D), (D + 1) * DAY);
  assert.equal(new Date(dayResetsAt(utcDay(Date.UTC(2026, 11, 24, 18, 30) / 1000)) * 1000).toISOString(), '2026-12-25T00:00:00.000Z');
});

test('una llamada que empieza antes de medianoche y termina después cuenta para el día en que se apartó', async () => {
  const u = await user('cruce@test', 0.05);
  const a = await reserve(u, 0.05, (D + 1) * DAY - 10);
  await confirmSpend(a, 'credit'); // termina ya en el día siguiente
  assert.equal(await spent(u, (D + 1) * DAY - 10), USD(0.05));
  assert.equal(await spent(u, (D + 1) * DAY + 10), 0);
  await reserve(u, 0.05, (D + 1) * DAY + 10);
});

test('la devolución de una llamada de ayer no regala cupo hoy', async () => {
  const u = await user('ayer@test', 0.05);
  const ayer = await reserve(u, 0.05, NOON - DAY);
  await reserve(u, 0.05, NOON);
  await releaseSpend(ayer); // la de ayer falla hoy y se devuelve
  assert.equal(await spent(u, NOON), USD(0.05));
  assert.equal(await spent(u, NOON - DAY), 0);
  await rejects(reserve(u, 0.01, NOON));
});

// ─── Cambiar el límite ──────────────────────────────────────────────────────

test('bajar el límite por debajo de lo gastado rechaza la siguiente; subirlo la deja pasar', async () => {
  const u = await user('cambia@test', 1);
  await reserve(u, 0.5);
  await setDailyLimit(u, USD(0.3));
  const s = await limitStatus(u, NOON);
  assert.equal(s.remainingLamports, 0);
  assert.equal(s.spentLamports, USD(0.5));
  const err = await rejects(reserve(u, 0.01));
  assert.equal(err.code, 'daily_limit_reached');
  await setDailyLimit(u, USD(0.6));
  await reserve(u, 0.1);
  await rejects(reserve(u, 0.01));
});

test('cambiar el límite mientras hay llamadas en curso: las ya apartadas terminan y las nuevas ven el límite nuevo', async () => {
  const u = await user('encurso@test', 1);
  const enCurso = await Promise.all(Array.from({ length: 5 }, () => reserve(u, 0.1)));
  await Promise.all([setDailyLimit(u, USD(0.2)), ...enCurso.map((r) => confirmSpend(r, 'credit'))]);
  assert.equal(await spent(u), USD(0.5));
  await rejects(reserve(u, 0.1));
});

// ─── Interruptor ────────────────────────────────────────────────────────────

test('modo observe: lleva la cuenta y no rechaza; modo off: no lleva la cuenta; otro valor: rechaza', async () => {
  const u = await user('modo@test', 0.05);
  process.env.DAILY_LIMIT_MODE = 'observe';
  assert.equal(limitMode(), 'observe');
  await reserve(u, 0.05);
  const extra = await reserve(u, 0.05);
  assert.ok(extra);
  assert.equal(await spent(u), USD(0.1));

  process.env.DAILY_LIMIT_MODE = 'OFF';
  assert.equal(limitMode(), 'off');
  assert.equal(await reserve(u, 5), null);
  assert.equal(await spent(u), USD(0.1));

  process.env.DAILY_LIMIT_MODE = 'cualquier-cosa';
  assert.equal(limitMode(), 'enforce');
  await rejects(reserve(u, 0.01));
});

// ─── Precio cotizado ────────────────────────────────────────────────────────

test('chargeAmount: solo acepta enteros que no sean negativos', () => {
  assert.equal(chargeAmount('0', 'x'), 0);
  assert.equal(chargeAmount('5000', 'x'), 5000);
  assert.equal(chargeAmount(5000, 'x'), 5000);
  assert.equal(chargeAmount(12n, 'x'), 12);
  for (const bad of ['-5', -5, -5n, '1.5', 1.5, '', ' 5', '5 ', '1e3', '0x10', '+5', 'abc', null, undefined, NaN, Infinity, '99999999999999999999', {}, [], [5], true]) {
    assert.throws(() => chargeAmount(bad, 'el servicio demo'), /^Error: precio inválido: el servicio demo cotizó/, `debía rechazar ${String(bad)}`);
  }
  // El rechazo por precio inválido sí es culpa del servicio: no lleva el prefijo del límite.
  assert.throws(() => chargeAmount('-1', 'x'), (e: Error) => !e.message.startsWith(LIMIT_MESSAGE_PREFIX));
});

// ─── Lo que ven el panel y la API ───────────────────────────────────────────

test('el estado del límite: límite, gastado, lo que queda y cuándo se renueva', async () => {
  const u = await user('estado@test', 0.5);
  const a = await reserve(u, 0.2);
  await confirmSpend(a, 'credit');
  await reserve(u, 0.1); // en curso: también cuenta
  const dto = limitStatusDto(await limitStatus(u, NOON)) as { mode: string; daily: Record<string, unknown> };
  assert.equal(dto.mode, 'enforce');
  assert.deepEqual(dto.daily, {
    limit_usd: 0.5,
    limit_base_units: USD(0.5),
    is_default: false,
    default_usd: 1,
    max_usd: DAILY_LIMIT_MAX_USD,
    spent_usd: 0.3,
    spent_base_units: USD(0.3),
    returned_usd: 0,
    returned_base_units: 0,
    remaining_usd: 0.2,
    remaining_base_units: USD(0.2),
    resets_at: (D + 1) * DAY,
  });
});

// ─── Despliegue ─────────────────────────────────────────────────────────────

test('el esquema se puede crear otra vez sobre una base con datos sin romper ni borrar nada', async () => {
  const u = await user('despliegue@test', 0.4);
  const a = await reserve(u, 0.1);
  await confirmSpend(a, 'credit');
  // Otro proceso arranca y corre todo el DDL, como en un despliegue.
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import('./src/db.ts').then((m) => (m.initDb ?? m.default.initDb)()).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });"],
    { cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  const s = await limitStatus(u, NOON);
  assert.equal(s.limitLamports, USD(0.4));
  assert.equal(s.spentLamports, USD(0.1));
});

test('una cuenta con gasto anterior al límite empieza el día en cero', async () => {
  const u = await user('anterior@test');
  // Movimientos de antes de que existiera el límite: no hay nada apartado por ellos.
  await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, created_at) VALUES (?, 'call', ?, 'svc', ?)`)
    .run(u, -USD(0.9), NOON - 60);
  assert.equal(await spent(u), 0);
  await reserve(u, 1);
});

// ─── Hallazgos de la revisión del 2026-12-22 ────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('un límite más fino que siete decimales se rechaza: no se guarda como 0 ni se redondea', () => {
  // 0.00000000001 se guardaba como 0 (la cuenta dejaba de poder pagar) y 5.00000000001 como 5.
  for (const bad of [1e-8, 1e-11, 1e-300, Number.MIN_VALUE, 5.00000000001, 0.12345678, 999.99999999, 1e-7 + 1e-12]) {
    assert.throws(() => parseLimitUsd(bad), LimitInputError, `debía rechazar ${bad}`);
  }
  // -0 es 0, y nunca sale -0.
  assert.ok(Object.is(parseLimitUsd(-0), 0));
  assert.ok(Object.is(parseLimitUsd(0), 0));
});

test('todo valor con siete decimales o menos se guarda exacto, unidad por unidad', () => {
  // 3000 valores repartidos por todo el rango, con una secuencia fija (no depende del azar).
  let x = 123456789;
  const next = () => (x = (x * 1103515245 + 12345) % 2147483648);
  const cases = [1, 2, 3, 7, 9, 10, 11, 99, 9_999_999, 10_000_000, 10_000_001, 2_900_000, 3_000_000, 7_000_000, 9_999_999_999, 10_000_000_000];
  for (let i = 0; i < 3000; i++) cases.push((next() * 4657 + next()) % 10_000_000_001);
  for (const units of cases) {
    // El número como lo escribe una persona o lo manda el panel: con punto y hasta siete decimales.
    const text = `${Math.floor(units / 1e7)}.${String(units % 1e7).padStart(7, '0')}`;
    assert.equal(parseLimitUsd(Number(text)), units, `${text} USD`);
    assert.equal(parseLimitUsd(JSON.parse(text) as number), units, `${text} USD por JSON`);
  }
});

test('chargeAmount: -0 es 0, los ceros a la izquierda no engañan y un bigint enorme se rechaza', () => {
  assert.ok(Object.is(chargeAmount(-0, 'x'), 0) || chargeAmount(-0, 'x') === 0);
  assert.equal(chargeAmount('0100', 'x'), 100);
  assert.equal(chargeAmount('0000000', 'x'), 0);
  assert.equal(chargeAmount(BigInt(Number.MAX_SAFE_INTEGER), 'x'), Number.MAX_SAFE_INTEGER);
  for (const bad of [BigInt(Number.MAX_SAFE_INTEGER) + 1n, 2n ** 64n, String(Number.MAX_SAFE_INTEGER + 2), Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(() => chargeAmount(bad, 'x'), /^Error: precio inválido/, `debía rechazar ${String(bad)}`);
  }
});

test('un valor por defecto inválido en el entorno se avisa al arrancar; uno válido o ausente, no', () => {
  for (const bad of ['2000', '5,00', 'abc', '-1', 'Infinity']) {
    process.env.DAILY_LIMIT_DEFAULT_USD = bad;
    const problem = defaultLimitProblem();
    assert.ok(problem, `tenía que avisar con ${bad}`);
    assert.ok(problem.includes(`"${bad}"`) && problem.includes('se usa 1 USD'), problem);
    assert.equal(defaultLimitLamports(), USD(1));
  }
  for (const ok of ['0', '0.5', '1000', ' 3 ', '', '   ']) {
    process.env.DAILY_LIMIT_DEFAULT_USD = ok;
    assert.equal(defaultLimitProblem(), null, `no tenía que avisar con ${JSON.stringify(ok)}`);
  }
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
  assert.equal(defaultLimitProblem(), null);
});

test('rechazo de una llamada entre servicios: dice que el límite es del publicador y no lleva sus cifras', async () => {
  const pub = await user('publicador@x.com', 1);
  await confirmSpend(await reserve(pub, 0.8), 'credit');
  const sub = (usd: number) => reserveSpend({ userId: pub, connectionId: null, lamports: USD(usd), service: 'hija', subCall: true, now: NOON });

  const reached = await sub(0.4).then(() => null, (e: unknown) => e);
  assert.ok(reached instanceof SpendLimitError);
  assert.equal(reached.subCall, true);
  assert.equal(reached.code, 'daily_limit_reached');
  assert.equal(
    reached.message,
    'límite diario del publicador: este servicio no pudo pagar a otro servicio que necesita, porque la cuenta de su publicador llegó a su límite diario de gasto, que vuelve a cero a las 00:00 UTC. Esa llamada entre servicios no se cobró. No es el límite de la cuenta de quien pidió la llamada. Solo el publicador del servicio puede cambiarlo, desde el panel de Kiba.',
  );
  // Las cifras de la cuenta del publicador van solo en el cuerpo, que recibe su servicio.
  const body = limitErrorBody(reached);
  assert.equal(body.limitUsd, 1);
  assert.equal(body.spentUsd, 0.8);
  assert.equal(body.remainingUsd, 0.2);
  assert.equal(body.priceUsd, 0.4);

  const over = await sub(3).then(() => null, (e: unknown) => e);
  assert.ok(over instanceof SpendLimitError);
  assert.equal(over.code, 'price_over_daily_limit');
  await setDailyLimit(pub, 0);
  const zero = await sub(0.1).then(() => null, (e: unknown) => e);
  assert.ok(zero instanceof SpendLimitError);
  for (const err of [reached, over, zero]) {
    assert.ok(err.message.startsWith(`${LIMIT_MESSAGE_PREFIX} del publicador: `));
    // Ningún monto: ni el límite, ni lo gastado, ni lo que queda, ni el precio.
    assert.doesNotMatch(err.message.replace('00:00 UTC', ''), /\d/, err.message);
    assert.match(err.message, /No es el límite de la cuenta de quien pidió la llamada/);
  }
  for (const err of [over, zero]) assert.match(err.message, /no alcanza para esa llamada/);

  // La misma cuenta, cuando llama ella (su dueño o su asistente), sí ve sus cifras.
  await setDailyLimit(pub, USD(1));
  const own = await reserve(pub, 0.4).then(() => null, (e: unknown) => e);
  assert.ok(own instanceof SpendLimitError);
  assert.equal(own.subCall, false);
  assert.match(own.message, /^límite diario alcanzado: esta llamada cuesta 0\.40 USD y hoy quedan 0\.20 USD del límite de 1\.00 USD/);
});

test('una llamada que espera su turno se cuenta con la hora en que entra, no con la hora en que llegó', async () => {
  // A las 23:59:59 UTC una llamada puede quedarse esperando a otra de la misma cuenta y entrar ya
  // pasada la medianoche: tiene que contar en el día nuevo. Aquí otra transacción retiene la fila
  // de la cuenta 2,2 s y se comprueba que la hora anotada es la de después de la espera.
  const u = await user('espera@x.com', 1);
  let releasedAtMs = 0;
  const holder = withTransaction(async (tx) => {
    await tx.prepare('SELECT id FROM users WHERE id = ? FOR UPDATE').get(u);
    await sleep(2200);
    releasedAtMs = Date.now();
  });
  await sleep(250); // la fila ya está retenida
  const arrivedAtMs = Date.now();
  const r = await reserveSpend({ userId: u, connectionId: null, lamports: USD(0.1), service: 'svc' }); // sin `now`: el reloj de verdad
  await holder;
  assert.ok(r);
  assert.ok(Date.now() - arrivedAtMs >= 1500, 'la llamada tenía que esperar a que se soltara la fila');
  const row = (await db.prepare('SELECT day, created_at FROM spend_reservations WHERE id = ?').get(r.id)) as { day: number; created_at: number };
  assert.ok(
    Number(row.created_at) >= Math.floor(releasedAtMs / 1000),
    `se anotó con la hora de llegada (${row.created_at}) y no con la de entrada (${Math.floor(releasedAtMs / 1000)})`,
  );
  assert.equal(Number(row.day), utcDay(Number(row.created_at)));
});

test('las pruebas del límite no empiezan a menos de diez minutos del cambio de día: cuánto esperan según la hora', () => {
  const at = (h: number, m: number, sec: number) => Date.UTC(2027, 0, 1, h, m, sec);
  assert.equal(secondsToWaitForNextUtcDay(at(12, 0, 0)), 0, 'a mediodía no se espera');
  assert.equal(secondsToWaitForNextUtcDay(at(23, 49, 59)), 0, 'a diez minutos y un segundo, tampoco');
  assert.equal(secondsToWaitForNextUtcDay(at(23, 50, 0)), 602, 'a diez minutos justos: hasta dos segundos después del cambio');
  assert.equal(secondsToWaitForNextUtcDay(at(23, 59, 59)), 3);
  assert.equal(secondsToWaitForNextUtcDay(at(0, 0, 0)), 0, 'recién cambiado el día no se espera');
});
