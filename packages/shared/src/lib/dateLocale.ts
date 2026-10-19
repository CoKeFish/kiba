import { useTranslation } from "react-i18next";
import { enUS, es, ptBR, type Locale } from "date-fns/locale";

const LOCALES: Record<string, Locale> = { en: enUS, es, pt: ptBR };

/** Locale de date-fns del idioma activo ("hace 5 minutos", no "5 minutes ago"). */
export function useDateLocale(): Locale {
  const { i18n } = useTranslation();
  return LOCALES[(i18n.resolvedLanguage ?? "en").split("-")[0]] ?? enUS;
}
