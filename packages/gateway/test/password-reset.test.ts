// Recuperación de contraseña: las reglas (password-reset.ts) y las dos rutas con peticiones HTTP
// reales (password-http.ts). El correo no sale: las pruebas reciben lo que se habría enviado.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { db, initDb, pool } from '../src/db';
import { authenticate, createUser } from '../src/auth';
import type { Mail } from '../src/mail';
import { mountPasswordRoutes } from '../src/password-http';
import {
  MAX_RESETS_PER_HOUR,
  RESET_TTL_SECONDS,
  createPasswordReset,
  hashResetToken,
  resetPassword,
} from '../src/password-reset';

const EMAIL = 'ana@kiba.test';
const OLD_PASSWORD = 'clave-vieja-1';
const NEW_PASSWORD = 'clave-nueva-2';
const nowS = () => Math.floor(Date.now() / 1000);

type App = { base: string; sent: Mail[]; settled: () => Promise<void>; close: () => Promise<void> };

/** Un gateway mínimo con las dos rutas. Cada uno tiene su propio contador por IP. */
async function startApp(opts: Parameters<typeof mountPasswordRoutes>[1] = {}): Promise<App> {
  const sent: Mail[] = [];
  const app = express();
  app.use(express.json());
  const { settled } = mountPasswordRoutes(app, {
    mailConfigured: () => true,
    sendMail: async (mail) => {
      sent.push(mail);
    },
    ...opts,
  });
  let server!: Server;
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    settled,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const post = (base: string, path: string, body: unknown) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

/** El código que viaja en el enlace del correo (lo que va después de «#»). */
const tokenOf = (mail: Mail) => mail.text.match(/\/reset-password#([A-Za-z0-9_-]+)/)![1];

let app: App;

before(async () => {
  await initDb();
  app = await startApp();
});

after(async () => {
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  app.sent.length = 0;
  const user = await createUser(EMAIL, OLD_PASSWORD);
  assert.ok(!('error' in user));
});

// ─── Reglas ────────────────────────────────────────────────────

test('createPasswordReset devuelve un código y guarda solo su huella', async () => {
  const created = await createPasswordReset(EMAIL);
  assert.ok(created);
  assert.equal(created.user.email, EMAIL);
  const rows = (await db.prepare('SELECT token_hash, used_at, expires_at, created_at FROM password_resets').all()) as {
    token_hash: string;
    used_at: number | null;
    expires_at: number;
    created_at: number;
  }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token_hash, hashResetToken(created.token));
  assert.notEqual(rows[0].token_hash, created.token);
  assert.equal(rows[0].used_at, null);
  assert.equal(rows[0].expires_at - rows[0].created_at, RESET_TTL_SECONDS);
});

test('createPasswordReset no crea nada para un correo sin cuenta', async () => {
  assert.equal(await createPasswordReset('nadie@kiba.test'), null);
  const rows = await db.prepare('SELECT 1 FROM password_resets').all();
  assert.equal(rows.length, 0);
});

test('createPasswordReset encuentra la cuenta aunque cambien las mayúsculas', async () => {
  const created = await createPasswordReset('ANA@Kiba.Test');
  assert.ok(created);
  assert.equal(created.user.email, EMAIL);
});

test('resetPassword cambia la contraseña y el código no sirve dos veces', async () => {
  const created = await createPasswordReset(EMAIL);
  assert.equal(await resetPassword(created!.token, NEW_PASSWORD), true);
  assert.ok(await authenticate(EMAIL, NEW_PASSWORD));
  assert.equal(await authenticate(EMAIL, OLD_PASSWORD), null);

  assert.equal(await resetPassword(created!.token, 'otra-clave-3'), false);
  assert.ok(await authenticate(EMAIL, NEW_PASSWORD));
});

test('resetPassword rechaza un código que no existe', async () => {
  assert.equal(await resetPassword('codigo-que-nadie-emitio-0000', NEW_PASSWORD), false);
  assert.ok(await authenticate(EMAIL, OLD_PASSWORD));
});

test('resetPassword rechaza un código vencido', async () => {
  const created = await createPasswordReset(EMAIL, nowS() - RESET_TTL_SECONDS - 60);
  assert.ok(created);
  assert.equal(await resetPassword(created.token, NEW_PASSWORD), false);
  assert.ok(await authenticate(EMAIL, OLD_PASSWORD));
});

test('pedir otro enlace deja sin efecto el anterior', async () => {
  const first = await createPasswordReset(EMAIL);
  const second = await createPasswordReset(EMAIL);
  assert.equal(await resetPassword(first!.token, NEW_PASSWORD), false);
  assert.equal(await resetPassword(second!.token, NEW_PASSWORD), true);
});

test('dos peticiones a la vez con el mismo código: solo pasa una', async () => {
  const created = await createPasswordReset(EMAIL);
  const results = await Promise.all([
    resetPassword(created!.token, NEW_PASSWORD),
    resetPassword(created!.token, 'otra-clave-3'),
  ]);
  assert.deepEqual([...results].sort(), [false, true]);
});

test(`como mucho ${MAX_RESETS_PER_HOUR} enlaces por cuenta y hora`, async () => {
  for (let i = 0; i < MAX_RESETS_PER_HOUR; i++) assert.ok(await createPasswordReset(EMAIL));
  assert.equal(await createPasswordReset(EMAIL), null);
  // Pasada la hora se puede volver a pedir.
  assert.ok(await createPasswordReset(EMAIL, nowS() + 3601));
});

// ─── Rutas ─────────────────────────────────────────────────────

test('POST /password/forgot envía el enlace y con él se cambia la contraseña', async () => {
  const res = await post(app.base, '/password/forgot', { email: EMAIL, lang: 'es' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await app.settled();

  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].to, EMAIL);
  assert.match(app.sent[0].subject, /contraseña/);

  const reset = await post(app.base, '/password/reset', { token: tokenOf(app.sent[0]), password: NEW_PASSWORD });
  assert.equal(reset.status, 200);
  assert.deepEqual(await reset.json(), { ok: true });
  assert.ok(await authenticate(EMAIL, NEW_PASSWORD));
  assert.equal(await authenticate(EMAIL, OLD_PASSWORD), null);
});

test('POST /password/forgot responde igual para un correo sin cuenta, y no envía nada', async () => {
  const known = await post(app.base, '/password/forgot', { email: EMAIL });
  const unknown = await post(app.base, '/password/forgot', { email: 'nadie@kiba.test' });
  assert.equal(unknown.status, known.status);
  assert.deepEqual(await unknown.json(), await known.json());
  await app.settled();
  assert.deepEqual(app.sent.map((m) => m.to), [EMAIL]);
});

test('POST /password/forgot escribe a la dirección registrada, en el idioma pedido', async () => {
  await post(app.base, '/password/forgot', { email: 'ANA@KIBA.TEST', lang: 'pt-BR' });
  await app.settled();
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].to, EMAIL);
  assert.match(app.sent[0].subject, /senha/);
});

