// URLs de las dos webs. Comparten sesión: el gateway emite la cookie con
// COOKIE_DOMAIN=.kiba.tools en prod (en local, localhost comparte cookies entre puertos).
export const APP_URL = (import.meta.env.VITE_APP_URL || "https://app.kiba.tools").replace(/\/$/, "");
export const DEVELOPER_URL = (import.meta.env.VITE_DEVELOPER_URL || "https://developers.kiba.tools").replace(/\/$/, "");
export const DOCS_URL = "https://docs.kiba.tools";

/**
 * ¿Es `next` un destino seguro tras el login? Solo rutas internas o la web de
 * desarrollador (evita redirecciones abiertas a dominios ajenos).
 */
export function safeNext(next: string | null | undefined): string | null {
  if (!next) return null;
  if (next.startsWith("/") && !next.startsWith("//")) return next;
  try {
    const u = new URL(next);
    if (u.origin === new URL(DEVELOPER_URL).origin) return u.toString();
  } catch {
    /* no es URL */
  }
  return null;
}
