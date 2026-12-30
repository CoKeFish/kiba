// Rutas del límite diario con peticiones HTTP reales y la autenticación real del gateway:
// quién puede leer el límite, quién puede cambiarlo y qué recibe una llamada que llega al límite.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';
// Si faltan menos de diez minutos para las 00:00 UTC, espera al cambio de día antes de empezar.
import './_dia-utc';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createHmac } from 'node:crypto';
import { db, initDb, pool } from '../src/db';
import { signJwt } from '../src/auth';
import { createApiKey } from '../src/api-keys';
import { loadSession } from '../src/http-auth';
import { mountLimitRoutes, sendLimitError } from '../src/limits-http';
import { confirmSpend, limitStatus, reserveSpend, utcDay } from '../src/limits';

const USD = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);

let server: Server;
let base: string;

before(async () => {
  await initDb();
  // El mismo orden que index.ts: cuerpo, cookies, sesión y luego las rutas.
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(loadSession);
  mountLimitRoutes(app);
  // Una ruta de pago mínima con el mismo `catch` que /v1/call y /v1/x402/call.
  app.post('/prueba/pagar', async (req, res) => {
    try {
      const { userId, usd } = req.body as { userId: number; usd: number };
      await confirmSpend(await reserveSpend({ userId, connectionId: null, lamports: USD(usd), service: 'prueba' }), 'credit');
      res.json({ ok: true });
    } catch (err) {
      if (sendLimitError(err, res)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  });
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  delete process.env.DAILY_LIMIT_MODE;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
});

// ─── Las tres formas de entrar ───────────────────────────────────────────────────────────────

async function user(email: string): Promise<{ id: number; email: string }> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`)
    .run(email, nowS());
  return { id: Number(r.lastInsertRowid), email };
}
/** La persona en el panel: la cookie que deja /login. */
const session = (u: { id: number; email: string }) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });
/** Un asistente conectado (Claude, por OAuth): su token de acceso. */
async function assistant(u: { id: number }, opts: { expired?: boolean; revoked?: boolean } = {}) {
  const token = `at_prueba_${u.id}_${Math.random().toString(36).slice(2)}`;
  await db
    .prepare(`INSERT INTO oauth_tokens (token, user_id, client_name, expires_at, revoked, created_at) VALUES (?, ?, 'Claude', ?, ?, ?)`)
    .run(token, u.id, opts.expired ? nowS() - 10 : nowS() + 3600, opts.revoked ? 1 : 0, nowS());
  return { authorization: `Bearer ${token}` };
}
/** Una API key de la cuenta (la que usa un servicio para pagar a otros). */
async function apiKey(u: { id: number }) {
  const k = await createApiKey(u.id, 'servicio');
  return { authorization: `Bearer ${k.secret}` };
}

async function http(method: string, path: string, headers: Record<string, string> = {}, body?: unknown, raw?: string) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await r.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data, daily: (data.daily ?? {}) as Record<string, unknown> };
}
const stored = async (userId: number) =>
  ((await db.prepare('SELECT daily_limit_lamports FROM users WHERE id = ?').get(userId)) as { daily_limit_lamports: number | null }).daily_limit_lamports;

// ─── Leer ────────────────────────────────────────────────────────────────────────────────────

test('sin identificarse no se puede leer ni cambiar el límite', async () => {
  const u = await user('ana@x.com');
  assert.equal((await http('GET', '/v1/limits')).status, 401);
  assert.equal((await http('PUT', '/v1/limits', {}, { daily_limit_usd: 500 })).status, 401);
  assert.equal(await stored(u.id), null);
});

test('leer el límite: lo pueden hacer la persona, su asistente y una API key', async () => {
  const u = await user('ana@x.com');
  await confirmSpend(await reserveSpend({ userId: u.id, connectionId: null, lamports: USD(0.3), service: 'reloj' }), 'credit');
  for (const who of [session(u), await assistant(u), await apiKey(u)]) {
    const r = await http('GET', '/v1/limits', who);
    assert.equal(r.status, 200);
    assert.equal(r.data.mode, 'enforce');
    assert.deepEqual(r.daily, {
      limit_usd: 1,
      limit_base_units: USD(1),
      is_default: true,
      default_usd: 1,
      max_usd: 1000,
      spent_usd: 0.3,
      spent_base_units: USD(0.3),
      returned_usd: 0,
      returned_base_units: 0,
      remaining_usd: 0.7,
      remaining_base_units: USD(0.7),
      resets_at: (utcDay(nowS()) + 1) * 86_400,
    });
  }
});

test('cada quien lee el límite de su propia cuenta', async () => {
  const ana = await user('ana@x.com');
  const beto = await user('beto@x.com');
  await http('PUT', '/v1/limits', session(ana), { daily_limit_usd: 7 });
  assert.equal((await http('GET', '/v1/limits', session(beto))).daily.limit_usd, 1);
  assert.equal((await http('GET', '/v1/limits', await assistant(ana))).daily.limit_usd, 7);
});

// ─── Cambiar: solo la persona, desde el panel ────────────────────────────────────────────────

test('la persona, con su sesión del panel, cambia el límite', async () => {
  const u = await user('ana@x.com');
  const r = await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 2.5 });
  assert.equal(r.status, 200);
  assert.equal(r.daily.limit_usd, 2.5);
  assert.equal(r.daily.is_default, false);
  assert.equal(await stored(u.id), USD(2.5));
  assert.equal((await http('GET', '/v1/limits', session(u))).daily.limit_usd, 2.5);
});

test('un asistente conectado NO puede subir el límite: 403 y nada cambia', async () => {
  const u = await user('ana@x.com');
  const claude = await assistant(u);
  for (const body of [{ daily_limit_usd: 1000 }, { daily_limit_usd: 1.01 }, { daily_limit_usd: null }, { daily_limit_usd: 0.5 }]) {
    const r = await http('PUT', '/v1/limits', claude, body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.data.code, 'session_required');
    assert.match(String(r.data.error), /solo lo puede cambiar el dueño de la cuenta/);
  }
  assert.equal(await stored(u.id), null);
  assert.equal((await limitStatus(u.id)).limitLamports, USD(1));
});

test('una API key NO puede subir el límite: 403 y nada cambia', async () => {
  const u = await user('ana@x.com');
  await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 3 });
  const r = await http('PUT', '/v1/limits', await apiKey(u), { daily_limit_usd: 900 });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'session_required');
  assert.equal(await stored(u.id), USD(3));
});

test('una cookie de sesión falsa, vencida o de otro secreto no sirve', async () => {
  const u = await user('ana@x.com');
  // Bien formada y firmada, pero con un secreto que no es el del gateway.
  const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ id: u.id, email: u.email, iat: nowS(), exp: nowS() + 3600 }));
  const forged = `${head}.${body}.${b64(createHmac('sha256', 'otro-secreto').update(`${head}.${body}`).digest())}`;
  const expired = signJwt({ id: u.id, email: u.email }, -10);
  const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id: u.id, email: u.email })).toString('base64url')}.`;
  for (const value of [forged, expired, unsigned, 'basura', '']) {
    // Sola: no hay identidad.
    assert.equal((await http('PUT', '/v1/limits', { cookie: `session=${value}` }, { daily_limit_usd: 500 })).status, 401);
    // Junto al token del asistente: entra como asistente y se queda sin permiso.
    const r = await http('PUT', '/v1/limits', { cookie: `session=${value}`, ...(await assistant(u)) }, { daily_limit_usd: 500 });
    assert.equal(r.status, 403);
  }
  assert.equal(await stored(u.id), null);
});

