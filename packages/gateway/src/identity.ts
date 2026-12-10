/**
 * Identidades de los servicios en Stellar 8004 (D2 del Instaward 1; decisiones DR-05 y DR-16).
 *
 * Las calificaciones de un servicio se guardan en 8004, atadas a una identidad (un `agent_id`).
 * Por cada servicio del registro de Kiba, este módulo:
 *
 *   1. registra la identidad con la clave del reporter (`register_with_uri`),
 *   2. se la transfiere a la wallet dueña del servicio, la del publicador (Kiba no se la queda:
 *      8004 no deja que el dueño de una identidad la califique), y
 *   3. anota en el contrato de uso qué identidad tiene el servicio y desde qué semana vale
 *      (`link_identity`).
 *
 * El publicador no hace nada. Lo que se sabe de cada identidad está en `service_identities`, y
 * cada paso mira primero cómo está la red, así que repetirlo no hace daño: si el gateway se cae
 * a la mitad, la siguiente pasada retoma donde quedó.
 *
 * El único paso que no se puede repetir a ciegas es el registro, porque cada registro crea una
 * identidad nueva. Por eso la transacción se firma y se guarda ANTES de enviarla: mientras no se
 * sepa qué pasó con ella (entró, falló o venció sin entrar) no se arma otra.
 *
 * Si un servicio cambia de dueño (se da de baja y otra wallet registra el mismo nombre), el
 * dueño nuevo recibe una identidad nueva que vale desde la semana siguiente a su registro: no
 * hereda la reputación del anterior (DR-16).
 *
 * Variables: KIBA_8004_IDENTITY_ID (el registro de identidad de 8004), además de las del
 * contrato de uso (usage.ts) y PUBLIC_URL (donde se publica el documento de cada identidad).
 */
import { randomBytes } from 'node:crypto';
import axios from 'axios';
import { StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr, type Transaction } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';
import { db, withTransaction } from './db';
import { fetchRegisteredAgent } from './agents';
import { ContractError, firstLine, getReporter, type Reporter } from './reporter';
import { WEEK_SECS, usageEnabled, weekOf } from './usage';

/** Identidades que avanzan como mucho en una pasada. */
const MAX_PER_RUN = Number(process.env.KIBA_IDENTITY_MAX_PER_RUN) || 10;
/** Consultas al registro de Kiba como mucho en una pasada. */
const MAX_CHECKS_PER_RUN = 25;
/** Cada cuánto se vuelve a comparar una identidad con el registro y con el contrato de uso. */
const RECHECK_S = 24 * 60 * 60;
/** Cada cuánto se renueva la vigencia de una identidad en la red (en 8004 vence a los 60 días sin tocarla). */
const KEEP_ALIVE_S = 30 * 24 * 60 * 60;
/**
 * Lo máximo que se paga por renovar la vigencia de una identidad en 8004, en XLM. Renovar una
 * identidad cuesta centésimas, pero la misma llamada renueva también el contrato entero de 8004
 * cuando le queda poca vigencia, y eso cuesta decenas de XLM (24,9 en testnet el 2026-12-06).
 * Ese contrato no es de Kiba: si la llamada sale cara, no se paga y se reintenta más adelante.
 */
const KEEP_ALIVE_MAX_FEE_XLM = Number(process.env.KIBA_IDENTITY_KEEP_ALIVE_MAX_FEE_XLM) || 1;
/** Cuándo se reintenta una renovación que salió demasiado cara. */
const EXPENSIVE_RETRY_S = 7 * 24 * 60 * 60;
/** Cuándo se vuelve a preguntar por un nombre que no está en el registro. */
const ABSENT_RETRY_S = 60 * 60;
/** Cuántas identidades recientes se revisan al buscar una por su dirección. */
const SCAN_LIMIT = 300;
/** Prefijo de los servicios externos del catálogo (external.ts): no están en el registro de Kiba. */
const EXTERNAL_PREFIX = 'ext:';

const PUBLIC_URL = (process.env.PUBLIC_URL || 'http://localhost:8000').replace(/\/+$/, '');
const BACKEND_URL = process.env.BACKEND_URL || 'http://backend:4000';

const nowS = () => Math.floor(Date.now() / 1000);
const validAddress = (a: unknown): a is string =>
  typeof a === 'string' && (StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a));

// ─── De dónde salen los servicios (inyectable en tests) ─────────────────────

/** Un servicio tal como está en el registro de Kiba. */
export interface RegisteredService {
  service: string;
  /** Wallet dueña: la que firmó el registro y la que cobra. */
  owner: string;
  /** Cuándo se registró (segundos); null si el registro no lo dice. */
  createdAt: number | null;
  description?: string;
}

