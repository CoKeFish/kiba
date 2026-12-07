/**
 * Contadores de uso on-chain (D2 del Instaward 1): lleva al contrato `kiba-usage`
 * (packages/contracts-usage) las llamadas pagadas y los reembolsos de cada servicio.
 *
 * Este módulo solo LEE las tablas de liquidación (agent_earnings, earning_holds, settlements,
 * claims); no cambia cómo se cobra ni cómo se paga. Trabaja en dos pasos:
 *
 *   1. Armar. Por cada retención ya fondeada (o anulada) y cada pago hecho con `pay()`, guarda
 *      el lote completo en `usage_batches`; por cada reclamo aceptado, una fila en
 *      `usage_refunds`. Todo en la misma transacción que marca las ganancias como contadas.
 *   2. Enviar. Manda lo pendiente al contrato, firmado con la clave del reporter.
 *
 * Como el lote se guarda antes de enviarlo y su número sale del id de la fila de origen
 * (DR-14), un reintento manda exactamente lo mismo: si ya había entrado, el contrato lo rechaza
 * por repetido y aquí se da por enviado. Nada se cuenta dos veces.
 *
 * El lote lleva el monto COMPLETO de cada llamada, devuelta o no; las devoluciones van aparte
 * con `record_refund` (DR-13). Cada entrada lleva la semana de sus llamadas (DR-11).
 *
 * Variables: KIBA_USAGE_CONTRACT_ID (el contrato) y KIBA_USAGE_REPORTER_SECRET (la clave que
 * escribe en él; una cuenta aparte de la tesorería, con XLM para las comisiones).
 */
import { createHash } from 'node:crypto';
import { Address, Contract, Keypair, StrKey, TransactionBuilder, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';
import { db, withTransaction } from './db';
import { KIBA_PAY_REF } from './kiba-pay';
import { recordObservation } from './reputation';

/** Segundos de una semana. La semana de un instante es `timestamp / WEEK_SECS`, igual que en el contrato. */
export const WEEK_SECS = 7 * 24 * 60 * 60;
/** Límites del contrato (packages/contracts-usage/src/lib.rs). */
export const MAX_ENTRIES = 90;
export const MAX_WEEKS = 8;
/** Lotes y reembolsos que se envían como mucho en una pasada. */
const MAX_PER_RUN = Number(process.env.KIBA_USAGE_MAX_PER_RUN) || 25;

export const weekOf = (unixSeconds: number): number => Math.floor(unixSeconds / WEEK_SECS);

// ─── Número de lote (DR-14) ─────────────────────────────────────────────────

export type BatchKind = 'hold' | 'pay';
const KIND_CODE: Record<BatchKind, bigint> = { hold: 1n, pay: 2n };
const MAX_REF = (1n << 40n) - 1n;
const MAX_PART = (1n << 16n) - 1n;

/**
 * El `batch_id` (u64) de un lote: tipo en los 8 bits altos, id de la fila de origen en los 40
 * siguientes y número de parte en los 16 bajos. Sale siempre igual para la misma fila y parte.
 */
export function batchIdOf(kind: BatchKind, refId: number, part: number): bigint {
  const ref = BigInt(refId);
  const p = BigInt(part);
  if (ref < 0n || ref > MAX_REF) throw new Error(`id fuera de rango para un lote: ${refId}`);
  if (p < 0n || p > MAX_PART) throw new Error(`parte fuera de rango para un lote: ${part}`);
  return (KIND_CODE[kind] << 56n) | (ref << 16n) | p;
}

/** Lo contrario de `batchIdOf`, para leer un número de lote visto en un explorador. */
export function parseBatchId(id: bigint): { kind: BatchKind | null; refId: number; part: number } {
  const code = id >> 56n;
  const kind = (Object.keys(KIND_CODE) as BatchKind[]).find((k) => KIND_CODE[k] === code) ?? null;
  return { kind, refId: Number((id >> 16n) & MAX_REF), part: Number(id & MAX_PART) };
}

// ─── Armar los lotes ────────────────────────────────────────────────────────

export interface BatchEntry {
  /** Wallet del cliente; null = llamadas de usuarios sin wallet vinculada. */
  client: string | null;
  week: number;
  calls: number;
  /** Unidades base, como texto (i128 en el contrato). */
  volume: string;
}

/** Una ganancia tal como entra a un lote. */
export interface CountedCall {
  earningId: number;
  callId: string | null;
  client: string | null;
  createdAt: number;
  amount: number;
}

export interface BatchPart {
  entries: BatchEntry[];
  calls: number;
  volume: bigint;
  callsHash: string;
  earningIds: number[];
}

const validClient = (a: string | null | undefined): string | null =>
  a && (StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a)) ? a : null;

