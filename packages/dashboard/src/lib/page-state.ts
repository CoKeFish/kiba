/**
 * Lo que una página del panel necesita saber cuando pide algo y no llega: si no hay red, si la
 * sesión se cerró, o si fue otra cosa. Y el reloj, para las páginas que muestran plazos.
 *
 * Son los mismos tres casos que trata la página «Límites» (routes/Limits.tsx), que tiene su copia.
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";

/**
 * Si el navegador se sabe sin red. Hace falta mirarlo aparte: sin red, react-query no llega a
 * pedir nada y deja la consulta en pausa, sin error, así que la página se quedaría mostrando
 * «cargando» o los datos de antes sin avisar.
 */
export function useOffline(): boolean {
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return offline;
}

/**
 * La sesión se cerró (venció, o la persona salió en otra pestaña) y el panel todavía no lo sabe.
 * Devuelve `true` si el error era ese: se vuelve a comprobar la sesión y el panel lleva a iniciar
 * sesión, para volver a esta página después. Reintentar no serviría de nada.
 */
export function useSessionLost(): (error: unknown) => boolean {
  const { refresh } = useAuth();
  return useCallback(
    (error: unknown) => {
      if (!(error instanceof ApiError) || error.status !== 401) return false;
      void refresh();
      return true;
    },
    [refresh],
  );
}

/** Por qué no se pudo cargar: sin red, sin permiso, o cualquier otra cosa. */
export function loadProblem(error: unknown): "offline" | "forbidden" | "error" {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return "forbidden";
  return "error";
}

/**
 * La hora de ahora en segundos Unix, que se renueva sola. Un plazo que vence con la página abierta
 * tiene que dejar de ofrecer la respuesta sin esperar a que alguien recargue.
 */
export function useNowSeconds(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    const timer = setInterval(tick, everyMs);
    // Al volver a la pestaña el reloj puede venir atrasado: los temporizadores se frenan en segundo plano.
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [everyMs]);
  return now;
}