export interface IdentitySources {
  /**
   * El catálogo del backend. Es barato pero puede venir incompleto o atrasado, así que solo
   * sirve para saber a quién mirar: nada se decide sin confirmarlo con `fetch`.
   */
  catalog(): Promise<RegisteredService[]>;
  /** El servicio tal como está hoy en el registro; null si no existe. */
  fetch(service: string): Promise<RegisteredService | null>;
}

const networkSources: IdentitySources = {
  async catalog() {
    const r = await axios.get(`${BACKEND_URL}/agents?limit=100`, { timeout: 10_000 });
    const rows = Array.isArray(r.data) ? (r.data as Array<Record<string, unknown>>) : [];
    return rows
      .filter((a) => a.source === 'chain' && typeof a.service === 'string' && validAddress(a.ownerWallet))
      .map((a) => ({
        service: a.service as string,
        owner: a.ownerWallet as string,
        createdAt: Number(a.createdAt) > 0 ? Number(a.createdAt) : null,
        description: typeof a.description === 'string' ? a.description : undefined,
      }));
  },
  async fetch(service) {
    const a = await fetchRegisteredAgent(service);
    if (!a) return null;
    return {
      service: a.service,
      owner: a.ownerAddress,
      createdAt: a.createdAt != null ? Number(a.createdAt) : null,
      description: a.description,
    };
  },
};

let sources: IdentitySources = networkSources;
/** Tests: sustituye de dónde salen los servicios (null = el backend y el registro). */
export function setIdentitySources(s: IdentitySources | null): void {
  sources = s ?? networkSources;
}

// ─── La red (inyectable en tests) ───────────────────────────────────────────

/** Una transacción firmada y todavía sin enviar. */
export interface SignedTx {
  hash: string;
  /** La transacción completa, lista para enviarse tal cual. */
  xdr: string;
  /** Hasta cuándo puede entrar en la red (segundos). Después ya no entra nunca. */
  expiresAt: number;
}

export type RegisterOutcome =
  | { status: 'success'; agentId: number }
  | { status: 'failed' }
  /**
   * La red no la tiene. `latestLedgerTime` es la hora del último bloque que vio el RPC y
   * `oldestLedgerTime` la del más viejo que todavía recuerda.
   */
  | { status: 'not_found'; latestLedgerTime: number; oldestLedgerTime: number };

/** Renovar la vigencia de una identidad costaría más que el tope. No se envió nada. */
export class FeeTooHighError extends Error {}

export interface IdentityChain {
  /** La dirección con la que Kiba registra y transfiere identidades: la del reporter. */
  kiba(): string;
  /** Arma y firma el registro de una identidad, sin enviarlo. */
  buildRegister(agentUri: string): Promise<SignedTx>;
  /** Envía una transacción ya firmada. Enviar dos veces la misma no la aplica dos veces. */
  submit(signedXdr: string): Promise<void>;
  /** Qué pasó con un registro enviado. */
  registerOutcome(hash: string): Promise<RegisterOutcome>;
  /** Dueño de una identidad; null si no existe. */
  ownerOf(agentId: number): Promise<string | null>;
  /** Wallet del agente; la pone el registro y se borra al transferir. */
  agentWallet(agentId: number): Promise<string | null>;
  agentUri(agentId: number): Promise<string | null>;
  /** Cuántas identidades hay en 8004; la próxima recibe ese número. */
  totalAgents(): Promise<number>;
  /** Transfiere una identidad de Kiba a `to`. Devuelve el hash. */
  transfer(agentId: number, to: string): Promise<string>;
  /**
   * Renueva la vigencia de una identidad en 8004. Devuelve el hash. Si costaría más de
   * `maxFeeXlm`, no envía nada y lanza `FeeTooHighError`.
   */
  extendTtl(agentId: number, maxFeeXlm: number): Promise<string>;
  /** Lo que el contrato de uso tiene anotado para el servicio; null si nada. */
  linked(service: string): Promise<{ agentId: number; since: number | null } | null>;
  /** Anota en el contrato de uso la identidad del servicio y su semana. Devuelve el hash. */
  link(service: string, agentId: number, since: number): Promise<string>;
}

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });

class StellarIdentityChain implements IdentityChain {
  private readonly reporter: Reporter = getReporter();
  private readonly identityId = process.env.KIBA_8004_IDENTITY_ID!;
  private readonly usageId = process.env.KIBA_USAGE_CONTRACT_ID!;

  kiba(): string {
    return this.reporter.address;
  }

