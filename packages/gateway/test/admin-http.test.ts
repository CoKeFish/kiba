// Cuentas y administración con peticiones HTTP reales y la autenticación real del gateway:
// registro, inicio de sesión, /v1/me y las rutas /v1/admin/*.
//
// Cada prueba sale de un caso real: una persona que escribe su correo con mayúsculas, una cuenta
// antigua guardada tal como llegó, un asistente conectado a la cuenta de un administrador.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import * as dbModule from '../src/db';
import { signJwt } from '../src/auth';
import { usdToLamports } from '../src/billing';
import { createApiKey } from '../src/api-keys';
import { loadSession } from '../src/http-auth';
import { mountAccountRoutes } from '../src/account-http';
import { mountAdminRoutes } from '../src/admin-http';
import { recordEarning } from '../src/settlement';
import { createClaim, setHoldBackend, type HoldBackend } from '../src/retention';

// `ensureEmailIndex` vuelve a crear el índice único del correo (lo quitan las pruebas con cuentas
// antiguas repetidas).
const { db, ensureEmailIndex, initDb, pool } = dbModule;

const USDC = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const CLAVE = 'clave-segura-1';
const HASH = bcrypt.hashSync(CLAVE, 4);

/** Escrow de mentira: estas pruebas no fondean ni liberan nada. */
const noEscrows: HoldBackend = {
  async ready() {},
  async open() {
    return { escrowId: 'C-prueba' };
  },
  async release() {},
  async resolve() {},
};

let server: Server;
let base: string;

before(async () => {
  await initDb();
  setHoldBackend(noEscrows);
  // El mismo orden que index.ts: cuerpo, cookies, sesión y luego las rutas.
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(loadSession);
  mountAccountRoutes(app);
  mountAdminRoutes(app);
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await db.exec(TRUNCATE_SQL);
  await ensureEmailIndex();
  setHoldBackend(null);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  await ensureEmailIndex();
  // La lista se escribe a propósito con mayúsculas y espacios, como la escribiría una persona.
  process.env.ADMIN_EMAILS = ' Andrea@Kiba.test , ops@kiba.test';
});

// ─── Cuentas y formas de entrar ──────────────────────────────────────────────────────────────

interface Account {
  id: number;
  email: string;
}

/**
 * Una cuenta que ya existía antes de este cambio: el correo quedó guardado tal como llegó, con sus
 * mayúsculas y sus espacios.
 */
async function oldAccount(email: string, opts: { daysAgo?: number; password?: string } = {}): Promise<Account> {
  const hash = opts.password ? bcrypt.hashSync(opts.password, 4) : HASH;
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, ?, 0, ?) RETURNING id`)
    .run(email, hash, nowS() - (opts.daysAgo ?? 30) * DAY);
  return { id: Number(r.lastInsertRowid), email };
}
/** En una base antigua puede haber dos cuentas con el mismo correo: ahí el índice único no existe. */
const allowOldDuplicates = () => db.exec('DROP INDEX IF EXISTS uq_users_email_key');

/** La persona en el panel: la cookie que deja /login. */
const session = (u: Account, emailInCookie = u.email) => ({ cookie: `session=${signJwt({ id: u.id, email: emailInCookie })}` });
/** Un asistente conectado (Claude, por OAuth): su token de acceso. */
async function assistant(u: Account) {
  const token = `at_prueba_${u.id}_${Math.random().toString(36).slice(2)}`;
  await db
    .prepare(`INSERT INTO oauth_tokens (token, user_id, client_name, expires_at, revoked, created_at) VALUES (?, ?, 'Claude', ?, 0, ?)`)
    .run(token, u.id, nowS() + 3600, nowS());
  return { authorization: `Bearer ${token}` };
}
/** Una API key de la cuenta. */
async function apiKey(u: Account) {
  const k = await createApiKey(u.id, 'script');
  return { authorization: `Bearer ${k.secret}` };
}

interface Reply {
  status: number;
  data: Record<string, any>;
  text: string;
  location: string | null;
  /** La cookie de sesión que dejó la respuesta, lista para mandarla de vuelta. */
  session: { cookie: string } | null;
}
async function http(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
  const form = body instanceof URLSearchParams;
  const r = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(body !== undefined ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : form ? body.toString() : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    /* respuesta sin JSON */
  }
  const set = r.headers.getSetCookie().find((c) => c.startsWith('session='));
  return { status: r.status, data, text, location: r.headers.get('location'), session: set ? { cookie: set.split(';')[0] } : null };
}
const signup = (email: unknown, password: unknown = CLAVE) => http('POST', '/signup', {}, { email, password });
const login = (email: unknown, password: unknown = CLAVE) => http('POST', '/login', {}, { email, password });
const accounts = async () =>
  (await db.prepare('SELECT id, email FROM users ORDER BY id').all()) as Array<{ id: number; email: string }>;
const trustOf = async (id: number) =>
  ((await db.prepare('SELECT publisher_trust FROM users WHERE id = ?').get(id)) as { publisher_trust: string }).publisher_trust;
const creditsOf = async (id: number) =>
  Number(((await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(id)) as { balance_lamports: number }).balance_lamports);

/** Un comprador con una llamada pagada de 3 USDC y su reclamo abierto. */
async function openClaim(): Promise<{ buyer: Account; claimId: number }> {
  const buyer = await oldAccount('comprador@ejemplo.com');
  const tx = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, 'traductor', '{}', ?) RETURNING id`)
    .run(buyer.id, -USDC(3), nowS());
  const transactionId = Number(tx.lastInsertRowid);
  await recordEarning({ service: 'traductor', payTo: 'GPUB', lamports: USDC(3), paidBy: { userId: buyer.id, transactionId, paidWith: 'credit' } });
  const claim = await createClaim(buyer.id, transactionId, 'El servicio devolvió un texto vacío.');
  return { buyer, claimId: claim.id };
}
const claimStatus = async (id: number) => ((await db.prepare('SELECT status FROM claims WHERE id = ?').get(id)) as { status: string }).status;

