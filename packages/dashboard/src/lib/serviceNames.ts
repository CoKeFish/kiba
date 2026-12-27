import i18n from "@/i18n";
import type { Agent, Transaction } from "@/lib/api";

const SLUG = /^[a-z0-9][a-z0-9_-]*$/i;
const EXTERNAL_PREFIX = "ext:";
const URL_PREFIX = "x402:";

function known(group: "service_names" | "service_descriptions" | "movement_names", id: string): string {
  return SLUG.test(id) ? i18n.t(`${group}.${id}`, { defaultValue: "" }) : "";
}

/** `mi-servicio` → `Mi Servicio`. Lo que no es un identificador (un dominio, un texto) queda igual. */
function prettify(id: string): string {
  if (!SLUG.test(id)) return id;
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Nombre de un servicio para mostrar. El identificador (`web-scraper`) es el que usan el contrato,
 * la API y el asistente, y no se puede cambiar sin perder la historia del servicio: aquí solo se
 * le pone un nombre que se entienda. Los de Kiba están en `service_names` de cada idioma; los
 * demás salen del identificador.
 */
export function serviceToName(service: string): string {
  if (service.startsWith(EXTERNAL_PREFIX)) return prettify(service.slice(EXTERNAL_PREFIX.length));
  if (service.startsWith(URL_PREFIX)) return service.slice(URL_PREFIX.length);
  return known("service_names", service) || prettify(service);
}

/**
 * Descripción de un servicio en el idioma del panel. La del contrato es una sola y está escrita
 * para el asistente (parámetros, palabras de búsqueda); los servicios de Kiba tienen aquí una
 * para personas. Los demás muestran la suya.
 */
export function serviceToDescription(agent: Pick<Agent, "service" | "description">): string {
  return known("service_descriptions", agent.service) || agent.description;
}

/** Lo que se muestra de un movimiento: el servicio, o de dónde vino el dinero si no fue una llamada. */
export function movementToName(tx: Pick<Transaction, "type" | "service">): string {
  if (!tx.service) return "—";
  if (tx.type === "call" || tx.type === "refund") return serviceToName(tx.service);
  return known("movement_names", tx.service) || prettify(tx.service);
}