  async buildRegister(agentUri: string): Promise<SignedTx> {
    const tx: Transaction = await this.reporter.sign(this.identityId, 'register_with_uri', [addr(this.kiba()), str(agentUri)]);
    return { hash: tx.hash().toString('hex'), xdr: tx.toXDR(), expiresAt: Number(tx.timeBounds?.maxTime ?? 0) };
  }

  async submit(signedXdr: string): Promise<void> {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.reporter.networkPassphrase) as Transaction;
    await this.reporter.send(tx, 'register_with_uri');
  }

  async registerOutcome(hash: string): Promise<RegisterOutcome> {
    const res = await this.reporter.server.getTransaction(hash);
    if (res.status === 'SUCCESS') {
      const id = res.returnValue ? Number(scValToNative(res.returnValue)) : NaN;
      if (!Number.isInteger(id) || id < 0) throw new Error(`el registro ${hash} entró pero no devolvió un agent_id`);
      return { status: 'success', agentId: id };
    }
    if (res.status === 'FAILED') return { status: 'failed' };
    return { status: 'not_found', latestLedgerTime: Number(res.latestLedgerCloseTime), oldestLedgerTime: Number(res.oldestLedgerCloseTime) };
  }

  private async readOrNull(contractId: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
    try {
      return await this.reporter.read(contractId, fn, args);
    } catch (err) {
      // Un error numerado del contrato en una lectura es «no existe».
      if (err instanceof ContractError) return null;
      throw err;
    }
  }

  async ownerOf(agentId: number): Promise<string | null> {
    return ((await this.readOrNull(this.identityId, 'find_owner', [u32(agentId)])) as string | null) ?? null;
  }

  async agentWallet(agentId: number): Promise<string | null> {
    return ((await this.readOrNull(this.identityId, 'get_agent_wallet', [u32(agentId)])) as string | null) ?? null;
  }

  async agentUri(agentId: number): Promise<string | null> {
    return ((await this.readOrNull(this.identityId, 'agent_uri', [u32(agentId)])) as string | null) ?? null;
  }

  async totalAgents(): Promise<number> {
    return Number(await this.reporter.read(this.identityId, 'total_agents', []));
  }

  transfer(agentId: number, to: string): Promise<string> {
    return this.reporter.invoke(this.identityId, 'transfer', [addr(this.kiba()), addr(to), u32(agentId)]);
  }

  async extendTtl(agentId: number, maxFeeXlm: number): Promise<string> {
    // La simulación ya dice cuánto costaría como mucho: se mira antes de enviar.
    const tx = await this.reporter.sign(this.identityId, 'extend_ttl', [u32(agentId)]);
    const fee = Number(tx.fee) / 1e7;
    if (fee > maxFeeXlm) {
      throw new FeeTooHighError(`renovar la identidad ${agentId} costaría hasta ${fee} XLM (tope: ${maxFeeXlm}); se reintenta más adelante`);
    }
    return this.reporter.send(tx, 'extend_ttl');
  }

  async linked(service: string): Promise<{ agentId: number; since: number | null } | null> {
    const agentId = await this.reporter.read(this.usageId, 'identity', [str(service)]);
    if (agentId == null) return null;
    const since = await this.reporter.read(this.usageId, 'identity_since', [str(service)]);
    return { agentId: Number(agentId), since: since == null ? null : Number(since) };
  }

  link(service: string, agentId: number, since: number): Promise<string> {
    return this.reporter.invoke(this.usageId, 'link_identity', [str(service), u32(agentId), u32(since)]);
  }
}

let chain: IdentityChain | null = null;
let injected = false;
/** Tests: sustituye la red (null = la real). */
export function setIdentityChain(c: IdentityChain | null): void {
  chain = c;
  injected = c !== null;
}
function getChain(): IdentityChain {
  return (chain ??= new StellarIdentityChain());
}

/** ¿Se registran identidades? Requiere lo del contrato de uso y el registro de identidad de 8004. */
export function identityEnabled(): boolean {
  return injected || (usageEnabled() && Boolean(process.env.KIBA_8004_IDENTITY_ID));
}

// ─── Filas ──────────────────────────────────────────────────────────────────

export type IdentityStatus = 'pending' | 'registered' | 'transferred' | 'linked' | 'cancelled';

