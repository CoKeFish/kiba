// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { AgentProvider } from 'kiba-sdk';
import { db, initDb, pool } from '../src/db';
import { validateRegisterInput } from '../src/agents';
import { platformPublicKey } from '../src/wallets';
import {
  DECOY_SERVICE,
  checklists,
  listingStates,
  probeAndStore,
  probeMode,
  probeService,
  retryDelay,
  runProbeJob,
  setProbeNet,
  type ProbeNet,
  type ProbeTarget,
} from '../src/listing';

/**
 * Escenarios de la prueba de entrada al catálogo y del badge del publicador (DR-17, DR-18).
 *
 * La prueba, contra servicios de verdad (la librería de Kiba escuchando en esta máquina):
 *   - bien configurado; sin la clave de Kiba; con la clave de otro; apagado; lento;
 *   - su ficha dice otro nombre u otra wallet (la dirección es de otro servicio);
 *   - la prueba nunca ejecuta el servicio y nunca firma con el nombre real.
 * La prueba, contra servidores que no son la librería de Kiba:
 *   - redirige a otro lado; responde HTML; responde algo enorme; acepta cualquier llamada;
 *     responde 500 o 404; inventa un rechazo; la dirección no es http.
 * El estado guardado:
 *   - sin probar no aparece; el que pasa aparece y no se vuelve a probar;
 *   - el que falla se reintenta a los 10 minutos (la primera hora) y después cada 6 horas;
 *   - lo arreglan y entra; cambia de dirección o de dueño y se prueba de nuevo;
 *   - modos `observe` y `off`; tope por pasada; dos pasadas a la vez; «probar ahora».
 * El badge «Publicador verificado»:
 *   - todo cumplido; falta cada requisito por separado; servicio sin cuenta; identidad vieja;
 *     la prueba pasó con otra dirección.
 */

const now = () => Math.floor(Date.now() / 1000);
const wallet = () => Keypair.random().publicKey();

const servers: http.Server[] = [];
async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function closeAll() {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
}

/** Un servicio de verdad: la librería de Kiba (AgentProvider) escuchando en esta máquina. */
async function realService(service: string, o: { platformKey?: string | null; owner?: Keypair } = {}) {
  const owner = o.owner ?? Keypair.random();
  let ran = 0;
  const provider = new AgentProvider({
    service,
    pricePerCall: 0.01,
    description: 'servicio de prueba',
    secret: owner.secret(),
    ...(o.platformKey === null ? {} : { platform: { publicKey: o.platformKey ?? platformPublicKey() } }),
  });
  provider.serve(async () => {
    ran++;
    return { ok: true };
  });
  const endpoint = await listen(http.createServer(provider.app));
  const target: ProbeTarget = { service, endpoint, owner: owner.publicKey() };
  return { target, ran: () => ran };
}

/** Un servidor cualquiera, que responde lo que diga `handler`. */
async function fakeServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  return listen(http.createServer(handler));
}
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** Visitas simuladas, para los escenarios de estado: cada servicio pasa o falla según `ok`. */
class FakeNet implements ProbeNet {
  ok = new Map<string, boolean>();
  visits: string[] = [];
  posts: Array<{ url: string; headers: Record<string, string> }> = [];
  delayMs = 0;
  constructor(private targets: ProbeTarget[]) {}
  private of(url: string) {
    return this.targets.find((t) => url.startsWith(t.endpoint + '/'))!;
  }
  async get(url: string) {
    this.visits.push(url);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const t = this.of(url);
    if (!this.ok.get(t.service)) throw new Error('connect ECONNREFUSED');
    return { status: 200, body: { service: t.service, ownerWallet: t.owner, platformAuth: true } };
  }
  async post(url: string, _body: unknown, headers: Record<string, string>) {
    this.posts.push({ url, headers });
    return { status: 401, body: { error: 'platform-auth verification failed', reason: 'wrong-service' } };
  }
}