test('el asistente tampoco lo logra con otro verbo, otra ruta parecida o mandando la sesión en el cuerpo', async () => {
  const u = await user('ana@x.com');
  const claude = await assistant(u);
  const cookieValue = signJwt({ id: u.id, email: u.email });
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    assert.equal((await http(method, '/v1/limits', claude, { daily_limit_usd: 500 })).status, 404, method);
  }
  for (const path of ['/v1/limits/', '/V1/LIMITS', '/v1/limits?session=' + cookieValue, '/v1/limits?_method=PUT']) {
    const r = await http('PUT', path, claude, { daily_limit_usd: 500 });
    assert.ok(r.status === 403 || r.status === 404, `${path} → ${r.status}`);
  }
  // La sesión en el cuerpo o en una cabecera que no es Cookie no cuenta como sesión.
  assert.equal((await http('PUT', '/v1/limits', claude, { daily_limit_usd: 500, session: cookieValue })).status, 403);
  assert.equal((await http('PUT', '/v1/limits', { ...claude, 'x-session': cookieValue, 'x-user-id': String(u.id) }, { daily_limit_usd: 500 })).status, 403);
  assert.equal(await stored(u.id), null);
});

test('un token de asistente vencido o revocado no entra', async () => {
  const u = await user('ana@x.com');
  assert.equal((await http('GET', '/v1/limits', await assistant(u, { expired: true }))).status, 401);
  assert.equal((await http('GET', '/v1/limits', await assistant(u, { revoked: true }))).status, 401);
  assert.equal((await http('PUT', '/v1/limits', await assistant(u, { revoked: true }), { daily_limit_usd: 5 })).status, 401);
});

