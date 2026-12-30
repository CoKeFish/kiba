// El arbitraje con peticiones HTTP reales y la autenticación real del gateway: presentar un
// reclamo, la bandeja y la respuesta del publicador, la decisión de una cuenta administradora y
// el registro público.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { db, initDb, pool } from '../src/db';
import { signJwt } from '../src/auth';
import { createApiKey } from '../src/api-keys';
import { loadSession } from '../src/http-auth';
import { mountAccountRoutes } from '../src/account-http';
import { mountAdminRoutes } from '../src/admin-http';
import { mountArbitrationRoutes } from '../src/arbitration-http';
import { guardAsyncRoutes, routeErrors } from '../src/async-routes';
import { recordEarning } from '../src/settlement';
import { createClaim, resolveClaim, setHoldBackend, type HoldBackend } from '../src/retention';
import { KIBA_DECISION_HOURS, PUBLISHER_RESPONSE_HOURS, RULES_VERSION } from '../src/arbitration';

const USDC = (n: number) => Math.round(n * 1e7);
const nowS = () => Math.floor(Date.now() / 1000);
const HOUR = 3600;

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
  // El mismo orden que index.ts: la red de errores, cuerpo, cookies, sesión y luego las rutas.
  const app = express();
  guardAsyncRoutes(app);
  app.use(express.json());
  app.use(cookieParser());
  app.use(loadSession);
  mountAccountRoutes(app);
  mountArbitrationRoutes(app);
  mountAdminRoutes(app);
  app.use(routeErrors);
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await db.exec(TRUNCATE_SQL);
  setHoldBackend(null);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  registry.clear();
  process.env.ADMIN_EMAILS = 'decide@ejemplo.com, otra-que-decide@ejemplo.com, publicador-admin@ejemplo.com, comprador-admin@ejemplo.com';
});

// ─── Cuentas y formas de entrar ─────────────────────────────────────────────

interface Account {
  id: number;
  email: string;
}
async function account(email: string): Promise<Account> {
  const r = await db.prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`).run(email, nowS());
  return { id: Number(r.lastInsertRowid), email };
}
/** La persona en el panel: la cookie que deja /login. */
const session = (u: Account) => ({ cookie: `session=${signJwt({ id: u.id, email: u.email })}` });
/** Un asistente conectado (por OAuth): su token de acceso. */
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
}
async function http(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data, text };
}

// ─── Datos ──────────────────────────────────────────────────────────────────

/** El registro de servicios de estas pruebas: la wallet dueña de cada nombre. */
const registry = new Map<string, string>();
/** Un servicio publicado desde el panel: la cuenta vincula su wallet, el registro la anota como dueña y queda en su lista. */
async function publish(owner: Account, service: string): Promise<void> {
  const wallet = `GWALLET${owner.id}`;
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(wallet, owner.id);
  registry.set(service, wallet);
  await db.prepare('INSERT INTO user_agents (user_id, service, created_at) VALUES (?, ?, ?)').run(owner.id, service, nowS() - 400 * 86_400);
}
let callSeq = 0;
/** Una llamada pagada con créditos, con lo que Kiba guardó de ella y la ganancia del publicador. */
async function paidCall(buyer: Account, service: string, usdc: number) {
  const callId = `call_http_${++callSeq}`;
  await db
    .prepare(`INSERT INTO call_results (id, user_id, service, payload, status, result, cost_lamports, created_at, completed_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)`)
    .run(callId, buyer.id, service, '{"text":"hola mundo"}', '{"output":""}', USDC(usdc), nowS(), nowS());
  const tx = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, ?, '{}', ?) RETURNING id`)
    .run(buyer.id, -USDC(usdc), service, nowS());
  const transactionId = Number(tx.lastInsertRowid);
  const earningId = await recordEarning({
    service,
    payTo: 'GPUB',
    ownerAddress: registry.get(service),
    lamports: USDC(usdc),
    paidBy: { userId: buyer.id, transactionId, paidWith: 'credit' },
    callId,
  });
  return { transactionId, earningId, callId };
}
const TEXT = 'El servicio devolvió un texto vacío.';
const WHY = 'Revisado: la respuesta guardada llegó vacía.';
const PUB_SAYS = 'La traducción se entregó completa.';
const claimRow = async (id: number) => (await db.prepare('SELECT * FROM claims WHERE id = ?').get(id)) as Record<string, any>;
const claimCount = async () => Number(((await db.prepare('SELECT COUNT(*)::int AS n FROM claims').get()) as { n: number }).n);
const creditsOf = async (u: Account) =>
  Number(((await db.prepare('SELECT balance_lamports FROM users WHERE id = ?').get(u.id)) as { balance_lamports: number }).balance_lamports);
/** Como si ya hubieran pasado las 48 horas del publicador (sin que el trabajo periódico haya corrido). */
const publisherDeadlinePassed = (claimId: number) =>
  db.prepare('UPDATE claims SET created_at = created_at - ?, publisher_due_at = publisher_due_at - ? WHERE id = ?').run(49 * HOUR, 49 * HOUR, claimId);

/** El caso base: quien compra, quien publica, quien decide y una llamada de 3 USDC. */
async function scene() {
  const buyer = await account('comprador@ejemplo.com');
  const publisher = await account('publicador@ejemplo.com');
  const admin = await account('decide@ejemplo.com');
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3);
  return { buyer, publisher, admin, ...call };
}
const file = (who: Record<string, string>, transactionId: unknown, extra: Record<string, unknown> = {}) =>
  http('POST', '/v1/claims', who, { transactionId, category: 'not_delivered', reason: TEXT, ...extra });