/** Las cuatro rutas de administrador, con un cuerpo válido para cada una. */
const adminRoutes = (claimId = 1, pubEmail = 'publicador@ejemplo.com') =>
  [
    ['GET', '/v1/admin/claims', undefined],
    ['POST', `/v1/admin/claims/${claimId}/resolve`, { decision: 'refund', note: 'Confirmado: la respuesta llegó vacía.' }],
    ['POST', '/v1/admin/publishers/trust', { email: pubEmail, trust: 'trusted' }],
    ['GET', '/v1/admin/accounts', undefined],
  ] as Array<[string, string, unknown]>;

// ─── Registro ────────────────────────────────────────────────────────────────────────────────

test('registro normal: crea la cuenta con su bono y deja la sesión iniciada', async () => {
  const r = await signup('nuevo@ejemplo.com');
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'nuevo@ejemplo.com');
  assert.equal(r.data.user.balance_lamports, usdToLamports(5));
  assert.ok(r.session, 'deja la cookie de sesión');
  const me = await http('GET', '/v1/me', r.session!);
  assert.equal(me.status, 200);
  assert.deepEqual([me.data.email, me.data.is_admin], ['nuevo@ejemplo.com', false]);
});

test('registro con mayúsculas y espacios: el correo se guarda en minúsculas y sin espacios', async () => {
  const r = await signup('  Ana.Perez@Ejemplo.COM  ');
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'ana.perez@ejemplo.com');
  assert.deepEqual((await accounts()).map((a) => a.email), ['ana.perez@ejemplo.com']);
  // Y la persona entra escribiéndolo como quiera.
  for (const typed of ['ana.perez@ejemplo.com', 'ANA.PEREZ@ejemplo.com', ' Ana.Perez@Ejemplo.com ']) {
    const l = await login(typed);
    assert.equal(l.status, 200, typed);
    assert.equal(l.data.user.id, r.data.user.id);
  }
});

test('un correo ya registrado no se registra otra vez cambiando mayúsculas o espacios', async () => {
  assert.equal((await signup('luis@ejemplo.com')).status, 200);
  for (const again of ['luis@ejemplo.com', 'Luis@Ejemplo.com', ' LUIS@EJEMPLO.COM ', 'luis@ejemplo.com\n']) {
    const r = await signup(again, 'otra-clave-99');
    assert.equal(r.status, 400, again);
    assert.match(r.data.error, /registrado/i);
    assert.equal(r.session, null, 'un registro rechazado no deja sesión');
  }
  assert.equal((await accounts()).length, 1);
  // La cuenta original no cambió de contraseña.
  assert.equal((await login('luis@ejemplo.com', 'otra-clave-99')).status, 401);
  assert.equal((await login('luis@ejemplo.com')).status, 200);
});