interface IdentityRow {
  id: number;
  service: string;
  owner: string;
  since: number;
  uri_key: string;
  registrar: string | null;
  agent_id: number | null;
  status: IdentityStatus;
  superseded_at: number | null;
  pending_xdr: string | null;
  pending_hash: string | null;
  pending_expires: number | null;
  pending_sent_at: number | null;
  created_at: number;
  kept_alive_at: number | null;
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));
function toRow(r: Record<string, unknown>): IdentityRow {
  return {
    id: Number(r.id),
    service: String(r.service),
    owner: String(r.owner),
    since: Number(r.since),
    uri_key: String(r.uri_key),
    registrar: (r.registrar as string | null) ?? null,
    agent_id: num(r.agent_id),
    status: r.status as IdentityStatus,
    superseded_at: num(r.superseded_at),
    pending_xdr: (r.pending_xdr as string | null) ?? null,
    pending_hash: (r.pending_hash as string | null) ?? null,
    pending_expires: num(r.pending_expires),
    pending_sent_at: num(r.pending_sent_at),
    created_at: Number(r.created_at),
    kept_alive_at: num(r.kept_alive_at),
  };
}

/** Dirección pública del documento de una identidad: es su `agent_uri` en 8004. */
export function identityUri(uriKey: string): string {
  return `${PUBLIC_URL}/v1/8004/${uriKey}.json`;
}

// ─── Semana desde la que vale una identidad (DR-16) ─────────────────────────

/**
 * La primera identidad de un servicio vale desde la semana en que se registró el servicio.
 * La de un dueño nuevo, desde la semana SIGUIENTE a su registro: así no se queda con las
 * llamadas que el dueño anterior tuvo esa misma semana. Nunca es anterior a la que ya tenía el
 * servicio, ni va más allá de la semana que viene (el contrato tampoco lo acepta).
 */
export function sinceWeek(a: { createdAt: number | null; previousSince: number | null; now: number }): number {
  const thisWeek = weekOf(a.now);
  const registered = Math.min(a.createdAt != null && a.createdAt > 0 ? weekOf(a.createdAt) : thisWeek, thisWeek);
  if (a.previousSince == null) return registered;
  return Math.max(a.previousSince, registered + 1);
}

// ─── 1. Mirar el registro: a quién le falta identidad y quién cambió de dueño ─

export type EnsureResult = 'created' | 'same' | 'replaced';

/**
 * Deja al servicio con una fila vigente para su dueño actual. Si no tenía, la crea; si el dueño
 * es el mismo, no cambia nada; si es otro, reemplaza la anterior por una nueva.
 */
export async function ensureIdentity(s: RegisteredService): Promise<EnsureResult> {
  const t = nowS();
  return withTransaction(async (tx) => {
    const cur = (await tx
      .prepare('SELECT id, owner, since FROM service_identities WHERE service = ? AND superseded_at IS NULL FOR UPDATE')
      .get(s.service)) as { id: number; owner: string; since: number } | undefined;
    if (cur && cur.owner === s.owner) {
      await tx.prepare('UPDATE service_identities SET checked_at = ? WHERE id = ?').run(t, cur.id);
      return 'same';
    }
    // La semana no retrocede aunque la fila anterior sea de hace varios dueños.
    const prev = (await tx.prepare('SELECT MAX(since) AS since FROM service_identities WHERE service = ?').get(s.service)) as
      | { since: number | null }
      | undefined;
    const previousSince = prev?.since == null ? null : Number(prev.since);
    if (cur) await tx.prepare('UPDATE service_identities SET superseded_at = ? WHERE id = ?').run(t, cur.id);
    const inserted = await tx
      .prepare(
        `INSERT INTO service_identities (service, owner, since, uri_key, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT DO NOTHING`,
      )
      .run(s.service, s.owner, sinceWeek({ createdAt: s.createdAt, previousSince, now: t }), randomBytes(12).toString('hex'), t);
    // Otro proceso la creó en el mismo instante: ya está.
    if (inserted.changes === 0) return 'same';
    return cur ? 'replaced' : 'created';
  });
}

/** Nombres por mirar en el registro → cuándo (0 = ya). Solo en memoria: al reiniciar se rearma. */
const watch = new Map<string, number>();
/** Hasta qué ganancia ya se miraron los nombres de servicios con llamadas pagadas. */
let earningsSeen = 0;
/** Descripciones vistas, para el documento público. */
const descriptions = new Map<string, string>();

/** Tests: olvida lo que este módulo guarda en memoria. */
export function resetIdentityMemory(): void {
  watch.clear();
  earningsSeen = 0;
  descriptions.clear();
}

/**
 * Busca servicios sin identidad y servicios que cambiaron de dueño. Los nombres salen de tres
 * sitios, porque ninguno está completo: los publicados desde el panel (`user_agents`), los que
 * tienen llamadas pagadas (`agent_earnings`) y el catálogo del backend. Cada nombre nuevo se
 * confirma con el registro antes de crear nada.
 */