async function user(email: string, o: { wallet?: string | null; level?: string } = {}): Promise<number> {
  const r = await db
    .prepare(
      `INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind, publisher_trust)
       VALUES (?, 'x', 0, ?, ?, ?, ?) RETURNING id`,
    )
    .run(email, now(), o.wallet ?? null, o.wallet ? 'external' : null, o.level ?? 'new');
  return Number(r.lastInsertRowid);
}
let seq = 1;
async function identity(service: string, owner: string, o: { status?: string; superseded?: boolean } = {}) {
  const agentId = 100 + seq++;
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at, superseded_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)`)
    .run(service, owner, `${agentId}`.padStart(16, 'a'), agentId, o.status ?? 'linked', now(), o.superseded ? now() : null);
}
const publishedBy = (service: string, userId: number) => db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run(service, userId, now());
const row = (service: string) =>
  db.prepare('SELECT * FROM service_probes WHERE service = ?').get(service) as Promise<
    { status: string; reason: string | null; attempts: number; checked_at: string; next_at: string | null; passed_at: string | null; endpoint: string } | undefined
  >;

before(async () => {
  await initDb();
});
after(async () => {
  setProbeNet(null);
  await closeAll();
  await pool.end();
});
beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  setProbeNet(null);
  delete process.env.KIBA_ENTRY_PROBE;
  delete process.env.KIBA_ENTRY_PROBE_MAX_PER_RUN;
  delete process.env.KIBA_ENTRY_PROBE_TIMEOUT_MS;
  seq = 1;
  await closeAll();
});

// ─── La prueba contra servicios de verdad ───────────────────────────────────

test('un servicio bien configurado pasa, y la prueba no lo ejecuta', async () => {
  const s = await realService('traductor');
  assert.deepEqual(await probeService(s.target), { ok: true });
  assert.equal(s.ran(), 0, 'la prueba no debe ejecutar el servicio');
});

test('pasa igual las veces que se repita (la llamada señuelo no se gasta)', async () => {
  const s = await realService('traductor');
  for (let i = 0; i < 3; i++) assert.equal((await probeService(s.target)).ok, true);
  assert.equal(s.ran(), 0);
});

test('un servicio sin la clave de Kiba no pasa: no_platform_key', async () => {
  const s = await realService('sin-clave', { platformKey: null });
  const r = await probeService(s.target);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_platform_key');
  assert.equal(s.ran(), 0);
});

test('un servicio con la clave de otro no pasa: wrong_platform_key', async () => {
  const s = await realService('clave-ajena', { platformKey: wallet() });
  const r = await probeService(s.target);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'wrong_platform_key');
  assert.equal(s.ran(), 0);
});

test('un servicio apagado no pasa: unreachable', async () => {
  const s = await realService('apagado');
  await closeAll();
  const r = await probeService(s.target);
  assert.equal(r.reason, 'unreachable');
});

test('un servicio que no responde a tiempo no pasa: unreachable', async () => {
  process.env.KIBA_ENTRY_PROBE_TIMEOUT_MS = '200';
  const endpoint = await fakeServer(() => {
    /* nunca responde */
  });
  const t0 = Date.now();
  const r = await probeService({ service: 'lento', endpoint, owner: wallet() });
  assert.equal(r.reason, 'unreachable');
  assert.ok(Date.now() - t0 < 3000, 'la prueba no se queda esperando');
});

test('la dirección es de otro servicio (otro nombre): manifest_mismatch', async () => {
  const s = await realService('el-verdadero');
  const r = await probeService({ ...s.target, service: 'el-que-copia' });
  assert.equal(r.reason, 'manifest_mismatch');
});

test('la dirección es de otra wallet (otro dueño): manifest_mismatch', async () => {
  const s = await realService('traductor');
  const r = await probeService({ ...s.target, owner: wallet() });
  assert.equal(r.reason, 'manifest_mismatch');
  assert.equal(s.ran(), 0);
});

test('la llamada de la prueba va firmada para el señuelo, nunca para el servicio real', async () => {
  const t: ProbeTarget = { service: 'traductor', endpoint: 'http://servicio.test', owner: wallet() };
  const net = new FakeNet([t]);
  net.ok.set('traductor', true);
  setProbeNet(net);
  assert.equal((await probeService(t)).ok, true);
  assert.deepEqual(net.visits, ['http://servicio.test/manifest']);
  assert.equal(net.posts.length, 1);
  assert.equal(net.posts[0].url, 'http://servicio.test/service');
  const cert = JSON.parse(Buffer.from(net.posts[0].headers['X-Platform-Cert'], 'base64').toString('utf8'));
  assert.equal(cert.service, DECOY_SERVICE);
  assert.equal(cert.iss, platformPublicKey());
});

test('nadie puede registrar un servicio con el nombre del señuelo', () => {
  const err = validateRegisterInput({ service: DECOY_SERVICE, pricePerCallLamports: 1000, endpoint: 'https://x.test', description: 'x' } as never);
  assert.match(String(err), /service must be lowercase/);
});

test('la prueba visita la misma dirección que una llamada real, con su ruta', async () => {
  const t: ProbeTarget = { service: 'con-ruta', endpoint: 'https://api.ejemplo.test/v2/traductor', owner: wallet() };
  const net = new FakeNet([t]);
  net.ok.set('con-ruta', true);
  setProbeNet(net);
  await probeService(t);
  assert.deepEqual(net.visits, ['https://api.ejemplo.test/v2/traductor/manifest']);
  assert.equal(net.posts[0].url, 'https://api.ejemplo.test/v2/traductor/service');
});

// ─── La prueba contra servidores que no son la librería de Kiba ─────────────

test('una dirección que no es http no se visita: unreachable', async () => {
  const net = new FakeNet([]);
  setProbeNet(net);
  for (const endpoint of ['', 'ftp://servicio.test', 'javascript:alert(1)', 'servicio.test', 'file:///etc/passwd', 'http://con espacio.test']) {
    const r = await probeService({ service: 'raro', endpoint, owner: wallet() });
    assert.equal(r.reason, 'unreachable', endpoint);
  }
  assert.equal(net.visits.length, 0);
});

test('una dirección que redirige a otro lado no se sigue: unreachable', async () => {
  let hits = 0;
  const other = await fakeServer((_req, res) => {
    hits++;
    json(res, 200, { service: 'redirige', ownerWallet: 'G', platformAuth: true });
  });
  const endpoint = await fakeServer((_req, res) => {
    res.writeHead(302, { Location: `${other}/manifest` });
    res.end();
  });
  const r = await probeService({ service: 'redirige', endpoint, owner: 'G' });
  assert.equal(r.reason, 'unreachable');
  assert.equal(hits, 0, 'no debe seguir la redirección');
});

test('una página web cualquiera (HTML) no es un servicio: unreachable', async () => {
  const endpoint = await fakeServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Hola</body></html>');
  });
  assert.equal((await probeService({ service: 'web', endpoint, owner: wallet() })).reason, 'unreachable');
});

test('una respuesta enorme se corta: unreachable', async () => {
  const endpoint = await fakeServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ service: 'gordo', relleno: 'x'.repeat(300_000) }));
  });
  assert.equal((await probeService({ service: 'gordo', endpoint, owner: wallet() })).reason, 'unreachable');
});

/** Un servidor con la ficha correcta y `/service` a gusto del escenario. */
async function withManifest(service: string, owner: string, onService: (res: http.ServerResponse) => void, manifest: Record<string, unknown> = {}) {
  let calls = 0;
  const endpoint = await fakeServer((req, res) => {
    if (req.url === '/manifest') return json(res, 200, { service, ownerWallet: owner, ...manifest });
    calls++;
    req.resume();
    req.on('end', () => onService(res));
  });
  return { target: { service, endpoint, owner }, calls: () => calls };
}

test('un servidor que acepta cualquier llamada sin revisar la firma no pasa: unexpected', async () => {
  const s = await withManifest('confiado', wallet(), (res) => json(res, 200, { result: 'hecho' }));
  assert.equal((await probeService(s.target)).reason, 'unexpected');
});

test('un servidor que pide pago en vez de aceptar la firma de Kiba no pasa: unexpected', async () => {
  const s = await withManifest('solo-x402', wallet(), (res) => json(res, 402, { error: 'payment required' }));
  assert.equal((await probeService(s.target)).reason, 'unexpected');
});

test('un servidor que se cae al recibir la llamada no pasa: unreachable', async () => {
  for (const status of [500, 502, 503, 404]) {
    const s = await withManifest('caido', wallet(), (res) => json(res, status, { error: 'boom' }));
    assert.equal((await probeService(s.target)).reason, 'unreachable', String(status));
  }
});

test('un rechazo con otro motivo no cuenta como pasar: unexpected', async () => {
  for (const body of [{ error: 'x', reason: 'expired' }, { error: 'unauthorized' }, { reason: 'wrong-service-ish' }, 'wrong-service', null]) {
    const s = await withManifest('raro', wallet(), (res) => json(res, 401, body));
    assert.equal((await probeService(s.target)).reason, 'unexpected', JSON.stringify(body));
  }
});

test('responder «wrong-service» con otro código que no sea 401 no cuenta', async () => {
  const s = await withManifest('casi', wallet(), (res) => json(res, 200, { reason: 'wrong-service' }));
  assert.equal((await probeService(s.target)).reason, 'unexpected');
});

test('si la ficha dice que no acepta la firma de Kiba, no hace falta llamarlo: no_platform_key', async () => {
  const s = await withManifest('honesto', wallet(), (res) => json(res, 200, {}), { platformAuth: false });
  assert.equal((await probeService(s.target)).reason, 'no_platform_key');
  assert.equal(s.calls(), 0);
});

test('una ficha sin el campo platformAuth (librería vieja) se decide con la llamada', async () => {
  const s = await withManifest('viejo', wallet(), (res) => json(res, 401, { error: 'platform-auth verification failed', reason: 'wrong-service' }));
  assert.deepEqual(await probeService(s.target), { ok: true });
  assert.equal(s.calls(), 1);
});

test('la prueba nunca lanza, pase lo que pase en la red', async () => {
  setProbeNet({
    get: async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    },
    post: async () => {
      throw new Error('no debería llegar');
    },
  });
  assert.equal((await probeService({ service: 'x', endpoint: 'https://no-existe.test', owner: wallet() })).reason, 'unreachable');
  setProbeNet({
    get: async () => ({ status: 200, body: { service: 'x', ownerWallet: 'G' } }),
    post: async () => {
      throw new Error('socket hang up');
    },
  });
  assert.equal((await probeService({ service: 'x', endpoint: 'https://x.test', owner: 'G' })).reason, 'unreachable');
});

// ─── El estado guardado y los reintentos ────────────────────────────────────

const T = (service: string, n = 1): ProbeTarget => ({ service, endpoint: `http://${service}.test/v${n}`, owner: `OWNER-${service}` });