test('con sesión solo se cambia la cuenta de la sesión: no hay forma de nombrar otra', async () => {
  const ana = await user('ana@x.com');
  const beto = await user('beto@x.com');
  // Nombrar otra cuenta en el cuerpo: campo no reconocido, no cambia nada.
  for (const extra of [{ user_id: beto.id }, { userId: beto.id }, { id: beto.id }, { email: beto.email }]) {
    const r = await http('PUT', '/v1/limits', session(ana), { daily_limit_usd: 9, ...extra });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'invalid_limit');
  }
  assert.equal(await stored(ana.id), null);
  // Nombrarla en la dirección: se ignora y cambia la de la sesión.
  assert.equal((await http('PUT', `/v1/limits?user_id=${beto.id}`, session(ana), { daily_limit_usd: 9 })).status, 200);
  assert.equal(await stored(ana.id), USD(9));
  assert.equal(await stored(beto.id), null);
  // Sesión de Ana más el token del asistente de Beto: manda la sesión, y es la cuenta de Ana.
  assert.equal((await http('PUT', '/v1/limits', { ...session(ana), ...(await assistant(beto)) }, { daily_limit_usd: 4 })).status, 200);
  assert.equal(await stored(ana.id), USD(4));
  assert.equal(await stored(beto.id), null);
});

// ─── Valores ─────────────────────────────────────────────────────────────────────────────────

test('valores que se aceptan: 0, el máximo, siete decimales, y null para volver al valor por defecto', async () => {
  const u = await user('ana@x.com');
  for (const [value, units] of [[0, 0], [1000, USD(1000)], [0.0000001, 1], [0.1234567, 1_234_567], [1e-7, 1], [25, USD(25)]] as Array<[number, number]>) {
    const r = await http('PUT', '/v1/limits', session(u), { daily_limit_usd: value });
    assert.equal(r.status, 200, String(value));
    assert.equal(await stored(u.id), units, String(value));
    assert.equal(r.daily.limit_base_units, units);
  }
  const back = await http('PUT', '/v1/limits', session(u), { daily_limit_usd: null });
  assert.equal(back.status, 200);
  assert.equal(back.daily.is_default, true);
  assert.equal(back.daily.limit_usd, 1);
  assert.equal(await stored(u.id), null);
});

test('valores que se rechazan con 400 y no cambian nada', async () => {
  const u = await user('ana@x.com');
  await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 2 });
  const bad: unknown[] = [-1, -0.0000001, 1000.01, 1e9, 1e21, 0.12345678, '5', '', true, false, [5], { usd: 5 }];
  for (const value of bad) {
    const r = await http('PUT', '/v1/limits', session(u), { daily_limit_usd: value });
    assert.equal(r.status, 400, JSON.stringify(value));
    assert.equal(r.data.code, 'invalid_limit', JSON.stringify(value));
    assert.ok(String(r.data.error).length > 0);
  }
  // Cuerpos que no son lo esperado.
  assert.equal((await http('PUT', '/v1/limits', session(u), {})).status, 400);
  assert.equal((await http('PUT', '/v1/limits', session(u), [])).status, 400);
  assert.equal((await http('PUT', '/v1/limits', session(u), { limit: 5 })).status, 400);
  assert.equal((await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 5, otra: 1 })).status, 400);
  assert.equal((await http('PUT', '/v1/limits', session(u))).status, 400, 'sin cuerpo');
  // JSON roto, y números que JSON no admite.
  for (const raw of ['{"daily_limit_usd": ', '{"daily_limit_usd": NaN}', '{"daily_limit_usd": Infinity}', '5', 'null']) {
    const r = await http('PUT', '/v1/limits', { ...session(u), 'content-type': 'application/json' }, undefined, raw);
    assert.equal(r.status, 400, raw);
  }
  // Un formulario (como el que mandaría otra página web): el valor llega como texto y se rechaza.
  const form = await http('PUT', '/v1/limits', { ...session(u), 'content-type': 'application/x-www-form-urlencoded' }, undefined, 'daily_limit_usd=1000');
  assert.equal(form.status, 400);
  assert.equal(await stored(u.id), USD(2), 'el límite sigue en 2 USD');
});

