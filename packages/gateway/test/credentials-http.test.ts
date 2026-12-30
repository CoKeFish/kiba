// Crear una API key exige la sesión del panel. Una API key nueva es una conexión nueva, que nace
// sin límite propio: si un asistente pudiera crearla con su token, se saltaría el límite que la
// persona le puso. Peticiones HTTP reales contra las rutas de credenciales, de límites y de pago.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';
// Si faltan menos de diez minutos para las 00:00 UTC, espera al cambio de día antes de empezar.
import './_dia-utc';
import './_setup-limits-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { db, initDb, pool } from '../src/db';
import { signJwt } from '../src/auth';
import { createApiKey } from '../src/api-keys';
import { authorizeSession, createOAuthSession, exchangeCodeForToken } from '../src/oauth';
import { loadSession } from '../src/http-auth';
import { mountCallRoutes } from '../src/calls-http';
import { mountCredentialRoutes } from '../src/credentials-http';
import { mountLimitRoutes } from '../src/limits-http';
import { startPaidServices, type PaidServices } from './_paid-services';

const USD = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);

let paid: PaidServices;
let server: Server;
let base: string;

before(async () => {
  await initDb();
  paid = await startPaidServices();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(loadSession);
  mountCredentialRoutes(app);
  mountLimitRoutes(app);
  mountCallRoutes(app);
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await paid.stop();
  await new Promise<void>((r) => server.close(() => r()));
  await db.exec(TRUNCATE_SQL);
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  paid.reset();
  delete process.env.DAILY_LIMIT_MODE;
  delete process.env.DAILY_LIMIT_DEFAULT_USD;
  paid.services.set('reloj', { amount: String(USD(0.005)) });
});

interface Account {
  id: number;
  email: string;
}
let seq = 0;
async function account(): Promise<Account> {
  const email = `persona${++seq}-${Date.now()}@ejemplo.com`;
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', ?, ?) RETURNING id`)
    .run(email, USD(5), nowS());
  return { id: Number(r.lastInsertRowid), email };
}
const session = (u: Account) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Una API key que ya existía (creada por la persona en su día). */
async function existingKey(u: Account, name = 'script') {
  const k = await createApiKey(u.id, name);
  return { id: k.id, secret: k.secret, headers: bearer(k.secret), connection: `key:${k.id}` };
}
/** Un asistente conectado de verdad: autorización con PKCE aprobada por la persona. */
async function connectAssistant(u: Account) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const sessionId = await createOAuthSession({ codeChallenge: challenge, redirectUri: 'http://127.0.0.1:9999/callback', clientName: 'Claude' });
  const code = await authorizeSession(sessionId, u.id);
  assert.ok(code);
  const pair = await exchangeCodeForToken(code, verifier);
  if ('error' in pair) assert.fail(pair.error);
  const row = (await db.prepare('SELECT family_id FROM oauth_refresh_tokens WHERE access_token = ?').get(pair.access_token)) as { family_id: string };
  return { access: pair.access_token, headers: bearer(pair.access_token), connection: `oauth:${row.family_id}` };
}

interface Reply {
  status: number;
  data: any;
}
async function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data };
}
const createKey = (headers: Record<string, string>, name: unknown = 'nueva') => send('POST', '/v1/api-keys', headers, { name });
const callService = (headers: Record<string, string>) => send('POST', '/v1/call', headers, { service: 'reloj', payload: {} });
const keysOf = async (u: Account) => ((await db.prepare('SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id = ?').get(u.id)) as { n: number }).n;

test('un asistente intenta crear una API key con su token: 403 y no se crea nada', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const r = await createKey(claude.headers, 'clave para seguir gastando');
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'session_required');
  assert.equal('secret' in r.data, false);
  assert.equal(await keysOf(u), 0);
});

test('una API key intenta crear otra API key: 403 y no se crea nada', async () => {
  const u = await account();
  const key = await existingKey(u);
  const r = await createKey(key.headers, 'hija');
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'session_required');
  assert.equal(await keysOf(u), 1);
});

test('el asistente al que la persona le puso 0,01 USD al día no puede fabricarse una clave para seguir gastando', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const put = await send('PUT', `/v1/limits/connections/${encodeURIComponent(claude.connection)}`, session(u), { daily_limit_usd: 0.01 });
  assert.equal(put.status, 200);
  assert.equal((await callService(claude.headers)).status, 200);
  assert.equal((await callService(claude.headers)).status, 200);
  assert.equal((await callService(claude.headers)).status, 429);

  // Intenta saltarse su límite con una conexión nueva.
  assert.equal((await createKey(claude.headers)).status, 403);
  assert.equal(await keysOf(u), 0);
  const again = await callService(claude.headers);
  assert.equal(again.status, 429);
  assert.equal(again.data.limitedBy, 'connection');
  const spent = (await send('GET', '/v1/limits', session(u))).data.daily.spent_usd;
  assert.equal(spent, 0.01, 'no gastó ni una llamada más');
});