test('un servicio sin probar no aparece; cuando pasa, aparece', async () => {
  const a = T('nuevo');
  const net = new FakeNet([a]);
  net.ok.set('nuevo', true);
  setProbeNet(net);
  assert.deepEqual((await listingStates([a])).get('nuevo'), { listed: false, probe: 'pending' });
  assert.deepEqual(await runProbeJob([a]), { probed: 1, passed: 1, failed: 0 });
  const s = (await listingStates([a])).get('nuevo')!;
  assert.equal(s.listed, true);
  assert.equal(s.probe, 'passed');
  assert.equal(s.reason, undefined);
});

test('el que ya pasó no se vuelve a probar', async () => {
  const a = T('estable');
  const net = new FakeNet([a]);
  net.ok.set('estable', true);
  setProbeNet(net);
  await runProbeJob([a]);
  const visits = net.visits.length;
  net.ok.set('estable', false); // se cae después: eso ya lo juzga su reputación
  for (let i = 0; i < 3; i++) assert.deepEqual(await runProbeJob([a]), { probed: 0, passed: 0, failed: 0 });
  assert.equal(net.visits.length, visits);
  assert.equal((await listingStates([a])).get('estable')!.listed, true);
});

test('el que falla no aparece, se le dice el motivo y cuándo se reintenta', async () => {
  const a = T('roto');
  const net = new FakeNet([a]);
  setProbeNet(net);
  const t0 = now();
  assert.deepEqual(await runProbeJob([a]), { probed: 1, passed: 0, failed: 1 });
  const s = (await listingStates([a])).get('roto')!;
  assert.equal(s.listed, false);
  assert.equal(s.probe, 'failed');
  assert.equal(s.reason, 'unreachable');
  assert.ok(s.nextAt! >= t0 + 600 && s.nextAt! <= now() + 600);
  // Antes de que toque, no se reintenta.
  assert.deepEqual(await runProbeJob([a]), { probed: 0, passed: 0, failed: 0 });
});