test('tampoco cuando la cuenta antigua quedó guardada con mayúsculas o con espacios', async () => {
  await oldAccount('Marta@Ejemplo.com');
  await oldAccount(' Pedro@ejemplo.com ');
  for (const again of ['marta@ejemplo.com', 'MARTA@EJEMPLO.COM', 'Marta@Ejemplo.com', 'pedro@ejemplo.com', ' Pedro@ejemplo.com ']) {
    const r = await signup(again);
    assert.equal(r.status, 400, again);
    assert.match(r.data.error, /registrado/i);
  }
  assert.equal((await accounts()).length, 2);
});

test('un correo de la lista de administradores no se puede registrar, y el rechazo no dice por qué', async () => {
  // «ops@kiba.test» está en la lista y todavía no tiene cuenta.
  assert.equal((await signup('persona@ejemplo.com')).status, 200);
  const repeated = await signup('persona@ejemplo.com');
  for (const typed of ['ops@kiba.test', 'OPS@Kiba.Test', '  ops@kiba.test ']) {
    const r = await signup(typed);
    assert.equal(r.status, 400, typed);
    assert.equal(r.session, null);
    // Mismo estado y mismo cuerpo que un correo repetido: no revela quién es administrador.
    assert.deepEqual(r.data, repeated.data);
  }
  assert.deepEqual((await accounts()).map((a) => a.email), ['persona@ejemplo.com']);
});

test('el correo de un administrador que ya tiene cuenta no se registra otra vez con otras mayúsculas', async () => {
  const admin = await oldAccount('Andrea@Kiba.test');
  for (const typed of ['andrea@kiba.test', 'ANDREA@KIBA.TEST', 'Andrea@Kiba.test', ' andrea@kiba.test']) {
    const r = await signup(typed, 'clave-del-intruso');
    assert.equal(r.status, 400, typed);
    assert.equal(r.session, null);
  }
  assert.deepEqual(await accounts(), [{ id: admin.id, email: 'Andrea@Kiba.test' }]);
});

test('datos que no son un correo y una contraseña: 400, nunca un error del servidor', async () => {
  const bad: Array<[unknown, unknown]> = [
    [{ a: 1 }, CLAVE],
    [['a@ejemplo.com'], CLAVE],
    [12345, CLAVE],
    [true, CLAVE],
    ['a@ejemplo.com', 123456],
    ['a@ejemplo.com', ['1', '2', '3', '4', '5', '6']],
    ['a@ejemplo.com', { length: 10 }],
    ['', CLAVE],
    ['   ', CLAVE],
    ['sin-arroba.ejemplo.com', CLAVE],
    ['@ejemplo.com', CLAVE],
    ['persona@', CLAVE],
    ['con espacio@ejemplo.com', CLAVE],
    ['salto\nde@linea.com', CLAVE],
    ['invisible\u200b@ejemplo.com', CLAVE],
    [`${'a'.repeat(250)}@x.com`, CLAVE],
    ['a@ejemplo.com', '12345'],
    ['a@ejemplo.com', ''],
    [undefined, undefined],
  ];
  for (const [email, password] of bad) {
    const r = await http('POST', '/signup', {}, { email, password });
    assert.equal(r.status, 400, JSON.stringify([email, password]));
    assert.equal(typeof r.data.error, 'string');
    assert.equal(r.session, null);
  }
  assert.equal((await accounts()).length, 0);
});

