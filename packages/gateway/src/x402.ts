/**
 * x402 estándar hacia fuera (lado comprador). También paga las APIs que cobran con MPP: el
 * flujo es el mismo y solo cambian el reto y la prueba de pago (mpp.ts).
 *
 * Kiba paga cualquier API que cobre con x402 (HTTP 402) en Stellar, esté o no en el
 * registro de Kiba. El flujo es el del estándar (x402 v2, esquema `exact`, red
 * `stellar:testnet` / `stellar:pubnet`, USDC):
 *
 *   1. Se llama a la URL sin pago. Si no responde 402, se devuelve tal cual (gratis).
 *   2. Del 402 se leen los requisitos de pago (cabecera PAYMENT-REQUIRED) y se elige la
 *      opción en Stellar con USDC.
 *   3. Se cobra al usuario (crédito o depósito) y la TREASURY firma la
 *      autorización de la transferencia USDC (solo las auth entries: la red la paga
 *      el facilitador del vendedor, la treasury no gasta XLM).
 *   4. Se repite la llamada con la cabecera PAYMENT-SIGNATURE. El vendedor verifica y
 *      liquida on-chain vía su facilitador y responde con PAYMENT-RESPONSE (hash de la tx).
 *   5. Si la API rechaza la llamada pagada sin liquidar, se reembolsa al usuario.
 *
 * Este carril es solo de interoperabilidad: los servicios del registro siguen por la vía
 * de confianza (proxy.ts), que es off-chain e instantánea.
 */
import { randomBytes } from 'node:crypto';
import { Keypair as StellarKeypair } from '@stellar/stellar-sdk';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { readLimitedText } from '@x402/core/http';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SchemeNetworkClient,
  SettleResponse,
} from '@x402/core/types';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { createEd25519Signer, getUsdcAddress, isStellarNetwork } from '@x402/stellar';
import { attachSignature, debit, getBalance, lamportsToUsd, usdToLamports } from './billing';
import { db, withTransaction } from './db';
import { explorerTxUrl } from './chain';
import { getMasterWallet } from './wallets';
import { confirmChannel, releaseChannel, reserveChannel, type ChannelReserve } from './channel';
import { assertAllowedUrl } from './net-guard';
import { enqueueChainTask } from './treasury-queue';
import { isMppChallenge, mppAuthorization, readMppQuote, readMppReceipt } from './mpp';
import { resultUrl } from './results';
import type { ConnectionId } from './connections';
import { chargeAmount, confirmSpend, fmtUsd, keepReturnedSpend, releaseSpend, reserveSpend, type SpendReservation } from './limits';
import { QUOTE_MESSAGE_PREFIX, QuoteError, claimQuote, createQuote, requireConfirmation, type Quote } from './quotes';

/** Red x402 (CAIP-2) derivada de STELLAR_NETWORK, igual que el resto del gateway. */
export const X402_NETWORK: `stellar:${string}` =
  (process.env.STELLAR_NETWORK || 'testnet').toLowerCase() === 'mainnet' ? 'stellar:pubnet' : 'stellar:testnet';

/** Tope por llamada si el usuario no autoriza otro (USD). */
const MAX_USD_DEFAULT = Number(process.env.X402_MAX_USD_PER_CALL) || 1;
/** Tope absoluto que ningún `maxUsd` puede superar (USD). */
const MAX_USD_HARD = Number(process.env.X402_MAX_USD_HARD) || 20;
const RESPONSE_LIMIT_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = Number(process.env.X402_TIMEOUT_MS) || 60_000;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Cabeceras que el llamador no puede fijar (las pone el gateway o el protocolo). */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'payment-signature',
  'x-payment',
  'payment-required',
  'payment-response',
]);

export interface X402CallArgs {
  userId: number;
  /** La conexión que hace la llamada (connections.ts); null si es la persona desde el panel. */
  connectionId: ConnectionId;
  url: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Precio máximo que el usuario autoriza para ESTA llamada (USD). */
  maxUsd?: number;
  /** Llamada padre ya validada (results.resolveParentCall): un servicio paga esta API mientras sirve esa llamada. */
  parentId?: string | null;
  /** Comisión de Kiba encima del precio de la API, en puntos básicos. El usuario paga precio + comisión. */
  feeBps?: number;
  /** Nombre con el que queda la llamada en el historial (por defecto `x402:<host>`). */
  service?: string;
  /** La cotización con la que se paga esta llamada (quotes.ts) y si la persona aceptó el precio. */
  quoteId?: string;
  confirmed?: boolean;
}