export async function syncIdentities(): Promise<{ created: number; replaced: number }> {
  const out = { created: 0, replaced: 0 };
  const t = nowS();

  const hints = new Map<string, RegisteredService>();
  try {
    for (const a of await sources.catalog()) {
      hints.set(a.service, a);
      if (a.description) descriptions.set(a.service, a.description);
    }
  } catch (err) {
    console.log('[identidad] el catálogo no respondió; sigo con lo demás:', firstLine(err));
  }

  const names = new Set<string>(hints.keys());
  for (const r of (await db.prepare('SELECT service FROM user_agents').all()) as Array<{ service: string }>) names.add(r.service);
  const paid = (await db
    .prepare('SELECT service, MAX(id) AS last FROM agent_earnings WHERE id > ? GROUP BY service')
    .all(earningsSeen)) as Array<{ service: string; last: number }>;
  for (const r of paid) {
    names.add(r.service);
    earningsSeen = Math.max(earningsSeen, Number(r.last));
  }

  const current = new Map<string, string>();
  for (const r of (await db.prepare('SELECT service, owner FROM service_identities WHERE superseded_at IS NULL').all()) as Array<{
    service: string;
    owner: string;
  }>) {
    current.set(r.service, r.owner);
  }

  for (const name of names) {
    // Los servicios externos (`ext:`) no están en el registro ni tienen dueño en Kiba.
    if (!name || name.startsWith(EXTERNAL_PREFIX)) continue;
    const owner = current.get(name);
    if (owner === undefined) {
      if (!watch.has(name)) watch.set(name, 0);
    } else {
      // Ya tiene identidad. Solo se mira ahora si el catálogo dice que el dueño es otro; lo demás
      // lo revisa `maintainIdentities` cada día.
      const hint = hints.get(name);
      if (hint && hint.owner !== owner) watch.set(name, 0);
    }
  }

  let checks = 0;
  for (const [name, at] of [...watch]) {
    if (at > t) continue;
    if (checks++ >= MAX_CHECKS_PER_RUN) break;
    let found: RegisteredService | null;
    try {
      found = await sources.fetch(name);
    } catch (err) {
      console.log(`[identidad] no se pudo leer ${name} del registro; se reintenta:`, firstLine(err));
      continue;
    }
    if (!found || !validAddress(found.owner)) {
      // No está en el registro (un servicio de demostración, o dado de baja): se vuelve a mirar más tarde.
      watch.set(name, t + ABSENT_RETRY_S);
      continue;
    }
    if (found.description) descriptions.set(name, found.description);
    const r = await ensureIdentity({ ...found, service: name });
    watch.delete(name);
    if (r === 'created') out.created++;
    if (r === 'replaced') out.replaced++;
  }
  return out;
}

// ─── 2. Avanzar: registrar, transferir, enlazar ─────────────────────────────

const clearPending = (id: number, hash: string) =>
  db
    .prepare(
      `UPDATE service_identities SET pending_xdr = NULL, pending_hash = NULL, pending_expires = NULL, pending_sent_at = NULL
       WHERE id = ? AND pending_hash = ?`,
    )
    .run(id, hash);

async function saveRegistered(id: number, agentId: number, hash: string): Promise<number> {
  await db
    .prepare(
      `UPDATE service_identities
       SET agent_id = ?, register_tx = ?, status = 'registered', error = NULL,
           pending_xdr = NULL, pending_hash = NULL, pending_expires = NULL, pending_sent_at = NULL
       WHERE id = ? AND status = 'pending'`,
    )
    .run(agentId, hash, id);
  return agentId;
}

/**
 * Busca entre las identidades recientes la que Kiba registró con esa dirección. Solo vale si
 * Kiba sigue siendo su dueña y su wallet: eso únicamente pasa cuando la registró Kiba y todavía
 * no la transfirió, así que nadie puede colar una identidad ajena.
 */
async function findRegistered(uri: string): Promise<number | null> {
  const c = getChain();
  const total = await c.totalAgents();
  for (let id = total - 1; id >= 0 && id >= total - SCAN_LIMIT; id--) {
    if ((await c.agentUri(id)) !== uri) continue;
    if ((await c.ownerOf(id)) === c.kiba() && (await c.agentWallet(id)) === c.kiba()) return id;
  }
  return null;
}

/**
 * Registra la identidad de una fila. Devuelve su agent_id, o null si todavía no se sabe (el
 * registro sigue en camino, o lo lleva otro proceso).
 *
 * De un registro enviado solo se sale por tres puertas: entró, falló, o venció sin entrar. Un
 * error al enviar no dice nada (la transacción pudo entrar igual), así que nunca se decide por él.
 */