/** El caso base con el reclamo ya presentado desde el panel. */
async function filed() {
  const s = await scene();
  const r = await file(session(s.buyer), s.transactionId);
  assert.equal(r.status, 200, r.text);
  return { ...s, claimId: Number(r.data.id) };
}

// ─── Presentar ──────────────────────────────────────────────────────────────

test('181 · la persona reclama desde el panel: se crea esperando al publicador, con su día límite', async () => {
  const s = await scene();
  const before = nowS();
  const r = await file(session(s.buyer), s.transactionId, { category: 'incomplete_or_damaged' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    [r.data.status, r.data.category, r.data.reason, r.data.amountBaseUnits, r.data.rulesVersion, r.data.publisherResponse, r.data.kibaDueAt],
    ['open', 'incomplete_or_damaged', TEXT, USDC(3), RULES_VERSION, null, null],
  );
  assert.ok(
    r.data.publisherDueAt >= before + PUBLISHER_RESPONSE_HOURS * HOUR && r.data.publisherDueAt <= nowS() + PUBLISHER_RESPONSE_HOURS * HOUR,
    'el plazo del publicador vence a las 48 horas de reclamar',
  );
  // En su lista, con la etapa en la que está.
  const mine = await http('GET', '/v1/claims', session(s.buyer));
  assert.equal(mine.status, 200);
  assert.deepEqual([(mine.data as unknown[]).length, mine.data[0].id, mine.data[0].stage, mine.data[0].decisionTx.status], [1, r.data.id, 'publisher', 'none']);
  // Y el historial ya no la ofrece para reclamar.
  const info = await http('POST', '/v1/claims/info', session(s.buyer), { transactionIds: [s.transactionId] });
  assert.deepEqual([info.status, info.data[s.transactionId].claimable, info.data[s.transactionId].claim.id], [200, false, r.data.id]);
});

test('183 y 184 · sin motivo, con uno que no existe, o con un texto de 9 o de 2.001 caracteres: 400 y no se crea nada', async () => {
  const s = await scene();
  const who = session(s.buyer);
  for (const category of [undefined, null, '', 'otro', 5]) {
    const r = await http('POST', '/v1/claims', who, { transactionId: s.transactionId, category, reason: TEXT });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_category'], `motivo ${String(category)}`);
  }
  for (const reason of ['123456789', 'a'.repeat(2001), '', undefined, 123]) {
    const r = await http('POST', '/v1/claims', who, { transactionId: s.transactionId, category: 'not_delivered', reason });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_text'], `texto ${String(reason).slice(0, 12)}`);
    assert.ok(typeof r.data.error === 'string' && r.data.error.length > 0, 'dice qué falta');
  }
  for (const transactionId of [undefined, 'abc', -1, { id: 1 }]) {
    const r = await http('POST', '/v1/claims', who, { transactionId, category: 'not_delivered', reason: TEXT });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_transaction']);
  }
  // Sin cuerpo, o con un cuerpo que no es un objeto.
  assert.equal((await http('POST', '/v1/claims', who)).status, 400);
  assert.equal((await http('POST', '/v1/claims', who, [1, 2, 3])).status, 400);
  assert.equal(await claimCount(), 0);
  // Los bordes que sí entran: 10 y 2.000.
  assert.equal((await file(who, s.transactionId, { reason: '1234567890' })).status, 200);
  const other = await paidCall(s.buyer, 'traductor', 1);
  assert.equal((await file(who, other.transactionId, { reason: 'a'.repeat(2000) })).status, 200);
});

test('185 · con una API key o con el token de un asistente no se presenta un reclamo: 403, y nada se crea', async () => {
  const s = await scene();
  for (const who of [await apiKey(s.buyer), await assistant(s.buyer)]) {
    const r = await file(who, s.transactionId);
    assert.deepEqual([r.status, r.data.code], [403, 'session_required']);
  }
  // Sin entrar de ninguna forma: 401.
  assert.equal((await file({}, s.transactionId)).status, 401);
  assert.equal(await claimCount(), 0);
  // Leer sus reclamos y saber qué se puede reclamar sí se puede con una conexión: no cambia nada.
  const key = await apiKey(s.buyer);
  assert.equal((await http('GET', '/v1/claims', key)).status, 200);
  const info = await http('POST', '/v1/claims/info', key, { transactionIds: [s.transactionId] });
  assert.deepEqual([info.status, info.data[s.transactionId].claimable], [200, true]);
  // La persona, desde el panel, sí.
  assert.equal((await file(session(s.buyer), s.transactionId)).status, 200);
});

test('186 a 190 · segundo reclamo, plazo vencido, API externa, licencia, gratis y de otra cuenta: cada uno con su estado y su porqué', async () => {
  const s = await filed();
  const who = session(s.buyer);
  // 186 · ya reclamada.
  const again = await file(who, s.transactionId);
  assert.deepEqual([again.status, again.data.code], [409, 'already_claimed']);
  // 187 · la ganancia ya se liberó.
  const late = await paidCall(s.buyer, 'traductor', 1);
  await db.prepare('UPDATE agent_earnings SET settled_at = ? WHERE id = ?').run(nowS(), late.earningId);
  const tooLate = await file(who, late.transactionId);
  assert.deepEqual([tooLate.status, tooLate.data.code], [409, 'too_late']);
  assert.match(tooLate.data.error, /plazo/);
  // 188 · pago a una API externa.
  const ext = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', ?, 'api.externa.com', ?, ?) RETURNING id`)
    .run(s.buyer.id, -USDC(0.5), JSON.stringify({ mode: 'x402' }), nowS());
  const external = await file(who, Number(ext.lastInsertRowid));
  assert.deepEqual([external.status, external.data.code], [422, 'external_api']);
  assert.match(external.data.error, /API externa/);
  // 189 · compra con licencia.
  const lic = await paidCall(s.buyer, 'traductor', 2);
  await db
    .prepare(`INSERT INTO licenses (id, call_id, user_id, service, asset_sha256, terms, doc, doc_sha256, created_at) VALUES ('lic_http', ?, ?, 'traductor', 'aa', 't', '{}', 'bb', ?)`)
    .run(lic.callId, s.buyer.id, nowS());
  const licensed = await file(who, lic.transactionId);
  assert.deepEqual([licensed.status, licensed.data.code], [422, 'license_purchase']);
  assert.match(licensed.data.error, /licencia/);
  const info = await http('POST', '/v1/claims/info', who, { transactionIds: [lic.transactionId] });
  assert.deepEqual(info.data[lic.transactionId], { claimable: false, until: null, claim: null, why: 'license_purchase' });
  // 190 · gratis.
  const free = await db
    .prepare(`INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at) VALUES (?, 'call', 0, 'eco', '{}', ?) RETURNING id`)
    .run(s.buyer.id, nowS());
  const freeCall = await file(who, Number(free.lastInsertRowid));
  assert.deepEqual([freeCall.status, freeCall.data.code], [422, 'free_call']);
  // 190 · de otra cuenta: para quien pregunta no existe, igual que un número inventado.
  const other = await account('otra@ejemplo.com');
  const theirs = await paidCall(other, 'traductor', 2);
  const notMine = await file(who, theirs.transactionId);
  const invented = await file(who, 987_654);
  assert.deepEqual([notMine.status, notMine.data.code, invented.status, invented.data.code], [404, 'not_found', 404, 'not_found']);
  assert.equal(notMine.text, invented.text, 'no se distingue una llamada ajena de una que no existe');
  assert.equal(await claimCount(), 1);
});

// ─── Respuesta del publicador ───────────────────────────────────────────────

test('194 · la bandeja del publicador: el motivo, el texto y la llamada, sin el nombre ni el correo de quien reclama', async () => {
  const s = await filed();
  const inbox = await http('GET', '/v1/publisher/claims', session(s.publisher));
  assert.equal(inbox.status, 200);
  assert.equal((inbox.data as unknown[]).length, 1);
  const c = inbox.data[0];
  assert.deepEqual([c.id, c.service, c.category, c.reason, c.amountBaseUnits, c.canRespond, c.stage], [s.claimId, 'traductor', 'not_delivered', TEXT, USDC(3), true, 'publisher']);
  assert.deepEqual([c.call.request, c.call.response], ['{"text":"hola mundo"}', '{"output":""}']);
  assert.ok(!inbox.text.includes('comprador@ejemplo.com'), 'no sale el correo de quien reclama');
  assert.ok(!inbox.text.includes(s.callId), 'no sale el identificador de la llamada');
  for (const k of ['userId', 'user_id', 'userEmail', 'email', 'transactionId']) assert.ok(!(k in c), `no debe traer «${k}»`);
  // Quien no publica ese servicio ve su bandeja vacía; sin entrar, 401; con una conexión, 403.
  assert.deepEqual((await http('GET', '/v1/publisher/claims', session(s.buyer))).data, []);
  assert.equal((await http('GET', '/v1/publisher/claims')).status, 401);
  for (const who of [await apiKey(s.publisher), await assistant(s.publisher)]) {
    const r = await http('GET', '/v1/publisher/claims', who);
    assert.deepEqual([r.status, r.data.code], [403, 'session_required']);
  }
});

test('195 · el publicador acepta la devolución total: queda decidida y devuelta en la misma petición', async () => {
  const s = await filed();
  const r = await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'accept' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.data.status, r.data.publisherResponse, r.data.refundedBaseUnits, r.data.decidedBy, r.data.stage], ['refunded', 'accepted', USDC(3), 'publisher', 'decided']);
  assert.equal(await creditsOf(s.buyer), USDC(3));
  // Quien reclamó lo ve decidido.
  const mine = await http('GET', '/v1/claims', session(s.buyer));
  assert.deepEqual([mine.data[0].status, mine.data[0].stage, mine.data[0].refundedBaseUnits], ['refunded', 'decided', USDC(3)]);
  // Y ya está en el registro público.
  assert.equal((await http('GET', '/v1/arbitration/decisions')).data.total, 1);
});