test('reintentos: cada 10 minutos la primera hora y después cada 6 horas', async () => {
  assert.deepEqual([1, 2, 6, 7, 8, 100].map(retryDelay), [600, 600, 600, 21600, 21600, 21600]);
  const a = T('terco');
  setProbeNet(new FakeNet([a]));
  const waits: number[] = [];
  for (let i = 1; i <= 8; i++) {
    await db.prepare('UPDATE service_probes SET next_at = 0 WHERE service = ?').run('terco');
    assert.equal((await runProbeJob([a])).failed, 1, `intento ${i}`);
    const r = (await row('terco'))!;
    assert.equal(Number(r.attempts), i);
    waits.push(Number(r.next_at) - Number(r.checked_at));
  }
  assert.deepEqual(waits, [600, 600, 600, 600, 600, 600, 21600, 21600]);
});

test('lo arreglan y en el reintento entra al catálogo', async () => {
  const a = T('arreglado');
  const net = new FakeNet([a]);
  setProbeNet(net);
  await runProbeJob([a]);
  assert.equal((await listingStates([a])).get('arreglado')!.listed, false);
  net.ok.set('arreglado', true);
  await db.prepare('UPDATE service_probes SET next_at = ? WHERE service = ?').run(now() - 1, 'arreglado');
  assert.deepEqual(await runProbeJob([a]), { probed: 1, passed: 1, failed: 0 });
  const s = (await listingStates([a])).get('arreglado')!;
  assert.equal(s.listed, true);
  assert.equal(s.reason, undefined);
  assert.equal(s.nextAt, undefined);
  const r = (await row('arreglado'))!;
  assert.equal(r.reason, null);
  assert.ok(r.passed_at);
});