test('los formularios del gateway (los usa la autorización de un asistente) siguen funcionando', async () => {
  const html = { accept: 'text/html' };
  const next = '/authorize?session=abc';
  const ok = await http('POST', `/signup?next=${encodeURIComponent(next)}`, html, new URLSearchParams({ email: 'Formulario@Ejemplo.com', password: CLAVE }));
  assert.deepEqual([ok.status, ok.location], [302, next]);
  assert.ok(ok.session);
  assert.deepEqual((await accounts()).map((a) => a.email), ['formulario@ejemplo.com']);

  const dup = await http('POST', '/signup', html, new URLSearchParams({ email: 'formulario@ejemplo.com', password: CLAVE }));
  assert.equal(dup.status, 400);
  assert.match(dup.text, /Email ya registrado/);

  const inside = await http('POST', `/login?next=${encodeURIComponent(next)}`, html, new URLSearchParams({ email: 'FORMULARIO@ejemplo.com', password: CLAVE }));
  assert.deepEqual([inside.status, inside.location], [302, next]);
  assert.ok(inside.session);

  const wrong = await http('POST', '/login', html, new URLSearchParams({ email: 'formulario@ejemplo.com', password: 'no-es-esta' }));
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /incorrectos/);
  assert.equal(wrong.session, null);
});

// ─── Inicio de sesión ────────────────────────────────────────────────────────────────────────

test('inicio de sesión: entra con otras mayúsculas o con espacios, y no con otra contraseña', async () => {
  const carlos = await oldAccount('Carlos@Ejemplo.com');
  for (const typed of ['Carlos@Ejemplo.com', 'carlos@ejemplo.com', 'CARLOS@EJEMPLO.COM', '  Carlos@Ejemplo.com ']) {
    const r = await login(typed);
    assert.equal(r.status, 200, typed);
    assert.equal(r.data.user.id, String(carlos.id));
    assert.ok(r.session);
  }
  assert.equal((await login('carlos@ejemplo.com', 'no-es-esta')).status, 401);
  assert.equal((await login('nadie@ejemplo.com')).status, 401);
  // Datos que no son texto: 401, no un error del servidor.
  for (const [email, password] of [
    [{}, CLAVE],
    [['carlos@ejemplo.com'], CLAVE],
    ['carlos@ejemplo.com', {}],
    ['carlos@ejemplo.com', 12345678],
    [undefined, undefined],
  ] as Array<[unknown, unknown]>) {
    const r = await http('POST', '/login', {}, { email, password });
    assert.equal(r.status, 401, JSON.stringify([email, password]));
    assert.equal(r.session, null);
  }
});

test('dos cuentas antiguas que solo cambian en mayúsculas: cada una entra con su correo tal como lo registró', async () => {
  await allowOldDuplicates();
  const a = await oldAccount('Dana@Ejemplo.com', { password: 'clave-de-la-primera' });
  const b = await oldAccount('dana@ejemplo.com', { password: 'clave-de-la-segunda' });

  const first = await login('Dana@Ejemplo.com', 'clave-de-la-primera');
  assert.deepEqual([first.status, first.data.user?.id], [200, String(a.id)]);
  const second = await login('dana@ejemplo.com', 'clave-de-la-segunda');
  assert.deepEqual([second.status, second.data.user?.id], [200, String(b.id)]);
  // Con espacios alrededor sigue siendo «tal como lo registró».
  assert.equal((await login(' Dana@Ejemplo.com ', 'clave-de-la-primera')).data.user?.id, String(a.id));
  // La contraseña de una no abre la otra.
  assert.equal((await login('Dana@Ejemplo.com', 'clave-de-la-segunda')).status, 401);
  assert.equal((await login('dana@ejemplo.com', 'clave-de-la-primera')).status, 401);
  // Una tercera forma no coincide con ninguna: no se escoge una al azar.
  assert.equal((await login('DANA@EJEMPLO.COM', 'clave-de-la-primera')).status, 401);
  assert.equal((await login('DANA@EJEMPLO.COM', 'clave-de-la-segunda')).status, 401);
});

// ─── Quién es administrador ──────────────────────────────────────────────────────────────────