export interface X402CallResult {
  resultId: string;
  resultUrl: string;
  url: string;
  status: number;
  /** Cuerpo de la respuesta de la API (JSON parseado o texto). */
  result: unknown;
  paid: boolean;
  /** Lo que pagó el usuario. `feeLamports` es la parte que es comisión de Kiba, si la hubo. */
  cost: { lamports: number; usd: number; feeLamports?: number };
  paidWith?: 'credit' | 'wallet';
  network?: string;
  /** Con qué protocolo se pagó. */
  protocol?: 'x402' | 'mpp';
  payTo?: string;
  payer?: string;
  txHash?: string;
  explorerUrl?: string;
  newBalance?: { lamports: number; usd: number };
  /** Aviso cuando la API cobró pero respondió error (no hay reembolso: el pago ya está en cadena). */
  warning?: string;
}

// ─── firma: la treasury como pagador x402 ──────────────────────────────────

let schemeFactory: (() => SchemeNetworkClient) | null = null;
/** Tests: sustituye el esquema de pago (null = el real, con la treasury). */
export function setX402Scheme(factory: (() => SchemeNetworkClient) | null): void {
  schemeFactory = factory;
}

function treasurySecret(): string {
  const seed = Buffer.from(getMasterWallet().secretKey.slice(0, 32));
  return StellarKeypair.fromRawEd25519Seed(seed).secret();
}

/** Cuenta Stellar (G...) desde la que Kiba paga las APIs x402. */
export function x402PayerAddress(): string {
  return StellarKeypair.fromSecret(treasurySecret()).publicKey();
}

function paymentScheme(): SchemeNetworkClient {
  if (schemeFactory) return schemeFactory();
  const signer = createEd25519Signer(treasurySecret(), X402_NETWORK);
  const rpcUrl = process.env.STELLAR_RPC_URL;
  return new ExactStellarScheme(signer, rpcUrl ? { url: rpcUrl } : undefined);
}

function httpClient(): x402HTTPClient {
  // El tope de gasto lo aplica este módulo (maxUsd) antes de firmar; el del cliente x402
  // (1 USD por defecto) estorbaría cuando el usuario autoriza más.
  const client = new x402Client().register(X402_NETWORK, paymentScheme()).setSpendControls(false);
  return new x402HTTPClient(client);
}

// ─── URL: solo destinos públicos ───────────────────────────────────────────
// El filtro anti-SSRF vive en net-guard.ts (lo comparte la copia de archivos de resultados).
export { assertAllowedUrl };

function cleanHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const key = k.toLowerCase();
    if (RESERVED_HEADERS.has(key) || typeof v !== 'string') continue;
    out[key] = v;
  }
  return out;
}

interface HttpReply {
  status: number;
  headers: Headers;
  body: unknown;
}