test('196 y 197 · el publicador propone una parte o no acepta: queda respondido y empieza el plazo de Kiba', async () => {
  const s = await filed();
  const before = nowS();
  // El monto llega en USDC, como lo escribe una persona.
  const partial = await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'partial', amount: '1.5', note: 'Se entregó la mitad del texto.' });
  assert.equal(partial.status, 200, partial.text);
  assert.deepEqual([partial.data.status, partial.data.publisherResponse, partial.data.publisherAmountBaseUnits, partial.data.stage], ['open', 'partial', USDC(1.5), 'kiba']);
  assert.ok(
    partial.data.kibaDueAt >= before + KIBA_DECISION_HOURS * HOUR && partial.data.kibaDueAt <= nowS() + KIBA_DECISION_HOURS * HOUR,
    'el plazo de Kiba vence a las 72 horas de la respuesta',
  );
  assert.equal(await creditsOf(s.buyer), 0);

  const b = await paidCall(s.buyer, 'traductor', 2);
  const second = await file(session(s.buyer), b.transactionId);
  const rejected = await http('POST', `/v1/publisher/claims/${second.data.id}/respond`, session(s.publisher), { response: 'reject', note: PUB_SAYS });
  assert.deepEqual([rejected.status, rejected.data.publisherResponse, rejected.data.publisherNote, rejected.data.stage], [200, 'rejected', PUB_SAYS, 'kiba']);
  // Quien reclamó ve la respuesta del publicador.
  const mine = await http('GET', '/v1/claims', session(s.buyer));
  assert.deepEqual(mine.data.map((c: any) => [c.publisherResponse, c.stage]), [['rejected', 'kiba'], ['partial', 'kiba']]);
});