/**
 * Parte las llamadas de una tanda en lotes que el contrato acepta: junta por cliente y semana,
 * ordena (semana, luego cliente; sin wallet primero) y corta cada MAX_ENTRIES entradas o
 * MAX_WEEKS semanas. El resultado depende solo de las llamadas, no del orden en que llegan.
 *
 * `callsHash` es el sha256 de los ids de las llamadas de esa parte, ordenados y separados por
 * salto de línea. El id es el de la llamada (`res_…`); una ganancia sin llamada usa `earning:<id>`.
 */
export function buildBatchParts(calls: CountedCall[]): BatchPart[] {
  const groups = new Map<string, { client: string | null; week: number; calls: CountedCall[] }>();
  for (const c of calls) {
    if (c.amount <= 0) continue; // el contrato cuenta llamadas pagadas
    const client = validClient(c.client);
    const week = weekOf(c.createdAt);
    const key = `${week}|${client ?? ''}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { client, week, calls: [] }));
    g.calls.push(c);
  }
  const sorted = [...groups.values()].sort(
    (a, b) => a.week - b.week || (a.client ?? '').localeCompare(b.client ?? '', 'en'),
  );

  const parts: BatchPart[] = [];
  let current: typeof sorted = [];
  let weeks = new Set<number>();
  const flush = () => {
    if (current.length === 0) return;
    const all = current.flatMap((g) => g.calls);
    const ids = all.map((c) => c.callId ?? `earning:${c.earningId}`).sort();
    parts.push({
      entries: current.map((g) => ({
        client: g.client,
        week: g.week,
        calls: g.calls.length,
        volume: g.calls.reduce((sum, c) => sum + BigInt(c.amount), 0n).toString(),
      })),
      calls: all.length,
      volume: all.reduce((sum, c) => sum + BigInt(c.amount), 0n),
      callsHash: createHash('sha256').update(ids.join('\n')).digest('hex'),
      earningIds: all.map((c) => c.earningId),
    });
    current = [];
    weeks = new Set();
  };
  for (const g of sorted) {
    if (current.length >= MAX_ENTRIES || (!weeks.has(g.week) && weeks.size >= MAX_WEEKS)) flush();
    current.push(g);
    weeks.add(g.week);
  }
  flush();
  return parts;
}

const nowS = () => Math.floor(Date.now() / 1000);

interface EarningForBatch {
  id: number;
  call_id: string | null;
  client: string | null;
  created_at: number;
  amount_lamports: number;
}

/** Guarda los lotes de una tanda y marca sus ganancias como contadas. Devuelve cuántos lotes creó. */
async function storeBatches(kind: BatchKind, refId: number, service: string, where: string): Promise<number> {
  return withTransaction(async (tx) => {
    // Dos procesos no arman la misma tanda: el segundo ya no encuentra ganancias sin contar.
    const rows = (await tx
      .prepare(
        `SELECT e.id, e.call_id, COALESCE(e.payer_address, u.spend_address) AS client, e.created_at, e.amount_lamports
         FROM agent_earnings e LEFT JOIN users u ON u.id = e.user_id
         WHERE ${where} AND e.usage_batch_id IS NULL
         ORDER BY e.id FOR UPDATE OF e`,
      )
      .all(refId)) as EarningForBatch[];
    const parts = buildBatchParts(
      rows.map((r) => ({
        earningId: Number(r.id),
        callId: r.call_id,
        client: r.client,
        createdAt: Number(r.created_at),
        amount: Number(r.amount_lamports),
      })),
    );
    const taken = (await tx.prepare('SELECT COUNT(*)::int AS n FROM usage_batches WHERE kind = ? AND ref_id = ?').get(kind, refId)) as { n: number };
    let part = Number(taken.n);
    for (const p of parts) {
      const info = await tx
        .prepare(
          `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING id`,
        )
        .run(batchIdOf(kind, refId, part).toString(), kind, refId, part, service, JSON.stringify(p.entries), p.calls, p.volume.toString(), p.callsHash, nowS());
      const id = Number(info.lastInsertRowid);
      for (let i = 0; i < p.earningIds.length; i += 500) {
        const chunk = p.earningIds.slice(i, i + 500);
        await tx
          .prepare(`UPDATE agent_earnings SET usage_batch_id = ? WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .run(id, ...chunk);
      }
      part++;
    }
    // Ganancias en cero (no son llamadas pagadas): quedan marcadas para no volver a mirarlas.
    await tx.prepare(`UPDATE agent_earnings e SET usage_batch_id = 0 WHERE ${where} AND e.usage_batch_id IS NULL`).run(refId);
    return parts.length;
  });
}

