/**
 * Errores que vienen de la wallet de la persona (Freighter, xBull, Albedo, Privy…), que no son
 * fallos de Kiba. El más común: la persona cerró o rechazó la ventana de firma.
 */

function textOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; error?: unknown; code?: unknown };
    return [e.message, e.error, e.code].filter((x) => typeof x === "string" || typeof x === "number").join(" ");
  }
  return "";
}

const REJECTED = /reject|declin|denied|deny|cancel|closed|dismiss|rechaz|cancelad|user abort/i;

/** La persona no firmó: cerró la ventana de la wallet o pulsó «rechazar». No se envió nada. */
export function isSignatureRejected(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    // Stellar Wallets Kit y Freighter usan -4 para «el usuario rechazó»; EIP-1193 usa 4001.
    if (code === -4 || code === 4001) return true;
  }
  return REJECTED.test(textOf(err));
}
