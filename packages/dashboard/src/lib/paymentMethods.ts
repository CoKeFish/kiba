// Métodos de recarga: cómo se presentan y cómo se agrupan por país.
//
// El gateway decide qué métodos están activos (`/v1/payments/config`) y dice de qué
// país es cada uno (`country`: código ISO como "CO", "Intl" o "Cripto"). Aquí solo
// se describe cada método para el usuario. Un método nuevo (p.ej. Pix en Brasil o
// SPEI en México) aparece en su grupo aunque no esté en esta tabla; añadirlo aquí
// solo le da nombre, descripción e icono propios.
import { Coins, CreditCard, FlaskConical, Landmark, QrCode, Wallet, type LucideIcon } from "lucide-react";
import type { PaymentMethod } from "@kiba/shared/lib/api";
import type { Tone } from "@kiba/shared/ui/kit";

/** Id del método local "créditos de prueba" (POST /v1/topup, no pasa por un PSP). */
export const TEST_METHOD = "test";

export type Currency = "COP" | "USD";

export interface MethodInfo {
  id: string;
  /** Clave i18n del nombre; si no hay, se usa el `label` del gateway. */
  nameKey?: string;
  label: string;
  /** Clave i18n de la descripción de una línea. */
  descKey: string;
  /** Clave i18n de cuánto tarda en llegar el saldo. */
  etaKey: string;
  icon: LucideIcon;
  tone: Tone;
  /** Moneda en la que el usuario elige el monto. */
  currency: Currency;
  country: string;
  sandbox: boolean;
}

const KNOWN: Record<string, Omit<MethodInfo, "id" | "label" | "country" | "sandbox" | "currency">> = {
  "bre-b-sandbox": { nameKey: "topup.methods.breb.name", descKey: "topup.methods.breb.desc", etaKey: "topup.eta.instant", icon: QrCode, tone: "green" },
  wompi: { nameKey: "topup.methods.wompi.name", descKey: "topup.methods.wompi.desc", etaKey: "topup.eta.instant", icon: Landmark, tone: "yellow" },
  stripe: { nameKey: "topup.methods.card.name", descKey: "topup.methods.card.desc", etaKey: "topup.eta.instant", icon: CreditCard, tone: "blue" },
  paypal: { nameKey: "topup.methods.paypal.name", descKey: "topup.methods.paypal.desc", etaKey: "topup.eta.instant", icon: Wallet, tone: "purple" },
  "stellar-usdc": { nameKey: "topup.methods.usdc.name", descKey: "topup.methods.usdc.desc", etaKey: "topup.eta.minute", icon: Coins, tone: "blue" },
};

/** Moneda local por país (para los montos). Lo que no esté aquí se paga en USD. */
const LOCAL_CURRENCY: Record<string, Currency> = { CO: "COP" };

export function describeMethod(m: PaymentMethod): MethodInfo {
  const country = m.country ?? "Intl";
  const known = KNOWN[m.provider];
  return {
    id: m.provider,
    label: m.label,
    country,
    sandbox: m.sandbox,
    currency: LOCAL_CURRENCY[country] ?? "USD",
    ...(known ?? { descKey: "topup.methods.generic.desc", etaKey: "topup.eta.instant", icon: CreditCard, tone: "blue" as Tone }),
  };
}

export const TEST_METHOD_INFO: MethodInfo = {
  id: TEST_METHOD,
  nameKey: "topup.methods.test.name",
  label: "Test",
  descKey: "topup.methods.test.desc",
  etaKey: "topup.eta.instant",
  icon: FlaskConical,
  tone: "pink",
  currency: "USD",
  country: "Test",
  sandbox: true,
};

export interface MethodGroup {
  key: "local" | "intl" | "crypto" | "other" | "test";
  /** Para "local" y "other", el país (ISO) del grupo. */
  country?: string;
  methods: MethodInfo[];
}

const isCountryCode = (c: string) => /^[A-Z]{2}$/.test(c);

/**
 * Orden pensado para quien paga: primero lo de su país, luego lo que sirve desde
 * cualquier país, cripto, el resto de países (plegado) y, al final, las pruebas.
 */
export function groupMethods(methods: MethodInfo[], userCountry: string | null): MethodGroup[] {
  const groups: MethodGroup[] = [];
  const local = userCountry ? methods.filter((m) => m.country === userCountry) : [];
  if (local.length) groups.push({ key: "local", country: userCountry!, methods: local });
  const intl = methods.filter((m) => m.country === "Intl");
  if (intl.length) groups.push({ key: "intl", methods: intl });
  const crypto = methods.filter((m) => m.country === "Cripto");
  if (crypto.length) groups.push({ key: "crypto", methods: crypto });
  const others = methods.filter((m) => isCountryCode(m.country) && m.country !== userCountry);
  for (const c of [...new Set(others.map((m) => m.country))]) {
    groups.push({ key: "other", country: c, methods: others.filter((m) => m.country === c) });
  }
  groups.push({ key: "test", methods: [TEST_METHOD_INFO] });
  return groups;
}

/** Países que tienen al menos un método local. */
export function countriesWithMethods(methods: MethodInfo[]): string[] {
  return [...new Set(methods.map((m) => m.country).filter(isCountryCode))];
}

const COUNTRY_KEY = "kiba.payments.country";

/** País desde el que paga: el que eligió antes o el de la configuración del navegador. */
export function initialCountry(): string | null {
  try {
    const saved = localStorage.getItem(COUNTRY_KEY);
    if (saved) return saved === "none" ? null : saved;
  } catch {
    /* sin almacenamiento */
  }
  for (const lang of navigator.languages ?? [navigator.language]) {
    const region = lang.split("-")[1];
    if (region && isCountryCode(region.toUpperCase())) return region.toUpperCase();
  }
  return null;
}

export function saveCountry(c: string | null) {
  try {
    localStorage.setItem(COUNTRY_KEY, c ?? "none");
  } catch {
    /* sin almacenamiento */
  }
}

export function countryName(code: string, lang: string): string {
  try {
    return new Intl.DisplayNames([lang], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export const QUICK_AMOUNTS: Record<Currency, number[]> = {
  COP: [20_000, 50_000, 100_000, 200_000],
  USD: [5, 10, 25, 50],
};
export const DEFAULT_AMOUNT: Record<Currency, number> = { COP: 50_000, USD: 10 };
/** Límites del gateway: 1.000–4.000.000 COP por cobro; créditos de prueba hasta 1.000 USD. */
export const MIN_AMOUNT: Record<Currency, number> = { COP: 1_000, USD: 1 };

/** "$ 50.000 COP" / "$10 USD": el código evita confundir pesos con dólares. */
export function formatMoney(amount: number, currency: Currency, lang: string): string {
  const n = new Intl.NumberFormat(currency === "COP" ? "es-CO" : lang, {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    maximumFractionDigits: currency === "COP" ? 0 : 2,
  }).format(amount);
  return `${n} ${currency}`;
}

/** Igual sin el código, para los botones de monto (la moneda ya se ve al lado). */
export function formatMoneyShort(amount: number, currency: Currency, lang: string): string {
  return formatMoney(amount, currency, lang).replace(` ${currency}`, "");
}