test('198 a 201 · respuestas que no valen: sin monto o explicación, de otra cuenta, con una conexión, o por segunda vez', async () => {
  const s = await filed();
  const url = `/v1/publisher/claims/${s.claimId}/respond`;
  const pub = session(s.publisher);
  // 198 · parcial sin monto, con 0, igual o mayor al total, o que no es un monto; sin explicación.
  for (const amount of [undefined, 0, '0', 3, '3.0', 4, 'mucho', -1, { n: 1 }, [1], true]) {
    const r = await http('POST', url, pub, { response: 'partial', amount, note: 'Se entregó la mitad del texto.' });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_amount'], `monto ${JSON.stringify(amount)}`);
  }
  for (const body of [{ response: 'reject' }, { response: 'reject', note: 'corto' }, { response: 'partial', amount: 1 }, { response: 'partial', amount: 1, note: '   ' }]) {
    const r = await http('POST', url, pub, body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_text'], JSON.stringify(body));
  }
  for (const body of [{}, { response: 'aceptar' }, { response: null }, undefined]) {
    const r = await http('POST', url, pub, body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_response']);
  }
  // 199 · otra cuenta: 404, igual que un reclamo que no existe o un número mal escrito.
  const stranger = await account('otro-publicador@ejemplo.com');
  await publish(stranger, 'resumidor');
  for (const who of [session(stranger), session(s.buyer), session(s.admin)]) {
    const r = await http('POST', url, who, { response: 'accept' });
    assert.deepEqual([r.status, r.data.code], [404, 'not_found']);
  }
  for (const bad of ['999999', 'abc', '1e3', '-1', '1.5', `${s.claimId}%20OR%201=1`]) {
    assert.equal((await http('POST', `/v1/publisher/claims/${bad}/respond`, pub, { response: 'accept' })).status, 404, bad);
  }
  // 200 · con una API key o con el token de un asistente del publicador: 403.
  for (const who of [await apiKey(s.publisher), await assistant(s.publisher)]) {
    const r = await http('POST', url, who, { response: 'accept' });
    assert.deepEqual([r.status, r.data.code], [403, 'session_required']);
  }
  assert.equal((await http('POST', url, {}, { response: 'accept' })).status, 401);
  // Nada de lo anterior contó como respuesta.
  const row = await claimRow(s.claimId);
  assert.deepEqual([row.status, row.publisher_response], ['open', null]);
  assert.equal(await creditsOf(s.buyer), 0);
  // 201 · responde, y la segunda se rechaza.
  assert.equal((await http('POST', url, pub, { response: 'reject', note: PUB_SAYS })).status, 200);
  const second = await http('POST', url, pub, { response: 'accept' });
  assert.deepEqual([second.status, second.data.code], [409, 'already_responded']);
  assert.equal((await claimRow(s.claimId)).publisher_response, 'rejected');
  assert.equal(await creditsOf(s.buyer), 0);
});

test('203 · el publicador responde después de las 48 horas: 409, y el reclamo queda «no respondió»', async () => {
  const s = await filed();
  await publisherDeadlinePassed(s.claimId);
  const r = await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'accept' });
  assert.deepEqual([r.status, r.data.code], [409, 'deadline_passed']);
  assert.match(r.data.error, /plazo/);
  const row = await claimRow(s.claimId);
  assert.deepEqual([row.status, row.publisher_response], ['open', 'none']);
  assert.equal(Number(row.kiba_due_at), Number(row.publisher_due_at) + KIBA_DECISION_HOURS * HOUR);
  assert.equal(await creditsOf(s.buyer), 0);
  const inbox = await http('GET', '/v1/publisher/claims', session(s.publisher));
  assert.deepEqual([inbox.data[0].canRespond, inbox.data[0].publisherResponse], [false, 'none']);
});

// ─── La decisión ────────────────────────────────────────────────────────────

test('208 · decide una cuenta administradora que no es parte, con explicación: se ejecuta, y la cola trae plazos, respuesta y llamada', async () => {
  const s = await filed();
  await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'partial', amount: 1, note: 'Se entregó la mitad del texto.' });
  const who = session(s.admin);
  const queue = await http('GET', '/v1/admin/claims', who);
  assert.equal(queue.status, 200);
  const q = queue.data[0];
  assert.deepEqual(
    [q.id, q.stage, q.canDecide, q.kibaOverdue, q.selfClaim, q.youAreParty, q.userEmail, q.publisherEmail, q.publisherResponse, q.publisherAmountBaseUnits, q.category],
    [s.claimId, 'kiba', true, false, false, false, 'comprador@ejemplo.com', 'publicador@ejemplo.com', 'partial', USDC(1), 'not_delivered'],
  );
  assert.equal(q.call.request, '{"text":"hola mundo"}');
  // Devolución por porcentaje.
  const d = await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, who, { decision: 'refund', percent: 50, note: WHY });
  assert.equal(d.status, 200, d.text);
  assert.deepEqual([d.data.status, d.data.refundedBaseUnits, d.data.note, d.data.decidedBy], ['refunded', USDC(1.5), WHY, 'kiba']);
  assert.equal(await creditsOf(s.buyer), USDC(1.5));
  assert.equal(Number((await claimRow(s.claimId)).resolved_by), s.admin.id);
  // Decidido: no se decide otra vez.
  const again = await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, who, { decision: 'refund', note: WHY });
  assert.deepEqual([again.status, again.data.code], [409, 'not_open']);
  assert.equal(await creditsOf(s.buyer), USDC(1.5));
});