async function register(r: IdentityRow): Promise<number | null> {
  const c = getChain();
  if (r.pending_hash) {
    const hash = r.pending_hash;
    let o = await c.registerOutcome(hash);
    if (o.status === 'not_found' && o.latestLedgerTime <= Number(r.pending_expires)) {
      // Todavía puede entrar. Reenviar la MISMA transacción firmada no crea otra identidad.
      await c.submit(r.pending_xdr!).catch(() => undefined);
      o = await c.registerOutcome(hash);
      if (o.status === 'not_found') return null;
    }
    if (o.status === 'success') return saveRegistered(r.id, o.agentId, hash);
    if (o.status === 'not_found' && o.oldestLedgerTime > Number(r.pending_sent_at)) {
      // Pasó tanto tiempo que el RPC ya no recuerda las transacciones de entonces: «no la tengo»
      // no prueba que no haya entrado. Se busca la identidad por su dirección, que es única.
      const found = await findRegistered(identityUri(r.uri_key));
      if (found != null) return saveRegistered(r.id, found, hash);
    }
    // Falló, o venció sin entrar: ya no puede entrar nunca y se puede registrar de nuevo.
    await clearPending(r.id, hash);
  }
  if (r.superseded_at != null) {
    await db.prepare(`UPDATE service_identities SET status = 'cancelled' WHERE id = ? AND status = 'pending' AND pending_hash IS NULL`).run(r.id);
    return null;
  }

  const signed = await c.buildRegister(identityUri(r.uri_key));
  const claimed = await db
    .prepare(
      `UPDATE service_identities SET pending_xdr = ?, pending_hash = ?, pending_expires = ?, pending_sent_at = ?, registrar = ?
       WHERE id = ? AND status = 'pending' AND pending_hash IS NULL`,
    )
    .run(signed.xdr, signed.hash, signed.expiresAt, nowS(), c.kiba(), r.id);
  // Otro proceso guardó su registro primero: lo lleva él.
  if (claimed.changes === 0) return null;
  await c.submit(signed.xdr);
  const o = await c.registerOutcome(signed.hash);
  if (o.status === 'success') return saveRegistered(r.id, o.agentId, signed.hash);
  if (o.status === 'failed') throw new Error(`el registro ${signed.hash} falló en la red`);
  return null;
}

async function transfer(r: IdentityRow, agentId: number): Promise<void> {
  const c = getChain();
  const owner = await c.ownerOf(agentId);
  if (owner == null) throw new Error(`la identidad ${agentId} no aparece en 8004`);
  // La registró una clave anterior del reporter y sigue en sus manos: la clave de ahora no puede
  // transferirla, y darla por entregada dejaría al publicador sin su identidad.
  const registrar = (
    (await db.prepare('SELECT registrar FROM service_identities WHERE id = ?').get(r.id)) as { registrar: string | null } | undefined
  )?.registrar;
  if (registrar && registrar !== c.kiba() && owner === registrar && r.owner !== registrar) {
    throw new Error(`la identidad ${agentId} la tiene la clave anterior del reporter (${registrar}): hay que transferirla con esa clave`);
  }
  let hash: string | null = null;
  // Si ya no es de Kiba, la transferencia entró antes (o el publicador ya la movió): nada que hacer.
  // Si el dueño del servicio es la propia clave de Kiba, no hay a quién transferirla.
  if (owner === c.kiba() && r.owner !== c.kiba()) hash = await c.transfer(agentId, r.owner);
  await db
    .prepare(`UPDATE service_identities SET status = 'transferred', transfer_tx = COALESCE(?, transfer_tx), error = NULL WHERE id = ? AND status = 'registered'`)
    .run(hash, r.id);
}

async function link(r: IdentityRow, agentId: number): Promise<void> {
  const c = getChain();
  // Se vuelve a leer la fila: si mientras tanto el servicio cambió de dueño, esta ya no se enlaza.
  const fresh = (await db.prepare('SELECT since, superseded_at FROM service_identities WHERE id = ?').get(r.id)) as
    | { since: number; superseded_at: number | null }
    | undefined;
  if (!fresh || fresh.superseded_at != null) return;
  let since = Number(fresh.since);
  const cur = await c.linked(r.service);
  let hash: string | null = null;
  if (!(cur && cur.agentId === agentId && cur.since === since)) {
    if (cur?.since != null && cur.since > since) {
      // El contrato ya tiene una semana posterior (por ejemplo, tras restaurar la base de datos):
      // la semana no retrocede, así que se adopta la del contrato.
      since = cur.since;
      await db.prepare('UPDATE service_identities SET since = ? WHERE id = ?').run(since, r.id);
    }
    hash = await c.link(r.service, agentId, since);
  }
  const t = nowS();
  await db
    .prepare(
      `UPDATE service_identities SET status = 'linked', link_tx = COALESCE(?, link_tx), error = NULL, checked_at = ?,
              kept_alive_at = COALESCE(kept_alive_at, ?)
       WHERE id = ? AND status = 'transferred' AND superseded_at IS NULL`,
    )
    .run(hash, t, t, r.id);
}

