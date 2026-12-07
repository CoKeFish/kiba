// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { ContractError } from '../src/reporter';
import { WEEK_SECS, weekOf } from '../src/usage';
import {
  FeeTooHighError,
  advanceIdentities,
  ensureIdentity,
  getServiceIdentity,
  identityEnabled,
  identityUri,
  maintainIdentities,
  registrationDocument,
  resetIdentityMemory,
  runIdentityJob,
  setIdentityChain,
  setIdentitySources,
  sinceWeek,
  syncIdentities,
  type IdentityChain,
  type IdentitySources,
  type RegisterOutcome,
  type RegisteredService,
  type SignedTx,
} from '../src/identity';

const now = () => Math.floor(Date.now() / 1000);
const wallet = () => Keypair.random().publicKey();
const DAY = 86_400;
const THIS_WEEK = weekOf(now());

/**
 * 8004 y el contrato de uso en memoria, con las reglas que importan aquí: cada registro crea
 * una identidad nueva, transferir borra la wallet del agente, solo el dueño transfiere y la
 * semana de un enlace no retrocede. Los interruptores simulan las fallas de una red real.
 */
class FakeNet implements IdentityChain {
  me = wallet();
  agents: Array<{ owner: string; wallet: string | null; uri: string }> = [];
  links = new Map<string, { agentId: number; since: number | null }>();
  /** Transacciones de registro armadas, por su xdr. */
  built = new Map<string, { hash: string; uri: string; expiresAt: number }>();
  /** Resultado de las que la red conoce, por hash. */
  txs = new Map<string, { status: 'success'; agentId: number } | { status: 'failed' }>();
  /** Lo que se envió de verdad, en orden. */
  log: string[] = [];
  clock = now();
  /** Hora del bloque más viejo que el RPC recuerda. */
  oldest = 0;
  /** La red no responde a nada. */
  down = false;
  /** Por función: 'fail' = no entra y da error; 'lose' = entra pero el gateway no se entera. */
  mode: Partial<Record<'build' | 'submit' | 'transfer' | 'link' | 'extend', 'fail' | 'lose' | 'drop' | 'chain-fails'>> = {};
  /** Lo que costaría renovar una identidad en 8004 (XLM). */
  extendFeeXlm = 0.02;
  /** Espera antes de responder, para cruzar dos procesos. */
  delayMs = 0;
  /** El RPC olvidó todas las transacciones. */
  forgetTxs = false;
  private n = 0;

  private async io(): Promise<void> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.down) throw new Error('RPC no responde');
  }

  kiba() {
    return this.me;
  }

  async buildRegister(agentUri: string): Promise<SignedTx> {
    await this.io();
    if (this.mode.build === 'fail') throw new Error('no se pudo simular');
    const hash = `hash-${++this.n}`;
    const signed = { hash, xdr: `xdr-${hash}`, expiresAt: this.clock + 60 };
    this.built.set(signed.xdr, { hash, uri: agentUri, expiresAt: signed.expiresAt });
    return signed;
  }

  async submit(signedXdr: string): Promise<void> {
    await this.io();
    const b = this.built.get(signedXdr);
    if (!b) throw new Error('transacción desconocida');
    const m = this.mode.submit;
    if (m === 'fail' || m === 'drop') throw new Error(m === 'fail' ? 'rechazada al enviar' : 'se cortó la conexión');
    // La misma transacción no se aplica dos veces, y una vencida no entra.
    if (!this.txs.has(b.hash) && this.clock <= b.expiresAt) {
      if (m === 'chain-fails') {
        this.txs.set(b.hash, { status: 'failed' });
      } else {
        this.agents.push({ owner: this.me, wallet: this.me, uri: b.uri });
        this.txs.set(b.hash, { status: 'success', agentId: this.agents.length - 1 });
        this.log.push(`register:${this.agents.length - 1}`);
      }
    }
    if (m === 'lose') throw new Error('se cortó la conexión');
  }

  async registerOutcome(hash: string): Promise<RegisterOutcome> {
    await this.io();
    const tx = this.forgetTxs ? undefined : this.txs.get(hash);
    return tx ?? { status: 'not_found', latestLedgerTime: this.clock, oldestLedgerTime: this.oldest };
  }

  async ownerOf(agentId: number) {
    await this.io();
    return this.agents[agentId]?.owner ?? null;
  }
  async agentWallet(agentId: number) {
    await this.io();
    return this.agents[agentId]?.wallet ?? null;
  }
  async agentUri(agentId: number) {
    await this.io();
    return this.agents[agentId]?.uri ?? null;
  }
  async totalAgents() {
    await this.io();
    return this.agents.length;
  }

  async transfer(agentId: number, to: string): Promise<string> {
    await this.io();
    if (this.mode.transfer === 'fail') throw new Error('transfer rechazada');
    const a = this.agents[agentId];
    if (!a || a.owner !== this.me) throw new Error('no es el dueño');
    a.owner = to;
    a.wallet = null;
    this.log.push(`transfer:${agentId}`);
    if (this.mode.transfer === 'lose') throw new Error('se cortó la conexión');
    return `tx-transfer-${agentId}`;
  }

  async extendTtl(agentId: number, maxFeeXlm: number): Promise<string> {
    await this.io();
    if (this.mode.extend === 'fail') throw new Error('extend_ttl rechazada');
    if (this.extendFeeXlm > maxFeeXlm) throw new FeeTooHighError(`renovar la identidad ${agentId} costaría hasta ${this.extendFeeXlm} XLM`);
    this.log.push(`extend:${agentId}`);
    return `tx-extend-${agentId}`;
  }

  async linked(service: string) {
    await this.io();
    return this.links.get(service) ?? null;
  }

  async link(service: string, agentId: number, since: number): Promise<string> {
    await this.io();
    if (this.mode.link === 'fail') throw new Error('link rechazada');
    if (since > weekOf(this.clock) + 1) throw new ContractError(8, 'semana demasiado adelante');
    const prev = this.links.get(service);
    if (prev?.since != null && since < prev.since) throw new ContractError(10, 'la semana retrocede');
    this.links.set(service, { agentId, since });
    this.log.push(`link:${service}:${agentId}:${since}`);
    if (this.mode.link === 'lose') throw new Error('se cortó la conexión');
    return `tx-link-${service}-${agentId}`;
  }

  count(prefix: string): number {
    return this.log.filter((l) => l.startsWith(prefix)).length;
  }
}

