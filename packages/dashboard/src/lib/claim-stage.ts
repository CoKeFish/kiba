/**
 * Lo que el panel calcula de un reclamo sin pedírselo al gateway: en manos de quién está, cuánto
 * falta para un plazo, y si lo escrito en un formulario vale antes de enviarlo.
 *
 * Las reglas son las del gateway (arbitration.ts) y las publicadas (docs/reglas-de-arbitraje.md).
 * Aquí se repiten solo para avisar antes de enviar: quien decide si algo vale es el gateway.
 *
 * Sin dependencias a propósito: tiene sus pruebas en test/claim-stage.test.ts.
 */

/** Los cuatro motivos de la sección 2 de las reglas, en el mismo orden. */
export const CLAIM_CATEGORIES = ["not_delivered", "not_as_described", "incomplete_or_damaged", "instructs_assistant"] as const;
export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];
export const isClaimCategory = (v: unknown): v is ClaimCategory =>
  typeof v === "string" && (CLAIM_CATEGORIES as readonly string[]).includes(v);

/** Lo que se escribe en un reclamo, en una respuesta o en una decisión: de 10 a 2.000 caracteres. */
export const CLAIM_TEXT_MIN = 10;
export const CLAIM_TEXT_MAX = 2000;

/** 1 USDC = 10 000 000 unidades base (7 decimales). */
export const USDC_DECIMALS = 7;
const UNITS_PER_USDC = 10 ** USDC_DECIMALS;

// ─── En manos de quién está ─────────────────────────────────────────────────

export type ClaimStage = "publisher" | "kiba" | "decided";

/** Los campos de un reclamo de los que sale su etapa. Faltan en un reclamo anterior al arbitraje. */
export interface StageFields {
  status: "open" | "rejected" | "refunded";
  publisherResponse?: string | null;
  publisherDueAt?: number | null;
}

/**
 * En manos de quién está un reclamo en el momento `nowS` (segundos Unix). Igual que el gateway:
 * abierto, sin respuesta del publicador y con su plazo todavía corriendo, espera al publicador;
 * abierto en cualquier otro caso, lo tiene Kiba; si no, ya se decidió.
 */
export function claimStage(claim: StageFields, nowS: number): ClaimStage {
  if (claim.status !== "open") return "decided";
  if (claim.publisherResponse == null && claim.publisherDueAt != null && nowS < claim.publisherDueAt) return "publisher";
  return "kiba";
}

/**
 * ¿Al publicador no se le preguntó? Pasa cuando no hubo etapa del publicador: ninguna cuenta
 * responde por esa llamada, o quien reclama es quien publica el servicio. También cuando Kiba
 * rechazó el reclamo sin más trámite antes de que respondiera: ahí el reclamo guarda el plazo que
 * corría. No es lo mismo que «no respondió», que es una falta suya. El gateway lo dice con
 * `not_asked`; uno anterior deja el plazo del publicador vacío, con `none` o sin respuesta. Un
 * reclamo anterior al arbitraje (sin motivo) no tuvo esa etapa y no hay nada que decir de ella.
 */
export function publisherNotAsked(claim: { category?: string | null; publisherResponse?: string | null; publisherDueAt?: number | null }): boolean {
  if (claim.publisherResponse === "not_asked") return true;
  if (claim.category == null || claim.publisherDueAt != null) return false;
  return claim.publisherResponse == null || claim.publisherResponse === "none";
}

// ─── Plazos ─────────────────────────────────────────────────────────────────

export type TimeLeft = { expired: true } | { expired: false; unit: "hours" | "minutes"; count: number };

/**
 * Cuánto falta para un plazo, en horas enteras, o en minutos cuando queda menos de una hora.
 * Siempre hacia abajo: con 47 h 59 min se dice 47, para no prometer más tiempo del que hay.
 */
export function timeLeft(dueAtS: number, nowS: number): TimeLeft {
  const seconds = dueAtS - nowS;
  if (!(seconds > 0)) return { expired: true };
  if (seconds >= 3600) return { expired: false, unit: "hours", count: Math.floor(seconds / 3600) };
  return { expired: false, unit: "minutes", count: Math.max(1, Math.floor(seconds / 60)) };
}