test('POST /password/forgot sin correo válido responde 400', async () => {
  for (const email of [undefined, '', 'sin-arroba', 42]) {
    const res = await post(app.base, '/password/forgot', { email });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'invalid_email');
  }
  await app.settled();
  assert.equal(app.sent.length, 0);
});

test('POST /password/forgot responde 503 si el gateway no tiene correo configurado', async () => {
  const off = await startApp({ mailConfigured: () => false });
  try {
    const res = await post(off.base, '/password/forgot', { email: EMAIL });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'recovery_unavailable');
    await off.settled();
    assert.equal(off.sent.length, 0);
    const rows = await db.prepare('SELECT 1 FROM password_resets').all();
    assert.equal(rows.length, 0);
  } finally {
    await off.close();
  }
});

test('POST /password/forgot responde 200 aunque el envío falle', async () => {
  const broken = await startApp({
    sendMail: async () => {
      throw new Error('proveedor caído');
    },
  });
  try {
    const res = await post(broken.base, '/password/forgot', { email: EMAIL });
    assert.equal(res.status, 200);
    await broken.settled();
  } finally {
    await broken.close();
  }
});

test('POST /password/forgot limita las peticiones por dirección IP', async () => {
  const strict = await startApp({ forgotPerIp: 2 });
  try {
    assert.equal((await post(strict.base, '/password/forgot', { email: 'a@kiba.test' })).status, 200);
    assert.equal((await post(strict.base, '/password/forgot', { email: 'b@kiba.test' })).status, 200);
    const third = await post(strict.base, '/password/forgot', { email: 'c@kiba.test' });
    assert.equal(third.status, 429);
    assert.equal((await third.json()).code, 'rate_limited');
    await strict.settled();
  } finally {
    await strict.close();
  }
});

test('POST /password/reset con un código que no sirve responde 400 invalid_token', async () => {
  for (const token of [undefined, '', 'corto', 'codigo-que-nadie-emitio-0000']) {
    const res = await post(app.base, '/password/reset', { token, password: NEW_PASSWORD });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'invalid_token');
  }
  assert.ok(await authenticate(EMAIL, OLD_PASSWORD));
});

test('POST /password/reset con contraseña corta responde 400 y no gasta el código', async () => {
  const created = await createPasswordReset(EMAIL);
  const weak = await post(app.base, '/password/reset', { token: created!.token, password: 'corta' });
  assert.equal(weak.status, 400);
  assert.equal((await weak.json()).code, 'weak_password');
  assert.ok(await authenticate(EMAIL, OLD_PASSWORD));

  const ok = await post(app.base, '/password/reset', { token: created!.token, password: NEW_PASSWORD });
  assert.equal(ok.status, 200);
  assert.ok(await authenticate(EMAIL, NEW_PASSWORD));
});

test('POST /password/reset limita las peticiones por dirección IP', async () => {
  const strict = await startApp({ resetPerIp: 1 });
  try {
    const body = { token: 'codigo-que-nadie-emitio-0000', password: NEW_PASSWORD };
    assert.equal((await post(strict.base, '/password/reset', body)).status, 400);
    const second = await post(strict.base, '/password/reset', body);
    assert.equal(second.status, 429);
    assert.equal((await second.json()).code, 'rate_limited');
  } finally {
    await strict.close();
  }
});