test('administrador legítimo con la sesión del panel: ve la cola y resuelve reclamos como siempre', async () => {
  // Su cuenta es antigua y quedó guardada con mayúsculas.
  const admin = await oldAccount('Andrea@Kiba.test');
  const pub = await oldAccount('Publicador@Ejemplo.com');
  const { buyer, claimId } = await openClaim();

  const inside = await login('andrea@kiba.test');
  assert.equal(inside.status, 200);
  const who = inside.session!;
  assert.equal((await http('GET', '/v1/me', who)).data.is_admin, true);

  const queue = await http('GET', '/v1/admin/claims', who);
  assert.equal(queue.status, 200);
  assert.deepEqual([(queue.data as unknown[]).length, queue.data[0].userEmail, queue.data[0].status], [1, 'comprador@ejemplo.com', 'open']);

  const partial = await http('POST', `/v1/admin/claims/${claimId}/resolve`, who, { decision: 'refund', amount: 1, note: 'Faltó una parte de la respuesta.' });
  assert.equal(partial.status, 200);
  assert.deepEqual([partial.data.status, partial.data.refundedBaseUnits], ['refunded', USDC(1)]);
  assert.equal(await creditsOf(buyer.id), USDC(1));
  const by = (await db.prepare('SELECT resolved_by FROM claims WHERE id = ?').get(claimId)) as { resolved_by: number };
  assert.equal(Number(by.resolved_by), admin.id);

  // La confianza de un publicador, escribiendo su correo con otras mayúsculas.
  const trust = await http('POST', '/v1/admin/publishers/trust', who, { email: 'publicador@ejemplo.com', trust: 'trusted' });
  assert.equal(trust.status, 200);
  assert.deepEqual(trust.data, { ok: true, userId: String(pub.id), email: pub.email, trust: 'trusted', retentionDays: 1 });
  assert.equal(await trustOf(pub.id), 'trusted');
});

test('administrador: rechazar un reclamo y devolverlo completo', async () => {
  const admin = await oldAccount('andrea@kiba.test');
  const who = session(admin);
  const a = await openClaim();
  const rejected = await http('POST', `/v1/admin/claims/${a.claimId}/resolve`, who, { decision: 'reject', note: 'El servicio entregó lo pedido.' });
  assert.deepEqual([rejected.status, rejected.data.status], [200, 'rejected']);
  assert.equal(await creditsOf(a.buyer.id), 0);
  // Ya decidido, no se decide otra vez.
  const again = await http('POST', `/v1/admin/claims/${a.claimId}/resolve`, who, { decision: 'refund', note: 'Pensándolo mejor, se devuelve.' });
  assert.deepEqual([again.status, again.data.code], [409, 'not_open']);
  assert.equal(await creditsOf(a.buyer.id), 0);
  // Sin explicación no se decide.
  assert.equal((await http('POST', `/v1/admin/claims/${a.claimId}/resolve`, who, { decision: 'refund' })).status, 400);
  // Una decisión que no existe.
  assert.equal((await http('POST', `/v1/admin/claims/${a.claimId}/resolve`, who, { decision: 'regalar', note: 'Se le regala al usuario.' })).status, 400);
});

test('con una API key o con el token de un asistente de una cuenta administradora: 403, y nada cambia', async () => {
  const admin = await oldAccount('andrea@kiba.test');
  const pub = await oldAccount('publicador@ejemplo.com');
  const { buyer, claimId } = await openClaim();
  for (const who of [await assistant(admin), await apiKey(admin)]) {
    for (const [method, path, body] of adminRoutes(claimId)) {
      const r = await http(method, path, who, body);
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.equal(r.data.code, 'session_required');
      assert.equal(Array.isArray(r.data), false);
    }
    // La cuenta sí es administradora (es un dato de la cuenta), pero eso no abre las rutas.
    assert.equal((await http('GET', '/v1/me', who)).data.is_admin, true);
  }
  assert.equal(await claimStatus(claimId), 'open');
  assert.equal(await creditsOf(buyer.id), 0);
  assert.equal(await trustOf(pub.id), 'new');
});

test('de dos cuentas con el correo de un administrador, solo la más antigua lo es', async () => {
  await allowOldDuplicates();
  const first = await oldAccount('andrea@kiba.test', { daysAgo: 200 });
  const second = await oldAccount('Andrea@KIBA.test', { daysAgo: 1, password: 'clave-del-intruso' });
  const pub = await oldAccount('publicador@ejemplo.com');
  const { buyer, claimId } = await openClaim();

  // La segunda entra a su cuenta (con su correo tal como lo registró), pero no es administradora.
  const inside = await login('Andrea@KIBA.test', 'clave-del-intruso');
  assert.deepEqual([inside.status, inside.data.user?.id], [200, String(second.id)]);
  // Vale igual para una sesión que ya estaba abierta antes de este cambio.
  for (const who of [inside.session!, session(second)]) {
    assert.equal((await http('GET', '/v1/me', who)).data.is_admin, false);
    for (const [method, path, body] of adminRoutes(claimId)) {
      const r = await http(method, path, who, body);
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.equal(r.data.error, 'solo administradores');
    }
  }
  assert.equal(await claimStatus(claimId), 'open');
  assert.equal(await creditsOf(buyer.id), 0);
  assert.equal(await trustOf(pub.id), 'new');

  // La primera sigue siendo administradora.
  assert.equal((await http('GET', '/v1/me', session(first))).data.is_admin, true);
  assert.equal((await http('GET', '/v1/admin/claims', session(first))).status, 200);
});

