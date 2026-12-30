/**
 * Estado de la conexión del panel, para avisarle a la persona en vez de mostrar pantallas vacías.
 *
 *  - "offline": el navegador dice que no hay red.
 *  - "unreachable": hay red, pero la última petición a Kiba no llegó o no obtuvo respuesta.
 *  - "online": todo normal.
 *
 * `lib/api.ts` avisa aquí cada vez que una petición falla por red o vuelve a funcionar.
 */
import { useSyncExternalStore } from "react";

export type ConnectionState = "online" | "offline" | "unreachable";

let unreachable = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/** Una petición a Kiba no llegó o no obtuvo respuesta. */
export function reportNetworkFailure() {
  if (unreachable) return;
  unreachable = true;
  emit();
}

/** Kiba respondió (aunque sea con un error): la conexión funciona. */
export function reportNetworkSuccess() {
  if (!unreachable) return;
  unreachable = false;
  emit();
}

export function getConnection(): ConnectionState {
  if (isBrowserOffline()) return "offline";
  return unreachable ? "unreachable" : "online";
}

if (typeof window !== "undefined") {
  // Al volver la red se da por buena la conexión; si Kiba sigue sin responder, la próxima
  // petición lo vuelve a marcar.
  window.addEventListener("online", () => {
    unreachable = false;
    emit();
  });
  window.addEventListener("offline", emit);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useConnection(): ConnectionState {
  return useSyncExternalStore(subscribe, getConnection, () => "online" as ConnectionState);
}