// ─── Lo que se escribe ──────────────────────────────────────────────────────

export type TextProblem = "too_short" | "too_long" | "no_words";
export type CheckedText = { ok: true; text: string; length: number } | { ok: false; reason: TextProblem; length: number };

// La misma limpieza que hace el gateway (`writtenText`, en packages/gateway/src/arbitration.ts):
// si una cambia, cambia la otra. Se conservan cuatro marcas que sí cambian lo que se ve: las dos
// uniones (persa, emojis compuestos) y los dos selectores que dicen si un símbolo se pinta como
// emoji.
const KEPT_MARKS = "\\u200c\\u200d\\ufe0e\\ufe0f";
const HIDDEN = new RegExp(
  `[\\u2800\\ufff9-\\ufffc]|\\p{Cs}|\\p{Noncharacter_Code_Point}|(?![${KEPT_MARKS}])\\p{Default_Ignorable_Code_Point}`,
  "gu",
);
/** Lo que queda en el texto pero no se lee: no cuenta para el mínimo. */
const UNREAD = new RegExp(`[${KEPT_MARKS}\\p{Co}\\p{Cn}]`, "gu");
const MARKS_AT_START = new RegExp(`^[${KEPT_MARKS}\\s]+`, "u");
const MARKS_IN_A_ROW = new RegExp(`([${KEPT_MARKS}]{2})[${KEPT_MARKS}]+`, "gu");

/**
 * Lo escrito, como lo va a guardar el gateway: sin lo que no se ve y sin espacios en las puntas.
 * Lo que no se ve son los caracteres de control (el salto de línea y la tabulación se quedan),
 * todo lo que Unicode marca como «se ignora al mostrar» (las marcas que cambian el sentido de
 * lectura, los rellenos, los caracteres «tag»), el espacio en blanco del braille y los códigos que
 * no dicen nada. Otras personas van a leer este texto, y no puede traer nada escondido. De las
 * cuatro marcas que se conservan quedan dos seguidas como mucho, y ninguna al principio.
 */
export function cleanClaimText(raw: string): string {
  return (
    raw
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
      .replace(HIDDEN, "")
      .replace(MARKS_IN_A_ROW, "$1")
      .replace(MARKS_AT_START, "")
      .trim()
  );
}

/** Cuántos caracteres guarda el gateway: caracteres y no unidades de código (un emoji vale uno). */
export function claimTextLength(raw: string): number {
  return [...cleanClaimText(raw)].length;
}

/**
 * Cuántos cuentan para el mínimo: lo que se lee. No cuentan las marcas que se conservan ni lo que
 * se ve como un recuadro vacío, y varios espacios o saltos de línea seguidos cuentan como uno.
 */
export function claimTextRead(raw: string): number {
  return [...cleanClaimText(raw).replace(UNREAD, "").replace(/\s+/gu, " ").trim()].length;
}

/**
 * ¿Vale lo escrito? Al menos `min` caracteres que se lean y como mucho `max` en total, contados
 * como los cuenta el gateway. Un texto que tiene que explicar algo lleva además al menos una letra
 * o un número: diez signos de exclamación, o diez emojis, no dicen qué pasó. Cuando falta texto,
 * `length` es lo que se lee, para decir cuánto falta.
 */
export function checkClaimText(raw: string, min = CLAIM_TEXT_MIN, max = CLAIM_TEXT_MAX): CheckedText {
  const text = cleanClaimText(raw);
  const length = [...text].length;
  const read = claimTextRead(raw);
  if (read < min) return { ok: false, reason: "too_short", length: read };
  if (length > max) return { ok: false, reason: "too_long", length };
  if (min > 1 && !/[\p{L}\p{N}]/u.test(text)) return { ok: false, reason: "no_words", length };
  return { ok: true, text, length };
}