test('la regla es la antigüedad, no cómo está escrito el correo', async () => {
  await allowOldDuplicates();
  const first = await oldAccount('ANDREA@Kiba.Test', { daysAgo: 200 });
  const second = await oldAccount('andrea@kiba.test', { daysAgo: 1 });
  assert.equal((await http('GET', '/v1/me', session(first))).data.is_admin, true);
  assert.equal((await http('GET', '/v1/admin/claims', session(first))).status, 200);
  assert.equal((await http('GET', '/v1/me', session(second))).data.is_admin, false);
  assert.equal((await http('GET', '/v1/admin/claims', session(second))).status, 403);
});

test('la más antigua es la que se creó primero en la base, aunque la fecha guardada diga otra cosa', async () => {
  await allowOldDuplicates();
  // Un reloj mal puesto o una migración pueden dejar la fecha al revés: manda el orden de creación.
  const first = await oldAccount('andrea@kiba.test', { daysAgo: 1 });
  const second = await oldAccount('Andrea@Kiba.test', { daysAgo: 300 });
  assert.equal((await http('GET', '/v1/me', session(first))).data.is_admin, true);
  assert.equal((await http('GET', '/v1/admin/claims', session(first))).status, 200);
  assert.equal((await http('GET', '/v1/me', session(second))).data.is_admin, false);
  assert.equal((await http('GET', '/v1/admin/claims', session(second))).status, 403);
  const list = await http('GET', '/v1/admin/accounts', session(first));
  assert.deepEqual(list.data.admins.map((a: { id: string }) => a.id), [String(first.id)]);
  assert.deepEqual(list.data.duplicates.map((a: { id: string }) => a.id), [String(second.id)]);
});

test('manda la cuenta guardada, no lo que diga la sesión', async () => {
  await oldAccount('andrea@kiba.test');
  const normal = await oldAccount('normal@ejemplo.com');
  const { claimId } = await openClaim();
  // Una sesión firmada cuyo correo dice ser el de un administrador, para una cuenta que no lo es.
  const forged = session(normal, 'andrea@kiba.test');
  assert.equal((await http('GET', '/v1/me', forged)).data.is_admin, false);
  for (const [method, path, body] of adminRoutes(claimId)) {
    assert.equal((await http(method, path, forged, body)).status, 403, `${method} ${path}`);
  }
  // Una sesión de una cuenta que ya no existe.
  const ghost = session({ id: 99_999, email: 'andrea@kiba.test' });
  for (const [method, path, body] of adminRoutes(claimId)) {
    assert.equal((await http(method, path, ghost, body)).status, 403, `${method} ${path}`);
  }
  assert.equal(await claimStatus(claimId), 'open');
});

test('sin lista de administradores nadie lo es, y quien sale de la lista deja de serlo', async () => {
  const andrea = await oldAccount('andrea@kiba.test');
  const who = session(andrea);
  assert.equal((await http('GET', '/v1/admin/claims', who)).status, 200);

  for (const list of [undefined, '', ' , ,', 'otra@kiba.test']) {
    if (list === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = list;
    assert.equal((await http('GET', '/v1/admin/claims', who)).status, 403, String(list));
    assert.equal((await http('GET', '/v1/me', who)).data.is_admin, false, String(list));
  }
  // Sin lista, «ops@kiba.test» es un correo como cualquier otro.
  delete process.env.ADMIN_EMAILS;
  assert.equal((await signup('ops@kiba.test')).status, 200);
});

test('sin identificarse: 401. Una cuenta normal: 403', async () => {
  await oldAccount('andrea@kiba.test');
  const normal = await oldAccount('normal@ejemplo.com');
  const pub = await oldAccount('publicador@ejemplo.com');
  const { claimId } = await openClaim();
  for (const [method, path, body] of adminRoutes(claimId)) {
    assert.equal((await http(method, path, {}, body)).status, 401, `${method} ${path}`);
    assert.equal((await http(method, path, { authorization: 'Bearer sk_live_inventada' }, body)).status, 401, `${method} ${path}`);
    const r = await http(method, path, session(normal), body);
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.data.error, 'solo administradores');
    assert.equal((await http(method, path, await apiKey(normal), body)).status, 403, `${method} ${path}`);
    assert.equal((await http(method, path, await assistant(normal), body)).status, 403, `${method} ${path}`);
  }
  assert.equal(await claimStatus(claimId), 'open');
  assert.equal(await trustOf(pub.id), 'new');
});