test('209 · decide sin explicación o con una de menos de 10 caracteres: 400', async () => {
  const s = await filed();
  await publisherDeadlinePassed(s.claimId);
  const who = session(s.admin);
  const url = `/v1/admin/claims/${s.claimId}/resolve`;
  for (const body of [{ decision: 'refund' }, { decision: 'reject' }, { decision: 'refund', note: '' }, { decision: 'reject', note: 'no' }, { decision: 'refund', note: 12345678901 }]) {
    const r = await http('POST', url, who, body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_text'], JSON.stringify(body));
  }
  for (const body of [{ note: WHY }, { decision: 'regalar', note: WHY }, {}, undefined]) {
    const r = await http('POST', url, who, body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_decision']);
  }
  for (const body of [{ decision: 'refund', amount: 'mucho', note: WHY }, { decision: 'refund', amount: { n: 1 }, note: WHY }, { decision: 'refund', amount: 0, note: WHY }, { decision: 'refund', amount: -2, note: WHY }]) {
    const r = await http('POST', url, who, body);
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_amount'], JSON.stringify(body));
  }
  const over = await http('POST', url, who, { decision: 'refund', amount: 3.5, note: WHY });
  assert.deepEqual([over.status, over.data.code], [400, 'amount_over']);
  const pct = await http('POST', url, who, { decision: 'refund', percent: 120, note: WHY });
  assert.deepEqual([pct.status, pct.data.code], [400, 'invalid_percent']);
  // Un reclamo que no existe, o un número mal escrito.
  for (const bad of ['999999', 'abc', '0', '-3', '2.5']) {
    const r = await http('POST', `/v1/admin/claims/${bad}/resolve`, who, { decision: 'reject', note: WHY });
    assert.deepEqual([r.status, r.data.code], [404, 'not_found'], bad);
  }
  assert.equal((await claimRow(s.claimId)).status, 'open');
  assert.equal(await creditsOf(s.buyer), 0);
});

test('210 y 211 · una cuenta administradora que es parte del caso no lo decide: 403', async () => {
  // Quien reclama y quien publica son, además, cuentas administradoras.
  const buyer = await account('comprador-admin@ejemplo.com');
  const publisher = await account('publicador-admin@ejemplo.com');
  const admin = await account('decide@ejemplo.com');
  await publish(publisher, 'traductor');
  const call = await paidCall(buyer, 'traductor', 3);
  const claim = await file(session(buyer), call.transactionId);
  await publisherDeadlinePassed(claim.data.id);
  const url = `/v1/admin/claims/${claim.data.id}/resolve`;
  for (const [who, role] of [[buyer, 'quien reclama'], [publisher, 'quien publica']] as const) {
    // Entra a la cola (es administradora) y la cola le dice que es parte.
    const queue = await http('GET', '/v1/admin/claims', session(who));
    assert.deepEqual([queue.status, queue.data[0].youAreParty], [200, true], role);
    for (const body of [{ decision: 'refund', note: WHY }, { decision: 'reject', note: WHY }, { decision: 'reject', note: WHY, summary: true }]) {
      const r = await http('POST', url, session(who), body);
      assert.deepEqual([r.status, r.data.code], [403, 'party_cannot_decide'], `${role}: ${JSON.stringify(body)}`);
    }
  }
  const row = await claimRow(claim.data.id);
  assert.deepEqual([row.status, row.resolved_by, row.note], ['open', null, null]);
  assert.equal(await creditsOf(buyer), 0);
  // La que no es parte, sí.
  const ok = await http('POST', url, session(admin), { decision: 'refund', note: WHY });
  assert.deepEqual([ok.status, ok.data.status], [200, 'refunded']);
});

test('212 · mientras corre el plazo del publicador: 409, salvo el rechazo sin más trámite', async () => {
  const s = await filed();
  const who = session(s.admin);
  const url = `/v1/admin/claims/${s.claimId}/resolve`;
  const queue = await http('GET', '/v1/admin/claims', who);
  assert.deepEqual([queue.data[0].stage, queue.data[0].canDecide], ['publisher', false]);
  for (const body of [{ decision: 'refund', note: WHY }, { decision: 'reject', note: WHY }, { decision: 'refund', percent: 10, note: WHY }]) {
    const r = await http('POST', url, who, body);
    assert.deepEqual([r.status, r.data.code], [409, 'publisher_deadline_running'], JSON.stringify(body));
    assert.match(r.data.error, /plazo del publicador/);
  }
  const noRefund = await http('POST', url, who, { decision: 'refund', note: WHY, summary: true });
  assert.deepEqual([noRefund.status, noRefund.data.code], [400, 'invalid_decision']);
  assert.equal((await claimRow(s.claimId)).status, 'open');
  // Sin más trámite es para reclamos repetidos de una misma cuenta: con uno solo no cabe.
  const alone = await http('POST', url, who, { decision: 'reject', note: 'Reclamo sin fundamento de esta cuenta.', summary: true });
  assert.deepEqual([alone.status, alone.data.code], [409, 'summary_not_allowed']);
  assert.equal((await claimRow(s.claimId)).status, 'open');
  for (let i = 0; i < 2; i++) {
    const more = await paidCall(s.buyer, 'traductor', 1);
    assert.equal((await file(session(s.buyer), more.transactionId)).status, 200);
  }
  const summary = await http('POST', url, who, { decision: 'reject', note: 'Tercer reclamo sin fundamento de esta cuenta.', summary: true });
  assert.deepEqual([summary.status, summary.data.status, summary.data.summaryRejection], [200, 'rejected', true]);
  // El publicador ya no puede responder.
  const late = await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'accept' });
  assert.deepEqual([late.status, late.data.code], [409, 'not_open']);
});