/** El registro de Kiba y el catálogo del backend, en memoria. */
class FakeRegistry implements IdentitySources {
  registry = new Map<string, RegisteredService>();
  /** Lo que devuelve el catálogo; null = lo mismo que el registro. */
  catalogRows: RegisteredService[] | null = null;
  catalogDown = false;
  fetchDown = false;
  fetches: string[] = [];

  publish(service: string, owner: string, createdAt = now() - 30 * DAY): RegisteredService {
    const s = { service, owner, createdAt };
    this.registry.set(service, s);
    return s;
  }
  remove(service: string) {
    this.registry.delete(service);
  }
  async catalog() {
    if (this.catalogDown) throw new Error('backend caído');
    return this.catalogRows ?? [...this.registry.values()];
  }
  async fetch(service: string) {
    this.fetches.push(service);
    if (this.fetchDown) throw new Error('RPC no responde');
    return this.registry.get(service) ?? null;
  }
}

let net: FakeNet;
let reg: FakeRegistry;

before(async () => {
  await initDb();
});

after(async () => {
  setIdentityChain(null);
  setIdentitySources(null);
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  resetIdentityMemory();
  net = new FakeNet();
  reg = new FakeRegistry();
  setIdentityChain(net);
  setIdentitySources(reg);
});

interface Row {
  id: number;
  service: string;
  owner: string;
  since: number;
  uri_key: string;
  agent_id: number | null;
  status: string;
  superseded_at: number | null;
  pending_hash: string | null;
  register_tx: string | null;
  transfer_tx: string | null;
  link_tx: string | null;
  error: string | null;
  attempts: number;
}

async function rows(service?: string): Promise<Row[]> {
  const all = (await db.prepare('SELECT * FROM service_identities ORDER BY id').all()) as Array<Record<string, unknown>>;
  return all
    .map((r) => ({
      ...(r as unknown as Row),
      id: Number(r.id),
      since: Number(r.since),
      agent_id: r.agent_id == null ? null : Number(r.agent_id),
      superseded_at: r.superseded_at == null ? null : Number(r.superseded_at),
      attempts: Number(r.attempts),
    }))
    .filter((r) => !service || r.service === service);
}
const current = async (service: string) => (await rows(service)).find((r) => r.superseded_at == null)!;

/** Una pasada completa del trabajo, como la que corre el gateway cada pocos minutos. */
const pass = () => runIdentityJob();

async function createUser(email: string, spendAddress: string | null = null): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, spend_address, created_at) VALUES (?, 'x', 0, ?, ?) RETURNING id`)
    .run(email, spendAddress, now());
  return Number(r.lastInsertRowid);
}

// ─── Camino normal ──────────────────────────────────────────────────────────

test('servicio nuevo: queda con identidad registrada, transferida al publicador y enlazada', async () => {
  const owner = wallet();
  const createdAt = now() - 3 * 7 * DAY;
  reg.publish('clima', owner, createdAt);
  await pass();

  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.owner, owner);
  assert.equal(r.agent_id, 0);
  // Vale desde la semana en que se registró el servicio.
  assert.equal(r.since, weekOf(createdAt));
  // En 8004 la identidad es del publicador, con la dirección pública de su documento.
  assert.equal(net.agents[0].owner, owner);
  assert.equal(net.agents[0].uri, identityUri(r.uri_key));
  // En el contrato de uso quedó anotada.
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: weekOf(createdAt) });
  assert.deepEqual(net.log, ['register:0', 'transfer:0', `link:clima:0:${weekOf(createdAt)}`]);
  assert.ok(r.register_tx && r.transfer_tx && r.link_tx);
  assert.deepEqual(await getServiceIdentity('clima'), { service: 'clima', owner, agentId: 0, since: weekOf(createdAt), status: 'linked' });
});

test('una segunda pasada no envía nada más', async () => {
  reg.publish('clima', wallet());
  await pass();
  const sent = net.log.length;
  await pass();
  await pass();
  assert.equal(net.log.length, sent);
  assert.equal((await rows()).length, 1);
});

test('servicio publicado desde el panel que el catálogo todavía no muestra', async () => {
  const owner = wallet();
  reg.publish('nuevo', owner);
  reg.catalogRows = []; // el backend va atrasado
  const user = await createUser('pub@x.co', owner);
  await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run('nuevo', user, now());
  await pass();
  assert.equal((await current('nuevo')).status, 'linked');
});

test('servicio que solo se conoce porque tiene llamadas pagadas', async () => {
  const owner = wallet();
  reg.publish('por-codigo', owner);
  reg.catalogRows = []; // está fuera de los 100 que devuelve el catálogo
  await db
    .prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at) VALUES (?, ?, 1000, ?)`)
    .run('por-codigo', owner, now());
  await pass();
  assert.equal((await current('por-codigo')).status, 'linked');
  assert.equal(net.agents[0].owner, owner);
});