test('«probar ahora» no espera al reintento', async () => {
  const a = T('apurado');
  const net = new FakeNet([a]);
  setProbeNet(net);
  await runProbeJob([a]);
  net.ok.set('apurado', true);
  assert.equal((await probeAndStore(a)).ok, true);
  assert.equal((await listingStates([a])).get('apurado')!.listed, true);
});

test('si cambia de dirección sale del catálogo hasta pasar la prueba con la nueva', async () => {
  const v1 = T('mudado', 1);
  const v2 = T('mudado', 2);
  const net = new FakeNet([v1, v2]);
  net.ok.set('mudado', true);
  setProbeNet(net);
  await runProbeJob([v1]);
  assert.equal((await listingStates([v1])).get('mudado')!.listed, true);
  // El registro ahora dice otra dirección.
  assert.deepEqual((await listingStates([v2])).get('mudado'), { listed: false, probe: 'pending' });
  assert.deepEqual(await runProbeJob([v2]), { probed: 1, passed: 1, failed: 0 });
  assert.equal((await listingStates([v2])).get('mudado')!.listed, true);
  assert.equal((await row('mudado'))!.endpoint, v2.endpoint);
  // Y la dirección vieja ya no vale.
  assert.equal((await listingStates([v1])).get('mudado')!.listed, false);
});

test('si cambia de dueño se prueba de nuevo, y los intentos empiezan de cero', async () => {
  const a = T('vendido');
  const net = new FakeNet([a]);
  setProbeNet(net);
  for (let i = 0; i < 3; i++) {
    await db.prepare('UPDATE service_probes SET next_at = 0 WHERE service = ?').run('vendido');
    await runProbeJob([a]);
  }
  assert.equal(Number((await row('vendido'))!.attempts), 3);
  const b = { ...a, owner: 'OWNER-nuevo' };
  assert.equal((await listingStates([b])).get('vendido')!.probe, 'pending');
  // No espera al reintento del dueño anterior.
  assert.deepEqual(await runProbeJob([b]), { probed: 1, passed: 0, failed: 1 });
  assert.equal(Number((await row('vendido'))!.attempts), 1);
});

test('un servicio que pasó y cambia a una dirección que falla deja de aparecer', async () => {
  const v1 = T('degradado', 1);
  const v2 = T('degradado', 2);
  const net = new FakeNet([v1, v2]);
  net.ok.set('degradado', true);
  setProbeNet(net);
  await runProbeJob([v1]);
  net.ok.set('degradado', false);
  await runProbeJob([v2]);
  const s = (await listingStates([v2])).get('degradado')!;
  assert.equal(s.listed, false);
  assert.equal(s.probe, 'failed');
  assert.equal((await row('degradado'))!.passed_at, null);
});

