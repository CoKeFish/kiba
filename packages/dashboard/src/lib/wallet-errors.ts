/**
 * Errores que vienen de la wallet de la persona (Freighter, xBull, Albedo, Privy…) o del envío
 * de una transacción a Stellar, que no son fallos de Kiba. Dos casos tienen estado propio en el
 * panel (components/states/TxStatus.tsx):
 *
 *   - La persona cerró o rechazó la ventana de firma       → `SignatureRejectedError`.
 *   - La transacción se envió pero no se supo en qué quedó → `TxUnconfirmedError`.
 *
 * Cómo rechaza cada wallet (leído en node_modules, diciembre de 2026):
 *   - Stellar Wallets Kit 2.5: rechaza con un objeto plano `{ code, message, ext }`, no un Error.
 *     Cerrar su selector de wallets da `{ code: -1, message: "The user closed the modal." }`.
 *   - Albedo: `{ code: -4, message: "Action request was rejected by the user." }`, también si se
 *     cierra su ventana.
 *   - xBull: `"Request rejected from the wallet"` (code -1). Si se cierra su ventana la promesa
 *     termina sin valor: `"no elements in sequence"` (EmptyError de rxjs).
 *   - Privy: firmar el hash no abre ninguna ventana; lo único que se puede cerrar es el inicio de
 *     sesión (`exited_auth_flow`), que PayWallet.tsx convierte en `SignatureRejectedError`.
 *   - Freighter, Lobstr, Rabet, Hana y las demás devuelven el error de su extensión: el texto no
 *     está en node_modules. Se reconocen por el código -4 de SEP-43 o por palabras del mensaje.
 */

/** La persona no firmó: cerró la ventana de la wallet o pulsó «rechazar». No se envió nada. */
export class SignatureRejectedError extends Error {
  /** El error original de la wallet, para depurar. */
  original?: unknown;
  constructor(original?: unknown) {
    super("signature rejected by the user");
    this.name = "SignatureRejected";
    this.original = original;
  }
}

/** Otro fallo de la wallet, convertido en un Error de verdad con su texto y su código. */
export class WalletError extends Error {
  code?: number | string;
  constructor(message: string, code?: number | string) {
    super(message);
    this.name = "WalletError";
    this.code = code;
  }
}

/**
 * La transacción se firmó y se envió, pero no se supo si entró en la red: se agotó la espera o se
 * cortó la conexión. No es un fallo todavía: hay que comprobar antes de volver a enviarla.
 */
export class TxUnconfirmedError extends Error {
  /** `timeout`: la red no la confirmó a tiempo. `connection`: se cortó la conexión al enviarla. */
  reason: "timeout" | "connection";
  /** Hash con el que buscarla en la red (el de la transacción que firmó la persona). */
  hash: string | null;
  /** Hash con el que la muestra el explorador, si es otro (cuando Kiba paga la comisión). */
  explorerHash: string | null;
  /** Hasta cuándo puede entrar en la red (segundos Unix), si se sabe. */
  validUntil: number | null;
  /** Qué operación era (`kind` de la transacción que armó el gateway), si se sabe. */
  kind: string | null = null;
  constructor(
    reason: "timeout" | "connection",
    tx: { hash?: string | null; explorerHash?: string | null; validUntil?: number | null } = {},
  ) {
    super("transaction sent but not confirmed");
    this.name = "TxUnconfirmed";
    this.reason = reason;
    this.hash = tx.hash ?? null;
    this.explorerHash = tx.explorerHash ?? null;
    this.validUntil = tx.validUntil ?? null;
  }
}

function messageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; error?: unknown };
    if (typeof e.message === "string") return e.message;
    if (typeof e.error === "string") return e.error;
    if (e.error && typeof e.error === "object") return messageOf(e.error);
  }
  return "";
}

function codeOf(err: unknown): number | string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; error?: { code?: unknown } | null };
  const code = e.code ?? e.error?.code;
  return typeof code === "number" || typeof code === "string" ? code : undefined;
}