/**
 * Una cantidad de caracteres para leer, con separador de miles: «2.000» en español y en portugués,
 * «2,000» en inglés, como en las reglas publicadas. A mano, porque en español el navegador no
 * separa los números de cuatro cifras y saldría «2000».
 */
export function formatCount(n: number, lang: string | undefined): string {
  const separator = (lang ?? "").toLowerCase().startsWith("en") ? "," : ".";
  return String(Math.trunc(Number.isFinite(n) ? n : 0)).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

// ─── Montos en USDC ─────────────────────────────────────────────────────────

export type AmountProblem = "empty" | "not_a_number" | "negative" | "too_many_decimals" | "zero" | "over" | "not_partial";
export type ParsedAmount = { ok: true; baseUnits: number; text: string } | { ok: false; reason: AmountProblem };

/**
 * Lee un monto en USDC escrito por una persona y lo deja en unidades base, sin pasar por números
 * con coma flotante. Vale el punto o la coma como separador decimal; no valen signos, exponentes
 * ni separadores de miles. `totalBaseUnits` es lo que costó la llamada: el monto no puede pasarlo.
 * Con `partial`, además tiene que ser menos que todo (la propuesta de una parte del publicador).
 * `text` es el monto como hay que enviarlo al gateway: con punto y sin ceros de sobra.
 */
export function parseUsdcAmount(raw: string, totalBaseUnits: number, opts: { partial?: boolean } = {}): ParsedAmount {
  const typed = raw.trim();
  if (typed === "") return { ok: false, reason: "empty" };
  if (/^[-−]\s*[\d.,]/.test(typed)) return { ok: false, reason: "negative" };
  const match = /^(\d*)(?:[.,](\d*))?$/.exec(typed);
  if (!match) return { ok: false, reason: "not_a_number" };
  const whole = match[1];
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (whole === "" && (match[2] ?? "") === "") return { ok: false, reason: "not_a_number" };
  if (fraction.length > USDC_DECIMALS) return { ok: false, reason: "too_many_decimals" };
  const baseUnits = Number(whole || "0") * UNITS_PER_USDC + Number(fraction.padEnd(USDC_DECIMALS, "0") || "0");
  if (!Number.isSafeInteger(baseUnits)) return { ok: false, reason: "over" };
  if (baseUnits === 0) return { ok: false, reason: "zero" };
  if (baseUnits > totalBaseUnits) return { ok: false, reason: "over" };
  if (opts.partial && baseUnits >= totalBaseUnits) return { ok: false, reason: "not_partial" };
  return { ok: true, baseUnits, text: usdcToInput(baseUnits) };
}

function usdcParts(baseUnits: number): { whole: string; fraction: string } {
  const units = Number.isFinite(baseUnits) ? Math.max(0, Math.round(baseUnits)) : 0;
  return {
    whole: String(Math.floor(units / UNITS_PER_USDC)),
    fraction: String(units % UNITS_PER_USDC).padStart(USDC_DECIMALS, "0").replace(/0+$/, ""),
  };
}

/** Unidades base como monto para un campo o para enviar: «0.05», «1.5», «12». Sin notación científica. */
export function usdcToInput(baseUnits: number): string {
  const { whole, fraction } = usdcParts(baseUnits);
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * Unidades base como monto para leer, exacto y con dos decimales por lo menos: «0.05», «1.50»,
 * «0.0000001». No redondea: lo que se lee es lo que se reclamó, se propuso o se devolvió.
 */
export function formatUsdc(baseUnits: number): string {
  const { whole, fraction } = usdcParts(baseUnits);
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

/** Un monto que ya viene escrito con sus 7 decimales («0.0500000») sin los ceros de sobra: «0.05». */
export function trimUsdcText(text: string): string {
  const match = /^(\d+)\.(\d+)$/.exec(text);
  if (!match) return text;
  return `${match[1]}.${match[2].replace(/0+$/, "").padEnd(2, "0")}`;
}

// ─── Porcentajes ────────────────────────────────────────────────────────────

export type PercentProblem = "empty" | "not_a_number" | "out_of_range" | "too_many_decimals";
export type ParsedPercent = { ok: true; value: number; hundredths: number } | { ok: false; reason: PercentProblem };

/**
 * Lee un porcentaje escrito por una persona: más de 0 y hasta 100, con dos decimales como mucho.
 * Vale el punto o la coma, y un «%» al final. `hundredths` son centésimas enteras (33,33 → 3333).
 */
export function parsePercent(raw: string): ParsedPercent {
  const typed = raw.trim().replace(/\s*%$/, "");
  if (typed === "") return { ok: false, reason: raw.trim() === "" ? "empty" : "not_a_number" };
  if (/^[-−]\s*[\d.,]/.test(typed)) return { ok: false, reason: "out_of_range" };
  const match = /^(\d*)(?:[.,](\d*))?$/.exec(typed);
  if (!match) return { ok: false, reason: "not_a_number" };
  const whole = match[1];
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (whole === "" && (match[2] ?? "") === "") return { ok: false, reason: "not_a_number" };
  if (fraction.length > 2) return { ok: false, reason: "too_many_decimals" };
  const hundredths = Number(whole || "0") * 100 + Number(fraction.padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(hundredths) || hundredths <= 0 || hundredths > 10_000) return { ok: false, reason: "out_of_range" };
  return { ok: true, value: hundredths / 100, hundredths };
}

/**
 * Lo que devuelve un porcentaje de lo reclamado, en unidades base. Igual que el gateway: lo que
 * no da un número exacto de unidades se redondea hacia arriba, a favor del usuario.
 */
export function refundOfPercent(amountBaseUnits: number, hundredths: number): number {
  return Number((BigInt(amountBaseUnits) * BigInt(hundredths) + 9999n) / 10000n);
}

// ─── Errores del gateway ────────────────────────────────────────────────────

/**
 * Los códigos con los que el gateway dice por qué no se pudo presentar un reclamo (`file`),
 * responderlo (`respond`) o decidirlo (`decide`). Cada uno tiene su frase en `claims.error.*`.
 */
export const CLAIM_ERROR_CODES = {
  file: [
    "invalid_category",
    "invalid_text",
    "invalid_transaction",
    "already_claimed",
    "too_many_open",
    "too_late",
    "already_refunded",
    "external_api",
    "license_purchase",
    "free_call",
    "nothing_held",
    "not_a_call",
    "not_claimable",
    "not_found",
  ],
  respond: ["invalid_response", "invalid_amount", "invalid_text", "not_found", "already_responded", "deadline_passed", "not_open", "self_claim"],
  decide: [
    "invalid_text",
    "invalid_decision",
    "invalid_amount",
    "invalid_percent",
    "amount_over",
    "party_cannot_decide",
    "publisher_deadline_running",
    "summary_not_allowed",
    "not_open",
    "already_released",
    "retention_off",
    "not_found",
  ],
} as const;
export type ClaimFlow = keyof typeof CLAIM_ERROR_CODES;

/**
 * La clave de idioma de un fallo, por su código. Un código que el panel no conoce, o un fallo sin
 * código, da la frase general: nunca el texto del gateway, que viene en español. `reached: false`
 * es que el gateway ni respondió (sin red, caído, tardó de más).
 */
export function claimErrorKey(flow: ClaimFlow, problem: { reached: boolean; code?: string }): string {
  if (!problem.reached) return "claims.error.network";
  const code = problem.code;
  return code && (CLAIM_ERROR_CODES[flow] as readonly string[]).includes(code) ? `claims.error.${flow}.${code}` : "claims.error.generic";
}

/**
 * Los errores que quieren decir que lo que muestra la pantalla ya no es cierto (otro respondió,
 * se decidió, venció el plazo): hay que volver a pedir la lista.
 */
export const STALE_CLAIM_CODES: readonly string[] = [
  "already_claimed",
  "too_late",
  "already_refunded",
  "license_purchase",
  "already_responded",
  "deadline_passed",
  "not_open",
  "not_found",
  "publisher_deadline_running",
  "party_cannot_decide",
  "already_released",
];
