/**
 * Proxy de /v1/call: una llamada a un servicio en nombre de un usuario.
 *
 *   1. Cotización: se le pregunta al servicio cuánto cobra por ESTE pedido (precio dinámico).
 *   2. Se decide de dónde sale el pago, antes de llamar:
 *      - Créditos, si alcanzan.
 *      - Si no, el depósito retirable del usuario (channel.ts).
 *      - Si no hay ninguno de los dos, la llamada no se hace.
 *   3. El servicio se llama una sola vez, con la llamada firmada por la plataforma. Si falla,
 *      el pago se deshace.
 *   4. Lo ganado por el publicador se anota y sigue el camino de la retención (retention.ts).
 */
import axios from 'axios';
import { AgentClient, type ServiceManifest, type X402Quote, type X402Trace } from 'kiba-sdk';
import { debit, getBalance, lamportsToUsd } from './billing';
import { db, withTransaction } from './db';
import {
  getMasterWallet,
  getPlatformSigner,
  masterWalletPubkey,
  platformPublicKey,
} from './wallets';
import { BASE_UNITS_PER_TOKEN, explorerTxUrl } from './chain';
import { recordEarning } from './settlement';
import { kibaPayPerCallEnabled, payForCall, type CallPayment } from './kiba-pay';
import { confirmChannel, releaseChannel, reserveChannel } from './channel';
import { retentionEnabled } from './retention';
import type { ConnectionId } from './connections';
import { chargeAmount, confirmSpend, releaseSpend, reserveSpend } from './limits';
import { requireConfirmation, type ClaimedQuote } from './quotes';

/**
 * Cuánto espera la respuesta al fund per-call (la tarea sigue en background si excede). Por
 * defecto 0: el fondeo tarda 10-15 s y la llamada ya está pagada con crédito, así que se responde
 * al instante y el link on-chain llega después por `onExplorerUrl`.
 */
const FUND_WAIT_TIMEOUT_MS = Number(process.env.PER_CALL_FUND_TIMEOUT_MS ?? 0) || 0;

const BACKEND_URL = process.env.BACKEND_URL || 'http://backend:4000';

export async function listAgents(query?: string): Promise<unknown[]> {
  const url = query
    ? `${BACKEND_URL}/agents?q=${encodeURIComponent(query)}&mode=hybrid`
    : `${BACKEND_URL}/agents`;
  const r = await axios.get(url);
  return r.data;
}

async function refundDebit(
  userId: number,
  lamports: number,
  service: string,
  reason: string,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await withTransaction(async (tx) => {
    await tx
      .prepare('UPDATE users SET balance_lamports = balance_lamports + ? WHERE id = ?')
      .run(lamports, userId);
    await tx
      .prepare(
        `INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at)
       VALUES (?, 'refund', ?, ?, ?, ?)`,
      )
      .run(userId, lamports, service, JSON.stringify({ reason }), now);
  });
}

/** Historial de una llamada pagada del depósito retirable (canal de pago del usuario). */
async function recordDepositCall(args: {
  userId: number;
  lamports: number;
  service: string;
  floorPricePerCall: number;
}): Promise<number> {
  const info = await db
    .prepare(
      `INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at)
     VALUES (?, 'call', ?, ?, ?, ?) RETURNING id`,
    )
    .run(
      args.userId,
      -args.lamports,
      args.service,
      JSON.stringify({
        mode: 'deposit',
        settlement: 'deferred',
        floorPricePerCall: args.floorPricePerCall,
        dynamicAmountLamports: args.lamports,
      }),
      Math.floor(Date.now() / 1000),
    );
  return Number(info.lastInsertRowid);
}

/** El precio y el destinatario de una llamada: del servicio, o de la cotización que trae la llamada. */
interface QuotedPayment {
  amount: unknown;
  payTo: string;
  asset?: unknown;
  nonce: unknown;
  expiresAt?: unknown;
}

