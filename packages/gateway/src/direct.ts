/**
 * Calificaciones hechas directo en Stellar 8004, sin pasar por Kiba (D2 del Instaward 1, DR-19).
 *
 * El registro de reputación de 8004 es abierto: cualquiera puede calificar o revocar llamando al
 * contrato con su wallet. Para que el puntaje del catálogo sea el mismo que saca cualquiera
 * leyendo la cadena, el gateway tiene que ver también esas calificaciones. Lo hace de dos formas:
 *
 *   - Eventos. El contrato emite `new_feedback` y `feedback_revoked`, con la transacción y la
 *     fecha de su ledger. Una sola consulta al RPC trae los de todos los servicios, y se sigue
 *     desde donde quedó la pasada anterior. Así una revocación se nota en minutos.
 *   - Repaso. El RPC guarda los eventos unos 7 días. Si el gateway estuvo caído más que eso, o
 *     por si un evento se perdió, una vez al día se recorre cada identidad con
 *     `get_clients_paginated`, `get_last_index` y `read_feedback`. Lo que aparezca ahí no trae
 *     transacción ni fecha: se fecha en el momento en que Kiba lo vio.
 *
 * Solo se guardan las calificaciones que vienen en el formato de Kiba (`kiba` / `utilidad`, valor
 * 100 o 0, sin decimales). Cualquier otra cosa escrita en 8004 se ve en la cadena pero no entra
 * al puntaje. Que una calificación guardada cuente o no lo decide la fórmula, con las mismas
 * reglas de siempre (DR-04): que quien la firmó haya pagado al menos una llamada, que sea la
 * última de esa wallet y que la wallet no esté entre las que no cuentan.
 *
 * Todo son lecturas: no se envía ninguna transacción ni se paga comisión.
 *
 * Se activa con KIBA_8004_REPUTATION_ID y KIBA_8004_IDENTITY_ID. `KIBA_DIRECT=off` lo apaga.
 */