async function advance(r: IdentityRow): Promise<void> {
  let agentId = r.agent_id;
  let status = r.status;
  if (status === 'pending') {
    agentId = await register(r);
    if (agentId == null) return;
    status = 'registered';
  }
  if (agentId == null) throw new Error(`la fila ${r.id} está en «${status}» sin agent_id`);
  if (status === 'registered') {
    await transfer(r, agentId);
    status = 'transferred';
  }
  // Una identidad reemplazada se entrega a su dueño, pero ya no se enlaza al servicio.
  if (status === 'transferred' && r.superseded_at == null) await link(r, agentId);
}

/**
 * Lleva cada identidad sin terminar al siguiente paso. Las que más han fallado van al final,
 * para que una fila atascada no les quite el turno a las demás. Devuelve cuántas quedaron enlazadas.
 */
export async function advanceIdentities(): Promise<{ linked: number; failed: number }> {
  const rows = (
    (await db
      .prepare(
        `SELECT * FROM service_identities
         WHERE status IN ('pending', 'registered') OR (status = 'transferred' AND superseded_at IS NULL)
         ORDER BY attempts, id LIMIT ?`,
      )
      .all(MAX_PER_RUN)) as Array<Record<string, unknown>>
  ).map(toRow);
  const out = { linked: 0, failed: 0 };
  for (const r of rows) {
    try {
      await advance(r);
      const now = (await db.prepare('SELECT status FROM service_identities WHERE id = ?').get(r.id)) as { status: string } | undefined;
      if (now?.status === 'linked') out.linked++;
    } catch (err) {
      out.failed++;
      console.error(`[identidad] ${r.service} (fila ${r.id}):`, firstLine(err));
      await db.prepare('UPDATE service_identities SET error = ?, attempts = attempts + 1 WHERE id = ?').run(firstLine(err), r.id);
    }
  }
  return out;
}

// ─── 3. Mantener: cambios de dueño, enlaces perdidos y vigencia ─────────────

/**
 * Revisa las identidades ya enlazadas que llevan más de un día sin mirarse:
 *   - si el servicio cambió de dueño, crea la identidad del dueño nuevo (DR-16);
 *   - si el contrato de uso ya no tiene este enlace, lo deja para volver a enlazar;
 *   - cada 30 días renueva su vigencia en el contrato de uso y en 8004, mientras el servicio siga
 *     en el registro. Sin esto, una identidad sin movimiento se archiva en la red a los 120 días
 *     (no se pierde, pero hay que restaurarla). La renovación en 8004 tiene un tope de costo.
 */
export async function maintainIdentities(): Promise<{ replaced: number; relinked: number; keptAlive: number }> {
  const out = { replaced: 0, relinked: 0, keptAlive: 0 };
  const t = nowS();
  const c = getChain();
  const rows = (
    (await db
      .prepare(
        `SELECT * FROM service_identities
         WHERE superseded_at IS NULL AND status = 'linked' AND (checked_at IS NULL OR checked_at <= ?)
         ORDER BY checked_at NULLS FIRST, id LIMIT ?`,
      )
      .all(t - RECHECK_S, MAX_CHECKS_PER_RUN)) as Array<Record<string, unknown>>
  ).map(toRow);
  for (const r of rows) {
    try {
      const found = await sources.fetch(r.service);
      if (found && validAddress(found.owner) && found.owner !== r.owner) {
        if ((await ensureIdentity({ ...found, service: r.service })) === 'replaced') out.replaced++;
        continue;
      }
      const cur = await c.linked(r.service);
      if (!cur || cur.agentId !== r.agent_id || cur.since !== r.since) {
        await db.prepare(`UPDATE service_identities SET status = 'transferred', checked_at = ? WHERE id = ? AND status = 'linked'`).run(t, r.id);
        out.relinked++;
        continue;
      }
      let note: string | null = null;
      if (found && (r.kept_alive_at ?? r.created_at) <= t - KEEP_ALIVE_S) {
        // Repetir el mismo enlace no cambia nada y renueva su vigencia en el contrato de uso.
        await c.link(r.service, r.agent_id!, r.since);
        let keptAt = t;
        try {
          await c.extendTtl(r.agent_id!, KEEP_ALIVE_MAX_FEE_XLM);
          out.keptAlive++;
        } catch (err) {
          if (!(err instanceof FeeTooHighError)) throw err;
          // Salió cara (8004 tiene por vencer su propio contrato): no se paga. Una identidad que
          // llegue a archivarse no se pierde; la red la restaura cuando alguien vuelve a usarla.
          note = firstLine(err);
          console.log(`[identidad] ${r.service}: ${note}`);
          keptAt = t - KEEP_ALIVE_S + EXPENSIVE_RETRY_S;
        }
        await db.prepare('UPDATE service_identities SET kept_alive_at = ? WHERE id = ?').run(keptAt, r.id);
      }
      await db.prepare('UPDATE service_identities SET checked_at = ?, error = ? WHERE id = ?').run(t, note, r.id);
    } catch (err) {
      console.error(`[identidad] revisión de ${r.service} (fila ${r.id}):`, firstLine(err));
      await db.prepare('UPDATE service_identities SET error = ? WHERE id = ?').run(firstLine(err), r.id);
    }
  }
  return out;
}