test('la persona crea una API key desde Credenciales: funciona, y nace sin límite propio', async () => {
  const u = await account();
  const r = await createKey(session(u), 'script de reportes');
  assert.equal(r.status, 200);
  assert.match(r.data.secret, /^sk_live_/);
  assert.match(r.data.id, /^key_/);
  assert.equal(r.data.name, 'script de reportes');

  // Con ella se puede llamar.
  assert.equal((await callService(bearer(r.data.secret))).status, 200);
  // Aparece en la lista sin su secreto, y en la vista de límites sin límite propio.
  const listed = await send('GET', '/v1/api-keys', session(u));
  assert.deepEqual(listed.data.map((k: any) => [k.id, k.name]), [[r.data.id, 'script de reportes']]);
  assert.ok(!JSON.stringify(listed.data).includes(r.data.secret.slice(14)));
  const limits = await send('GET', '/v1/limits', session(u));
  const row = limits.data.connections.find((c: any) => c.id === `key:${r.data.id}`);
  assert.deepEqual([row.kind, row.name, row.limit_usd, row.spent_usd], ['api_key', 'script de reportes', null, 0.005]);
});

test('la clave se crea para la cuenta de la sesión: no hay forma de nombrar otra cuenta', async () => {
  const ana = await account();
  const luis = await account();
  const r = await send('POST', '/v1/api-keys', session(ana), { name: 'mía', user_id: luis.id, userId: luis.id });
  assert.equal(r.status, 200);
  assert.equal(await keysOf(ana), 1);
  assert.equal(await keysOf(luis), 0);
});

test('con la sesión y además un token en la cabecera, manda la sesión; con una cookie inventada y un token válido, 403', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  assert.equal((await createKey({ ...session(u), ...claude.headers })).status, 200);
  for (const cookie of ['session=inventada', `session=${signJwt({ id: u.id, email: u.email }).slice(0, -3)}abc`, 'session=']) {
    const r = await createKey({ cookie, ...claude.headers });
    assert.equal(r.status, 403, cookie);
  }
  assert.equal(await keysOf(u), 1);
});

test('sin identificarse: 401. Sin nombre o con un nombre de más de 64 caracteres: 400', async () => {
  const u = await account();
  assert.equal((await createKey({})).status, 401);
  assert.equal((await createKey(session(u), '')).status, 400);
  assert.equal((await createKey(session(u), '   ')).status, 400);
  assert.equal((await createKey(session(u), 'x'.repeat(65))).status, 400);
  assert.equal((await createKey(session(u), 'x'.repeat(64))).status, 200);
  assert.equal(await keysOf(u), 1);
});

test('las API keys que ya existían siguen pagando, y con una se puede seguir viendo la lista y revocarla a ella misma', async () => {
  const u = await account();
  const key = await existingKey(u, 'clave del servicio web-brief');
  assert.equal((await callService(key.headers)).status, 200);
  assert.equal((await send('GET', '/v1/api-keys', key.headers)).status, 200);
  assert.equal((await send('DELETE', `/v1/api-keys/${key.id}`, key.headers)).status, 204);
  assert.equal((await callService(key.headers)).status, 401);
});

// ─── Una conexión no desconecta a las demás ─────────────────────────────────

const publicId = (accessToken: string) => accessToken.slice(0, 16);
const revokedKey = async (id: string) => ((await db.prepare('SELECT revoked FROM api_keys WHERE id = ?').get(id)) as { revoked: number }).revoked;

test('una API key no puede revocar otra API key de la misma cuenta: 403, y la otra sigue pagando', async () => {
  const u = await account();
  const script = await existingKey(u, 'script de precios');
  const web = await existingKey(u, 'clave con la que mi servicio paga a otros');
  const r = await send('DELETE', `/v1/api-keys/${web.id}`, script.headers);
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'session_required');
  assert.equal(await revokedKey(web.id), 0);
  assert.equal((await callService(web.headers)).status, 200);
});

test('un asistente no puede revocar una API key, ni una API key desconectar a un asistente', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const key = await existingKey(u, 'tablero de ventas');

  const a = await send('DELETE', `/v1/api-keys/${key.id}`, claude.headers);
  assert.equal(a.status, 403);
  assert.equal(a.data.code, 'session_required');
  assert.equal((await callService(key.headers)).status, 200);

  const b = await send('DELETE', `/v1/oauth/connections/${publicId(claude.access)}`, key.headers);
  assert.equal(b.status, 403);
  assert.equal(b.data.code, 'session_required');
  assert.equal((await callService(claude.headers)).status, 200);
});

