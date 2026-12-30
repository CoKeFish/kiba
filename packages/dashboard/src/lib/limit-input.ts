/**
 * Lo que una persona escribe en un campo de límite de gasto, y cómo se le muestra un límite.
 *
 * Sin dependencias a propósito: tiene sus pruebas en test/limit-input.test.ts.
 */

/** El gateway guarda los límites con 7 decimales (1 USD = 10 000 000 unidades base). */
export const LIMIT_DECIMALS = 7;

export type LimitProblem = "empty" | "not_a_number" | "negative" | "too_many_decimals";

export type ParsedLimit = { ok: true; value: number } | { ok: false; reason: LimitProblem };

/**
 * Lee lo escrito en el campo. Vale el punto o la coma como separador decimal: «0,5» y «0.5» son
 * medio dólar. No vale nada más: ni signos, ni exponentes («1e3»), ni separadores de miles. Con
 * más de 7 decimales no se redondea: se dice, porque «0.00000004» redondeado es un límite de 0.
 */
export function parseLimit(raw: string): ParsedLimit {
  const text = raw.trim();
  if (text === "") return { ok: false, reason: "empty" };
  if (/^[-−]\s*[\d.,]/.test(text)) return { ok: false, reason: "negative" };
  const match = /^(\d*)(?:[.,](\d*))?$/.exec(text);
  if (!match) return { ok: false, reason: "not_a_number" };
  const whole = match[1];
  const fraction = match[2] ?? "";
  if (whole === "" && fraction === "") return { ok: false, reason: "not_a_number" };
  if (fraction.replace(/0+$/, "").length > LIMIT_DECIMALS) return { ok: false, reason: "too_many_decimals" };
  const value = Number(`${whole || "0"}.${fraction || "0"}`);
  if (!Number.isFinite(value)) return { ok: false, reason: "not_a_number" };
  return { ok: true, value };
}

/** Un límite guardado, como texto para el campo: sin notación científica y sin ceros de sobra. */
export function limitToInput(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  const fixed = value.toFixed(LIMIT_DECIMALS);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

const EXACT_USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: LIMIT_DECIMALS,
});

/**
 * Un monto de la vista de límites, sin esconder decimales: «$0.125» y no «$0.13», para que lo
 * que se lee sea lo que se guardó y lo que se compara. Siempre con dos decimales por lo menos.
 */
export function formatLimitUsd(value: number): string {
  return EXACT_USD.format(Number.isFinite(value) ? value : 0);
}