/**
 * Trace de una llamada por la vía de confianza (crédito o depósito): discover +
 * 402_received + (escrow_opened si el fund per-call confirmó) + service_responded — step types
 * que el dashboard ya conoce. El 402_received registra la pre-quote REAL (probe 402 de getQuote);
 * sin él, el panel de flujo del dashboard dejaba "Cotización recibida" eternamente en espera.
 * En escrow_opened va el hash REAL del fondeo.
 */
function platformTrace(a: {
  manifest: { service: string; endpoint: string; pricePerCall: number };
  quote: QuotedPayment;
  tQuote: number;
  quoteDurationMs: number;
  t0: number;
  lamports: number;
  fund?: { txHash: string; escrowId?: string; t1: number };
}): X402Trace {
  const elapsed = Math.max(1, Date.now() - a.t0);
  return {
    service: a.manifest.service,
    endpoint: a.manifest.endpoint,
    totalDurationMs: elapsed,
    steps: [
      {
        type: 'discover',
        service: a.manifest.service,
        endpoint: a.manifest.endpoint,
        pricePerCall: a.manifest.pricePerCall,
        durationMs: 1,
        timestamp: a.tQuote,
      },
      {
        type: '402_received',
        quote: {
          amount: String(a.quote.amount),
          payTo: String(a.quote.payTo),
          asset: String(a.quote.asset ?? 'USDC'),
          nonce: String(a.quote.nonce),
          expiresAt: Number(a.quote.expiresAt ?? 0),
        },
        durationMs: a.quoteDurationMs,
        timestamp: a.tQuote,
      },
      ...(a.fund
        ? [
            {
              type: 'escrow_opened' as const,
              signature: a.fund.txHash,
              escrowId: a.fund.escrowId,
              amount: String(a.lamports),
              nonce: a.fund.escrowId ?? '',
              durationMs: Math.max(1, Date.now() - a.fund.t1),
              timestamp: a.fund.t1,
            },
          ]
        : []),
      { type: 'service_responded', status: 200, durationMs: elapsed, timestamp: Date.now() },
    ],
  };
}

/**
 * Ficha (manifest) de cada servicio. Buscarla en el registro on-chain cuesta ~60 ms por llamada
 * (con picos de segundos) y casi nunca cambia: se reutiliza MANIFEST_TTL_MS y luego se renueva en
 * segundo plano sin hacer esperar a la llamada. Si el servicio falla, se descarta. El precio y el
 * destinatario del pago NO salen de aquí: vienen de la quote del servicio en cada llamada.
 */
const MANIFEST_TTL_MS = 60_000;
const MANIFEST_MAX_STALE_MS = 10 * 60_000;
const manifests = new Map<string, { m: ServiceManifest; at: number; refreshing?: boolean }>();

async function cachedManifest(client: AgentClient, service: string): Promise<ServiceManifest> {
  const c = manifests.get(service);
  const age = c ? Date.now() - c.at : Infinity;
  if (c && age < MANIFEST_MAX_STALE_MS) {
    if (age > MANIFEST_TTL_MS && !c.refreshing) {
      c.refreshing = true;
      void client
        .discover(service)
        .then((m) => manifests.set(service, { m, at: Date.now() }))
        .catch(() => {
          c.refreshing = false;
        });
    }
    return c.m;
  }
  const m = await client.discover(service);
  manifests.set(service, { m, at: Date.now() });
  return m;
}

/** Cotiza un servicio del catálogo para un pedido: su ficha y lo que cobra por él. */
export async function quoteService(
  service: string,
  payload: unknown,
): Promise<{ manifest: ServiceManifest; quote: X402Quote; lamports: number }> {
  const client = new AgentClient({ wallet: getMasterWallet() });
  try {
    const { manifest, quote } = await client.getQuote(service, payload, {
      timeoutMs: 30_000,
      // Va firmada con la clave de plataforma: todas las llamadas de todos los usuarios llegan al
      // agente desde la IP del gateway, y sin firma el límite por IP del agente (60/min) se
      // convierte en un límite de toda la plataforma.
      signer: getPlatformSigner(),
      manifest: await cachedManifest(client, service),
    });
    return { manifest, quote, lamports: chargeAmount(quote.amount, `el servicio ${service}`) };
  } catch (err) {
    manifests.delete(service);
    throw err;
  }
}

