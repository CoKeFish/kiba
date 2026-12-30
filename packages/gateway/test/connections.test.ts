// La conexión que hace cada llamada de pago: qué API key o qué asistente. Peticiones HTTP reales
// (las rutas de pago y el conector en /mcp, con la autenticación real) contra servicios de prueba
// que cotizan y cobran como los reales; se mira qué conexión quedó anotada en el cupo apartado.
//
// Cada prueba sale de un caso real: un programa con su API key, Claude por el conector web, el
// conector instalado, la persona en el Playground, un servicio que le paga a otro.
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
import { Keypair } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { db, initDb, pool } from '../src/db';
import { signJwt } from '../src/auth';
import { createApiKey, revokeApiKey, revokeOAuthByPrefix } from '../src/api-keys';
import { authorizeSession, createOAuthSession, exchangeCodeForToken, refreshAccessToken } from '../src/oauth';
import { loadSession } from '../src/http-auth';
import { mountCallRoutes } from '../src/calls-http';
import { handleMcpRequest } from '../src/mcp';
import { mcpTokenVerifier, protectedResourceMetadataUrl } from '../src/mcp-oauth';
import { apiKeyConnection, isConnectionId, tokenConnection } from '../src/connections';
import { limitStatus, reserveSpend, setDailyLimit } from '../src/limits';
import { externalFee, registerExternal } from '../src/external';
import { setChannelChain } from '../src/channel';
import { startPaidServices, type PaidServices } from './_paid-services';

const USD = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);

let paid: PaidServices;
let server: Server;
let base: string;

before(async () => {
  await initDb();
  paid = await startPaidServices();
  // Depósito: se enciende sin contrato detrás (ver _setup-limits-env.ts).
  setChannelChain({} as never);
  // El mismo orden que index.ts: cuerpo, cookies, sesión, y luego el conector y las rutas de pago.
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(loadSession);
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // La audiencia de los tokens del conector web se compara con esta dirección.
  process.env.PUBLIC_URL = base;
  const mcpBearer = requireBearerAuth({ verifier: mcpTokenVerifier, resourceMetadataUrl: protectedResourceMetadataUrl(base) });
  app.all('/mcp', mcpBearer, (req, res) => {
    void handleMcpRequest(req, res);
  });
  mountCallRoutes(app);
});

after(async () => {
  setChannelChain(null);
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
  // El servicio de siempre: 0,005 USD por llamada.
  paid.services.set('reloj', { amount: String(USD(0.005)) });
});

// ─── Cuentas y formas de entrar ──────────────────────────────────────────────────────────────

interface Account {
  id: number;
  email: string;
}
let seq = 0;
async function account(credits = USD(5)): Promise<Account> {
  const email = `persona${++seq}-${Date.now()}@ejemplo.com`;
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', ?, ?) RETURNING id`)
    .run(email, credits, nowS());
  return { id: Number(r.lastInsertRowid), email };
}

/** La persona en el panel (el Playground): la cookie que deja /login. */
const session = (u: Account) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Un programa con su API key. */
async function apiKey(u: Account, name = 'script') {
  const k = await createApiKey(u.id, name);
  return { id: k.id, secret: k.secret, headers: bearer(k.secret), connection: `key:${k.id}` };
}

/**
 * Un asistente que se conecta de verdad: autorización con PKCE, la persona la aprueba y el
 * asistente cambia el código por sus tokens. `web`: por el conector web (el token queda ligado a
 * la dirección de /mcp); sin él, como el conector instalado que autoriza por el navegador.
 */