// ─── La lista de cuentas administradoras ─────────────────────────────────────────────────────

test('la lista de cuentas administradoras: cuáles son, desde cuándo, y qué cuentas comparten su correo', async () => {
  await allowOldDuplicates();
  process.env.ADMIN_EMAILS = 'andrea@kiba.test, ops@kiba.test, Rosa@Kiba.test';
  const andrea = await oldAccount('andrea@kiba.test', { daysAgo: 200 });
  const copy = await oldAccount('ANDREA@kiba.test', { daysAgo: 2 });
  const rosa = await oldAccount('Rosa@Kiba.test', { daysAgo: 90 });
  await oldAccount('normal@ejemplo.com');
  const created = async (id: number) => Number(((await db.prepare('SELECT created_at FROM users WHERE id = ?').get(id)) as { created_at: number }).created_at);

  const r = await http('GET', '/v1/admin/accounts', session(andrea));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    admins: [
      { id: String(andrea.id), email: 'andrea@kiba.test', createdAt: await created(andrea.id) },
      { id: String(rosa.id), email: 'Rosa@Kiba.test', createdAt: await created(rosa.id) },
    ],
    // Misma dirección que una administradora, pero no lo son.
    duplicates: [{ id: String(copy.id), email: 'ANDREA@kiba.test', createdAt: await created(copy.id) }],
    // Está en la lista y nadie ha creado esa cuenta.
    withoutAccount: ['ops@kiba.test'],
  });
  // Ni contraseñas ni saldos.
  assert.doesNotMatch(r.text, /password|hash|balance|lamports/i);
  // Rosa también la ve; la copia no.
  assert.equal((await http('GET', '/v1/admin/accounts', session(rosa))).status, 200);
  assert.equal((await http('GET', '/v1/admin/accounts', session(copy))).status, 403);
});

// ─── Confianza de un publicador ──────────────────────────────────────────────────────────────

test('cambiar la confianza: un correo que no existe o un nivel inválido no cambian nada', async () => {
  const admin = await oldAccount('andrea@kiba.test');
  const pub = await oldAccount('publicador@ejemplo.com');
  const who = session(admin);
  const post = (body: unknown) => http('POST', '/v1/admin/publishers/trust', who, body);
  const missing = await post({ email: 'nadie@ejemplo.com', trust: 'trusted' });
  assert.equal(missing.status, 400);
  assert.match(missing.data.error, /no encontrado/);
  assert.equal((await post({ email: 'publicador@ejemplo.com', trust: 'superconfiable' })).status, 400);
  assert.equal((await post({ email: 'publicador@ejemplo.com' })).status, 400);
  assert.equal((await post({ email: 12345, trust: 'trusted' })).status, 400);
  assert.equal((await post({ trust: 'trusted' })).status, 400);
  assert.equal(await trustOf(pub.id), 'new');
  const done = await post({ email: '  Publicador@Ejemplo.com ', trust: 'verified' });
  // La respuesta dice qué cuenta cambió, con el correo tal como está guardado.
  assert.deepEqual([done.status, done.data], [200, { ok: true, userId: String(pub.id), email: 'publicador@ejemplo.com', trust: 'verified', retentionDays: 3 }]);
  assert.equal(await trustOf(pub.id), 'verified');
});

