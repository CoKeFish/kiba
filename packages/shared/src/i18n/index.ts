import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import en from "./locales/en.json";
import es from "./locales/es.json";
import pt from "./locales/pt.json";

// Además de los archivos base, cada área puede traer sus textos en
// locales/<área>/<idioma>.json; se fusionan sobre la base al arrancar.
type Dict = { [k: string]: string | Dict };
const areaFiles = import.meta.glob<{ default: Dict }>("./locales/*/*.json", { eager: true });

function deepMerge(target: Dict, src: Dict): Dict {
  for (const [k, v] of Object.entries(src)) {
    target[k] = typeof v === "object" && typeof target[k] === "object" ? deepMerge({ ...(target[k] as Dict) }, v) : v;
  }
  return target;
}

function withAreas(lang: string, base: Dict): Dict {
  let out: Dict = { ...base };
  for (const [path, mod] of Object.entries(areaFiles)) {
    if (path.endsWith(`/${lang}.json`)) out = deepMerge(out, mod.default);
  }
  return out;
}

export const SUPPORTED_LANGS = ["en", "es", "pt"] as const;
export type Lang = (typeof SUPPORTED_LANGS)[number];

export const LANG_LABELS: Record<Lang, string> = {
  en: "EN",
  es: "ES",
  pt: "PT",
};

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      en: { translation: withAreas("en", en) },
      es: { translation: withAreas("es", es) },
      pt: { translation: withAreas("pt", pt) },
    },
    fallbackLng: "en",
    supportedLngs: SUPPORTED_LANGS as unknown as string[],
    load: "languageOnly", // "es-CO" -> "es"
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
      lookupLocalStorage: "kiba_lang",
    },
    interpolation: {
      escapeValue: false, // React ya escapa
    },
  });

// Mantener <html lang> sincronizado con el idioma activo.
const syncDocumentLang = (lng: string) => {
  document.documentElement.lang = (lng || "en").split("-")[0];
};
syncDocumentLang(i18n.resolvedLanguage ?? "en");
i18n.on("languageChanged", syncDocumentLang);

export default i18n;
