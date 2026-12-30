/**
 * Observaciones de reputación (D2 del Instaward 1).
 *
 * Cada fila de `reputation_observations` es algo que pasó con un servicio y dice algo de su
 * calidad: una llamada que respondió o falló, un reclamo aceptado, una calificación. La tabla
 * solo crece, y el score se calcula siempre a partir de ella (DR-09).
 *
 * Anotar una observación nunca hace fallar la llamada que la origina.
 */
import { db } from './db';
import { isSpendRefusal, isSpendRefusalText } from './limits';
import { isQuoteRefusal, isQuoteRefusalText } from './quotes';

export type ObservationSource = 'gateway' | 'claim' | 'rating';
export type ObservationDimension = 'reliability' | 'usefulness' | 'no_claim';

export interface Observation {
  service: string;
  source: ObservationSource;
  dimension: ObservationDimension;
  /** 1 = buena, 0 = mala. */
  outcome: 0 | 1;
  /** Cuenta de Kiba del pagador. Su wallet vinculada se copia al anotar. */
  userId?: number | null;
  /** Wallet del pagador, si se conoce por otra vía. */
  payerAddress?: string | null;
  callId?: string | null;
  latencyMs?: number | null;
  createdAt?: number;
}

/**
 * Anota una observación. Con `callId`, la misma fuente y dimensión no se anotan dos veces
 * (un reintento no duplica). Devuelve si se insertó.
 */
export async function recordObservation(o: Observation): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO reputation_observations (service, source, dimension, outcome, payer_address, user_id, call_id, latency_ms, created_at)
       VALUES (?, ?, ?, ?, COALESCE(?, (SELECT spend_address FROM users WHERE id = ?)), ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      o.service,
      o.source,
      o.dimension,
      o.outcome,
      o.payerAddress ?? null,
      o.userId ?? null,
      o.userId ?? null,
      o.callId ?? null,
      o.latencyMs == null ? null : Math.max(0, Math.round(o.latencyMs)),
      o.createdAt ?? Math.floor(Date.now() / 1000),
    );
  return r.changes > 0;
}

/**
 * Errores de una llamada que no son culpa del servicio: el usuario no tenía con qué pagar. No
 * cuentan para su fiabilidad. Los mensajes salen de proxy.ts (`callOnBehalf`).
 */
const NOT_THE_SERVICE = [/^saldo insuficiente/i, /^depósito insuficiente/i, /^debit failed/i];

export function isServiceFault(err: Error): boolean {
  // Tampoco es culpa del servicio que Kiba no haya dejado pagar la llamada: la cuenta o la conexión
  // llegó a su límite diario, o la persona detuvo el gasto (limits.ts).
  if (isSpendRefusal(err) || isSpendRefusalText(err.message)) return false;
  // Ni que la llamada esperara la confirmación de la persona o trajera una cotización que no sirve.
  if (isQuoteRefusal(err) || isQuoteRefusalText(err.message)) return false;
  return !NOT_THE_SERVICE.some((re) => re.test(err.message));
}

/**
 * Observación de fiabilidad de una llamada que pasó por el gateway: respondió o falló, y cuánto
 * tardó. Nunca rechaza.
 */
export function observeCall(args: {
  service: string;
  userId: number;
  callId: string;
  ok: boolean;
  latencyMs: number;
  error?: Error;
}): Promise<void> {
  if (!args.ok && args.error && !isServiceFault(args.error)) return Promise.resolve();
  return recordObservation({
    service: args.service,
    source: 'gateway',
    dimension: 'reliability',
    outcome: args.ok ? 1 : 0,
    userId: args.userId,
    callId: args.callId,
    latencyMs: args.latencyMs,
  })
    .then(() => undefined)
    .catch((err: Error) => console.log(`[reputación] no se anotó la observación de ${args.callId}:`, err.message));
}