test('modo observe: se prueba y se anota, pero todos aparecen', async () => {
  process.env.KIBA_ENTRY_PROBE = 'observe';
  assert.equal(probeMode(), 'observe');
  const a = T('visto');
  setProbeNet(new FakeNet([a]));
  assert.deepEqual((await listingStates([a])).get('visto'), { listed: true, probe: 'pending' });
  assert.equal((await runProbeJob([a])).failed, 1);
  const s = (await listingStates([a])).get('visto')!;
  assert.equal(s.listed, true);
  assert.equal(s.probe, 'failed');
  assert.equal(s.reason, 'unreachable');
});

test('modo off: no se prueba y todos aparecen', async () => {
  process.env.KIBA_ENTRY_PROBE = 'off';
  const a = T('libre');
  const net = new FakeNet([a]);
  setProbeNet(net);
  assert.deepEqual(await runProbeJob([a]), { probed: 0, passed: 0, failed: 0 });
  assert.equal(net.visits.length, 0);
  assert.deepEqual((await listingStates([a])).get('libre'), { listed: true, probe: 'off' });
});

test('un valor raro de KIBA_ENTRY_PROBE se toma como el modo estricto', () => {
  for (const v of ['', 'si', 'true', 'ENFORCE', '0']) {
    process.env.KIBA_ENTRY_PROBE = v;
    assert.equal(probeMode(), 'enforce', v);
  }
  process.env.KIBA_ENTRY_PROBE = 'OFF';
  assert.equal(probeMode(), 'off');
});

test('tope por pasada: primero los que nunca se han probado', async () => {
  process.env.KIBA_ENTRY_PROBE_MAX_PER_RUN = '3';
  const viejos = ['a1', 'a2'].map((s) => T(s));
  const nuevos = ['b1', 'b2', 'b3', 'b4'].map((s) => T(s));
  const net = new FakeNet([...viejos, ...nuevos]);
  setProbeNet(net);
  await runProbeJob(viejos); // fallan y quedan para reintento
  await db.exec('UPDATE service_probes SET next_at = 0');
  net.visits = [];
  const r = await runProbeJob([...viejos, ...nuevos]);
  assert.equal(r.probed, 3);
  assert.ok(net.visits.every((u) => /\/\/b\d\./.test(u)), `se probaron: ${net.visits.join(', ')}`);
  // En las pasadas siguientes les llega el turno a todos.
  await runProbeJob([...viejos, ...nuevos]);
  await runProbeJob([...viejos, ...nuevos]);
  const n = (await db.prepare('SELECT COUNT(*)::int AS n FROM service_probes').get()) as { n: number };
  assert.equal(n.n, 6);
});

test('dos pasadas a la vez: corre una sola', async () => {
  const a = T('doble');
  const net = new FakeNet([a]);
  net.ok.set('doble', true);
  net.delayMs = 150;
  setProbeNet(net);
  const [x, y] = await Promise.all([runProbeJob([a]), runProbeJob([a])]);
  assert.equal(x.probed + y.probed, 1);
  assert.equal(net.visits.length, 1);
});

test('muchos servicios en una pasada: cada uno queda con su resultado', async () => {
  const all = Array.from({ length: 23 }, (_, i) => T(`s${i}`));
  const net = new FakeNet(all);
  all.forEach((t, i) => net.ok.set(t.service, i % 3 !== 0));
  setProbeNet(net);
  const r = await runProbeJob(all);
  assert.deepEqual(r, { probed: 23, passed: 15, failed: 8 });
  const states = await listingStates(all);
  all.forEach((t, i) => assert.equal(states.get(t.service)!.listed, i % 3 !== 0, t.service));
});

test('una pasada sin servicios no hace nada', async () => {
  assert.deepEqual(await runProbeJob([]), { probed: 0, passed: 0, failed: 0 });
  assert.equal((await listingStates([])).size, 0);
});

test('de punta a punta con un servicio de verdad: entra, y el que no tiene la clave no', async () => {
  const bueno = await realService('bueno');
  const malo = await realService('malo', { platformKey: null });
  assert.deepEqual(await runProbeJob([bueno.target, malo.target]), { probed: 2, passed: 1, failed: 1 });
  const states = await listingStates([bueno.target, malo.target]);
  assert.equal(states.get('bueno')!.listed, true);
  assert.equal(states.get('malo')!.listed, false);
  assert.equal(states.get('malo')!.reason, 'no_platform_key');
  assert.equal(bueno.ran() + malo.ran(), 0);
});

// ─── El badge «Publicador verificado» ───────────────────────────────────────