async function connectAssistant(u: Account, opts: { name?: string; web?: boolean } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const sessionId = await createOAuthSession({
    codeChallenge: challenge,
    redirectUri: 'http://127.0.0.1:9999/callback',
    clientName: opts.name ?? 'Claude',
    resource: opts.web ? `${base}/mcp` : undefined,
  });
  const code = await authorizeSession(sessionId, u.id);
  assert.ok(code, 'la persona aprobó la conexión');
  const pair = await exchangeCodeForToken(code, verifier);
  if ('error' in pair) assert.fail(`no se pudieron emitir los tokens: ${pair.error}`);
  return { access: pair.access_token, refresh: pair.refresh_token, headers: bearer(pair.access_token), connection: `oauth:${await familyOf(pair.access_token)}` };
}
async function familyOf(accessToken: string): Promise<string> {
  const row = (await db.prepare('SELECT family_id FROM oauth_refresh_tokens WHERE access_token = ?').get(accessToken)) as { family_id: string } | undefined;
  assert.ok(row, 'el token tiene familia');
  return row.family_id;
}
/** Un token de asistente emitido antes de que existieran las familias: solo la fila del token. */
async function oldAssistantToken(u: Account, name = 'Claude'): Promise<string> {
  const token = `tok_${randomBytes(32).toString('base64url')}`;
  await db
    .prepare(`INSERT INTO oauth_tokens (token, user_id, client_name, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)`)
    .run(token, u.id, name, nowS() + 3600, nowS() - 90 * 86_400);
  return token;
}
async function openDeposit(u: Account, lamports: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pay_channels (user_id, address, kind, salt, channel, wait_ledgers, deposited, status, created_at)
       VALUES (?, ?, 'external', ?, ?, 100, ?, 'open', ?)`,
    )
    .run(u.id, Keypair.random().publicKey(), `salt-${u.id}`, `C-CANAL-${u.id}`, lamports, nowS());
}

// ─── Llamar ──────────────────────────────────────────────────────────────────────────────────

interface Reply {
  status: number;
  data: Record<string, any>;
}
async function post(path: string, headers: Record<string, string>, body: unknown): Promise<Reply> {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data };
}
/** Una llamada a un servicio del catálogo por la API, como la hace un programa o el Playground. */
const callService = (headers: Record<string, string>, service = 'reloj', extra: Record<string, string> = {}) =>
  post('/v1/call', { ...headers, ...extra }, { service, payload: {} });
/** Una llamada a una API externa de pago por su dirección. */
const callUrl = (headers: Record<string, string>, path = '/datos') => post('/v1/x402/call', headers, { url: `${paid.seller.base}${path}`, maxUsd: 1 });

/** Lo que hace Claude: conectarse a /mcp con su token y llamar una herramienta del conector. */
async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; data: Record<string, any> }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: bearer(secret) } });
  const client = new Client({ name: 'claude', version: '1' });
  await client.connect(transport);
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content[0].text;
    let data: Record<string, any> = {};
    try {
      data = JSON.parse(text) as Record<string, any>;
    } catch {
      /* un error llega como texto */
    }
    return { text, isError: Boolean(r.isError), data };
  } finally {
    await client.close();
  }
}

// ─── Mirar lo que quedó anotado ──────────────────────────────────────────────────────────────

interface Reserved {
  connection: string | null;
  service: string | null;
  amount: number;
  status: string;
  paidWith: string | null;
}
async function reserved(u: Account): Promise<Reserved[]> {
  const rows = (await db
    .prepare('SELECT connection_id, service, amount, status, paid_with FROM spend_reservations WHERE user_id = ? ORDER BY id')
    .all(u.id)) as Array<{ connection_id: string | null; service: string | null; amount: number; status: string; paid_with: string | null }>;
  return rows.map((r) => ({ connection: r.connection_id, service: r.service, amount: Number(r.amount), status: r.status, paidWith: r.paid_with }));
}
const connectionsOf = async (u: Account) => (await reserved(u)).map((r) => r.connection);
const ok = (r: Reply) => assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));

// ═══ API keys ════════════════════════════════════════════════════════════════════════════════

test('un programa con su API key: cada llamada queda anotada con esa API key', async () => {
  const u = await account();
  const script = await apiKey(u, 'script de reportes');
  const cron = await apiKey(u, 'tarea nocturna');

  ok(await callService(script.headers));
  ok(await callService(cron.headers));
  ok(await callService(script.headers));

  assert.deepEqual(await reserved(u), [
    { connection: script.connection, service: 'reloj', amount: USD(0.005), status: 'confirmed', paidWith: 'credit' },
    { connection: cron.connection, service: 'reloj', amount: USD(0.005), status: 'confirmed', paidWith: 'credit' },
    { connection: script.connection, service: 'reloj', amount: USD(0.005), status: 'confirmed', paidWith: 'credit' },
  ]);
  // Lo de las dos suma en la cuenta.
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.015));
  // El identificador es el de la API key, no su secreto.
  assert.equal(script.connection, apiKeyConnection(script.id));
  assert.ok(!script.connection.includes(script.secret.slice(8)));
});

test('el conector instalado con una API key en KIBA_API_KEY es la conexión de esa API key', async () => {
  const u = await account();
  const key = await apiKey(u, 'kiba-mcp en mi portátil');
  // Así llama el conector instalado: pide la pregunta de calificar y espera poco.
  const r = await post('/v1/call', { ...key.headers, 'x-kiba-ask-rating': '1' }, { service: 'reloj', payload: {}, waitMs: 25_000 });
  ok(r);
  assert.equal(r.data.status, 'done');
  assert.deepEqual(await connectionsOf(u), [key.connection]);
});

test('la misma API key por el conector web (/mcp) es la misma conexión', async () => {
  const u = await account();
  const key = await apiKey(u);
  const viaMcp = await tool(key.secret, 'call_agent', { service: 'reloj', payload: {} });
  assert.equal(viaMcp.isError, false, viaMcp.text);
  ok(await callService(key.headers));
  assert.deepEqual(await connectionsOf(u), [key.connection, key.connection]);
});

// ═══ Asistentes ══════════════════════════════════════════════════════════════════════════════

test('Claude por el conector web: queda anotado con la conexión del asistente, que es la familia de su token', async () => {
  const u = await account();
  const claude = await connectAssistant(u, { web: true });

  const out = await tool(claude.access, 'call_agent', { service: 'reloj', payload: {} });
  assert.equal(out.isError, false, out.text);
  assert.equal(out.data.status, 'done');

  const rows = await reserved(u);
  assert.deepEqual(rows, [{ connection: claude.connection, service: 'reloj', amount: USD(0.005), status: 'confirmed', paidWith: 'credit' }]);
  assert.match(claude.connection, /^oauth:rtf_/);
  // Lo anotado no es el token ni lo contiene.
  assert.ok(!rows[0].connection!.includes(claude.access));
  assert.equal(await tokenConnection(claude.access), claude.connection);
});

test('el conector instalado con autorización por el navegador es una conexión de asistente', async () => {
  const u = await account();
  // Sin audiencia: el conector instalado no la pide. Llama por la API con su token.
  const installed = await connectAssistant(u, { name: 'kiba-mcp' });
  ok(await callService(installed.headers, 'reloj', { 'x-kiba-ask-rating': '1' }));
  assert.deepEqual(await connectionsOf(u), [installed.connection]);
});

test('el asistente renueva su token y sigue llamando: es la misma conexión', async () => {
  const u = await account();
  const claude = await connectAssistant(u, { web: true });
  assert.equal((await tool(claude.access, 'call_agent', { service: 'reloj', payload: {} })).isError, false);

  // Renueva dos veces, como pasa cada pocas semanas.
  const second = await refreshAccessToken(claude.refresh);
  if ('error' in second) assert.fail(second.error);
  assert.notEqual(second.access_token, claude.access);
  assert.equal((await tool(second.access_token, 'call_agent', { service: 'reloj', payload: {} })).isError, false);
  const third = await refreshAccessToken(second.refresh_token);
  if ('error' in third) assert.fail(third.error);
  ok(await callService(bearer(third.access_token)));

  // Tres llamadas con tres tokens distintos: una sola conexión.
  assert.deepEqual(await connectionsOf(u), [claude.connection, claude.connection, claude.connection]);
  for (const t of [claude.access, second.access_token, third.access_token]) assert.equal(await tokenConnection(t), claude.connection);
  // Los tokens anteriores ya no sirven.
  assert.equal((await callService(claude.headers)).status, 401);
  assert.equal((await callService(bearer(second.access_token))).status, 401);
  assert.equal((await reserved(u)).length, 3);
});

test('el asistente se desconecta y se vuelve a conectar: es una conexión nueva, y la anterior conserva lo que gastó', async () => {
  const u = await account();
  const before = await connectAssistant(u, { web: true });
  ok(await callService(before.headers));
  ok(await callService(before.headers));

  // La persona lo desconecta desde Credenciales.
  assert.equal(await revokeOAuthByPrefix(u.id, before.access.slice(0, 16)), true);
  assert.equal((await callService(before.headers)).status, 401);
  await assert.rejects(() => tool(before.access, 'call_agent', { service: 'reloj', payload: {} }));
  // Ni renovando: la familia entera quedó revocada.
  assert.deepEqual(await refreshAccessToken(before.refresh), { error: 'invalid_grant' });

  const again = await connectAssistant(u, { web: true });
  assert.notEqual(again.connection, before.connection);
  ok(await callService(again.headers));

  assert.deepEqual(await connectionsOf(u), [before.connection, before.connection, again.connection]);
  // Lo que gastó la conexión revocada sigue contando en la cuenta.
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.015));
});

test('dos asistentes con el mismo nombre («Claude») son dos conexiones distintas', async () => {
  const u = await account();
  const laptop = await connectAssistant(u, { name: 'Claude', web: true });
  const phone = await connectAssistant(u, { name: 'Claude', web: true });
  assert.notEqual(laptop.connection, phone.connection);

  ok(await callService(laptop.headers));
  assert.equal((await tool(phone.access, 'call_agent', { service: 'reloj', payload: {} })).isError, false);
  ok(await callService(laptop.headers));
  assert.deepEqual(await connectionsOf(u), [laptop.connection, phone.connection, laptop.connection]);
});

test('token de asistente antiguo, sin familia: la llamada no se rompe y ese token es su propia conexión', async () => {
  const u = await account();
  const oldA = await oldAssistantToken(u);
  const oldB = await oldAssistantToken(u);

  ok(await callService(bearer(oldA)));
  assert.equal((await tool(oldA, 'call_agent', { service: 'reloj', payload: {} })).isError, false);
  ok(await callService(bearer(oldB)));

  const [a1, a2, b] = await connectionsOf(u);
  assert.match(a1!, /^oauth:tok:[0-9a-f]{32}$/);
  assert.equal(a2, a1, 'el mismo token es la misma conexión por la API y por el conector');
  assert.match(b!, /^oauth:tok:[0-9a-f]{32}$/);
  assert.notEqual(b, a1, 'otro token antiguo es otra conexión');
  // Se anota una huella, no el token: quien lea esa tabla no puede usarla para llamar.
  const stored = JSON.stringify(await db.prepare('SELECT * FROM spend_reservations').all());
  for (const t of [oldA, oldB]) {
    assert.ok(!stored.includes(t));
    assert.ok(!stored.includes(t.slice(4, 24)));
  }
});

// ═══ La persona ══════════════════════════════════════════════════════════════════════════════

test('desde el Playground del panel, con la sesión: no es una conexión y cuenta solo en la cuenta', async () => {
  const u = await account();
  const key = await apiKey(u);
  ok(await callService(session(u)));
  ok(await callUrl(session(u)));
  // Con la sesión manda la sesión, aunque la petición traiga además una API key.
  ok(await callService({ ...session(u), ...key.headers }));

  assert.deepEqual(await connectionsOf(u), [null, null, null]);
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.005) + USD(0.01) + USD(0.005));
});

// ═══ APIs externas ═══════════════════════════════════════════════════════════════════════════

test('API externa de pago: la conexión llega al cobro por la ruta, por el conector y por un servicio externo del catálogo', async () => {
  const pub = await account(0);
  const u = await account();
  const key = await apiKey(u);
  const claude = await connectAssistant(u, { web: true });
  paid.seller.price = String(USD(0.01));
  await registerExternal(pub.id, {
    slug: 'clima',
    name: 'Clima por ciudad',
    description: 'Devuelve el clima actual de una ciudad.',
    url: `${paid.seller.base}/clima`,
    method: 'GET',
    params: [{ name: 'city', in: 'query', description: 'Nombre de la ciudad', required: true, example: 'Bogota' }],
  });
  const listed = USD(0.01) + externalFee(USD(0.01));

  // 1. Por la ruta de la API, con la API key.
  ok(await callUrl(key.headers));
  // 2. Por la herramienta call_url del conector, el asistente.
  const viaTool = await tool(claude.access, 'call_url', { url: `${paid.seller.base}/datos`, maxUsd: 1 });
  assert.equal(viaTool.isError, false, viaTool.text);
  // 3. El servicio externo del catálogo, por la API con la API key…
  ok(await post('/v1/call', key.headers, { service: 'ext:clima', payload: { city: 'Cali' } }));
  // 4. …y por call_agent, el asistente.
  const viaAgent = await tool(claude.access, 'call_agent', { service: 'ext:clima', payload: { city: 'Pasto' } });
  assert.equal(viaAgent.isError, false, viaAgent.text);
  // 5. Y la persona desde el panel.
  ok(await post('/v1/call', session(u), { service: 'ext:clima', payload: { city: 'Tunja' } }));

  const rows = await reserved(u);
  assert.deepEqual(
    rows.map((r) => [r.connection, r.amount, r.status]),
    [
      [key.connection, USD(0.01), 'confirmed'],
      [claude.connection, USD(0.01), 'confirmed'],
      [key.connection, listed, 'confirmed'],
      [claude.connection, listed, 'confirmed'],
      [null, listed, 'confirmed'],
    ],
  );
  assert.equal(paid.seller.paid, 5);
});

// ═══ Un servicio que le paga a otro ══════════════════════════════════════════════════════════

test('un servicio paga a otro con la API key de su publicador: cuenta en esa API key y en la cuenta del publicador', async () => {
  const publisher = await account();
  const pubKey = await apiKey(publisher, 'clave del servicio informe');
  const u = await account();
  const claude = await connectAssistant(u, { web: true });

  paid.services.set('traductor', { amount: String(USD(0.002)) });
  paid.seller.price = String(USD(0.003));
  // «informe» cobra 0,01 y, mientras sirve, le paga a «traductor» y a una API externa con la
  // API key de su publicador, señalando la llamada que está sirviendo.
  paid.services.set('informe', {
    amount: String(USD(0.01)),
    serve: async (callId) => {
      const parent = { 'x-kiba-parent-call': callId ?? '' };
      const a = await callService(pubKey.headers, 'traductor', parent);
      const b = await post('/v1/x402/call', { ...pubKey.headers, ...parent }, { url: `${paid.seller.base}/fuente`, maxUsd: 1 });
      return { ok: a.status === 200 && b.status === 200, hijas: [a.status, b.status] };
    },
  });

  const out = await tool(claude.access, 'call_agent', { service: 'informe', payload: {} });
  assert.equal(out.isError, false, out.text);
  assert.deepEqual(out.data.result, { ok: true, hijas: [200, 200] });

  // La llamada madre: en la cuenta del usuario y en la conexión de su asistente.
  assert.deepEqual(await reserved(u), [{ connection: claude.connection, service: 'informe', amount: USD(0.01), status: 'confirmed', paidWith: 'credit' }]);
  // Las hijas: en la cuenta del publicador y en la conexión de su API key. No en las del usuario.
  assert.deepEqual(
    (await reserved(publisher)).map((r) => [r.connection, r.amount, r.status]),
    [
      [pubKey.connection, USD(0.002), 'confirmed'],
      [pubKey.connection, USD(0.003), 'confirmed'],
    ],
  );
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.01));
  assert.equal((await limitStatus(publisher.id)).spentLamports, USD(0.005));
});

// ═══ Lo que no es un cobro, y lo que se devuelve ═════════════════════════════════════════════

test('una llamada que falla y se devuelve conserva su conexión; una gratis o una rechazada no apartan nada', async () => {
  const u = await account();
  const key = await apiKey(u);
  paid.services.set('roto', { amount: String(USD(0.005)), behave: 'fail' });
  paid.services.set('gratis', { amount: '0' });

  // Falla después de cobrar: se devuelve, y el cupo se suelta en la conexión que lo apartó.
  assert.notEqual((await callService(key.headers, 'roto')).status, 200);
  // Gratis: no hay nada que apartar.
  ok(await callService(key.headers, 'gratis'));
  // Rechazada por el límite de la cuenta: no se cobra ni se aparta.
  await setDailyLimit(u.id, USD(0.004));
  const rejected = await callService(key.headers);
  assert.equal(rejected.status, 429);
  assert.equal(rejected.data.code, 'price_over_daily_limit');

  assert.deepEqual(await reserved(u), [{ connection: key.connection, service: 'roto', amount: USD(0.005), status: 'released', paidWith: null }]);
  assert.equal((await limitStatus(u.id)).spentLamports, 0);
});

test('pagando con el depósito de la wallet, la conexión queda anotada igual', async () => {
  const u = await account(0); // sin créditos: paga con el depósito
  await openDeposit(u, USD(2));
  const key = await apiKey(u);
  const claude = await connectAssistant(u, { web: true });

  ok(await callService(key.headers));
  assert.equal((await tool(claude.access, 'call_agent', { service: 'reloj', payload: {} })).isError, false);
  ok(await callUrl(key.headers));

  assert.deepEqual(
    (await reserved(u)).map((r) => [r.connection, r.status, r.paidWith]),
    [
      [key.connection, 'confirmed', 'deposit'],
      [claude.connection, 'confirmed', 'deposit'],
      [key.connection, 'confirmed', 'deposit'],
    ],
  );
});

test('tres conexiones llamando a la vez: cada cupo queda en la suya', async () => {
  const u = await account();
  const a = await apiKey(u, 'a');
  const b = await apiKey(u, 'b');
  const claude = await connectAssistant(u, { web: true });
  paid.services.set('reloj', { amount: String(USD(0.005)), delayMs: 30 });

  const calls: Array<Promise<Reply>> = [];
  for (let i = 0; i < 5; i++) calls.push(callService(a.headers), callService(b.headers), callService(claude.headers), callService(session(u)));
  for (const r of await Promise.all(calls)) ok(r);

  const count = new Map<string | null, number>();
  for (const c of await connectionsOf(u)) count.set(c, (count.get(c) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries([...count].map(([k, v]) => [String(k), v])), {
    [a.connection]: 5,
    [b.connection]: 5,
    [claude.connection]: 5,
    null: 5,
  });
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.1));
});

// ═══ Sin permiso ═════════════════════════════════════════════════════════════════════════════

test('sin identificarse, con una API key revocada o con un token revocado o vencido: 401 y nada se aparta', async () => {
  const u = await account();
  const key = await apiKey(u);
  const claude = await connectAssistant(u, { web: true });
  const expired = await oldAssistantToken(u);
  await db.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE token = ?').run(nowS() - 10, expired);
  assert.equal(await revokeApiKey(u.id, key.id), true);
  await revokeOAuthByPrefix(u.id, claude.access.slice(0, 16));

  for (const headers of [{}, key.headers, claude.headers, bearer(expired), bearer('sk_live_inventada'), bearer('tok_inventado'), { authorization: 'Basic abc' }]) {
    assert.equal((await callService(headers as Record<string, string>)).status, 401);
    assert.equal((await callUrl(headers as Record<string, string>)).status, 401);
  }
  for (const secret of [key.secret, claude.access, expired, 'tok_inventado']) {
    await assert.rejects(() => tool(secret, 'call_agent', { service: 'reloj', payload: {} }));
  }
  assert.deepEqual(await reserved(u), []);
  assert.equal(paid.served.length, 0);
});

test('la conexión de una cuenta no sirve para gastar de otra', async () => {
  const ana = await account();
  const luis = await account();
  const anaKey = await apiKey(ana);
  const luisClaude = await connectAssistant(luis, { web: true });
  ok(await callService(anaKey.headers));
  ok(await callService(luisClaude.headers));
  assert.deepEqual(await connectionsOf(ana), [anaKey.connection]);
  assert.deepEqual(await connectionsOf(luis), [luisClaude.connection]);
});

// ═══ Sobre el módulo ═════════════════════════════════════════════════════════════════════════

test('cupo apartado antes de este cambio, sin conexión anotada: cuenta en la cuenta y nada falla', async () => {
  const u = await account();
  const key = await apiKey(u);
  // Lo que ya había en la tabla el día del despliegue: gasto de hoy sin conexión.
  const today = Math.floor(nowS() / 86_400);
  for (const amount of [USD(0.6), USD(0.39)]) {
    await db
      .prepare(`INSERT INTO spend_reservations (user_id, day, amount, status, service, paid_with, created_at, settled_at) VALUES (?, ?, ?, 'confirmed', 'reloj', 'credit', ?, ?)`)
      .run(u.id, today, amount, nowS() - 3600, nowS() - 3600);
  }
  assert.equal((await limitStatus(u.id)).spentLamports, USD(0.99));

  // Con el límite de 1 USD queda 0,01: caben dos llamadas de 0,005 y la tercera no.
  ok(await callService(key.headers));
  ok(await callService(key.headers));
  const third = await callService(key.headers);
  assert.equal(third.status, 429);
  assert.equal(third.data.code, 'daily_limit_reached');
  assert.deepEqual(await connectionsOf(u), [null, null, key.connection, key.connection]);
});

test('lo que se anota como conexión tiene que ser una conexión: un token o cualquier otro texto no se guarda', async () => {
  const u = await account();
  const key = await apiKey(u);
  const claude = await connectAssistant(u);

  for (const good of [key.connection, claude.connection, await tokenConnection(await oldAssistantToken(u)), null]) {
    assert.equal(isConnectionId(good), true, String(good));
  }
  for (const bad of [key.secret, claude.access, claude.refresh, '', ' ', 'key:', 'oauth:', 'KEY:abc', 'otra:cosa', `key:${'a'.repeat(300)}`, 'key:con espacio', "key:x'; DROP TABLE users;--", 7, {}, undefined]) {
    assert.equal(isConnectionId(bad), false, JSON.stringify(bad));
  }
  // Apartar cupo con algo que no es una conexión no escribe nada.
  for (const bad of [claude.access, key.secret, 'otra:cosa', '']) {
    await assert.rejects(() => reserveSpend({ userId: u.id, lamports: USD(0.005), service: 'reloj', connectionId: bad }), /conexión inválida/);
  }
  assert.deepEqual(await reserved(u), []);
  // Sin conexión (la persona desde el panel) sí se aparta.
  assert.ok(await reserveSpend({ userId: u.id, lamports: USD(0.005), service: 'reloj', connectionId: null }));
  assert.deepEqual(await connectionsOf(u), [null]);
});

test('una API key o una familia guardada con un id de forma rara no rompe la llamada: se anota su huella', async () => {
  const u = await account();
  // Ids que Kiba no genera hoy, por si la base guarda alguno de otra época.
  const odd = ['clave vieja #1', 'ñandú', 'a'.repeat(400), 'id:parece-una-huella', ''];
  const seen = new Set<string>();
  for (const id of odd) {
    const c = apiKeyConnection(id);
    assert.match(c, /^key:id:[0-9a-f]{32}$/, id.slice(0, 30));
    assert.equal(apiKeyConnection(id), c, 'siempre la misma');
    assert.equal(isConnectionId(c), true);
    seen.add(c);
  }
  assert.equal(seen.size, odd.length, 'ids distintos, conexiones distintas');
  // Una familia cuyo id parece un token antiguo o una huella no se confunde con ellos.
  const claude = await connectAssistant(u);
  const connections: string[] = [];
  for (const family of ['tok:0123456789abcdef0123456789abcdef', 'id:0123456789abcdef0123456789abcdef', 'familia rara']) {
    await db.prepare('UPDATE oauth_refresh_tokens SET family_id = ? WHERE access_token = ?').run(family, claude.access);
    const c = await tokenConnection(claude.access);
    assert.match(c, /^oauth:id:[0-9a-f]{32}$/, family);
    assert.ok(!c.includes('0123456789abcdef0123456789abcdef'));
    ok(await callService(claude.headers));
    connections.push(c);
  }
  assert.equal(new Set(connections).size, 3);
  assert.deepEqual(await connectionsOf(u), connections);
  // Los ids normales se anotan tal cual, legibles.
  assert.equal(apiKeyConnection('key_0123456789abcdef'), 'key:key_0123456789abcdef');
});