test('222 · decidir con una API key o con el token de un asistente de una cuenta administradora: 403, y nada cambia', async () => {
  const s = await filed();
  await publisherDeadlinePassed(s.claimId);
  for (const who of [await apiKey(s.admin), await assistant(s.admin)]) {
    const q = await http('GET', '/v1/admin/claims', who);
    assert.deepEqual([q.status, q.data.code], [403, 'session_required']);
    const r = await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, who, { decision: 'refund', note: WHY });
    assert.deepEqual([r.status, r.data.code], [403, 'session_required']);
  }
  // Una cuenta que no es administradora, desde el panel: 403 también.
  const r = await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, session(s.publisher), { decision: 'reject', note: WHY });
  assert.equal(r.status, 403);
  assert.equal((await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, {}, { decision: 'reject', note: WHY })).status, 401);
  assert.equal((await claimRow(s.claimId)).status, 'open');
  assert.equal(await creditsOf(s.buyer), 0);
});

test('207 · el publicador reclama una llamada suya: se acepta, la cola lo señala y la decide otra cuenta', async () => {
  const publisher = await account('publicador-admin@ejemplo.com');
  const admin = await account('decide@ejemplo.com');
  await publish(publisher, 'traductor');
  const own = await paidCall(publisher, 'traductor', 2);
  const r = await file(session(publisher), own.transactionId);
  assert.equal(r.status, 200, r.text);
  const queue = await http('GET', '/v1/admin/claims', session(admin));
  assert.deepEqual([queue.data[0].id, queue.data[0].selfClaim, queue.data[0].userEmail, queue.data[0].publisherEmail], [r.data.id, true, publisher.email, publisher.email]);
  const self = await http('POST', `/v1/admin/claims/${r.data.id}/resolve`, session(publisher), { decision: 'refund', note: WHY, summary: false });
  assert.deepEqual([self.status, self.data.code], [403, 'party_cannot_decide']);
});

// ─── Registro público ───────────────────────────────────────────────────────

test('227 a 230 · el registro público se lee sin sesión: trae los datos de la decisión y nada que identifique a nadie', async () => {
  const s = await filed();
  const open = await paidCall(s.buyer, 'traductor', 1);
  await file(session(s.buyer), open.transactionId, { reason: 'TEXTO-SECRETO-DEL-USUARIO en otro reclamo' });
  await http('POST', `/v1/publisher/claims/${s.claimId}/respond`, session(s.publisher), { response: 'reject', note: 'TEXTO-SECRETO-DEL-PUBLICADOR aquí' });
  const decided = await http('POST', `/v1/admin/claims/${s.claimId}/resolve`, session(s.admin), { decision: 'refund', amount: 1.25, note: 'TEXTO-SECRETO-DE-LA-DECISION aquí' });
  assert.equal(decided.status, 200, decided.text);

  // Sin cookie y sin cabecera: cualquiera lo lee.
  const pub = await http('GET', '/v1/arbitration/decisions');
  assert.equal(pub.status, 200);
  assert.deepEqual([pub.data.total, pub.data.page, pub.data.pageSize, pub.data.rulesVersion, pub.data.decisions.length], [1, 1, 20, RULES_VERSION, 1]);
  const d = pub.data.decisions[0];
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(
    [d.number, d.service, d.filed, d.decided, d.category, d.publisher, d.decision, d.claimed, d.refunded, d.asset, d.rules],
    [s.claimId, 'traductor', today, today, 'not_delivered', 'rejected', 'refund_partial', '3.0000000', '1.2500000', 'USDC', RULES_VERSION],
  );
  // La huella es la del texto que trae la propia fila.
  assert.equal(createHash('sha256').update(d.record, 'utf8').digest('hex'), d.recordHash);
  // En estas pruebas la transacción de la decisión está apagada: la fila lo dice.
  assert.deepEqual(d.decisionTx, { status: 'none' });
  assert.equal(d.escrow.status, 'pending');
  // 228 · nada de esto puede aparecer.
  for (const [what, value] of [
    ['el correo de quien reclama', 'comprador@ejemplo.com'],
    ['el correo del publicador', 'publicador@ejemplo.com'],
    ['el correo de quien decide', 'decide@ejemplo.com'],
    ['la wallet del publicador', 'GPUB'],
    ['el identificador de la llamada', s.callId],
    ['el texto del usuario', TEXT],
    ['un texto de otro reclamo', 'TEXTO-SECRETO-DEL-USUARIO'],
    ['el texto del publicador', 'TEXTO-SECRETO-DEL-PUBLICADOR'],
    ['la explicación de la decisión', 'TEXTO-SECRETO-DE-LA-DECISION'],
    ['lo que se envió al servicio', 'hola mundo'],
  ] as const) {
    assert.ok(!pub.text.includes(value), `en el registro no puede salir ${what}`);
  }
  for (const k of ['userId', 'userEmail', 'email', 'transactionId', 'reason', 'note', 'publisherNote', 'createdAt', 'resolvedAt']) {
    assert.ok(!pub.text.includes(`"${k}"`), `no puede salir el campo «${k}»`);
  }
  // 230 · días, sin hora.
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}/.test(pub.text), 'el registro público trae días, no horas');
  assert.ok(!/"\w*":\s*1[6-9]\d{8}\b/.test(pub.text), 'ninguna marca de tiempo en segundos');
  // Con sesión, con API key o sin nada, la respuesta es la misma: no hay una versión con más datos.
  assert.equal((await http('GET', '/v1/arbitration/decisions', session(s.admin))).text, pub.text);
  assert.equal((await http('GET', '/v1/arbitration/decisions', await apiKey(s.buyer))).text, pub.text);
  // Las reglas que usa una pantalla, también sin sesión.
  const rules = await http('GET', '/v1/arbitration/rules');
  assert.deepEqual(rules.data, {
    version: RULES_VERSION,
    categories: ['not_delivered', 'not_as_described', 'incomplete_or_damaged', 'instructs_assistant'],
    publisherResponseHours: 48,
    kibaDecisionHours: 72,
    textMin: 10,
    textMax: 2000,
  });
});