let running = false;
/**
 * Trabajo periódico: mira el registro, avanza lo pendiente y mantiene lo enlazado. Una pasada a
 * la vez. Cada parte va por su cuenta: si una falla, las otras corren igual.
 */
export async function runIdentityJob(): Promise<void> {
  if (!identityEnabled() || running) return;
  running = true;
  try {
    for (const [name, step] of [
      ['buscar servicios', syncIdentities],
      ['avanzar', advanceIdentities],
      ['mantener', maintainIdentities],
    ] as const) {
      await step().catch((err: unknown) => console.error(`[identidad] falló «${name}»:`, firstLine(err)));
    }
  } finally {
    running = false;
  }
}

// ─── Lecturas ───────────────────────────────────────────────────────────────

export interface ServiceIdentity {
  service: string;
  owner: string;
  agentId: number | null;
  since: number;
  status: IdentityStatus;
}

/** La identidad vigente de un servicio; null si todavía no tiene. */
export async function getServiceIdentity(service: string): Promise<ServiceIdentity | null> {
  const r = (await db
    .prepare('SELECT service, owner, agent_id, since, status FROM service_identities WHERE service = ? AND superseded_at IS NULL')
    .get(service)) as Record<string, unknown> | undefined;
  if (!r) return null;
  return { service: String(r.service), owner: String(r.owner), agentId: num(r.agent_id), since: Number(r.since), status: r.status as IdentityStatus };
}

/**
 * El documento público de una identidad: lo que devuelve su `agent_uri`. Sigue el formato de
 * registro de ERC-8004 (nombre, descripción, servicios, registros), con un bloque `kiba` que
 * dice de qué servicio es y dónde están sus contadores. null si la clave no existe.
 */
export async function registrationDocument(uriKey: string): Promise<Record<string, unknown> | null> {
  if (!/^[0-9a-f]{8,64}$/.test(uriKey)) return null;
  const row = (await db.prepare('SELECT * FROM service_identities WHERE uri_key = ?').get(uriKey)) as Record<string, unknown> | undefined;
  if (!row) return null;
  const r = toRow(row);
  let network = 'testnet';
  try {
    if (resolveChainConfig().networkPassphrase.startsWith('Public Global')) network = 'pubnet';
  } catch {
    /* sin red configurada: se queda en testnet */
  }
  const registry = process.env.KIBA_8004_IDENTITY_ID;
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: r.service,
    description: descriptions.get(r.service) ?? `Servicio «${r.service}» publicado en Kiba.`,
    services: [{ name: 'MCP', endpoint: `${PUBLIC_URL}/mcp` }],
    // Falso cuando el servicio cambió de dueño y esta identidad ya no es la suya.
    active: r.superseded_at == null,
    registrations: r.agent_id != null && registry ? [{ agentId: r.agent_id, agentRegistry: `stellar:${network}:${registry}` }] : [],
    supportedTrust: ['reputation'],
    kiba: {
      service: r.service,
      owner: r.owner,
      // Semana (timestamp / 604800) desde la que cuenta la reputación de esta identidad.
      since: r.since,
      sinceDate: new Date(r.since * WEEK_SECS * 1000).toISOString().slice(0, 10),
      usageContract: process.env.KIBA_USAGE_CONTRACT_ID ?? null,
    },
  };
}