/**
 * Arma lo que falta: un lote (o varios) por cada retención que ya salió de 'funding' y por cada
 * pago hecho con `pay()`, y un reembolso por cada reclamo aceptado. Devuelve cuánto creó.
 */
export async function prepareUsage(): Promise<{ batches: number; refunds: number }> {
  let batches = 0;
  // Retenciones: se cuentan cuando su escrow ya está fondeado (o se anuló porque todo se devolvió),
  // así el lote tiene un monto en la red con el que cuadrar.
  const holds = (await db
    .prepare(
      `SELECT h.id, h.service FROM earning_holds h
       WHERE h.status <> 'funding'
         AND EXISTS (SELECT 1 FROM agent_earnings e WHERE e.hold_id = h.id AND e.usage_batch_id IS NULL)
       ORDER BY h.id`,
    )
    .all()) as Array<{ id: number; service: string }>;
  for (const h of holds) batches += await storeBatches('hold', Number(h.id), h.service, 'e.hold_id = ?');

  // Pagos con el contrato de pagos (llamadas con licencia, o liquidación por lotes sin retención).
  const pays = (await db
    .prepare(
      `SELECT s.id, s.service FROM settlements s
       WHERE s.status = 'settled' AND s.escrow_id = ?
         AND EXISTS (SELECT 1 FROM agent_earnings e WHERE e.settlement_id = s.id AND e.hold_id IS NULL AND e.usage_batch_id IS NULL)
       ORDER BY s.id`,
    )
    .all(KIBA_PAY_REF)) as Array<{ id: number; service: string }>;
  for (const s of pays) batches += await storeBatches('pay', Number(s.id), s.service, 'e.settlement_id = ? AND e.hold_id IS NULL');

  // Reclamos aceptados: un reembolso on-chain y una observación de «sin reclamo» mala.
  const claims = (await db
    .prepare(
      `SELECT c.id, c.service, c.user_id, c.refund_amount, c.resolved_at, e.call_id, e.created_at AS earned_at,
              COALESCE(e.payer_address, u.spend_address) AS client
       FROM claims c JOIN agent_earnings e ON e.id = c.earning_id LEFT JOIN users u ON u.id = e.user_id
       WHERE c.status = 'refunded' AND c.refund_amount > 0
         AND NOT EXISTS (SELECT 1 FROM usage_refunds r WHERE r.claim_id = c.id)
       ORDER BY c.id`,
    )
    .all()) as Array<{
    id: number;
    service: string;
    user_id: number;
    refund_amount: number;
    resolved_at: number | null;
    call_id: string | null;
    earned_at: number;
    client: string | null;
  }>;
  let refunds = 0;
  for (const c of claims) {
    const client = validClient(c.client);
    const r = await db
      .prepare(
        `INSERT INTO usage_refunds (claim_id, service, client, amount, week, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT DO NOTHING`,
      )
      .run(Number(c.id), c.service, client, Number(c.refund_amount), weekOf(Number(c.earned_at)), nowS());
    if (r.changes === 0) continue;
    refunds++;
    await recordObservation({
      service: c.service,
      source: 'claim',
      dimension: 'no_claim',
      outcome: 0,
      userId: Number(c.user_id),
      payerAddress: client,
      callId: c.call_id ?? `claim:${c.id}`,
      createdAt: c.resolved_at == null ? undefined : Number(c.resolved_at),
    }).catch((err: Error) => console.log(`[uso] no se anotó la observación del reclamo ${c.id}:`, err.message));
  }
  return { batches, refunds };
}