// Solo en inglés, que es como hablan las wallets: el gateway responde en español («rechazada al
// enviar») y eso no es un rechazo de la persona.
const REJECTED =
  /\b(reject(ed|ion)?|declined?|denied|cancel(l?ed)?|dismissed|aborted)\b|closed the modal|exited_auth_flow|no elements in sequence/i;

/** La persona no firmó: cerró la ventana de la wallet o pulsó «rechazar». No se envió nada. */
export function isSignatureRejected(err: unknown): boolean {
  if (err instanceof SignatureRejectedError) return true;
  if (!err) return false;
  if (typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "SignatureRejected") return true;
    // Lo que responde el gateway o un fallo de red nunca es un rechazo de firma, diga lo que diga.
    if (name === "ApiError" || name === "NetworkError" || name === "TxUnconfirmed") return false;
    // -4 es «el usuario rechazó» en SEP-43 (Freighter) y en Albedo; 4001, en EIP-1193.
    const code = codeOf(err);
    if (code === -4 || code === 4001) return true;
  }
  return REJECTED.test(messageOf(err));
}

/**
 * Deja el error de una wallet en una forma que el panel entiende: `SignatureRejectedError` si la
 * persona no firmó; si no, un Error con el texto original (el kit rechaza con objetos planos).
 * Solo para errores del paso de firma o de conexión de la wallet.
 */
export function toWalletError(err: unknown): Error {
  if (err instanceof SignatureRejectedError) return err;
  if (isSignatureRejected(err)) return new SignatureRejectedError(err);
  if (err instanceof Error) return err;
  return new WalletError(messageOf(err), codeOf(err));
}

// El gateway espera la confirmación un rato y, si no llega, responde «… <hash> NOT_FOUND».
const GATEWAY_NOT_FOUND = /\b([0-9a-f]{64})\s+NOT_FOUND\b/i;

/**
 * ¿El fallo al enviar una transacción ya firmada deja sin saber si entró en la red? Pasa cuando
 * se corta la conexión con Kiba o cuando el gateway se cansa de esperar a la red. Devuelve el
 * error listo para lanzar, o null si el fallo es otro (la red la rechazó, la firma no vale…).
 */
export function asUnconfirmed(
  err: unknown,
  tx: { hash?: string | null; validUntil?: number | null } = {},
): TxUnconfirmedError | null {
  if (err instanceof TxUnconfirmedError) return err;
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NetworkError") return new TxUnconfirmedError("connection", tx);
  if (name === "ApiError") {
    const found = GATEWAY_NOT_FOUND.exec(messageOf(err));
    if (found) {
      const sent = found[1].toLowerCase();
      return new TxUnconfirmedError("timeout", { hash: tx.hash ?? sent, explorerHash: sent, validUntil: tx.validUntil });
    }
  }
  return null;
}

/**
 * Envía al gateway una transacción ya firmada. Si no se supo en qué quedó, lanza
 * `TxUnconfirmedError` con lo necesario para buscarla después en la red.
 */
export async function submitTracked<T>(
  send: () => Promise<T>,
  tx: { hash: string; xdr: string; networkPassphrase: string; kind?: string },
): Promise<T> {
  try {
    return await send();
  } catch (err) {
    const unknown = asUnconfirmed(err, { hash: tx.hash });
    if (!unknown) throw err;
    unknown.kind = tx.kind ?? null;
    // El plazo sale de la propia transacción, no del reloj de este equipo. Si no se puede leer,
    // queda sin plazo: solo se podrá comprobar, nunca dar por vencida.
    try {
      const { txValidUntil } = await import("@/lib/stellar-wallet");
      unknown.validUntil = txValidUntil(tx.xdr, tx.networkPassphrase);
    } catch {
      unknown.validUntil = null;
    }
    throw unknown;
  }
}