async function send(u: URL, method: string, headers: Record<string, string>, body?: string): Promise<HttpReply> {
  const res = await fetch(u, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await readLimitedText(res, RESPONSE_LIMIT_BYTES);
  let parsed: unknown = text;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

// ─── requisitos de pago ────────────────────────────────────────────────────

/** Elige la opción de pago en Stellar (USDC, esquema exact, nuestra red). */
export function pickStellarRequirements(accepts: PaymentRequirements[]): PaymentRequirements {
  const usdc = getUsdcAddress(X402_NETWORK);
  const match = accepts.find(
    (a) => a.network === X402_NETWORK && a.scheme === 'exact' && a.asset === usdc,
  );
  if (match) return match;
  const offered = Array.from(new Set(accepts.map((a) => `${a.scheme}@${a.network}`)));
  const stellarOther = accepts.find((a) => isStellarNetwork(a.network));
  if (stellarOther && stellarOther.network !== X402_NETWORK) {
    throw new Error(
      `la API cobra en ${stellarOther.network} y Kiba opera en ${X402_NETWORK} (ofrece: ${offered.join(', ')})`,
    );
  }
  throw new Error(`la API no acepta USDC en ${X402_NETWORK} (ofrece: ${offered.join(', ') || 'nada'})`);
}

function describe(body: unknown): string {
  if (body == null) return '';
  if (typeof body === 'string') return body.slice(0, 300);
  const b = body as Record<string, unknown>;
  const msg = b.error ?? b.message ?? b.detail;
  return typeof msg === 'string' ? msg.slice(0, 300) : JSON.stringify(body).slice(0, 300);
}

// ─── cobro y reembolso ─────────────────────────────────────────────────────

async function refundCredit(userId: number, lamports: number, service: string, reason: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await withTransaction(async (tx) => {
    await tx.prepare('UPDATE users SET balance_lamports = balance_lamports + ? WHERE id = ?').run(lamports, userId);
    await tx
      .prepare(
        `INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at)
         VALUES (?, 'refund', ?, ?, ?, ?)`,
      )
      .run(userId, lamports, service, JSON.stringify({ reason, mode: 'x402' }), now);
  });
}

async function recordSpendCall(userId: number, lamports: number, service: string, meta: object): Promise<void> {
  await db
    .prepare(
      `INSERT INTO transactions (user_id, type, amount_lamports, service, metadata, created_at)
       VALUES (?, 'call', ?, ?, ?, ?)`,
    )
    .run(userId, -lamports, service, JSON.stringify({ ...meta, settlement: 'deferred' }), Math.floor(Date.now() / 1000));
}

async function openResult(
  userId: number,
  service: string,
  payload: unknown,
  parentId: string | null | undefined,
  id: string,
): Promise<string> {
  await db
    .prepare(
      `INSERT INTO call_results (id, user_id, service, payload, status, parent_id, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(id, userId, service, JSON.stringify(payload ?? {}), parentId ?? null, Math.floor(Date.now() / 1000));
  return id;
}

async function closeResult(id: string, out: { result?: unknown; error?: string; lamports?: number; explorerUrl?: string }) {
  const now = Math.floor(Date.now() / 1000);
  if (out.error !== undefined) {
    await db
      .prepare(`UPDATE call_results SET status = 'error', error = ?, completed_at = ? WHERE id = ?`)
      .run(out.error, now, id)
      .catch(() => undefined);
    return;
  }
  await db
    .prepare(
      `UPDATE call_results SET status = 'done', result = ?, cost_lamports = ?, explorer_url = ?, completed_at = ? WHERE id = ?`,
    )
    .run(JSON.stringify(out.result ?? null), out.lamports ?? 0, out.explorerUrl ?? null, now, id)
    .catch(() => undefined);
}

// ─── cotización sin pagar ──────────────────────────────────────────────────

export type PaidUrlQuote =
  | { kind: 'x402'; lamports: number; network: string; payTo: string }
  /** Con MPP el precio solo se conoce si la API ofrece un cobro por llamada en USDC de nuestra red. */
  | { kind: 'mpp'; lamports?: number; network?: string; payTo?: string }
  | { kind: 'free'; status: number };

/**
 * Le pregunta a una URL cómo cobra, sin pagar nada: x402 en Stellar (con su precio), MPP, o no
 * cobra. Lanza si pide pago de una forma que Kiba no conoce.
 */
export async function probePaidUrl(url: string, method = 'GET', body?: unknown): Promise<PaidUrlQuote> {
  const u = await assertAllowedUrl(url);
  const headers: Record<string, string> = { accept: 'application/json' };
  const bodyText = body === undefined || body === null ? undefined : JSON.stringify(body);
  if (bodyText !== undefined) headers['content-type'] = 'application/json';
  const first = await send(u, method.toUpperCase(), headers, bodyText).catch((err) => {
    throw new Error(`no se pudo llamar a ${u.host}: ${(err as Error).message}`);
  });
  if (first.status !== 402) return { kind: 'free', status: first.status };
  // MPP pide el pago con el esquema de autenticación HTTP "Payment".
  if (isMppChallenge(first.headers)) {
    try {
      return { kind: 'mpp', ...readMppQuote(first.headers) };
    } catch {
      return { kind: 'mpp' };
    }
  }
  const required = httpClient().getPaymentRequiredResponse((n) => first.headers.get(n), first.body);
  const accept = pickStellarRequirements(required.accepts ?? []);
  return { kind: 'x402', lamports: chargeAmount(accept.amount, `la API ${u.host}`), network: accept.network, payTo: accept.payTo };
}

/** Lo que se cotiza de una llamada por URL: la misma dirección, el mismo método y los mismos datos. */
const quotedRequest = (u: URL, method: string, body: unknown) => ({ url: u.href, method, body: body ?? null });
/** La comisión de Kiba encima del precio de la API. */
const feeOn = (price: number, feeBps?: number) => (feeBps ? Math.ceil((price * feeBps) / 10_000) : 0);

/**
 * Pregunta el precio de una API externa, sin pagarla, y lo guarda como cotización: lo que cobra la
 * API más la comisión de Kiba, si la hay.
 */
export async function quoteX402Url(
  args: Pick<X402CallArgs, 'userId' | 'connectionId' | 'url' | 'method' | 'body' | 'feeBps'> & { service: string },
): Promise<Quote> {
  const u = await assertAllowedUrl(args.url);
  const method = (args.method ?? (args.body !== undefined ? 'POST' : 'GET')).toUpperCase();
  const q = await probePaidUrl(u.href, method, args.body);
  if (q.kind !== 'free' && (q.lamports === undefined || q.payTo === undefined)) {
    throw new Error(`${u.host} cobra de una forma que Kiba no puede pagar`);
  }
  const price = q.kind === 'free' ? 0 : q.lamports!;
  return createQuote({
    userId: args.userId,
    connectionId: args.connectionId,
    service: args.service,
    payload: quotedRequest(u, method, args.body),
    lamports: price + feeOn(price, args.feeBps),
    payTo: q.kind === 'free' ? '' : q.payTo!,
  });
}

// ─── entrada principal ─────────────────────────────────────────────────────

export async function callX402Url(args: X402CallArgs): Promise<X402CallResult> {
  const u = await assertAllowedUrl(args.url);
  const method = (args.method ?? (args.body !== undefined ? 'POST' : 'GET')).toUpperCase();
  if (!METHODS.has(method)) throw new Error(`método no soportado: ${method}`);
  const headers = cleanHeaders(args.headers);
  const bodyText =
    args.body === undefined || args.body === null
      ? undefined
      : typeof args.body === 'string'
        ? args.body
        : JSON.stringify(args.body);
  if (bodyText !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  if (!headers.accept) headers.accept = 'application/json';
  // Con una cotización, el precio ya está visto (y aceptado si hacía falta): solo queda el tope absoluto.
  const maxUsd = Math.min(args.maxUsd ?? (args.quoteId ? MAX_USD_HARD : MAX_USD_DEFAULT), MAX_USD_HARD);

  const service = args.service ?? `x402:${u.host}`;
  const newId = `res_${randomBytes(12).toString('hex')}`;
  const request = { userId: args.userId, connectionId: args.connectionId ?? null, service, payload: quotedRequest(u, method, args.body) };
  // Una cotización que no sirve se rechaza antes de llamar a la API y de anotar la llamada.
  const quoted = args.quoteId
    ? await claimQuote({ ...request, quoteId: args.quoteId, confirmed: args.confirmed, callId: newId, parentId: args.parentId })
    : null;
  const resultId = await openResult(
    args.userId,
    service,
    { url: u.href, method, body: args.body ?? undefined },
    args.parentId,
    newId,
  );
  const base = { resultId, resultUrl: resultUrl(resultId), url: u.href };

  // 1. Sin pago: ¿cobra?
  const first = await send(u, method, headers, bodyText).catch(async (err) => {
    await closeResult(resultId, { error: (err as Error).message });
    throw new Error(`no se pudo llamar a ${u.host}: ${(err as Error).message}`);
  });
  if (first.status !== 402) {
    await closeResult(resultId, { result: first.body, lamports: 0 });
    return { ...base, status: first.status, result: first.body, paid: false, cost: { lamports: 0, usd: 0 } };
  }

  // 2. Cómo y cuánto cobra: con MPP (reto en WWW-Authenticate) o con x402 (PAYMENT-REQUIRED).
  const http = httpClient();
  const viaMpp = isMppChallenge(first.headers);
  let required: PaymentRequired | undefined;
  let x402Accept: PaymentRequirements | undefined;
  let accept: { amount: string; network: string; payTo: string; scheme: string };
  try {
    if (viaMpp) {
      const q = readMppQuote(first.headers);
      accept = { amount: String(q.lamports), network: q.network, payTo: q.payTo, scheme: 'charge' };
    } else {
      required = http.getPaymentRequiredResponse((n) => first.headers.get(n), first.body);
      x402Accept = pickStellarRequirements(required.accepts ?? []);
      accept = x402Accept;
    }
  } catch (err) {
    await closeResult(resultId, { error: (err as Error).message });
    throw err;
  }
  // `price` es lo que cobra la API; `lamports`, lo que paga el usuario (precio más comisión).
  // Tiene que ser un entero que no sea negativo; si no, la llamada no se paga.
  let price: number;
  try {
    price = chargeAmount(accept.amount, `la API ${u.host}`);
  } catch (err) {
    await closeResult(resultId, { error: (err as Error).message });
    throw err;
  }
  const fee = feeOn(price, args.feeBps);
  const lamports = price + fee;
  // La API pone su precio en cada llamada. Si ya no es el que vio la persona, no se paga.
  if (quoted && quoted.lamports !== lamports) {
    const msg = `${QUOTE_MESSAGE_PREFIX} sin efecto: se cotizó en ${fmtUsd(quoted.lamports)} USD y ahora la API ${u.host} cobra ${fmtUsd(lamports)} USD. No se cobró nada. Pide el precio otra vez y díselo a la persona.`;
    await closeResult(resultId, { error: msg });
    throw new QuoteError('quote_price_changed', msg);
  }
  const capLamports = usdToLamports(maxUsd);
  if (lamports > capLamports) {
    const msg = `la API cobra ${lamportsToUsd(lamports).toFixed(4)} USD por esta llamada y el límite es ${maxUsd} USD; repite con maxUsd para autorizarlo`;
    await closeResult(resultId, { error: msg });
    throw new Error(msg);
  }

  // Por encima del límite de confirmación de la cuenta no se sigue sin que la persona lo acepte.
  if (!quoted) {
    try {
      await requireConfirmation({ ...request, lamports, payTo: accept.payTo, parentId: args.parentId });
    } catch (err) {
      await closeResult(resultId, { error: (err as Error).message });
      throw err;
    }
  }

  // Límite diario (limits.ts): lo que paga el usuario se aparta del día ANTES de cobrar. Si no
  // cabe, lanza y la llamada termina aquí, sin cobro. Desde aquí el cupo sigue al dinero.
  let cap: SpendReservation | null;
  try {
    cap = await reserveSpend({
      userId: args.userId,
      connectionId: args.connectionId ?? null,
      lamports,
      service,
      callId: resultId,
      subCall: Boolean(args.parentId),
    });
  } catch (err) {
    await closeResult(resultId, { error: (err as Error).message });
    throw err;
  }

  // 3. Cobro al usuario: crédito primero, si no su depósito.
  const meta = {
    mode: viaMpp ? 'mpp' : 'x402',
    url: u.href,
    network: accept.network,
    payTo: accept.payTo,
    scheme: accept.scheme,
    ...(fee > 0 ? { priceLamports: price, feeLamports: fee } : {}),
  };
  let paidWith: 'credit' | 'wallet';
  let hold: ChannelReserve = { ok: false, reason: 'none', available: 0 };
  let debitTxId: number | undefined;
  let left: number;
  let virtual: number;
  try {
    virtual = await getBalance(args.userId);
  } catch (err) {
    await releaseSpend(cap); // todavía no se cobró nada
    await closeResult(resultId, { error: (err as Error).message });
    throw err;
  }
  if (virtual >= lamports) {
    const d = await debit({ userId: args.userId, lamports, service, metadata: meta });
    if (!d.ok) {
      await releaseSpend(cap);
      await closeResult(resultId, { error: d.error });
      throw new Error(`debit failed: ${d.error}`);
    }
    paidWith = 'credit';
    debitTxId = d.transactionId;
    left = d.newBalance;
  } else if ((hold = await reserveChannel(args.userId, lamports)).ok) {
    // Depósito retirable: el precio se aparta del canal y pasa a consumido si la API responde.
    paidWith = 'wallet';
    left = hold.left;
  } else if (hold.reason === 'insufficient') {
    const msg = `depósito insuficiente: la API cobra ${lamportsToUsd(lamports).toFixed(4)} USD y quedan ${lamportsToUsd(hold.available).toFixed(4)} USD; recarga el depósito`;
    await releaseSpend(cap);
    await closeResult(resultId, { error: msg });
    throw new Error(msg);
  } else {
    const msg = `saldo insuficiente: la API cobra ${lamportsToUsd(lamports).toFixed(4)} USD y tienes ${lamportsToUsd(virtual).toFixed(4)} USD`;
    await releaseSpend(cap);
    await closeResult(resultId, { error: msg });
    throw new Error(msg);
  }
  // true desde que el pago firmado sale hacia la API: a partir de ahí, aunque se devuelva el
  // dinero, la llamada cuenta contra el día.
  let paymentSent = false;
  const refund = async (reason: string) => {
    if (paidWith === 'credit') await refundCredit(args.userId, lamports, service, reason);
    else if (hold.ok) await releaseChannel(hold);
    // El dinero volvió. El cupo del día vuelve solo si el pago no llegó a salir: una API que
    // recibe el pago y falla una y otra vez se detiene en el límite.
    if (paymentSent) await keepReturnedSpend(cap);
    else await releaseSpend(cap);
  };

  // 4. Firma de la treasury + llamada pagada.
  const signAndCall = async (): Promise<HttpReply> => {
    let payHeaders: Record<string, string>;
    try {
      if (viaMpp) {
        payHeaders = { authorization: await mppAuthorization(first.headers) };
      } else {
        const payload: PaymentPayload = await http.createPaymentPayload({ ...required!, accepts: [x402Accept!] });
        payHeaders = http.encodePaymentSignatureHeader(payload);
      }
    } catch (err) {
      throw new Error(`no se pudo firmar el pago: ${(err as Error).message}`);
    }
    paymentSent = true;
    try {
      return await send(u, method, { ...headers, ...payHeaders }, bodyText);
    } catch (err) {
      throw new Error(`la llamada pagada a ${u.host} falló: ${(err as Error).message}`);
    }
  };
  let second: HttpReply;
  try {
    // Con MPP la tesorería firma una transacción completa, con su número de secuencia, y la API
    // la envía a la red: tiene que pasar por la cola de la tesorería para no chocar con otra
    // transacción suya. Con x402 solo firma la autorización de la transferencia y no hace falta.
    second = viaMpp ? await enqueueChainTask(signAndCall) : await signAndCall();
  } catch (err) {
    const msg = (err as Error).message;
    await refund(msg);
    await closeResult(resultId, { error: msg });
    throw new Error(msg);
  }

  // 5. Resultado: liquidado (PAYMENT-RESPONSE en x402, Payment-Receipt en MPP) o rechazo.
  let txHash: string | undefined;
  let payerAddress: string | undefined;
  let settledOk: boolean;
  if (viaMpp) {
    const receipt = readMppReceipt(second.headers);
    settledOk = receipt !== null;
    txHash = receipt?.reference;
  } else {
    const parsed = http.parsePaymentResult({ status: second.status, getHeader: (n) => second.headers.get(n), body: second.body });
    const settled = parsed.paymentStatus === 'settled' ? (parsed.header as SettleResponse) : undefined;
    settledOk = settled !== undefined;
    txHash = settled?.transaction || undefined;
    payerAddress = settled?.payer;
  }
  if (second.status >= 400 && !settledOk) {
    const msg = `la API rechazó la llamada pagada (${second.status}): ${describe(second.body) || 'sin detalle'}`;
    await refund(msg);
    await closeResult(resultId, { error: msg });
    throw new Error(msg);
  }

  // Pagada y sin devolución (también si la API cobró y respondió error): queda como gasto del día.
  await confirmSpend(cap, paidWith === 'credit' ? 'credit' : 'deposit');

  const explorerUrl = txHash ? explorerTxUrl(txHash) : undefined;
  if (txHash && debitTxId != null) await attachSignature(debitTxId, txHash).catch(() => undefined);
  if (hold.ok) await confirmChannel(hold);
  if (paidWith === 'wallet') await recordSpendCall(args.userId, lamports, service, { ...meta, txHash, ...(hold.ok ? { paidFrom: 'deposit' } : {}) });
  await closeResult(resultId, { result: second.body, lamports, explorerUrl });

  return {
    ...base,
    status: second.status,
    result: second.body,
    paid: true,
    paidWith,
    cost: { lamports, usd: lamportsToUsd(lamports), ...(fee > 0 ? { feeLamports: fee } : {}) },
    network: accept.network,
    payTo: accept.payTo,
    payer: payerAddress,
    protocol: viaMpp ? 'mpp' : 'x402',
    txHash,
    explorerUrl,
    newBalance: { lamports: left, usd: lamportsToUsd(left) },
    ...(second.status >= 400
      ? { warning: `la API cobró (${txHash ?? 'tx sin hash'}) pero respondió ${second.status}` }
      : {}),
  };
}