// ─── Contrato (inyectable en tests) ─────────────────────────────────────────

export interface UsageChain {
  /** Envía `record_batch`. Devuelve el hash de la transacción. */
  recordBatch(a: { service: string; batchId: bigint; entries: BatchEntry[]; callsHash: string }): Promise<string>;
  /** Envía `record_refund`. Devuelve el hash de la transacción. */
  recordRefund(a: { service: string; client: string | null; amount: bigint; claimId: bigint; week: number }): Promise<string>;
}

/** El contrato rechazó la llamada con uno de sus errores (packages/contracts-usage: `Error`). */
export class UsageContractError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const BATCH_EXISTS = 1;
const REFUND_EXISTS = 6;

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const optAddress = (a: string | null) => (a ? Address.fromString(a).toScVal() : xdr.ScVal.scvVoid());

/** Una entrada como el `BatchEntry` del contrato: un mapa con las claves en orden alfabético. */
export function entryToScVal(e: BatchEntry): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym('calls'), val: u32(e.calls) }),
    new xdr.ScMapEntry({ key: sym('client'), val: optAddress(e.client) }),
    new xdr.ScMapEntry({ key: sym('volume'), val: nativeToScVal(BigInt(e.volume), { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: sym('week'), val: u32(e.week) }),
  ]);
}

class StellarUsageChain implements UsageChain {
  private readonly cfg = resolveChainConfig();
  private readonly server = new rpc.Server(this.cfg.rpcUrl);
  private readonly reporter = Keypair.fromSecret(process.env.KIBA_USAGE_REPORTER_SECRET!);
  private readonly contract = new Contract(process.env.KIBA_USAGE_CONTRACT_ID!);

  private async invoke(fn: string, args: xdr.ScVal[]): Promise<string> {
    const tx = new TransactionBuilder(await this.server.getAccount(this.reporter.publicKey()), {
      fee: '100000',
      networkPassphrase: this.cfg.networkPassphrase,
    })
      .addOperation(this.contract.call(fn, ...args))
      .setTimeout(60)
      .build();
    let prepared;
    try {
      // Simula: si el contrato la rechazaría (lote repetido, semana futura), falla aquí sin gastar comisión.
      prepared = await this.server.prepareTransaction(tx);
    } catch (err) {
      const msg = String((err as Error).message ?? err);
      const code = /Error\(Contract, #(\d+)\)/.exec(msg);
      if (code) throw new UsageContractError(Number(code[1]), `el contrato de uso rechazó ${fn}: error #${code[1]}`);
      throw err;
    }
    prepared.sign(this.reporter);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`[uso] ${fn} rechazada al enviar: ${sent.errorResult?.result().switch().name ?? 'ERROR'}`);
    }
    const res = await this.server.pollTransaction(sent.hash, { attempts: 60 });
    if (res.status !== 'SUCCESS') throw new Error(`[uso] ${fn} ${sent.hash} ${res.status}`);
    return sent.hash;
  }

  recordBatch(a: { service: string; batchId: bigint; entries: BatchEntry[]; callsHash: string }): Promise<string> {
    return this.invoke('record_batch', [
      nativeToScVal(a.service, { type: 'string' }),
      nativeToScVal(a.batchId, { type: 'u64' }),
      xdr.ScVal.scvVec(a.entries.map(entryToScVal)),
      xdr.ScVal.scvBytes(Buffer.from(a.callsHash, 'hex')),
    ]);
  }

  recordRefund(a: { service: string; client: string | null; amount: bigint; claimId: bigint; week: number }): Promise<string> {
    return this.invoke('record_refund', [
      nativeToScVal(a.service, { type: 'string' }),
      optAddress(a.client),
      nativeToScVal(a.amount, { type: 'i128' }),
      nativeToScVal(a.claimId, { type: 'u64' }),
      u32(a.week),
    ]);
  }
}