test('cambiar la confianza diciendo la cuenta por su id', async () => {
  const admin = await oldAccount('andrea@kiba.test');
  const pub = await oldAccount('Publicador@Ejemplo.com');
  const other = await oldAccount('otro@ejemplo.com');
  const who = session(admin);
  const post = (body: unknown) => http('POST', '/v1/admin/publishers/trust', who, body);
  // El id llega como texto (así lo da la lista de cuentas) o como número; también desde un formulario.
  for (const [body, trust] of [
    [{ userId: String(pub.id), trust: 'trusted' }, 'trusted'],
    [{ userId: pub.id, trust: 'verified' }, 'verified'],
    [new URLSearchParams({ userId: String(pub.id), trust: 'new' }), 'new'],
  ] as Array<[unknown, string]>) {
    const r = await post(body);
    assert.deepEqual([r.status, r.data.userId, r.data.email, r.data.trust], [200, String(pub.id), 'Publicador@Ejemplo.com', trust]);
    assert.deepEqual([await trustOf(pub.id), await trustOf(other.id)], [trust, 'new']);
  }
  // Un id que no es un id, una cuenta que no existe, un nivel inválido, o el correo y el id a la vez.
  for (const bad of ['abc', '12abc', '-1', '0', '1.5', ' 7', '1 OR 1=1', '99999999999', 1.5, -3, 0, 99_999_999_999, true, {}, [pub.id]]) {
    const r = await post({ userId: bad, trust: 'trusted' });
    assert.deepEqual([r.status, r.data.error], [400, 'id de cuenta inválido'], JSON.stringify(bad));
  }
  const gone = await post({ userId: 987_654_321, trust: 'trusted' });
  assert.equal(gone.status, 400);
  assert.match(gone.data.error, /no encontrado/);
  assert.equal((await post({ userId: pub.id, trust: 'superconfiable' })).status, 400);
  const both = await post({ userId: other.id, email: 'Publicador@Ejemplo.com', trust: 'trusted' });
  assert.equal(both.status, 400);
  assert.match(both.data.error, /no los dos/);
  assert.deepEqual([await trustOf(pub.id), await trustOf(other.id)], ['new', 'new']);
});

test('cambiar la confianza con dos cuentas de ese correo: no se escoge ninguna hasta que el administrador dice cuál', async () => {
  await allowOldDuplicates();
  const admin = await oldAccount('andrea@kiba.test');
  const one = await oldAccount('Publicador@Ejemplo.com', { daysAgo: 90 });
  const two = await oldAccount('publicador@ejemplo.com', { daysAgo: 2 });
  await db.prepare(`UPDATE users SET is_publisher = 1, publisher_name = 'Estudio Real' WHERE id = ?`).run(one.id);
  const who = session(admin);
  const post = (body: unknown) => http('POST', '/v1/admin/publishers/trust', who, body);
  // Escrito de cualquier forma, también exactamente como una de las dos (quien administra no sabe
  // que hay dos): 409 con las dos cuentas, y nada cambia.
  for (const typed of ['PUBLICADOR@EJEMPLO.COM', 'publicador@ejemplo.com', 'Publicador@Ejemplo.com', ' publicador@ejemplo.com ']) {
    const r = await post({ email: typed, trust: 'trusted' });
    assert.equal(r.status, 409, typed);
    assert.equal(r.data.code, 'ambiguous_email');
    assert.match(r.data.error, /más de una cuenta/);
    assert.deepEqual(
      r.data.accounts.map((a: Record<string, unknown>) => [a.id, a.email, a.isPublisher, a.publisherName]),
      [
        [String(one.id), 'Publicador@Ejemplo.com', true, 'Estudio Real'],
        [String(two.id), 'publicador@ejemplo.com', false, null],
      ],
    );
    assert.ok(r.data.accounts[0].createdAt < r.data.accounts[1].createdAt);
  }
  assert.deepEqual([await trustOf(one.id), await trustOf(two.id)], ['new', 'new']);
  // Diciendo cuál por su id: esa, y solo esa.
  const chosen = await post({ userId: String(one.id), trust: 'trusted' });
  assert.deepEqual([chosen.status, chosen.data.userId, chosen.data.email, chosen.data.retentionDays], [200, String(one.id), 'Publicador@Ejemplo.com', 1]);
  assert.deepEqual([await trustOf(one.id), await trustOf(two.id)], ['trusted', 'new']);
});