test('un asistente no puede desconectar a otro asistente de la misma cuenta', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const chatgpt = await connectAssistant(u);
  const r = await send('DELETE', `/v1/oauth/connections/${publicId(chatgpt.access)}`, claude.headers);
  assert.equal(r.status, 403);
  assert.equal((await callService(chatgpt.headers)).status, 200);
});

test('un asistente sí puede desconectarse a sí mismo', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const other = await connectAssistant(u);
  assert.equal((await send('DELETE', `/v1/oauth/connections/${publicId(claude.access)}`, claude.headers)).status, 204);
  assert.equal((await callService(claude.headers)).status, 401);
  assert.equal((await callService(other.headers)).status, 200, 'la otra conexión no se toca');
});

test('con un trozo del identificador no se desconecta nada, ni con la sesión ni con un token', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const other = await connectAssistant(u);
  for (const piece of ['t', 'tok_', publicId(other.access).slice(0, 15), `${publicId(other.access)}x`]) {
    assert.equal((await send('DELETE', `/v1/oauth/connections/${encodeURIComponent(piece)}`, session(u))).status, 404, piece);
    assert.equal((await send('DELETE', `/v1/oauth/connections/${encodeURIComponent(piece)}`, claude.headers)).status, 403, piece);
  }
  assert.equal((await callService(claude.headers)).status, 200);
  assert.equal((await callService(other.headers)).status, 200);
});

test('una conexión tampoco revoca nada de otra cuenta, y la respuesta no dice si existe', async () => {
  const ana = await account();
  const luis = await account();
  const anaKey = await existingKey(ana, 'ana');
  const luisKey = await existingKey(luis, 'luis');
  const luisClaude = await connectAssistant(luis);
  assert.equal((await send('DELETE', `/v1/api-keys/${luisKey.id}`, anaKey.headers)).status, 403);
  assert.equal((await send('DELETE', '/v1/api-keys/key_no_existe', anaKey.headers)).status, 403);
  assert.equal((await send('DELETE', `/v1/oauth/connections/${publicId(luisClaude.access)}`, anaKey.headers)).status, 403);
  // Con la sesión de Ana: lo de Luis no existe para ella.
  assert.equal((await send('DELETE', `/v1/api-keys/${luisKey.id}`, session(ana))).status, 404);
  assert.equal((await send('DELETE', `/v1/oauth/connections/${publicId(luisClaude.access)}`, session(ana))).status, 404);
  assert.equal((await callService(luisKey.headers)).status, 200);
  assert.equal((await callService(luisClaude.headers)).status, 200);
});

test('la persona, con su sesión, revoca cualquier API key y desconecta cualquier asistente de su cuenta', async () => {
  const u = await account();
  const key = await existingKey(u, 'script');
  const claude = await connectAssistant(u);
  assert.equal((await send('DELETE', `/v1/api-keys/${key.id}`, session(u))).status, 204);
  assert.equal((await send('DELETE', `/v1/oauth/connections/${publicId(claude.access)}`, session(u))).status, 204);
  assert.equal((await callService(key.headers)).status, 401);
  assert.equal((await callService(claude.headers)).status, 401);
  // Revocar lo que no existe: 404.
  assert.equal((await send('DELETE', '/v1/api-keys/key_no_existe', session(u))).status, 404);
});

test('una conexión detenida en su límite no se libra desconectando a las demás ni a sí misma y volviendo', async () => {
  const u = await account();
  const claude = await connectAssistant(u);
  const key = await existingKey(u, 'script');
  await send('PUT', `/v1/limits/connections/${encodeURIComponent(claude.connection)}`, session(u), { daily_limit_usd: 0.005 });
  assert.equal((await callService(claude.headers)).status, 200);
  assert.equal((await callService(claude.headers)).status, 429);
  assert.equal((await send('DELETE', `/v1/api-keys/${key.id}`, claude.headers)).status, 403);
  assert.equal((await callService(claude.headers)).status, 429);
  assert.equal((await callService(key.headers)).status, 200);
});

test('el nombre de una API key no lleva caracteres de control: 400 y no se crea', async () => {
  const u = await account();
  for (const name of ['script\nde precios', 'script\u0000', 'a\u0007b', 'salto\u2028de línea', 'tab\tulado']) {
    const r = await createKey(session(u), name);
    assert.equal(r.status, 400, JSON.stringify(name));
  }
  assert.equal(await keysOf(u), 0);
  // Tildes, eñes, emojis y signos corrientes sí.
  assert.equal((await createKey(session(u), 'Señal de «precios» 📈 (v2) – año nuevo')).status, 200);
});