let chain: UsageChain | null = null;
let injected = false;
/** Tests: sustituye el contrato (null = el real). */
export function setUsageChain(c: UsageChain | null): void {
  chain = c;
  injected = c !== null;
}
function getChain(): UsageChain {
  return (chain ??= new StellarUsageChain());
}

/** ¿Se registra el uso on-chain? Requiere el contrato y la clave del reporter. */
export function usageEnabled(): boolean {
  return injected || Boolean(process.env.KIBA_USAGE_CONTRACT_ID && process.env.KIBA_USAGE_REPORTER_SECRET);
}

// ─── Enviar ─────────────────────────────────────────────────────────────────

const firstLine = (err: unknown) => String((err as Error).message ?? err).split('\n')[0].slice(0, 300);

/** Envía los lotes y reembolsos pendientes, en orden. Devuelve cuántos quedaron registrados. */
export async function sendPendingUsage(): Promise<{ batches: number; refunds: number }> {
  const out = { batches: 0, refunds: 0 };
  const batches = (await db
    .prepare(`SELECT id, batch_id, service, entries, calls_hash FROM usage_batches WHERE status = 'pending' ORDER BY id LIMIT ?`)
    .all(MAX_PER_RUN)) as Array<{ id: number; batch_id: string; service: string; entries: string; calls_hash: string }>;
  for (const b of batches) {
    try {
      let hash: string | null = null;
      try {
        hash = await getChain().recordBatch({
          service: b.service,
          batchId: BigInt(b.batch_id),
          entries: JSON.parse(b.entries) as BatchEntry[],
          callsHash: b.calls_hash,
        });
      } catch (err) {
        // Ya estaba registrado (un envío anterior entró y no alcanzó a anotarse): se da por enviado.
        if (!(err instanceof UsageContractError && err.code === BATCH_EXISTS)) throw err;
      }
      await db
        .prepare(`UPDATE usage_batches SET status = 'sent', tx_hash = COALESCE(?, tx_hash), error = NULL, sent_at = ? WHERE id = ?`)
        .run(hash, nowS(), b.id);
      out.batches++;
    } catch (err) {
      console.error(`[uso] lote ${b.batch_id} (${b.service}):`, firstLine(err));
      await db.prepare('UPDATE usage_batches SET error = ?, attempts = attempts + 1 WHERE id = ?').run(firstLine(err), b.id);
    }
  }

  const refunds = (await db
    .prepare(`SELECT claim_id, service, client, amount, week FROM usage_refunds WHERE status = 'pending' ORDER BY claim_id LIMIT ?`)
    .all(MAX_PER_RUN)) as Array<{ claim_id: number; service: string; client: string | null; amount: number; week: number }>;
  for (const r of refunds) {
    try {
      let hash: string | null = null;
      try {
        hash = await getChain().recordRefund({
          service: r.service,
          client: r.client,
          amount: BigInt(r.amount),
          claimId: BigInt(r.claim_id),
          week: Number(r.week),
        });
      } catch (err) {
        if (!(err instanceof UsageContractError && err.code === REFUND_EXISTS)) throw err;
      }
      await db
        .prepare(`UPDATE usage_refunds SET status = 'sent', tx_hash = COALESCE(?, tx_hash), error = NULL, sent_at = ? WHERE claim_id = ?`)
        .run(hash, nowS(), r.claim_id);
      out.refunds++;
    } catch (err) {
      console.error(`[uso] reembolso del reclamo ${r.claim_id} (${r.service}):`, firstLine(err));
      await db.prepare('UPDATE usage_refunds SET error = ?, attempts = attempts + 1 WHERE claim_id = ?').run(firstLine(err), r.claim_id);
    }
  }
  return out;
}

let running = false;
/** Trabajo periódico: arma lo que falta y envía lo pendiente. Una sola pasada a la vez. */
export async function runUsageJob(): Promise<void> {
  if (!usageEnabled() || running) return;
  running = true;
  try {
    await prepareUsage();
    await sendPendingUsage();
  } finally {
    running = false;
  }
}

/** Dirección pública del reporter configurado, para el arranque y los diagnósticos. */
export function usageReporterAddress(): string | null {
  const secret = process.env.KIBA_USAGE_REPORTER_SECRET;
  if (!secret) return null;
  try {
    return Keypair.fromSecret(secret).publicKey();
  } catch {
    return null;
  }
}