test('229, 232 y 233 · en el registro: los abiertos no están, lo decidido antes de este cambio lo dice, y va por páginas', async () => {
  const buyer = await account('comprador@ejemplo.com');
  const admin = await account('decide@ejemplo.com');
  // Uno abierto.
  const openCall = await paidCall(buyer, 'demo', 1);
  await file(session(buyer), openCall.transactionId);
  // Uno decidido como se decidía antes de este cambio.
  const oldCall = await paidCall(buyer, 'demo', 2);
  const old = await createClaim(buyer.id, oldCall.transactionId, TEXT);
  await resolveClaim(admin.id, old.id, { decision: 'reject', note: 'rechazado' });
  await db.prepare('UPDATE claims SET resolved_at = ? WHERE id = ?').run(nowS() - 90 * 86_400, old.id);
  // Y doce decididos con el arbitraje.
  for (let i = 0; i < 12; i++) {
    const call = await paidCall(buyer, 'demo', 1);
    const c = await file(session(buyer), call.transactionId);
    const r = await http('POST', `/v1/admin/claims/${c.data.id}/resolve`, session(admin), { decision: 'reject', note: WHY });
    assert.equal(r.status, 200, r.text);
  }
  const p1 = await http('GET', '/v1/arbitration/decisions?pageSize=5');
  assert.deepEqual([p1.data.total, p1.data.pageSize, p1.data.decisions.length], [13, 5, 5]);
  const p3 = await http('GET', '/v1/arbitration/decisions?pageSize=5&page=3');
  assert.equal(p3.data.decisions.length, 3);
  const last = p3.data.decisions[2];
  assert.deepEqual([last.number, last.record, last.recordHash, last.publisher, last.rules, last.decisionTx], [old.id, null, null, null, null, { status: 'none' }]);
  assert.deepEqual((await http('GET', '/v1/arbitration/decisions?page=9')).data.decisions, []);
  // Parámetros raros: los de siempre, sin error.
  for (const qs of ['?page=abc', '?page=-1', '?pageSize=0', '?pageSize=999999', '?page=1;DROP', '?page[]=2', '?pageSize=1e9']) {
    const r = await http('GET', `/v1/arbitration/decisions${qs}`);
    assert.equal(r.status, 200, qs);
    assert.ok(r.data.decisions.length >= 1 && r.data.decisions.length <= 50, qs);
    assert.ok(Number.isInteger(r.data.page) && r.data.page >= 1, `${qs}: página ${r.data.page}`);
    assert.ok(Number.isInteger(r.data.pageSize) && r.data.pageSize >= 1 && r.data.pageSize <= 50, `${qs}: ${r.data.pageSize} por página`);
  }
  // El tope: nadie se lleva más de 50 filas por petición.
  assert.equal((await http('GET', '/v1/arbitration/decisions?pageSize=999999')).data.pageSize, 50);
  assert.equal((await http('GET', '/v1/arbitration/decisions?pageSize=51')).data.pageSize, 50);
  assert.equal((await http('GET', '/v1/arbitration/decisions?pageSize=50')).data.pageSize, 50);
  const numbers = [...p1.data.decisions, ...(await http('GET', '/v1/arbitration/decisions?pageSize=5&page=2')).data.decisions, ...p3.data.decisions].map((d: any) => d.number);
  assert.equal(new Set(numbers).size, 13, 'entre las páginas no falta ni se repite ninguna');
});

test('236 · con la retención apagada: las rutas responden, y reclamar lo que no está retenido es un 422 que lo dice', async () => {
  const s = await scene();
  process.env.RETENTION = '0';
  try {
    const r = await file(session(s.buyer), s.transactionId);
    assert.deepEqual([r.status, r.data.code], [422, 'nothing_held'], r.text);
    assert.equal(await claimCount(), 0);
    const info = await http('POST', '/v1/claims/info', session(s.buyer), { transactionIds: [s.transactionId] });
    assert.deepEqual([info.status, info.data[s.transactionId].claimable], [200, false]);
    assert.equal((await http('GET', '/v1/claims', session(s.buyer))).status, 200);
    assert.equal((await http('GET', '/v1/publisher/claims', session(s.publisher))).status, 200);
    assert.equal((await http('GET', '/v1/admin/claims', session(s.admin))).status, 200);
    assert.equal((await http('GET', '/v1/arbitration/decisions')).data.total, 0);
  } finally {
    delete process.env.RETENTION;
  }
});

