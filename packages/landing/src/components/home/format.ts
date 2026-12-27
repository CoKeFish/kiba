// Formato de cifras del Home según el idioma de la página.
import type { Lang } from "../../i18n/utils";

const LOCALES: Record<Lang, string> = { en: "en-US", es: "es-CO", pt: "pt-BR" };

export function localeOf(lang: Lang): string {
  return LOCALES[lang];
}

/** Dólares con el prefijo US$: 0.03 → «US$0,03», 0.0003 → «US$0,0003». */
export function usd(amount: number, lang: Lang): string {
  const n = new Intl.NumberFormat(LOCALES[lang], { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(amount);
  return `US$${n}`;
}

/** Pesos colombianos sin decimales: 3069900 → «$ 3.069.900». */
export function cop(amount: number, lang: Lang): string {
  return new Intl.NumberFormat(LOCALES[lang], { style: "currency", currency: "COP", maximumFractionDigits: 0 }).format(amount);
}

/** Guía «Publica un servicio» de docs.kiba.tools (español sin prefijo). */
export function publishDocsUrl(lang: Lang): string {
  return `https://docs.kiba.tools/${lang === "es" ? "" : `${lang}/`}publica-un-servicio`;
}
