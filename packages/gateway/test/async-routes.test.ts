// La red de seguridad de las rutas (src/async-routes.ts), con peticiones reales.
//
// Escenarios, todos sacados de cómo se usa el gateway:
//   1. Una ruta asíncrona falla después de un `await`: la petición recibe un 500 y el servidor
//      sigue atendiendo.
//   2. La base rechaza un texto que no admite (lo escribe quien llama, como el nombre de una API
//      key): 400, y el servidor sigue.
//   3. La base rechaza un identificador con otra forma (letras donde va un número): 400.
//   4. Lo mismo, de verdad contra Postgres: crear una API key con un nombre que la base no admite
//      responde 400. Registrar un asistente con ese nombre ya no llega a fallar: el registro lo
//      limpia antes de guardarlo (oauth.ts), y se comprueba que queda guardado limpio.
//   5. Un manejador que no es asíncrono lanza: 500.
//   6. Falla el paso previo de una ruta (el que comprueba quién llama): 500 y el manejador de la
//      ruta no corre.
//   7. Varios manejadores pasados en una lista: también quedan cubiertos.
//   8. La ruta ya respondió y después falla: quien llama recibe su respuesta y el servidor sigue.
//   9. El manejador le pasa la petición al siguiente y después falla: la petición sigue su camino
//      una sola vez.
//  10. El cuerpo llega mal formado: conserva su 400.
//  11. El cuerpo es demasiado grande: conserva su 413.
//  12. La respuesta de error no cuenta qué falló por dentro.
//  13. Leer un ajuste con `app.get('nombre')` sigue funcionando.
//  14. Un router montado con `app.use` sigue funcionando.
//  15. Las rutas que no fallan responden igual que antes.
//  16. Control: sin la red, el mismo fallo termina el proceso; con la red, no.
//  17. El gateway la instala antes de su primera ruta y monta el manejador final después de la última.
import './_setup-env';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import path from 'node:path';
import express from 'express';
import { guardAsyncRoutes, routeErrors } from '../src/async-routes';
import { db, initDb, pool } from '../src/db';
import { createApiKey } from '../src/api-keys';
import { registerOAuthClient } from '../src/oauth';

const tick = () => new Promise((r) => setTimeout(r, 5));
/** Un fallo con la forma de los que devuelve Postgres. */
const pgError = (code: string, text: string) => Object.assign(new Error(text), { code, severity: 'ERROR', routine: 'x' });

let server: Server;
let base: string;
let userId: number;
const ran: string[] = [];