test('bajar el límite por debajo de lo ya gastado se acepta, y lo que queda es 0', async () => {
  const u = await user('ana@x.com');
  await confirmSpend(await reserveSpend({ userId: u.id, connectionId: null, lamports: USD(0.8), service: 'reloj' }), 'credit');
  const r = await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 0.5 });
  assert.equal(r.status, 200);
  assert.equal(r.daily.spent_usd, 0.8);
  assert.equal(r.daily.remaining_usd, 0);
});

// ─── Lo que recibe una llamada que llega al límite ───────────────────────────────────────────

test('una llamada que llega al límite recibe 429 con los números del límite', async () => {
  const u = await user('ana@x.com');
  assert.equal((await http('POST', '/prueba/pagar', {}, { userId: u.id, usd: 0.7 })).status, 200);
  const r = await http('POST', '/prueba/pagar', {}, { userId: u.id, usd: 0.5 });
  assert.equal(r.status, 429);
  assert.deepEqual(Object.keys(r.data).sort(), ['code', 'error', 'limitUsd', 'limitedBy', 'priceUsd', 'remainingUsd', 'resetsAt', 'retryAt', 'spentUsd']);
  assert.equal(r.data.code, 'daily_limit_reached');
  assert.equal(r.data.limitUsd, 1);
  assert.equal(r.data.spentUsd, 0.7);
  assert.equal(r.data.remainingUsd, 0.3);
  assert.equal(r.data.priceUsd, 0.5);
  assert.equal(r.data.resetsAt, (utcDay(nowS()) + 1) * 86_400);
  assert.equal(r.data.retryAt, r.data.resetsAt);
  assert.match(String(r.data.error), /^límite diario alcanzado/);

  // Más cara que el límite entero: otro código, y sin `retryAt` (esperar no lo arregla).
  const big = await http('POST', '/prueba/pagar', {}, { userId: u.id, usd: 5 });
  assert.equal(big.status, 429);
  assert.equal(big.data.code, 'price_over_daily_limit');
  assert.equal('retryAt' in big.data, false);

  // Un error que no es del límite sigue su camino normal.
  const other = await http('POST', '/prueba/pagar', {}, { userId: 999_999, usd: 0.1 });
  assert.equal(other.status, 500);
});

test('el asistente ve en GET /v1/limits cuánto le queda después de un rechazo', async () => {
  const u = await user('ana@x.com');
  await http('POST', '/prueba/pagar', {}, { userId: u.id, usd: 0.9 });
  assert.equal((await http('POST', '/prueba/pagar', {}, { userId: u.id, usd: 0.2 })).status, 429);
  const r = await http('GET', '/v1/limits', await assistant(u));
  assert.equal(r.daily.spent_usd, 0.9);
  assert.equal(r.daily.remaining_usd, 0.1);
});

// ─── Hallazgos de la revisión del 2026-12-22 ─────────────────────────────────────────────────

test('una cookie de sesión que no es texto (j:{…}) no rompe la ruta ni cuenta como sesión', async () => {
  const u = await user('ana@x.com');
  // cookie-parser convierte `j:{…}` en un objeto. Antes eso tiraba un 500 en cualquier ruta.
  const weird = { cookie: `session=${encodeURIComponent('j:{"id":' + u.id + ',"email":"ana@x.com"}')}` };
  assert.equal((await http('GET', '/v1/limits', weird)).status, 401);
  assert.equal((await http('PUT', '/v1/limits', weird, { daily_limit_usd: 500 })).status, 401);
  // Con un token de asistente al lado sigue sin ser una sesión del panel.
  const both = { ...weird, ...(await assistant(u)) };
  assert.equal((await http('GET', '/v1/limits', both)).status, 200);
  const put = await http('PUT', '/v1/limits', both, { daily_limit_usd: 500 });
  assert.equal(put.status, 403);
  assert.equal(put.data.code, 'session_required');
  assert.equal(await stored(u.id), null);
});

test('un valor más fino que siete decimales se rechaza con 400: no deja la cuenta con el límite en 0', async () => {
  const u = await user('ana@x.com');
  await http('PUT', '/v1/limits', session(u), { daily_limit_usd: 2 });
  for (const raw of ['{"daily_limit_usd":0.00000000001}', '{"daily_limit_usd":1e-300}', '{"daily_limit_usd":5.00000000001}', '{"daily_limit_usd":0.12345678}']) {
    const r = await http('PUT', '/v1/limits', { ...session(u), 'content-type': 'application/json' }, undefined, raw);
    assert.equal(r.status, 400, raw);
    assert.equal(r.data.code, 'invalid_limit', raw);
    assert.equal(await stored(u.id), USD(2), raw);
  }
});