import { Account, Contract, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';
import { db } from './db';
import { RATING_TAG1, RATING_TAG2 } from './ratings';
import { firstLine } from './reporter';

/** Cada cuánto se repasa una identidad completa. */
const SWEEP_EVERY_S = (Number(process.env.KIBA_DIRECT_SWEEP_HOURS) || 24) * 3600;
/** Lecturas de contrato que puede gastar el repaso en una pasada. */
const maxReads = () => Number(process.env.KIBA_DIRECT_MAX_READS) || 300;
/** Consultas de eventos por pasada: cada una recorre hasta 10.000 ledgers. */
const MAX_HOPS = 40;
/** Eventos por consulta. */
const PAGE_EVENTS = 200;
/** Clientes por página del repaso. */
const PAGE_CLIENTS = 50;
/** Margen sobre el ledger más viejo del RPC al empezar de cero, para no pedir uno que ya salió. */
const START_MARGIN = 20;

const nowS = () => Math.floor(Date.now() / 1000);

// ─── Acceso a 8004 (inyectable en tests) ────────────────────────────────────

export interface FeedbackEvent {
  kind: 'new' | 'revoked';
  ledger: number;
  /** Cuándo cerró el ledger, en segundos. */
  at: number;
  txHash: string;
  agentId: number;
  client: string;
  index: number;
  /** Solo en `new`. */
  tag1?: string;
  tag2?: string;
  value?: bigint;
  decimals?: number;
}

export interface EventPage {
  events: FeedbackEvent[];
  /** Desde dónde seguir. */
  cursor: string;
  latestLedger: number;
}

export interface ChainFeedback {
  value: bigint;
  decimals: number;
  tag1: string;
  tag2: string;
  revoked: boolean;
}

export interface DirectChain {
  /** Los ledgers que el RPC tiene guardados ahora. */
  range(): Promise<{ oldest: number; latest: number }>;
  /** Eventos del registro de reputación, en orden: desde un ledger o desde donde quedó un cursor. */
  events(from: { cursor: string } | { start: number }): Promise<EventPage>;
  /** Wallets que han calificado una identidad, por páginas. */
  clients(agentId: number, start: number, limit: number): Promise<string[]>;
  /** Cuántas calificaciones lleva esa wallet sobre esa identidad (se numeran desde 1). */
  lastIndex(agentId: number, client: string): Promise<number>;
  /** Una calificación; null si 8004 no la tiene. */
  feedback(agentId: number, client: string, index: number): Promise<ChainFeedback | null>;
}

/** El ledger al que apunta un cursor de eventos del RPC (`<toid>-<n>`; el ledger son los 32 bits altos del toid). */
export function cursorLedger(cursor: string): number {
  try {
    return Number(BigInt(cursor.split('-')[0]) >> 32n);
  } catch {
    return 0;
  }
}

/** Un cursor que apunta al final de un ledger, con la forma que usa el RPC. Para tests. */
export function cursorAt(ledger: number): string {
  return `${(BigInt(ledger) << 32n).toString().padStart(19, '0')}-4294967295`;
}

/** Cuenta cualquiera, solo para simular lecturas: no firma ni envía nada. */
const READ_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

class StellarDirectChain implements DirectChain {
  private readonly cfg = resolveChainConfig();
  private readonly server = new rpc.Server(this.cfg.rpcUrl);
  private readonly contractId = process.env.KIBA_8004_REPUTATION_ID!;
  private readonly reputation = new Contract(this.contractId);

  // Las consultas de eventos van directo por JSON-RPC: solo hacen falta campos sencillos y así no
  // dependen de que la librería conozca todos los tipos del protocolo que corre la red.
  private async call<T>(method: string, params?: unknown): Promise<T> {
    const res = await fetch(this.cfg.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`el RPC respondió ${res.status} a ${method}`);
    const body = (await res.json()) as { result?: T; error?: { message?: string } };
    if (body.error || body.result === undefined) throw new Error(`${method}: ${body.error?.message ?? 'respuesta vacía'}`);
    return body.result;
  }

  async range(): Promise<{ oldest: number; latest: number }> {
    const h = await this.call<{ oldestLedger: number; latestLedger: number }>('getHealth');
    return { oldest: Number(h.oldestLedger), latest: Number(h.latestLedger) };
  }

  async events(from: { cursor: string } | { start: number }): Promise<EventPage> {
    const r = await this.call<{ events: Array<Record<string, unknown>>; cursor: string; latestLedger: number }>('getEvents', {
      ...('start' in from ? { startLedger: from.start } : {}),
      filters: [{ type: 'contract', contractIds: [this.contractId] }],
      pagination: { ...('cursor' in from ? { cursor: from.cursor } : {}), limit: PAGE_EVENTS },
    });
    const events: FeedbackEvent[] = [];
    for (const raw of r.events ?? []) {
      const e = parseEvent(raw);
      if (e) events.push(e);
    }
    return { events, cursor: String(r.cursor), latestLedger: Number(r.latestLedger) };
  }

  private async read(fn: string, args: xdr.ScVal[]): Promise<unknown | undefined> {
    const tx = new TransactionBuilder(new Account(READ_SOURCE, '0'), { fee: '100', networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(this.reputation.call(fn, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      // El contrato responde con un error propio cuando no tiene lo que se pide.
      if (/Error\(Contract, #\d+\)/.test(sim.error)) return undefined;
      throw new Error(`no se pudo leer ${fn}: ${firstLine(sim.error)}`);
    }
    if (!sim.result) throw new Error(`no se pudo leer ${fn}: sin resultado`);
    return scValToNative(sim.result.retval);
  }

  async clients(agentId: number, start: number, limit: number): Promise<string[]> {
    const r = await this.read('get_clients_paginated', [xdr.ScVal.scvU32(agentId), xdr.ScVal.scvU32(start), xdr.ScVal.scvU32(limit)]);
    return Array.isArray(r) ? r.map(String) : [];
  }

  async lastIndex(agentId: number, client: string): Promise<number> {
    const r = await this.read('get_last_index', [xdr.ScVal.scvU32(agentId), nativeToScVal(client, { type: 'address' })]);
    return r === undefined ? 0 : Number(r);
  }

  async feedback(agentId: number, client: string, index: number): Promise<ChainFeedback | null> {
    const r = (await this.read('read_feedback', [
      xdr.ScVal.scvU32(agentId),
      nativeToScVal(client, { type: 'address' }),
      nativeToScVal(BigInt(index), { type: 'u64' }),
    ])) as Record<string, unknown> | undefined;
    if (!r || typeof r !== 'object') return null;
    return {
      value: BigInt(r.value as bigint),
      decimals: Number(r.value_decimals),
      tag1: String(r.tag1 ?? ''),
      tag2: String(r.tag2 ?? ''),
      revoked: r.is_revoked === true,
    };
  }
}

/** Un evento del RPC, ya leído; null si no es de los que interesan o viene mal formado. */
export function parseEvent(raw: Record<string, unknown>): FeedbackEvent | null {
  try {
    if (raw.inSuccessfulContractCall === false) return null;
    const topics = (raw.topic as string[]).map((t) => scValToNative(xdr.ScVal.fromXDR(t, 'base64')) as unknown);
    const name = String(topics[0]);
    if (name !== 'new_feedback' && name !== 'feedback_revoked') return null;
    const at = Math.floor(Date.parse(String(raw.ledgerClosedAt)) / 1000);
    const base = { ledger: Number(raw.ledger), at, txHash: String(raw.txHash), agentId: Number(topics[1]), client: String(topics[2]) };
    if (!Number.isFinite(at) || !Number.isInteger(base.agentId) || !/^[0-9a-f]{64}$/.test(base.txHash)) return null;
    if (name === 'feedback_revoked') {
      const index = Number(topics[3]);
      return Number.isInteger(index) && index > 0 ? { kind: 'revoked', ...base, index } : null;
    }
    const v = scValToNative(xdr.ScVal.fromXDR(String(raw.value), 'base64')) as Record<string, unknown>;
    const index = Number(v.feedback_index);
    if (!Number.isInteger(index) || index <= 0) return null;
    return { kind: 'new', ...base, index, tag1: String(topics[3] ?? ''), tag2: String(v.tag2 ?? ''), value: BigInt(v.value as bigint), decimals: Number(v.value_decimals) };
  } catch {
    return null;
  }
}

let chain: DirectChain | null = null;
let injected = false;
function getChain(): DirectChain {
  return (chain ??= new StellarDirectChain());
}
/** Tests: sustituye el acceso a 8004 (null = la red). */
export function setDirectChain(c: DirectChain | null): void {
  chain = c;
  injected = c != null;
}

/** ¿Se leen las calificaciones directas? Hacen falta los dos contratos de 8004. */
export function directEnabled(): boolean {
  if ((process.env.KIBA_DIRECT || '').toLowerCase() === 'off') return false;
  return injected || Boolean(process.env.KIBA_8004_REPUTATION_ID && process.env.KIBA_8004_IDENTITY_ID);
}

// ─── Qué cuenta como una calificación de Kiba ───────────────────────────────

/** El pulgar de una calificación en el formato de Kiba (1 arriba, 0 abajo); null si viene en otro formato. */
export function thumbOf(f: { tag1?: string; tag2?: string; value?: bigint; decimals?: number }): 0 | 1 | null {
  if (f.tag1 !== RATING_TAG1 || f.tag2 !== RATING_TAG2 || f.decimals !== 0) return null;
  if (f.value === 100n) return 1;
  if (f.value === 0n) return 0;
  return null;
}

/** El servicio de Kiba al que pertenece una identidad de 8004, si es de alguno. */
async function serviceOf(agentId: number, cache: Map<number, string | null>): Promise<string | null> {
  if (cache.has(agentId)) return cache.get(agentId)!;
  const r = (await db.prepare(`SELECT service FROM service_identities WHERE agent_id = ? AND status = 'linked' ORDER BY created_at DESC LIMIT 1`).get(agentId)) as
    | { service: string }
    | undefined;
  const service = r?.service ?? null;
  cache.set(agentId, service);
  return service;
}

// ─── Lo que hizo Kiba no es directo ─────────────────────────────────────────

/**
 * Una calificación hecha por Kiba puede verse primero como evento (si el gateway todavía no la
 * había anotado como confirmada). Cuando ya está anotada, la copia «directa» sobra: se le pasan
 * a la de Kiba el número, la fecha y la revocación que trajo el evento, y la copia se borra.
 */
async function mergeOwn(): Promise<number> {
  await db
    .prepare(
      `UPDATE service_ratings r SET feedback_index = d.feedback_index, landed_at = COALESCE(r.landed_at, d.landed_at),
              revoked_at = COALESCE(r.revoked_at, d.revoked_at)
       FROM direct_ratings d WHERE d.tx_hash IS NOT NULL AND r.tx_hash = d.tx_hash AND r.status = 'confirmed'`,
    )
    .run();
  const gone = await db
    .prepare(`DELETE FROM direct_ratings d USING service_ratings r WHERE d.tx_hash IS NOT NULL AND r.tx_hash = d.tx_hash AND r.status = 'confirmed'`)
    .run();
  return gone.changes;
}

// ─── Eventos ────────────────────────────────────────────────────────────────

export interface DirectRun {
  /** Eventos leídos en la pasada. */
  events: number;
  /** Calificaciones directas nuevas. */
  added: number;
  /** Calificaciones que pasaron a revocadas. */
  revoked: number;
  /** Lecturas de contrato que gastó el repaso. */
  reads: number;
  /** Identidades que el repaso terminó de recorrer. */
  swept: number;
  /** Si el RPC ya no tenía los eventos desde donde se había quedado la lectura. */
  gap: boolean;
}

async function onNew(e: FeedbackEvent, now: number, cache: Map<number, string | null>): Promise<boolean> {
  const service = await serviceOf(e.agentId, cache);
  if (!service) return false;
  const thumb = thumbOf(e);
  if (thumb === null) return false;
  // ¿La hizo Kiba? Entonces su transacción ya está anotada: el evento solo confirma número y fecha.
  const own = await db
    .prepare(`UPDATE service_ratings SET feedback_index = ?, landed_at = COALESCE(landed_at, ?) WHERE tx_hash = ? AND status = 'confirmed' RETURNING id`)
    .get(e.index, e.at, e.txHash);
  if (own) return false;
  // Si el repaso ya la había encontrado, ahora se le conocen la transacción y la fecha de verdad.
  const row = (await db
    .prepare(
      `INSERT INTO direct_ratings (agent_id, wallet, feedback_index, service, thumb, source, tx_hash, landed_at, seen_at)
       VALUES (?, ?, ?, ?, ?, 'event', ?, ?, ?)
       ON CONFLICT (agent_id, wallet, feedback_index) DO UPDATE SET
         source = 'event', tx_hash = EXCLUDED.tx_hash, landed_at = EXCLUDED.landed_at, seen_at = EXCLUDED.seen_at
         WHERE direct_ratings.tx_hash IS NULL
       RETURNING (xmax = 0) AS inserted`,
    )
    .get(e.agentId, e.client, e.index, service, thumb, e.txHash, e.at, now)) as { inserted: boolean } | undefined;
  if (row?.inserted) console.log(`[directas] calificación hecha directo en 8004 a ${service}: ${e.client.slice(0, 6)}… #${e.index}, transacción ${e.txHash}`);
  return Boolean(row?.inserted);
}

async function onRevoked(e: FeedbackEvent, now: number, cache: Map<number, string | null>): Promise<boolean> {
  if (!(await serviceOf(e.agentId, cache))) return false;
  const own = await db
    .prepare(
      `UPDATE service_ratings SET revoked_at = ?, chain_checked_at = ?
       WHERE agent_id = ? AND wallet = ? AND feedback_index = ? AND status = 'confirmed' AND revoked_at IS NULL`,
    )
    .run(now, now, e.agentId, e.client, e.index);
  const direct = await db
    .prepare(`UPDATE direct_ratings SET revoked_at = ?, chain_checked_at = ? WHERE agent_id = ? AND wallet = ? AND feedback_index = ? AND revoked_at IS NULL`)
    .run(now, now, e.agentId, e.client, e.index);
  const changed = own.changes + direct.changes > 0;
  if (changed) console.log(`[directas] calificación revocada en 8004: identidad ${e.agentId}, ${e.client.slice(0, 6)}… #${e.index}`);
  return changed;
}

function cursorName(): string {
  return `8004-reputacion:${process.env.KIBA_8004_REPUTATION_ID || 'prueba'}`;
}

async function readEvents(out: DirectRun, now: number): Promise<void> {
  const c = getChain();
  const name = cursorName();
  const saved = (await db.prepare('SELECT cursor FROM reputation_cursors WHERE name = ?').get(name)) as { cursor: string | null } | undefined;
  const range = await c.range();
  let from: { cursor: string } | { start: number };
  if (saved?.cursor && cursorLedger(saved.cursor) >= range.oldest) {
    from = { cursor: saved.cursor };
  } else {
    // Primera vez, o el RPC ya no guarda desde donde se había quedado: se empieza por lo más viejo que tenga.
    from = { start: Math.min(range.oldest + START_MARGIN, range.latest) };
    if (saved?.cursor) {
      out.gap = true;
      console.error(`[directas] el RPC ya no tiene los eventos desde el ledger ${cursorLedger(saved.cursor)} (guarda desde el ${range.oldest}): se repasan todas las identidades`);
    }
  }
  const cache = new Map<number, string | null>();
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const page = await c.events(from);
    for (const e of page.events) {
      out.events++;
      if (e.kind === 'new') {
        if (await onNew(e, now, cache)) out.added++;
      } else if (await onRevoked(e, now, cache)) {
        out.revoked++;
      }
    }
    // El cursor se guarda después de anotar la página: si el proceso se cae antes, la página se
    // vuelve a leer y no cambia nada (cada calificación se anota una sola vez).
    await db
      .prepare(
        `INSERT INTO reputation_cursors (name, cursor, ledger, gap_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET cursor = EXCLUDED.cursor, ledger = EXCLUDED.ledger,
           gap_at = COALESCE(EXCLUDED.gap_at, reputation_cursors.gap_at), updated_at = EXCLUDED.updated_at`,
      )
      .run(name, page.cursor, cursorLedger(page.cursor), out.gap ? now : null, now);
    const stuck = 'cursor' in from && from.cursor === page.cursor;
    from = { cursor: page.cursor };
    if (stuck || cursorLedger(page.cursor) >= page.latestLedger - 1) break;
  }
  // Con un hueco en los eventos, el repaso de todas las identidades toca ya.
  if (out.gap) await db.prepare('UPDATE direct_sweeps SET swept_at = NULL, next_start = 0').run();
}

// ─── Repaso ─────────────────────────────────────────────────────────────────

async function sweepClient(agentId: number, service: string, wallet: string, now: number, out: DirectRun, budget: () => boolean): Promise<boolean> {
  const c = getChain();
  out.reads++;
  const last = await c.lastIndex(agentId, wallet);
  const seen = Number(((await db.prepare('SELECT last_index FROM direct_seen WHERE agent_id = ? AND wallet = ?').get(agentId, wallet)) as { last_index: number | string } | undefined)?.last_index ?? 0);
  let done = seen;
  for (let index = seen + 1; index <= last; index++) {
    const known = await db
      .prepare(
        `SELECT 1 FROM service_ratings WHERE agent_id = ? AND wallet = ? AND feedback_index = ? AND status = 'confirmed'
         UNION ALL SELECT 1 FROM direct_ratings WHERE agent_id = ? AND wallet = ? AND feedback_index = ?`,
      )
      .get(agentId, wallet, index, agentId, wallet, index);
    if (!known) {
      if (!budget()) break;
      out.reads++;
      const fb = await c.feedback(agentId, wallet, index);
      const thumb = fb ? thumbOf({ tag1: fb.tag1, tag2: fb.tag2, value: fb.value, decimals: fb.decimals }) : null;
      if (fb && thumb !== null) {
        // Una de Kiba que quedó sin número (no se pudo leer al confirmarla) es esta misma: se completa.
        const own = await db
          .prepare(
            `UPDATE service_ratings SET feedback_index = ?, revoked_at = CASE WHEN ? THEN COALESCE(revoked_at, ?::bigint) ELSE revoked_at END
             WHERE id = (SELECT id FROM service_ratings WHERE agent_id = ? AND wallet = ? AND status = 'confirmed' AND feedback_index IS NULL AND thumb = ?
                         ORDER BY confirmed_at LIMIT 1)
             RETURNING id`,
          )
          .get(index, fb.revoked, now, agentId, wallet, thumb);
        if (!own) {
          const row = await db
            .prepare(
              `INSERT INTO direct_ratings (agent_id, wallet, feedback_index, service, thumb, source, tx_hash, landed_at, seen_at, revoked_at, chain_checked_at)
               VALUES (?, ?, ?, ?, ?, 'sweep', NULL, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING feedback_index`,
            )
            .get(agentId, wallet, index, service, thumb, now, now, fb.revoked ? now : null, now);
          if (row) {
            out.added++;
            console.log(`[directas] el repaso encontró una calificación a ${service} que no estaba anotada: ${wallet.slice(0, 6)}… #${index}`);
          }
        }
      }
    }
    done = index;
  }
  if (done > seen) {
    await db
      .prepare(
        `INSERT INTO direct_seen (agent_id, wallet, last_index) VALUES (?, ?, ?)
         ON CONFLICT (agent_id, wallet) DO UPDATE SET last_index = GREATEST(direct_seen.last_index, EXCLUDED.last_index)`,
      )
      .run(agentId, wallet, done);
  }
  return done >= last;
}

async function sweep(out: DirectRun, now: number): Promise<void> {
  const limit = maxReads();
  const budget = () => out.reads < limit;
  const rows = (await db
    .prepare(
      `SELECT i.agent_id, i.service, COALESCE(s.next_start, 0) AS next_start FROM service_identities i
       LEFT JOIN direct_sweeps s ON s.agent_id = i.agent_id
       WHERE i.superseded_at IS NULL AND i.status = 'linked' AND i.agent_id IS NOT NULL
         AND (s.swept_at IS NULL OR s.swept_at <= ? OR s.next_start > 0)
       ORDER BY s.swept_at NULLS FIRST, i.agent_id LIMIT 200`,
    )
    .all(now - SWEEP_EVERY_S)) as Array<{ agent_id: number | string; service: string; next_start: number | string }>;
  const c = getChain();
  for (const r of rows) {
    if (!budget()) return;
    const agentId = Number(r.agent_id);
    let start = Number(r.next_start);
    let finished = false;
    try {
      for (;;) {
        if (!budget()) break;
        out.reads++;
        const clients = await c.clients(agentId, start, PAGE_CLIENTS);
        let pageDone = true;
        for (const wallet of clients) {
          if (!budget() || !(await sweepClient(agentId, r.service, wallet, now, out, budget))) {
            pageDone = false;
            break;
          }
        }
        if (!pageDone) break;
        if (clients.length < PAGE_CLIENTS) {
          finished = true;
          break;
        }
        start += clients.length;
      }
    } catch (err) {
      console.log(`[directas] no se terminó de repasar la identidad ${agentId}:`, firstLine(err));
    }
    // Si no alcanzó, la pasada siguiente sigue desde la misma página de clientes.
    await db
      .prepare(
        `INSERT INTO direct_sweeps (agent_id, next_start, swept_at) VALUES (?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET next_start = EXCLUDED.next_start, swept_at = COALESCE(EXCLUDED.swept_at, direct_sweeps.swept_at)`,
      )
      .run(agentId, finished ? 0 : start, finished ? now : null);
    if (finished) out.swept++;
  }
}

// ─── Trabajo periódico ──────────────────────────────────────────────────────

let running = false;
/**
 * Pone al día las calificaciones y revocaciones hechas directo en 8004. Si una parte falla (el RPC
 * no responde), la otra se hace igual y la pasada siguiente retoma donde quedó.
 */
export async function runDirectJob(now: number = nowS()): Promise<DirectRun> {
  const out: DirectRun = { events: 0, added: 0, revoked: 0, reads: 0, swept: 0, gap: false };
  if (!directEnabled() || running) return out;
  running = true;
  try {
    await mergeOwn();
    await readEvents(out, now).catch((err: unknown) => console.error('[directas] no se leyeron los eventos de 8004:', firstLine(err)));
    await sweep(out, now).catch((err: unknown) => console.error('[directas] no se pudo repasar 8004:', firstLine(err)));
    await mergeOwn();
    return out;
  } finally {
    running = false;
  }
}

/**
 * Revisa en 8004 si alguna calificación directa que sigue contando fue revocada, por si su evento
 * se perdió. Mira las que llevan más tiempo sin revisar. Devuelve los servicios con alguna recién
 * revocada.
 */
export async function checkDirectRevocations(limit = 50, recheckSeconds = 6 * 3600): Promise<string[]> {
  if (!directEnabled()) return [];
  const now = nowS();
  const rows = (await db
    .prepare(
      `SELECT d.agent_id, d.wallet, d.feedback_index, d.service FROM direct_ratings d
       JOIN service_identities i ON i.service = d.service AND i.superseded_at IS NULL AND i.agent_id = d.agent_id
       WHERE d.revoked_at IS NULL AND d.seen_at > ? AND (d.chain_checked_at IS NULL OR d.chain_checked_at <= ?)
       ORDER BY d.chain_checked_at NULLS FIRST, d.agent_id, d.wallet, d.feedback_index LIMIT ?`,
    )
    .all(now - 91 * 86_400, now - recheckSeconds, limit)) as Array<{ agent_id: number | string; wallet: string; feedback_index: number | string; service: string }>;
  const services = new Set<string>();
  for (const r of rows) {
    try {
      const fb = await getChain().feedback(Number(r.agent_id), r.wallet, Number(r.feedback_index));
      const revoked = fb?.revoked === true;
      await db
        .prepare(
          `UPDATE direct_ratings SET chain_checked_at = ?, revoked_at = CASE WHEN ? THEN ?::bigint ELSE revoked_at END
           WHERE agent_id = ? AND wallet = ? AND feedback_index = ?`,
        )
        .run(now, revoked, now, r.agent_id, r.wallet, r.feedback_index);
      if (revoked) services.add(r.service);
    } catch (err) {
      console.log(`[directas] no se pudo revisar en 8004 la calificación de ${r.wallet.slice(0, 6)}… #${r.feedback_index}:`, firstLine(err));
    }
  }
  return [...services];
}