test('el catálogo caído no detiene el trabajo', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  reg.catalogDown = true;
  const user = await createUser('pub@x.co', owner);
  await db.prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?)').run('clima', user, now());
  await pass();
  assert.equal((await current('clima')).status, 'linked');
});

test('muchos servicios que ya existían: todos quedan con identidad en varias pasadas, ninguno dos veces', async () => {
  const owners = new Map<string, string>();
  for (let i = 0; i < 27; i++) {
    const o = wallet();
    owners.set(`svc-${i}`, o);
    reg.publish(`svc-${i}`, o);
  }
  await pass();
  // Una pasada tiene tope: no intenta hacerlo todo de una vez.
  assert.ok(net.agents.length <= 10, `registró ${net.agents.length} en una pasada`);
  for (let i = 0; i < 5; i++) await pass();

  const all = await rows();
  assert.equal(all.length, 27);
  assert.ok(all.every((r) => r.status === 'linked'));
  assert.equal(net.agents.length, 27);
  assert.equal(new Set(all.map((r) => r.agent_id)).size, 27);
  for (const r of all) assert.equal(net.agents[r.agent_id!].owner, owners.get(r.service));
});

test('un publicador con tres servicios recibe tres identidades distintas', async () => {
  const owner = wallet();
  for (const s of ['a', 'b', 'c']) reg.publish(s, owner);
  await pass();
  const all = await rows();
  assert.equal(new Set(all.map((r) => r.agent_id)).size, 3);
  assert.ok(net.agents.every((a) => a.owner === owner));
  assert.equal(net.links.size, 3);
});

// ─── Lo que no recibe identidad ─────────────────────────────────────────────

