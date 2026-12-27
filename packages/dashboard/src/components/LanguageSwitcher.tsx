import { useTranslation } from "react-i18next";
import { Globe } from "lucide-react";
import { SUPPORTED_LANGS, LANG_LABELS, type Lang } from "@/i18n";

/**
 * Idioma en un solo botón: muestra el actual y cada clic pasa al siguiente (EN → ES → PT → EN).
 * Va junto a «Cerrar sesión» en la barra lateral y en la barra superior de acceso y registro.
 * Persiste vía i18next-browser-languagedetector (localStorage "kiba_lang").
 */
export function LanguageCycleButton({
  className = "app-lang-btn",
  showIcon = true,
}: {
  /** Clase del botón: la del menú del panel por defecto; las pantallas de acceso usan la suya. */
  className?: string;
  showIcon?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const active = (i18n.resolvedLanguage ?? "en").split("-")[0] as Lang;
  const next = SUPPORTED_LANGS[(SUPPORTED_LANGS.indexOf(active) + 1) % SUPPORTED_LANGS.length];
  const label = `${t("nav.language")}: ${LANG_LABELS[active]} → ${LANG_LABELS[next]}`;

  return (
    <button
      type="button"
      className={className}
      onClick={() => i18n.changeLanguage(next)}
      aria-label={label}
      title={label}
      data-kb-event="idioma: cambiar idioma"
      data-kb-idioma={next}
    >
      {showIcon && <Globe size={18} />}
      {LANG_LABELS[active]}
    </button>
  );
}
