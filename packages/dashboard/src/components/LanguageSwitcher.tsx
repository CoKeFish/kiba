import { useTranslation } from "react-i18next";
import { Globe } from "lucide-react";
import { SUPPORTED_LANGS, LANG_LABELS, type Lang } from "@/i18n";

type Props = {
  /** "sidebar" = pastilla compacta a lo ancho; "floating" = esquina sobre fondo claro. */
  variant?: "sidebar" | "floating";
};

/**
 * Selector de idioma EN · ES · PT. Persiste vía i18next-browser-languagedetector
 * (localStorage "kiba_lang"), así que no necesita estado propio.
 */
export function LanguageSwitcher({ variant = "sidebar" }: Props) {
  const { i18n } = useTranslation();
  const active = (i18n.resolvedLanguage ?? "en").split("-")[0] as Lang;

  return (
    <div
      role="group"
      aria-label="Language"
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${SUPPORTED_LANGS.length}, 1fr)`,
        gap: 4,
        padding: 4,
        borderRadius: 999,
        background: variant === "floating" ? "#fff" : "var(--color-bg-soft)",
        border: "1px solid var(--color-border)",
      }}
    >
      {SUPPORTED_LANGS.map((lng) => {
        const isActive = active === lng;
        return (
          <button
            key={lng}
            type="button"
            onClick={() => i18n.changeLanguage(lng)}
            aria-pressed={isActive}
            data-kb-event="idioma: cambiar idioma"
            data-kb-idioma={lng}
            style={{
              padding: "5px 8px",
              borderRadius: 999,
              border: "none",
              cursor: "pointer",
              fontFamily: "var(--font-sans)",
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.02em",
              background: isActive ? "var(--color-primary)" : "transparent",
              color: isActive ? "var(--color-primary-fg)" : "var(--color-fg-subtle)",
              transition: "all var(--dur-fast) var(--ease-out)",
            }}
          >
            {LANG_LABELS[lng]}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Idioma en un solo botón: muestra el actual y cada clic pasa al siguiente (EN → ES → PT → EN).
 * Va junto a «Cerrar sesión» en la barra lateral.
 */
export function LanguageCycleButton() {
  const { t, i18n } = useTranslation();
  const active = (i18n.resolvedLanguage ?? "en").split("-")[0] as Lang;
  const next = SUPPORTED_LANGS[(SUPPORTED_LANGS.indexOf(active) + 1) % SUPPORTED_LANGS.length];
  const label = `${t("nav.language")}: ${LANG_LABELS[active]} → ${LANG_LABELS[next]}`;

  return (
    <button
      type="button"
      className="app-lang-btn"
      onClick={() => i18n.changeLanguage(next)}
      aria-label={label}
      title={label}
      data-kb-event="idioma: cambiar idioma"
      data-kb-idioma={next}
    >
      <Globe size={15} />
      {LANG_LABELS[active]}
    </button>
  );
}