/** Llama un servicio ya cobrado, con la llamada firmada por la plataforma. */
export async function callServiceAsPlatform(manifest: ServiceManifest, service: string, payload: unknown): Promise<unknown> {
  const client = new AgentClient({ wallet: getMasterWallet() });
  try {
    return await client.callSigned(manifest.endpoint, payload, { signer: getPlatformSigner(), service, timeoutMs: 120_000 });
  } catch (err) {
    manifests.delete(service);
    throw err;
  }
}

export async function callOnBehalf(args: {
  userId: number;
  /** La conexión que hace la llamada (connections.ts); null si es la persona desde el panel. */
  connectionId: ConnectionId;
  service: string;
  payload: unknown;
  /** Modo crédito: link de la tx del fund per-call cuando confirma (después de responder). */
  onExplorerUrl?: (url: string) => void;
  /** Modo crédito: se llama con el resultado ANTES de enviar el pago por llamada. Lo que devuelva
   *  (u64) viaja en el `reference` del pago: la huella del documento de licencia (licenses.ts). */
  onBeforePay?: (result: unknown, info: { lamports: number; payTo: string }) => Promise<bigint | undefined>;
  /** Id de la llamada (call_results). Viaja al servicio en `X-Kiba-Call-Id`: lo que el servicio
   *  pague a otros mientras la sirve (ctx.kiba) queda ligado a ella como llamada hija. */
  callId?: string;
  /** Esta llamada la hace un servicio, con la cuenta de su publicador, mientras sirve otra
   *  (results.ts). Solo cambia el texto del rechazo por límite diario (limits.ts). */
  subCall?: boolean;
  /** La llamada madre, para saber si hay una persona a quien pedirle confirmación (quotes.ts). */
  parentId?: string | null;
  /** La cotización que trae la llamada, ya comprobada y usada (results.ts): se paga ese monto. */
  quoted?: ClaimedQuote;
}): Promise<{
  result: unknown;
  cost: { lamports: number; usd: number };
  mode: 'virtual' | 'deposit';
  paidWith: 'credit' | 'wallet';
  newBalance: { lamports: number; usd: number };
  trace: X402Trace;
  /** Link a stellar.expert de la transacción de ESTA llamada, cuando se paga al momento. */
  explorerUrl?: string;
}> {
  // Cliente para la llamada. Nunca firma con la wallet del usuario.
  const client = new AgentClient({ wallet: getMasterWallet() });

  // 1. El precio de ESTE pedido. Si la llamada trae su cotización (quotes.ts), se paga lo que se
  //    cotizó y no se vuelve a preguntar. Si no, se cotiza ahora: `quoteService` da el precio REAL
  //    que el agente cobrará para este payload (translator cobra por chars, oracle por símbolos,
  //    etc.), ya validado, y la cascada decide con ese monto y no con el floor.
  const tQuote = Date.now();
  let manifest: ServiceManifest;
  let quote: QuotedPayment;
  let lamports: number;
  if (args.quoted) {
    manifest = await cachedManifest(client, args.service);
    lamports = args.quoted.lamports;
    quote = { amount: lamports, payTo: args.quoted.payTo, nonce: args.quoted.id, expiresAt: args.quoted.expiresAt };
  } else {
    ({ manifest, quote, lamports } = await quoteService(args.service, args.payload));
    // Por encima del límite de confirmación de la cuenta no se sigue sin que la persona lo acepte.
    await requireConfirmation({
      userId: args.userId,
      connectionId: args.connectionId ?? null,
      service: args.service,
      payload: args.payload,
      lamports,
      payTo: quote.payTo,
      parentId: args.parentId,
    });
  }
  const quoteDurationMs = Math.max(1, Date.now() - tQuote);
  // Límite diario (limits.ts): el precio se aparta del día ANTES de cobrar. Si no cabe, lanza y la
  // llamada termina aquí, sin cobro. Desde aquí el cupo sigue al dinero: se confirma cuando la
  // llamada queda cobrada y se suelta cuando no se cobró o se devolvió.
  const cap = await reserveSpend({
    userId: args.userId,
    connectionId: args.connectionId ?? null,
    lamports,
    service: args.service,
    callId: args.callId,
    subCall: args.subCall,
  });
  let virtualBalance: number;
  try {
    virtualBalance = await getBalance(args.userId);
  } catch (err) {
    await releaseSpend(cap); // todavía no se cobró nada
    throw err;
  }

  // 2. Cascada — decide modo según el crédito disponible.

  // ── MODO CRÉDITO (off-chain, camino caliente) ─────────────────────────────
  // El usuario tiene crédito → debita crédito (off-chain) y llama al agente por la VÍA DE
  // CONFIANZA: la plataforma FIRMA la llamada con su clave privada y el agente la verifica con
  // la clave PÚBLICA publicada (sin secreto compartido, SIN escrow per-call). La ganancia del
  // agente se acredita y se liquida on-chain por LOTES (settlement.ts). Instantáneo.
  if (virtualBalance >= lamports) {
    // Firmante de la plataforma (asimétrico). Deriva de la treasury si no hay KIBA_PLATFORM_SECRET.
    const platformSigner = getPlatformSigner();

    const debited = await debit({
      userId: args.userId,
      lamports,
      service: args.service,
      metadata: {
        mode: 'virtual',
        settlement: 'deferred',
        floorPricePerCall: manifest.pricePerCall,
        dynamicAmountLamports: lamports,
      },
    });
    if (!debited.ok) {
      await releaseSpend(cap);
      throw new Error(`debit failed: ${debited.error}`);
    }

    const t0 = Date.now();
    let result: unknown;
    try {
      result = await client.callSigned(manifest.endpoint, args.payload, {
        signer: platformSigner,
        service: args.service,
        timeoutMs: 120_000,
        callId: args.callId,
      });
    } catch (err) {
      // El agente no entregó (o rechazó la firma de la plataforma) → reembolsa el crédito.
      manifests.delete(args.service);
      await refundDebit(args.userId, lamports, args.service, (err as Error).message);
      await releaseSpend(cap);
      throw err;
    }
    // Cobrada y servida: el precio queda como gasto del día.
    await confirmSpend(cap, 'credit');

    // Acredita la ganancia del agente con el precio COMPLETO (el 95/5 se aplica al liquidar
    // vía TW). Solo tras una llamada exitosa → un fallo nunca acumula ganancia.
    const earningId = await recordEarning({
      service: args.service,
      payTo: quote.payTo,
      lamports,
      paidBy: { userId: args.userId, transactionId: debited.transactionId, paidWith: 'credit' },
      callId: args.callId,
    });

    // Fund per-call: fondea el escrow TW del ciclo del servicio con el monto de ESTA
    // llamada — una tx Stellar consultable por llamada. Esperamos el hash en línea (la
    // demo lo muestra en la respuesta), con tope: si excede, la tarea sigue en background
    // (la fila y transactions.signature quedan bien; solo esta respuesta sale sin link).
    // Ante cualquier fallo on-chain la ganancia ya quedó acumulada (legacy) — la llamada
    // nunca falla por la cadena.
    let onchain: CallPayment = {};
    const t1 = Date.now();
    // Si el resultado trae licencia, su documento se escribe ahora (con la wallet que cobra) y su
    // huella viaja en el pago por llamada.
    const reference = await args.onBeforePay?.(result, { lamports, payTo: quote.payTo }).catch(() => undefined);
    // Con retención, la ganancia espera su plazo en un escrow y no se paga por llamada. La
    // excepción es una llamada que devuelve una licencia: su pago lleva la huella del documento
    // y es la prueba de la licencia, así que se hace ahora.
    if (kibaPayPerCallEnabled() && (!retentionEnabled() || reference !== undefined)) {
      const fund = payForCall({
        service: args.service,
        payTo: quote.payTo,
        lamports,
        earningId,
        transactionId: debited.transactionId,
        reference,
      }).catch((): CallPayment => ({}));
      void fund.then((r) => {
        if (r.txHash) args.onExplorerUrl?.(explorerTxUrl(r.txHash));
      });
      if (FUND_WAIT_TIMEOUT_MS > 0) {
        onchain = await Promise.race([
          fund,
          new Promise<CallPayment>((resolve) => setTimeout(() => resolve({}), FUND_WAIT_TIMEOUT_MS)),
        ]);
      }
    }

    const trace = platformTrace({
      manifest,
      quote,
      tQuote,
      quoteDurationMs,
      t0,
      lamports,
      fund: onchain.txHash ? { txHash: onchain.txHash, t1 } : undefined,
    });

    return {
      result,
      cost: { lamports, usd: lamportsToUsd(lamports) },
      mode: 'virtual',
      paidWith: 'credit',
      newBalance: { lamports: debited.newBalance, usd: lamportsToUsd(debited.newBalance) },
      trace,
      explorerUrl: onchain.txHash ? explorerTxUrl(onchain.txHash) : undefined,
    };
  }

  // ── MODO DEPÓSITO (canal de pago del usuario, channel.ts) ────────────────
  // Sin crédito → si el usuario tiene un depósito abierto, el precio se aparta de ahí al
  // instante (sin cadena) y, si el servicio responde, pasa a consumido. Kiba lo cobra al canal
  // por tandas. El servicio se llama por la vía de confianza, igual que en modo crédito.
  const hold = await reserveChannel(args.userId, lamports);
  if (!hold.ok && hold.reason === 'insufficient') {
    await releaseSpend(cap);
    throw new Error(
      `depósito insuficiente: la llamada cuesta ${lamportsToUsd(lamports).toFixed(4)} USD y quedan ${lamportsToUsd(hold.available).toFixed(4)} USD; recarga el depósito`,
    );
  }
  if (hold.ok) {
    const t0 = Date.now();
    let result: unknown;
    try {
      result = await client.callSigned(manifest.endpoint, args.payload, {
        signer: getPlatformSigner(),
        service: args.service,
        timeoutMs: 120_000,
        callId: args.callId,
      });
    } catch (err) {
      manifests.delete(args.service);
      await releaseChannel(hold);
      await releaseSpend(cap);
      throw err;
    }
    await confirmChannel(hold);
    await confirmSpend(cap, 'deposit');
    const transactionId = await recordDepositCall({
      userId: args.userId,
      lamports,
      service: args.service,
      floorPricePerCall: manifest.pricePerCall,
    });
    await recordEarning({
      service: args.service,
      payTo: quote.payTo,
      lamports,
      paidBy: { userId: args.userId, transactionId, paidWith: 'deposit', channelId: hold.channelId },
      callId: args.callId,
    });
    return {
      result,
      cost: { lamports, usd: lamportsToUsd(lamports) },
      mode: 'deposit',
      paidWith: 'wallet',
      newBalance: { lamports: hold.left, usd: lamportsToUsd(hold.left) },
      trace: platformTrace({ manifest, quote, tQuote, quoteDurationMs, t0, lamports }),
    };
  }

  // Sin créditos ni depósito no hay de dónde pagar.
  await releaseSpend(cap);
  throw new Error(
    `saldo insuficiente: la llamada cuesta ${lamportsToUsd(lamports).toFixed(4)} USD y tienes ${lamportsToUsd(virtualBalance).toFixed(4)} USD en créditos; recarga créditos o abre un depósito desde tu wallet`,
  );
}

export { masterWalletPubkey, platformPublicKey };