before(async () => {
  await initDb();
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, 'x', 0, ?) RETURNING id`)
    .run(`rutas-${Date.now()}@kiba.test`, Math.floor(Date.now() / 1000));
  userId = Number(r.lastInsertRowid);

  const app = express();
  guardAsyncRoutes(app);
  app.set('etag', false);
  app.use(express.json({ limit: '2kb' }));

  app.get('/bien', async (_req, res) => {
    await tick();
    res.json({ ok: true });
  });
  app.get('/falla', async () => {
    await tick();
    throw new Error('detalle interno que no debe salir: tabla users, columna password_hash');
  });
  app.get('/texto', async () => {
    await tick();
    throw pgError('22021', 'invalid byte sequence for encoding "UTF8": 0x00');
  });
  app.get('/numero', async () => {
    await tick();
    throw pgError('22P02', 'invalid input syntax for type bigint: "abc"');
  });
  app.get('/unico', async () => {
    await tick();
    throw pgError('23505', 'duplicate key value violates unique constraint');
  });
  app.post('/asistentes', async (req, res) => {
    const c = await registerOAuthClient({ client_name: req.body?.client_name, redirect_uris: ['http://localhost:9/cb'] });
    res.status(201).json({ client_id: c.client_id });
  });
  app.post('/claves', async (req, res) => {
    res.json(await createApiKey(userId, String(req.body?.name ?? '')));
  });
  app.get('/sincrono', () => {
    throw new Error('lanza sin await');
  });
  const quien = async () => {
    await tick();
    throw new Error('no se pudo comprobar quién llama');
  };
  app.get('/previo', quien, async (_req, res) => {
    ran.push('previo');
    res.json({ ok: true });
  });
  app.get('/lista', [quien], async (_req, res) => {
    ran.push('lista');
    res.json({ ok: true });
  });
  app.get('/ya-respondio', async (_req, res) => {
    res.json({ ok: true });
    await tick();
    throw new Error('falla después de responder');
  });
  app.get(
    '/cede',
    async (_req, _res, next) => {
      next();
      await tick();
      throw new Error('falla después de ceder');
    },
    async (_req, res) => {
      ran.push('cede');
      await tick();
      await tick();
      res.json({ ok: true });
    },
  );
  app.post('/eco', async (req, res) => {
    res.json({ got: req.body });
  });
  const router = express.Router();
  router.get('/dentro', (_req, res) => res.json({ ok: 'router' }));
  app.use('/montado', router);
  app.get('/ajuste', (_req, res) => res.json({ etag: app.get('etag') }));
  app.use(routeErrors);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(userId);
  await db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  await pool.end();
});

const get = (p: string) => fetch(base + p);
const post = (p: string, body: string, type = 'application/json') =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': type }, body });
const alive = async () => assert.equal((await get('/bien')).status, 200, 'el servidor sigue atendiendo');

test('una ruta asíncrona que falla responde 500 y el servidor sigue atendiendo', async () => {
  const r = await get('/falla');
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: 'internal error' });
  await alive();
});

test('la respuesta de error no cuenta qué falló por dentro', async () => {
  for (const p of ['/falla', '/texto', '/numero', '/unico', '/sincrono']) {
    const text = await (await get(p)).text();
    assert.doesNotMatch(text, /password_hash|users|bigint|UTF8|constraint|lanza|at .*\.ts/i, `${p} deja ver un detalle interno: ${text}`);
  }
});

test('un texto que la base no admite es culpa de la petición: 400', async () => {
  const r = await get('/texto');
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: 'invalid request' });
  await alive();
});

test('un identificador con otra forma también: 400', async () => {
  assert.equal((await get('/numero')).status, 400);
  await alive();
});

test('un fallo de la base que no es de forma (una fila repetida) es un 500', async () => {
  assert.equal((await get('/unico')).status, 500);
  await alive();
});

test('de verdad contra Postgres: un asistente cuyo nombre trae un carácter que la base no admite se registra con el nombre limpio', async () => {
  // El registro limpia el nombre antes de guardarlo, así que la base ya no lo rechaza.
  const r = await post('/asistentes', JSON.stringify({ client_name: 'Claude\u0000Desktop' }));
  assert.equal(r.status, 201);
  const { client_id } = (await r.json()) as { client_id: string };
  const saved = (await db.prepare('SELECT client_name FROM oauth_clients WHERE client_id = ?').get(client_id)) as { client_name: string };
  assert.equal(saved.client_name, 'Claude Desktop', 'el nombre quedó guardado sin el carácter que la base no admite');
  // Y el mismo registro, con un nombre normal, sigue funcionando.
  const ok = await post('/asistentes', JSON.stringify({ client_name: 'Claude Desktop' }));
  assert.equal(ok.status, 201);
  await alive();
});

test('de verdad contra Postgres: crear una API key con un nombre que la base no admite responde 400', async () => {
  const r = await post('/claves', JSON.stringify({ name: 'script\u0000de precios' }));
  assert.equal(r.status, 400);
  const n = (await db.prepare('SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id = ?').get(userId)) as { n: number };
  assert.equal(n.n, 0, 'no se creó ninguna clave');
  const ok = await post('/claves', JSON.stringify({ name: 'script de precios' }));
  assert.equal(ok.status, 200);
  await alive();
});

test('un manejador que no es asíncrono y lanza: 500', async () => {
  assert.equal((await get('/sincrono')).status, 500);
  await alive();
});

test('si falla el paso previo de una ruta, responde 500 y el manejador de la ruta no corre', async () => {
  assert.equal((await get('/previo')).status, 500);
  assert.equal(ran.includes('previo'), false);
  await alive();
});

test('los manejadores pasados en una lista también quedan cubiertos', async () => {
  assert.equal((await get('/lista')).status, 500);
  assert.equal(ran.includes('lista'), false);
  await alive();
});

test('la ruta ya respondió y después falla: quien llama recibe su respuesta y el servidor sigue', async () => {
  const r = await get('/ya-respondio');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  await tick();
  await tick();
  await alive();
});

test('el manejador cede la petición y después falla: la petición sigue su camino una sola vez', async () => {
  const r = await get('/cede');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(ran.filter((x) => x === 'cede').length, 1);
  await alive();
});

test('un cuerpo mal formado conserva su 400', async () => {
  const r = await post('/eco', '{"a": ');
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: 'invalid request' });
  await alive();
});

test('un cuerpo demasiado grande conserva su 413', async () => {
  const r = await post('/eco', JSON.stringify({ a: 'x'.repeat(5000) }));
  assert.equal(r.status, 413);
  await alive();
});

test('las rutas que no fallan, los ajustes y un router montado siguen igual', async () => {
  assert.deepEqual(await (await get('/bien')).json(), { ok: true });
  assert.deepEqual(await (await post('/eco', JSON.stringify({ a: 1 }))).json(), { got: { a: 1 } });
  assert.deepEqual(await (await get('/ajuste')).json(), { etag: false });
  assert.deepEqual(await (await get('/montado/dentro')).json(), { ok: 'router' });
  assert.equal((await get('/no-existe')).status, 404);
});

/** Un servidor mínimo en otro proceso (test/_async-routes-alone.ts), con la red o sin ella. */
function runAlone(mode: 'con' | 'sin'): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join('test', '_async-routes-alone.ts'), mode], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test('control: sin la red, ese mismo fallo termina el proceso; con la red, responde y sigue', () => {
  const without = runAlone('sin');
  assert.match(without.out, /ESCUCHANDO/, `el servidor de control no arrancó:\n${without.out}`);
  assert.match(without.out, /FALLO-DE-LA-RUTA/, `el proceso tenía que terminar por el fallo de la ruta:\n${without.out}`);
  assert.notEqual(without.code, 0, `sin la red el proceso tenía que terminar mal:\n${without.out}`);
  assert.doesNotMatch(without.out, /RESULTADO/, 'sin la red no llegó a atender la segunda petición');

  const withIt = runAlone('con');
  assert.equal(withIt.code, 0, withIt.out);
  assert.match(withIt.out, /RESULTADO 500 200/);
});

test('el gateway instala la red antes de su primera ruta y monta el manejador final después de la última', () => {
  const src = readFileSync(path.resolve(__dirname, '../src/index.ts'), 'utf8');
  const created = src.indexOf('const app = express();');
  const guarded = src.indexOf('guardAsyncRoutes(app);');
  assert.ok(created >= 0 && guarded > created, 'falta guardAsyncRoutes(app) después de crear la aplicación');
  const between = src.slice(created, guarded);
  assert.doesNotMatch(between, /\bapp\.(use|get|post|put|patch|delete|all)\(/, 'hay una ruta registrada antes de instalar la red');

  const final = src.lastIndexOf('app.use(routeErrors);');
  assert.ok(final > guarded, 'falta app.use(routeErrors)');
  const rest = src.slice(final + 'app.use(routeErrors);'.length);
  assert.doesNotMatch(rest, /\bapp\.(use|get|post|put|patch|delete|all)\(/, 'hay una ruta registrada después del manejador final');
  assert.doesNotMatch(rest, /\bmount[A-Z]\w*Routes\(app\)/, 'hay rutas montadas después del manejador final');
  assert.match(rest, /app\.listen\(/, 'el manejador final tiene que montarse antes de escuchar');
});
