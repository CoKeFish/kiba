/**
 * Traductor de errores: convierte cualquier error en un texto para la persona, en el idioma del
 * panel. El gateway responde en español y pensado para el asistente; aquí se decide qué decir
 * según el estado HTTP y el código, y el texto del gateway queda solo como detalle.
 *
 * Uso: `describeError(err, t)` o, con un texto propio para el caso general,
 * `describeError(err, t, t("credentials.err_create"))`.
 */
import type { TFunction } from "i18next";
import { ApiError, NetworkError } from "@/lib/api";
import { isSignatureRejected } from "@/lib/wallet-errors";

/** Hora local en que se puede reintentar, a partir de segundos Unix. */
function retryTime(retryAt: number): string {
  return new Date(retryAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** El texto del gateway, si aporta algo (no es solo «HTTP 500»). */
function detailOf(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!msg || /^HTTP \d+$/.test(msg)) return null;
  return msg;
}

/**
 * @param fallback Texto ya traducido para cuando el error no tiene una causa conocida
 *                 (por ejemplo «No pudimos crear la clave»). Por defecto, uno genérico.
 */
export function describeError(err: unknown, t: TFunction, fallback?: string): string {
  // Sin red o Kiba caído: el mensaje ya viene traducido.
  if (err instanceof NetworkError) return err.message;

  if (err instanceof ApiError) {
    if (err.code === "daily_limit_reached") {
      return err.retryAt
        ? t("errors.daily_limit", { time: retryTime(err.retryAt) })
        : t("errors.daily_limit_no_time");
    }
    if (err.code === "price_over_daily_limit") return t("errors.price_over_limit");
    if (err.status === 401) return t("errors.session");
    if (err.status === 403) return t("errors.forbidden");
    if (err.status === 404) return t("errors.not_found");
    if (err.status === 429) return t("errors.rate_limited");
    if (err.status >= 500) return t("errors.server");
  } else if (isSignatureRejected(err)) {
    // La persona cerró o rechazó la ventana de su wallet.
    return t("errors.signature_rejected");
  }

  // Causa no reconocida: el texto general y, si lo hay, el detalle que dio el gateway.
  const message = fallback ?? t("errors.generic");
  const detail = detailOf(err);
  return detail ? t("errors.with_detail", { message, detail }) : message;
}

/** La causa es que no hay permiso (y no un fallo): para mostrar «sin permiso» en vez de «error». */
export function isForbidden(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403;
}

/** La causa es la red (sin internet o Kiba no responde). */
export function isNetworkProblem(err: unknown): boolean {
  return err instanceof NetworkError;
}