test('238 · un panel anterior a este cambio: la lista de reclamos conserva todos los campos que ya leía', async () => {
  const s = await filed();
  const mine = await http('GET', '/v1/claims', session(s.buyer));
  for (const k of ['id', 'transactionId', 'service', 'amountBaseUnits', 'reason', 'status', 'refundedBaseUnits', 'note', 'createdAt', 'resolvedAt']) {
    assert.ok(k in mine.data[0], `falta «${k}» en la lista de la cuenta`);
  }
  const queue = await http('GET', '/v1/admin/claims', session(s.admin));
  for (const k of ['id', 'transactionId', 'service', 'amountBaseUnits', 'reason', 'status', 'refundedBaseUnits', 'note', 'createdAt', 'resolvedAt', 'userEmail']) {
    assert.ok(k in queue.data[0], `falta «${k}» en la cola`);
  }
  // Y el estado sigue siendo uno de los tres de siempre.
  assert.ok(['open', 'rejected', 'refunded'].includes(mine.data[0].status), `estado desconocido: ${mine.data[0].status}`);
});

// ─── Lo que salió de las revisiones independientes ──────────────────────────

test('290 · reclamo sobre un servicio propio: va directo a Kiba y su publicador no puede responderlo desde el panel', async () => {
  const publisher = await account('publicador-y-comprador@ejemplo.com');
  await publish(publisher, 'traductor');
  const own = await paidCall(publisher, 'traductor', 2);
  const before = await creditsOf(publisher);
  const r = await file(session(publisher), own.transactionId);
  assert.deepEqual([r.status, r.data.publisherDueAt, typeof r.data.kibaDueAt], [200, null, 'number'], r.text);
  const inbox = await http('GET', '/v1/publisher/claims', session(publisher));
  assert.deepEqual([inbox.data[0].id, inbox.data[0].canRespond], [r.data.id, false]);
  for (const body of [{ response: 'accept' }, { response: 'reject', note: PUB_SAYS }, { response: 'partial', amount: 1, note: PUB_SAYS }]) {
    const a = await http('POST', `/v1/publisher/claims/${r.data.id}/respond`, session(publisher), body);
    assert.deepEqual([a.status, a.data.code], [409, 'self_claim'], JSON.stringify(body));
  }
  assert.deepEqual([(await claimRow(r.data.id)).status, await creditsOf(publisher)], ['open', before]);
});

test('291 · con 20 reclamos abiertos, el siguiente es un 409 que lo dice', async () => {
  const s = await scene();
  assert.equal((await file(session(s.buyer), s.transactionId)).status, 200);
  for (let i = 1; i < 20; i++) {
    const call = await paidCall(s.buyer, 'traductor', 1);
    assert.equal((await file(session(s.buyer), call.transactionId)).status, 200);
  }
  const extra = await paidCall(s.buyer, 'traductor', 1);
  const r = await file(session(s.buyer), extra.transactionId);
  assert.deepEqual([r.status, r.data.code], [409, 'too_many_open'], r.text);
  assert.match(r.data.error, /20 reclamos abiertos/);
  assert.equal(await claimCount(), 20);
});

test('296 · un monto o un porcentaje escritos de forma rara son un 400, no una devolución', async () => {
  const s = await filed();
  await publisherDeadlinePassed(s.claimId);
  const who = session(s.admin);
  const url = `/v1/admin/claims/${s.claimId}/resolve`;
  const before = await creditsOf(s.buyer);
  // Como número, más de siete decimales no se redondea: se rechaza, por poco que se pase.
  const tooFine = [0.12345678, 1.5e-7, 0.50000000001, 2.99999999999, 1.00000001, 0.1 + 0.2];
  for (const amount of ['0x10', '1e2', '', '   ', '1,5', '-1', '1.12345678', true, -1, ...tooFine]) {
    const r = await http('POST', url, who, { decision: 'refund', amount, note: WHY });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_amount'], JSON.stringify(amount));
  }
  // Lo mismo cuando es el publicador quien propone una parte.
  const call = await paidCall(s.buyer, 'traductor', 3);
  const second = await file(session(s.buyer), call.transactionId);
  assert.equal(second.status, 200, second.text);
  const respond = `/v1/publisher/claims/${second.data.id}/respond`;
  for (const amount of [...tooFine, '1.12345678']) {
    const r = await http('POST', respond, session(s.publisher), { response: 'partial', amount, note: PUB_SAYS });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_amount'], JSON.stringify(amount));
  }
  assert.equal((await claimRow(Number(second.data.id))).publisher_response, null, 'y el publicador no quedó respondiendo nada');
  // Un número con siete decimales o menos sí es un monto, y entra exacto.
  const part = await http('POST', respond, session(s.publisher), { response: 'partial', amount: 1.2345678, note: PUB_SAYS });
  assert.equal(part.status, 200, part.text);
  assert.equal(Number((await claimRow(Number(second.data.id))).publisher_amount), 12_345_678);
  for (const percent of ['0x32', '1e2', '', '50%', 0]) {
    const r = await http('POST', url, who, { decision: 'refund', percent, note: WHY });
    assert.deepEqual([r.status, r.data.code], [400, 'invalid_percent'], JSON.stringify(percent));
  }
  assert.deepEqual([(await claimRow(s.claimId)).status, await creditsOf(s.buyer)], ['open', before]);
  const ok = await http('POST', url, who, { decision: 'refund', amount: '1.5', note: WHY });
  assert.deepEqual([ok.status, ok.data.refundedBaseUnits], [200, USDC(1.5)]);
});