test('servicios externos y nombres que no están en el registro no reciben identidad', async () => {
  const owner = wallet();
  for (const s of ['ext:openweather', 'demo-sin-registro']) {
    await db.prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at) VALUES (?, ?, 1000, ?)`).run(s, owner, now());
  }
  await pass();
  await pass();
  await pass();
  assert.equal((await rows()).length, 0);
  assert.equal(net.log.length, 0);
  // Al externo ni se le pregunta al registro; al otro, una sola vez (se vuelve a mirar en una hora).
  assert.deepEqual(reg.fetches, ['demo-sin-registro']);
});

test('un nombre que aparece después en el registro recibe su identidad', async () => {
  const owner = wallet();
  await db.prepare(`INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at) VALUES (?, ?, 1000, ?)`).run('tarde', owner, now());
  reg.catalogRows = [];
  await pass();
  assert.equal((await rows()).length, 0);
  // Se registra y el catálogo lo muestra.
  reg.publish('tarde', owner, now());
  reg.catalogRows = null;
  resetIdentityMemory(); // pasó la hora de espera (o el gateway se reinició)
  await pass();
  assert.equal((await current('tarde')).status, 'linked');
});

test('el catálogo trae un dueño que no es una wallet: se confirma con el registro y no se crea nada', async () => {
  reg.catalogRows = [{ service: 'fallback', owner: 'PHASE_1_PLACEHOLDER', createdAt: now() }];
  await pass();
  assert.equal((await rows()).length, 0);
  // El registro devuelve un dueño inválido: tampoco.
  reg.registry.set('raro', { service: 'raro', owner: 'no-es-una-wallet', createdAt: now() });
  reg.catalogRows = null;
  await pass();
  assert.equal((await rows()).length, 0);
  assert.equal(net.log.length, 0);
});

test('sin configurar, el trabajo no hace nada', async () => {
  reg.publish('clima', wallet());
  setIdentityChain(null);
  assert.equal(identityEnabled(), false);
  await runIdentityJob();
  assert.equal((await rows()).length, 0);
});

// ─── Fallas y reintentos ────────────────────────────────────────────────────

test('la red no responde: no se pierde nada y la siguiente pasada termina', async () => {
  reg.publish('clima', wallet());
  net.down = true;
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'pending');
  assert.equal(r.attempts, 1);
  assert.match(r.error ?? '', /RPC no responde/);
  net.down = false;
  await pass();
  assert.equal((await current('clima')).status, 'linked');
  assert.equal((await current('clima')).error, null);
  assert.equal(net.agents.length, 1);
});

test('el registro del catálogo no responde: se reintenta en la siguiente pasada', async () => {
  reg.publish('clima', wallet());
  reg.fetchDown = true;
  await pass();
  assert.equal((await rows()).length, 0);
  reg.fetchDown = false;
  await pass();
  assert.equal((await current('clima')).status, 'linked');
});

test('el registro entra pero el gateway no se entera: no se registra otra identidad', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  net.mode.submit = 'lose';
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'pending');
  assert.ok(r.pending_hash);
  assert.equal(net.agents.length, 1); // en la red sí entró

  net.mode.submit = undefined;
  await pass();
  r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.agent_id, 0);
  assert.equal(net.agents.length, 1);
  assert.equal(net.count('register'), 1);
  assert.equal(net.agents[0].owner, owner);
});

test('el envío se pierde y la transacción vence: se registra de nuevo, una sola identidad', async () => {
  reg.publish('clima', wallet());
  net.mode.submit = 'drop';
  await pass();
  assert.equal((await current('clima')).status, 'pending');
  assert.equal(net.agents.length, 0);

  net.mode.submit = undefined;
  net.clock += 120; // la red ya pasó de la hora límite de esa transacción
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(net.agents.length, 1);
  assert.equal(net.count('register'), 1);
});

test('el envío se pierde y la transacción sigue vigente: se reenvía la misma, no se arma otra', async () => {
  reg.publish('clima', wallet());
  net.mode.submit = 'drop';
  await pass();
  const first = (await current('clima')).pending_hash;
  assert.equal(net.built.size, 1);

  net.mode.submit = undefined; // la red vuelve antes de que venza
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.register_tx, first);
  assert.equal(net.built.size, 1); // no se armó una segunda transacción
  assert.equal(net.agents.length, 1);
});

test('mientras un registro sigue en camino no se arma otro', async () => {
  reg.publish('clima', wallet());
  net.mode.submit = 'drop';
  await pass();
  await pass();
  await pass();
  // Sigue vigente y la red sigue sin recibirlo: se espera, sin armar nada nuevo.
  assert.equal(net.built.size, 1);
  assert.equal((await current('clima')).status, 'pending');
  assert.equal(net.agents.length, 0);
});

test('el registro falla dentro de la red: se arma otro y queda una sola identidad', async () => {
  reg.publish('clima', wallet());
  net.mode.submit = 'chain-fails';
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'pending');
  assert.match(r.error ?? '', /falló en la red/);

  net.mode.submit = undefined;
  await pass();
  r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(net.agents.length, 1);
  assert.equal(net.built.size, 2);
});

test('gateway caído tanto tiempo que el RPC olvidó el registro: se encuentra la identidad por su dirección', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  // Otras identidades de terceros, antes y después.
  net.agents.push({ owner: wallet(), wallet: null, uri: 'https://otro/1' });
  net.mode.submit = 'lose';
  await pass();
  net.agents.push({ owner: wallet(), wallet: null, uri: 'https://otro/2' });
  assert.equal(net.agents.length, 3);

  // Días después: la transacción venció hace mucho y el RPC ya no la recuerda.
  net.mode.submit = undefined;
  net.clock += 10 * DAY;
  net.oldest = net.clock - DAY;
  net.forgetTxs = true;
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.agent_id, 1); // la que Kiba había registrado
  assert.equal(net.agents.length, 3); // no registró otra
  assert.equal(net.agents[1].owner, owner);
});

test('RPC sin memoria y el registro nunca entró: se registra, sin adoptar identidades ajenas con la misma dirección', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  net.mode.submit = 'drop';
  await pass();
  const uri = identityUri((await current('clima')).uri_key);
  // Alguien registra una identidad con la misma dirección y hasta se la regala a Kiba:
  // no es de fiar, porque su wallet de agente no es la de Kiba.
  const attacker = wallet();
  net.agents.push({ owner: attacker, wallet: attacker, uri });
  net.agents.push({ owner: net.me, wallet: null, uri });

  net.mode.submit = undefined;
  net.clock += 10 * DAY;
  net.oldest = net.clock - DAY;
  net.forgetTxs = true;
  await pass();
  net.forgetTxs = false;
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.agent_id, 2); // una nueva, no la 0 ni la 1
  assert.equal(net.agents[2].owner, owner);
});

test('se cae entre registrar y transferir: retoma en la transferencia con la misma identidad', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  net.mode.transfer = 'fail';
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'registered');
  assert.equal(r.agent_id, 0);
  assert.equal(net.agents[0].owner, net.me);

  net.mode.transfer = undefined;
  await pass();
  r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(net.count('register'), 1);
  assert.equal(net.agents[0].owner, owner);
});

test('la transferencia entra pero no se anota: no se vuelve a enviar', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  net.mode.transfer = 'lose';
  await pass();
  assert.equal((await current('clima')).status, 'registered');
  assert.equal(net.agents[0].owner, owner); // en la red ya es del publicador

  net.mode.transfer = undefined;
  await pass();
  assert.equal((await current('clima')).status, 'linked');
  assert.equal(net.count('transfer'), 1);
});

test('falla solo el enlace: se reintenta solo ese paso', async () => {
  reg.publish('clima', wallet());
  net.mode.link = 'fail';
  await pass();
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'transferred');
  assert.equal(r.attempts, 2);

  net.mode.link = undefined;
  await pass();
  r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(net.count('register'), 1);
  assert.equal(net.count('transfer'), 1);
  assert.equal(net.count('link'), 1);
});

test('el enlace entra pero no se anota: no se vuelve a enviar', async () => {
  reg.publish('clima', wallet());
  net.mode.link = 'lose';
  await pass();
  assert.equal((await current('clima')).status, 'transferred');
  net.mode.link = undefined;
  await pass();
  assert.equal((await current('clima')).status, 'linked');
  assert.equal(net.count('link'), 1);
});

test('dos procesos del gateway a la vez: una sola identidad por servicio', async () => {
  for (const s of ['a', 'b', 'c']) reg.publish(s, wallet());
  net.delayMs = 3;
  // Dos gateways corriendo la misma pasada sobre la misma base de datos.
  const one = async () => {
    await syncIdentities();
    await advanceIdentities();
  };
  await Promise.all([one(), one()]);
  net.delayMs = 0;
  await pass();
  await pass();

  const all = await rows();
  assert.equal(all.length, 3);
  assert.ok(all.every((r) => r.status === 'linked'));
  assert.equal(net.agents.length, 3);
  assert.equal(net.count('register'), 3);
  assert.equal(net.count('transfer'), 3);
});

test('dos procesos crean la fila del mismo servicio a la vez: queda una', async () => {
  const s = { service: 'clima', owner: wallet(), createdAt: now() };
  const results = await Promise.all([ensureIdentity(s), ensureIdentity(s), ensureIdentity(s)]);
  assert.equal(results.filter((r) => r === 'created').length, 1);
  assert.equal((await rows()).length, 1);
});

test('un servicio que siempre falla no les quita el turno a los demás', async () => {
  // Diez servicios cuya identidad no existe en 8004 (fila corrupta) y quince sanos detrás.
  for (let i = 0; i < 10; i++) {
    await ensureIdentity({ service: `roto-${i}`, owner: wallet(), createdAt: now() });
    await db.prepare(`UPDATE service_identities SET status = 'registered', agent_id = ? WHERE service = ?`).run(900 + i, `roto-${i}`);
  }
  for (let i = 0; i < 15; i++) reg.publish(`sano-${i}`, wallet());
  for (let i = 0; i < 6; i++) await pass();
  const all = await rows();
  assert.equal(all.filter((r) => r.service.startsWith('sano-') && r.status === 'linked').length, 15);
  assert.ok(all.filter((r) => r.service.startsWith('roto-')).every((r) => r.status === 'registered' && /no aparece en 8004/.test(r.error ?? '')));
});

// ─── Dueños fuera de lo común ───────────────────────────────────────────────

test('el dueño del servicio es la propia clave de Kiba: no se transfiere, pero se enlaza', async () => {
  reg.publish('de-kiba', net.me);
  await pass();
  const r = await current('de-kiba');
  assert.equal(r.status, 'linked');
  assert.equal(r.transfer_tx, null);
  assert.equal(net.count('transfer'), 0);
  assert.equal(net.agents[0].owner, net.me);
});

test('el dueño es una wallet de contrato (C…): se transfiere igual', async () => {
  const contractOwner = StrKey.encodeContract(Buffer.alloc(32, 7));
  reg.publish('smart', contractOwner);
  await pass();
  assert.equal((await current('smart')).status, 'linked');
  assert.equal(net.agents[0].owner, contractOwner);
});

test('el publicador regala su identidad a otra wallet: Kiba no interviene', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  // La transferencia entró sin anotarse y el publicador ya movió la identidad a un tercero.
  net.mode.transfer = 'lose';
  await pass();
  const third = wallet();
  net.agents[0].owner = third;
  net.mode.transfer = undefined;
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.owner, owner); // el dueño del SERVICIO sigue siendo el publicador
  assert.equal(net.agents[0].owner, third);
  assert.equal(net.count('transfer'), 1);
  // Y más adelante tampoco: las revisiones no tocan la identidad.
  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass();
  assert.equal(net.agents.length, 1);
  assert.equal((await rows()).length, 1);
});

test('se cambia la clave del reporter con una identidad sin entregar: no se da por entregada', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  net.mode.transfer = 'fail';
  await pass(); // registrada con la clave de entonces; sigue en sus manos
  const oldKey = net.me;
  net.mode.transfer = undefined;
  net.me = wallet(); // Kiba rota la clave del reporter

  await pass();
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'registered');
  assert.match(r.error ?? '', /clave anterior del reporter/);
  assert.equal(net.links.has('clima'), false);

  // Alguien la transfiere con la clave anterior: el trabajo sigue solo.
  net.agents[0].owner = owner;
  net.agents[0].wallet = null;
  await pass();
  r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(net.agents.length, 1);
  assert.notEqual(oldKey, net.me);
});

test('nombre de servicio con espacios, tildes y símbolos (registrado directo en la cadena)', async () => {
  const name = 'Servicio Raro/ñ? 😀 %20';
  const owner = wallet();
  reg.publish(name, owner);
  await pass();
  const r = await current(name);
  assert.equal(r.status, 'linked');
  assert.ok(net.links.has(name));
  // La dirección pública no depende del nombre.
  assert.match(identityUri(r.uri_key), /\/v1\/8004\/[0-9a-f]{24}\.json$/);
  assert.equal((await registrationDocument(r.uri_key))!.name, name);
});

test('una parte del trabajo falla y las otras corren igual', async () => {
  reg.publish('clima', wallet());
  await pass();
  reg.publish('nuevo', wallet());
  net.links.delete('clima');
  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  // El registro no responde: no se pueden buscar servicios nuevos ni revisar los enlazados...
  reg.fetchDown = true;
  await ensureIdentity({ service: 'directo', owner: wallet(), createdAt: now() });
  await pass();
  // ...pero lo que ya estaba pendiente avanza.
  assert.equal((await current('directo')).status, 'linked');
  reg.fetchDown = false;
  await pass();
  await pass();
  assert.equal((await current('nuevo')).status, 'linked');
  assert.ok(net.links.has('clima'));
});

// ─── Cambio de dueño (DR-16) ────────────────────────────────────────────────

test('baja y nuevo registro por el mismo dueño: conserva su identidad y su semana', async () => {
  const owner = wallet();
  const createdAt = now() - 10 * 7 * DAY;
  reg.publish('clima', owner, createdAt);
  await pass();
  reg.remove('clima');
  await pass();
  reg.publish('clima', owner, now()); // lo vuelve a registrar hoy
  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass();
  const all = await rows('clima');
  assert.equal(all.length, 1);
  assert.equal(all[0].since, weekOf(createdAt));
  assert.equal(net.agents.length, 1);
});

test('baja y nuevo registro por otro dueño: identidad nueva y reputación desde la semana siguiente', async () => {
  const [a, b] = [wallet(), wallet()];
  const createdA = now() - 10 * 7 * DAY;
  reg.publish('clima', a, createdA);
  await pass();
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: weekOf(createdA) });

  // A lo da de baja y B registra el mismo nombre hoy. El catálogo lo muestra enseguida.
  reg.publish('clima', b, now());
  await pass();

  const all = await rows('clima');
  assert.equal(all.length, 2);
  const [old, fresh] = all;
  assert.ok(old.superseded_at != null);
  assert.equal(old.owner, a);
  assert.equal(fresh.owner, b);
  assert.equal(fresh.status, 'linked');
  assert.equal(fresh.agent_id, 1);
  // B no se queda con las llamadas que A tuvo esta misma semana.
  assert.equal(fresh.since, THIS_WEEK + 1);
  assert.deepEqual(net.links.get('clima'), { agentId: 1, since: THIS_WEEK + 1 });
  // Cada identidad es de su dueño: la de A sigue siendo de A.
  assert.equal(net.agents[0].owner, a);
  assert.equal(net.agents[1].owner, b);
  assert.deepEqual(await getServiceIdentity('clima'), { service: 'clima', owner: b, agentId: 1, since: THIS_WEEK + 1, status: 'linked' });
});

test('el dueño nuevo se registró hace semanas y se detecta hoy: cuenta desde la semana siguiente a SU registro', async () => {
  const [a, b] = [wallet(), wallet()];
  reg.publish('clima', a, now() - 20 * 7 * DAY);
  await pass();
  const createdB = now() - 5 * 7 * DAY;
  reg.publish('clima', b, createdB);
  await pass();
  assert.equal((await current('clima')).since, weekOf(createdB) + 1);
});

test('cambio de dueño de un servicio que el catálogo no muestra: lo detecta la revisión diaria', async () => {
  const [a, b] = [wallet(), wallet()];
  reg.publish('clima', a);
  await pass();
  reg.catalogRows = []; // fuera de los 100 del catálogo
  reg.publish('clima', b, now());
  await pass();
  assert.equal((await current('clima')).owner, a); // todavía no toca revisarlo

  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass(); // la revisión lo detecta y crea la fila del dueño nuevo
  await pass(); // y la siguiente pasada la registra, transfiere y enlaza
  const r = await current('clima');
  assert.equal(r.owner, b);
  assert.equal(r.status, 'linked');
  assert.equal(net.agents[r.agent_id!].owner, b);
});

test('A → B → A: A recibe una identidad nueva y la semana nunca retrocede', async () => {
  const [a, b] = [wallet(), wallet()];
  reg.publish('clima', a, now() - 30 * 7 * DAY);
  await pass();
  reg.publish('clima', b, now() - 2 * 7 * DAY);
  await pass();
  const sinceB = (await current('clima')).since;
  reg.publish('clima', a, now() - 4 * 7 * DAY); // el registro dice una fecha anterior a la de B
  await pass();

  const all = await rows('clima');
  assert.equal(all.length, 3);
  const last = all[2];
  assert.equal(last.owner, a);
  assert.equal(last.status, 'linked');
  assert.equal(last.agent_id, 2); // no recupera la identidad 0, con su reputación vieja
  assert.ok(last.since >= sinceB);
  assert.equal(net.links.get('clima')!.agentId, 2);
  assert.equal(net.agents[0].owner, a);
  assert.equal(net.agents[2].owner, a);
});

test('cambia de dueño antes de registrarse la identidad del anterior: se cancela sin gastar un registro', async () => {
  const [a, b] = [wallet(), wallet()];
  reg.publish('clima', a);
  net.down = true;
  await pass(); // la fila de A queda pendiente
  net.down = false;
  reg.publish('clima', b, now());
  await pass();

  const all = await rows('clima');
  assert.equal(all[0].status, 'cancelled');
  assert.equal(all[0].agent_id, null);
  assert.equal(all[1].owner, b);
  assert.equal(all[1].status, 'linked');
  assert.equal(net.agents.length, 1);
  assert.equal(net.agents[0].owner, b);
});

test('cambia de dueño con la identidad del anterior registrada pero sin entregar: se le entrega y no se enlaza', async () => {
  const [a, b] = [wallet(), wallet()];
  reg.publish('clima', a);
  net.mode.transfer = 'fail';
  await pass(); // la identidad 0 queda en manos de Kiba
  net.mode.transfer = undefined;
  reg.publish('clima', b, now());
  await pass();

  const all = await rows('clima');
  assert.equal(all[0].status, 'transferred');
  assert.equal(all[0].link_tx, null);
  assert.equal(net.agents[0].owner, a); // Kiba no se queda con identidades
  assert.equal(all[1].status, 'linked');
  assert.equal(net.agents[1].owner, b);
  assert.equal(net.links.get('clima')!.agentId, 1);
  assert.equal(net.count('link'), 1);
});

test('servicio dado de baja: conserva su identidad y deja de renovarse', async () => {
  reg.publish('clima', wallet());
  await pass();
  reg.remove('clima');
  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ?').run(now() - 2 * DAY, now() - 40 * DAY);
  await pass();
  const all = await rows('clima');
  assert.equal(all.length, 1);
  assert.equal(all[0].status, 'linked');
  assert.equal(all[0].superseded_at, null);
  assert.equal(net.count('extend'), 0);
});

test('catálogo atrasado que muestra otro dueño: se confirma con el registro y no cambia nada', async () => {
  const owner = wallet();
  reg.publish('clima', owner);
  await pass();
  reg.catalogRows = [{ service: 'clima', owner: wallet(), createdAt: now() }];
  await pass();
  await pass();
  assert.equal((await rows('clima')).length, 1);
  assert.equal((await current('clima')).owner, owner);
  assert.equal(net.agents.length, 1);
});

// ─── Mantenimiento ──────────────────────────────────────────────────────────

test('el contrato de uso pierde el enlace: se vuelve a enlazar', async () => {
  reg.publish('clima', wallet());
  await pass();
  net.links.delete('clima');
  await pass();
  assert.equal(net.links.has('clima'), false); // todavía no toca revisarlo

  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass(); // lo detecta
  await pass(); // lo enlaza
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: r.since });
  assert.equal(net.count('register'), 1);
});

test('el contrato de uso apunta a otra identidad: se corrige', async () => {
  reg.publish('clima', wallet());
  await pass();
  const r = await current('clima');
  net.links.set('clima', { agentId: 77, since: r.since });
  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass();
  await pass();
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: r.since });
});

test('el contrato ya tiene una semana posterior: se adopta, la semana no retrocede', async () => {
  reg.publish('clima', wallet(), now() - 10 * 7 * DAY);
  // Quedó de un enlace anterior que la base de datos ya no conoce (por ejemplo, tras restaurarla).
  net.links.set('clima', { agentId: 5, since: THIS_WEEK - 2 });
  await pass();
  const r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.equal(r.since, THIS_WEEK - 2);
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: THIS_WEEK - 2 });
});

test('enlace hecho con la versión anterior del contrato (sin semana): se completa', async () => {
  const createdAt = now() - 3 * 7 * DAY;
  reg.publish('clima', wallet(), createdAt);
  net.links.set('clima', { agentId: 0, since: null });
  await pass();
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: weekOf(createdAt) });
});

test('la vigencia se renueva a los 30 días, no antes', async () => {
  reg.publish('clima', wallet());
  await pass();
  const r = await current('clima');
  // A los 10 días: se revisa, pero no se renueva.
  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ?').run(now() - 2 * DAY, now() - 10 * DAY);
  await pass();
  assert.equal(net.count('extend'), 0);
  assert.equal(net.count('link'), 1);

  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ?').run(now() - 2 * DAY, now() - 31 * DAY);
  await pass();
  assert.equal(net.count('extend'), 1);
  assert.equal(net.count('link'), 2); // repetir el enlace renueva su vigencia en el contrato de uso
  assert.deepEqual(net.links.get('clima'), { agentId: 0, since: r.since });
  // Ya renovada: la siguiente pasada no repite.
  await pass();
  assert.equal(net.count('extend'), 1);
});

test('la renovación falla: se anota y se reintenta en la siguiente pasada', async () => {
  reg.publish('clima', wallet());
  await pass();
  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ?').run(now() - 2 * DAY, now() - 31 * DAY);
  net.mode.extend = 'fail';
  await pass();
  let r = await current('clima');
  assert.equal(r.status, 'linked');
  assert.match(r.error ?? '', /extend_ttl/);
  net.mode.extend = undefined;
  await pass();
  r = await current('clima');
  assert.equal(net.count('extend'), 1);
  assert.equal(r.error, null);
});

test('renovar en 8004 sale caro (vence el contrato de 8004): no se paga y se reintenta en una semana', async () => {
  reg.publish('clima', wallet());
  await pass();
  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ?').run(now() - 2 * DAY, now() - 31 * DAY);
  net.extendFeeXlm = 24.9; // lo que costó en testnet el 2026-12-06
  await pass();
  let r = await current('clima');
  assert.equal(net.count('extend'), 0); // no se pagó
  assert.equal(net.count('link'), 2); // el enlace propio sí se renovó: es barato y es de Kiba
  assert.equal(r.status, 'linked');
  assert.match(r.error ?? '', /costaría hasta 24.9 XLM/);

  // Al día siguiente no insiste...
  await db.prepare('UPDATE service_identities SET checked_at = ?').run(now() - 2 * DAY);
  await pass();
  assert.equal(net.count('extend'), 0);
  assert.equal(net.count('link'), 2);
  // ...a la semana vuelve a intentar, y si ya es barato, renueva.
  net.extendFeeXlm = 0.02;
  await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = kept_alive_at - ?').run(now() - 2 * DAY, 7 * DAY);
  await pass();
  r = await current('clima');
  assert.equal(net.count('extend'), 1);
  assert.equal(r.error, null);
});

test('la revisión diaria tiene tope y va por las que llevan más tiempo sin mirarse', async () => {
  for (let i = 0; i < 30; i++) {
    await ensureIdentity({ service: `s-${i}`, owner: reg.publish(`s-${i}`, wallet()).owner, createdAt: now() });
    await db
      .prepare(`UPDATE service_identities SET status = 'linked', agent_id = ?, checked_at = ?, kept_alive_at = ? WHERE service = ?`)
      .run(i, now() - (40 - i) * DAY, now(), `s-${i}`);
    net.agents.push({ owner: wallet(), wallet: null, uri: '' });
    net.links.set(`s-${i}`, { agentId: i, since: THIS_WEEK });
  }
  reg.fetches = [];
  await maintainIdentities();
  assert.equal(reg.fetches.length, 25);
  assert.equal(reg.fetches[0], 's-0'); // la más vieja primero
  await maintainIdentities();
  assert.equal(reg.fetches.length, 30);
});

// ─── Semana desde la que vale una identidad ─────────────────────────────────

test('sinceWeek: primera identidad, dueño nuevo y casos límite', () => {
  const t = 3_000 * WEEK_SECS + 1_000;
  // Primera identidad: la semana en que se registró el servicio.
  assert.equal(sinceWeek({ createdAt: 2_990 * WEEK_SECS + 5, previousSince: null, now: t }), 2_990);
  // Registro sin fecha, o con fecha en el futuro: esta semana.
  assert.equal(sinceWeek({ createdAt: null, previousSince: null, now: t }), 3_000);
  assert.equal(sinceWeek({ createdAt: 0, previousSince: null, now: t }), 3_000);
  assert.equal(sinceWeek({ createdAt: t + 50 * WEEK_SECS, previousSince: null, now: t }), 3_000);
  // Dueño nuevo: la semana siguiente a su registro.
  assert.equal(sinceWeek({ createdAt: 2_995 * WEEK_SECS, previousSince: 2_900, now: t }), 2_996);
  assert.equal(sinceWeek({ createdAt: t, previousSince: 2_900, now: t }), 3_001);
  // Nunca antes que la del dueño anterior, ni más allá de la semana que viene.
  assert.equal(sinceWeek({ createdAt: 2_950 * WEEK_SECS, previousSince: 2_999, now: t }), 2_999);
  assert.equal(sinceWeek({ createdAt: t + 50 * WEEK_SECS, previousSince: 2_900, now: t }), 3_001);
  // Último segundo de una semana y primero de la siguiente.
  assert.equal(sinceWeek({ createdAt: 2_991 * WEEK_SECS - 1, previousSince: null, now: t }), 2_990);
  assert.equal(sinceWeek({ createdAt: 2_991 * WEEK_SECS, previousSince: null, now: t }), 2_991);
});

// ─── Documento público ──────────────────────────────────────────────────────

test('documento público de una identidad: dice de qué servicio es y dónde está registrada', async () => {
  const owner = wallet();
  reg.registry.set('clima', { service: 'clima', owner, createdAt: now() - 7 * DAY, description: 'Pronóstico por ciudad' });
  process.env.KIBA_8004_IDENTITY_ID = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
  try {
    await pass();
    const r = await current('clima');
    const doc = (await registrationDocument(r.uri_key))!;
    assert.equal(doc.name, 'clima');
    assert.equal(doc.description, 'Pronóstico por ciudad');
    assert.equal(doc.active, true);
    assert.deepEqual(doc.registrations, [{ agentId: 0, agentRegistry: 'stellar:testnet:CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH' }]);
    assert.deepEqual((doc.kiba as Record<string, unknown>).owner, owner);
    assert.equal((doc.kiba as Record<string, unknown>).since, r.since);
    assert.ok(identityUri(r.uri_key).endsWith(`/v1/8004/${r.uri_key}.json`));

    // Cambia de dueño: el documento de la identidad anterior queda marcado como inactivo.
    reg.publish('clima', wallet(), now());
    await pass();
    assert.equal((await registrationDocument(r.uri_key))!.active, false);
    assert.equal((await registrationDocument((await current('clima')).uri_key))!.active, true);
  } finally {
    delete process.env.KIBA_8004_IDENTITY_ID;
  }
});

test('documento público: antes de registrarse no trae agent_id; claves desconocidas o raras dan vacío', async () => {
  await ensureIdentity({ service: 'clima', owner: wallet(), createdAt: now() });
  const r = await current('clima');
  const doc = (await registrationDocument(r.uri_key))!;
  assert.deepEqual(doc.registrations, []);
  assert.equal(await registrationDocument('0123456789abcdef'), null);
  assert.equal(await registrationDocument("x' OR '1'='1"), null);
  assert.equal(await registrationDocument(''), null);
  assert.equal(await getServiceIdentity('no-existe'), null);
});