/** Un servicio con todo en regla; cada opción le quita un requisito. */
async function setup(service: string, o: { level?: string; wallet?: boolean; identity?: 'linked' | 'registered' | 'old' | 'none'; probe?: 'passed' | 'failed' | 'none'; account?: boolean } = {}) {
  const t = T(service);
  if (o.account !== false) {
    const id = await user(`${service}@kiba.test`, { wallet: o.wallet === false ? null : wallet(), level: o.level ?? 'verified' });
    await publishedBy(service, id);
  }
  const kind = o.identity ?? 'linked';
  if (kind === 'linked') await identity(service, t.owner);
  if (kind === 'registered') await identity(service, t.owner, { status: 'registered' });
  if (kind === 'old') await identity(service, t.owner, { superseded: true });
  const probe = o.probe ?? 'passed';
  if (probe !== 'none') {
    const net = new FakeNet([t]);
    net.ok.set(service, probe === 'passed');
    setProbeNet(net);
    await probeAndStore(t);
  }
  return t;
}
const checkOf = async (t: ProbeTarget) => (await checklists(await listingStates([t]))).get(t.service)!;

test('badge: nivel verificado y todo cumplido', async () => {
  assert.deepEqual(await checkOf(await setup('completo')), { probe: true, identity: true, wallet: true, level: 'verified', verified: true });
  assert.equal((await checkOf(await setup('confiable', { level: 'trusted' }))).verified, true);
});

test('badge: con todo cumplido pero sin que Kiba lo haya verificado, no hay badge', async () => {
  const c = await checkOf(await setup('nuevo', { level: 'new' }));
  assert.deepEqual(c, { probe: true, identity: true, wallet: true, level: 'new', verified: false });
});

test('badge: verificado por Kiba pero sin wallet vinculada, no hay badge', async () => {
  const c = await checkOf(await setup('sin-wallet', { wallet: false }));
  assert.deepEqual(c, { probe: true, identity: true, wallet: false, level: 'verified', verified: false });
});

test('badge: verificado por Kiba pero sin identidad enlazada, no hay badge', async () => {
  for (const identityKind of ['none', 'registered', 'old'] as const) {
    const c = await checkOf(await setup(`id-${identityKind}`, { identity: identityKind }));
    assert.equal(c.identity, false, identityKind);
    assert.equal(c.verified, false, identityKind);
  }
});

test('badge: verificado por Kiba pero el servicio no pasó la prueba, no hay badge', async () => {
  assert.equal((await checkOf(await setup('falla', { probe: 'failed' }))).verified, false);
  assert.equal((await checkOf(await setup('sin-probar', { probe: 'none' }))).verified, false);
});

test('badge: la prueba pasó con otra dirección; con la nueva todavía no hay badge', async () => {
  const t = await setup('mudado');
  const moved = { ...t, endpoint: 'http://mudado.test/v2' };
  const c = await checkOf(moved);
  assert.equal(c.probe, false);
  assert.equal(c.verified, false);
});

test('badge: un servicio registrado sin cuenta de Kiba no tiene nivel ni badge', async () => {
  const c = await checkOf(await setup('directo', { account: false }));
  assert.deepEqual(c, { probe: true, identity: true, wallet: false, level: null, verified: false });
});

test('badge: es por servicio — el mismo publicador puede tenerlo en uno y no en otro', async () => {
  const id = await user('dos@kiba.test', { wallet: wallet(), level: 'verified' });
  const a = T('uno');
  const b = T('otro');
  await publishedBy('uno', id);
  await publishedBy('otro', id);
  await identity('uno', a.owner);
  await identity('otro', b.owner);
  const net = new FakeNet([a, b]);
  net.ok.set('uno', true);
  setProbeNet(net);
  await runProbeJob([a, b]);
  const checks = await checklists(await listingStates([a, b]));
  assert.equal(checks.get('uno')!.verified, true);
  assert.equal(checks.get('otro')!.verified, false);
});

test('badge: con la prueba apagada (off) ese requisito se da por cumplido', async () => {
  const t = await setup('sin-prueba', { probe: 'none' });
  process.env.KIBA_ENTRY_PROBE = 'off';
  assert.equal((await checkOf(t)).verified, true);
});

test('badge: sin servicios no hay nada que revisar', async () => {
  assert.equal((await checklists(new Map())).size, 0);
});
