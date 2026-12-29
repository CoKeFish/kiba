import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LanguageCycleButton } from "@/components/LanguageSwitcher";
import "./auth.css";

/**
 * Mascota de la columna izquierda y el color de los chevrones de píxel a cada lado. Son las versiones
 * del diseño para fondo oscuro (brazos y piernas en blanco); las de /agents tienen el trazo negro.
 */
const MASCOTS = {
  star: { src: "/auth/mascota-estrella.png", width: 238, height: 190, left: "var(--c-yellow)", right: "var(--c-green)" },
  triangle: { src: "/auth/mascota-triangulo.png", width: 205, height: 210, left: "var(--c-green)", right: "var(--c-yellow)" },
} as const;

type AuthShellProps = {
  /** Barra superior: pregunta y enlace a la otra pantalla (acceso ⇄ registro). */
  headerPrompt: string;
  headerLinkLabel: string;
  headerLinkTo: string;
  /** Título en dos partes: la segunda va resaltada sobre amarillo. */
  titleLead: string;
  titleMark: string;
  /** El resaltado va en su propia línea (acceso) o a continuación (registro). */
  titleStacked?: boolean;
  subtitle: string;
  mascot: keyof typeof MASCOTS;
  /** El formulario (columna derecha). */
  children: ReactNode;
};

/** Chevrón de píxel: siete bloques de 12×6 en escalera. */
function PixelChevron({ color }: { color: string }) {
  return (
    <svg className="auth-chevron" width="30" height="42" viewBox="0 0 30 42" style={{ color }} aria-hidden="true">
      {[0, 6, 12, 18, 12, 6, 0].map((x, i) => (
        <rect key={i} x={x} y={i * 6} width="12" height="6" fill="currentColor" />
      ))}
    </svg>
  );
}

/** Pie común de las pantallas de acceso y de las páginas legales. */
export function AuthFooter() {
  const { t } = useTranslation();
  return (
    <footer className="auth-footer">
      <span>{t("auth.footer_copyright")}</span>
      <span className="auth-footer-sep" aria-hidden="true">
        •
      </span>
      <Link to="/privacy" data-kb-event="pie: privacidad">
        {t("auth.footer_privacy")}
      </Link>
      <span className="auth-footer-sep" aria-hidden="true">
        •
      </span>
      <Link to="/terms" data-kb-event="pie: términos">
        {t("auth.footer_terms")}
      </Link>
    </footer>
  );
}

/**
 * Estructura de las pantallas de acceso y registro (rebrand, tema oscuro): barra superior, título
 * con mascota a la izquierda y el formulario a la derecha, sobre dos halos de color.
 */
export function AuthShell({
  headerPrompt,
  headerLinkLabel,
  headerLinkTo,
  titleLead,
  titleMark,
  titleStacked = false,
  subtitle,
  mascot,
  children,
}: AuthShellProps) {
  const { t } = useTranslation();
  const m = MASCOTS[mascot];

  return (
    <div className="auth-page">
      <img className="auth-halo auth-halo--blue" src="/auth/halo-azul.svg" width={940} height={760} alt="" aria-hidden="true" />
      <img className="auth-halo auth-halo--violet" src="/auth/halo-violeta.svg" width={720} height={660} alt="" aria-hidden="true" />

      <header className="auth-header">
        <Link to="/" className="auth-brand" aria-label="Kiba home">
          <img src="/logo-mark-white.png" alt="Kiba" className="auth-brand-logo" width={68} height={36} />
        </Link>
        <div className="auth-header-cta">
          <LanguageCycleButton className="auth-lang-btn" showIcon={false} />
          <span className="auth-header-prompt">{headerPrompt}</span>
          <Link
            to={headerLinkTo}
            className="auth-header-btn"
            data-kb-event="acceso: alternar entre acceso y registro"
            data-kb-destino={headerLinkTo}
          >
            {headerLinkLabel}
          </Link>
        </div>
      </header>

      <main className="auth-main">
        <section className="auth-intro">
          <h1 className={`auth-title${titleStacked ? " auth-title--stacked" : ""}`}>
            <span>{titleLead}</span> <mark className="auth-title__mark">{titleMark}</mark>
          </h1>
          <p className="auth-subtitle">{subtitle}</p>
          <div className="auth-mascot" aria-hidden="true">
            <PixelChevron color={m.left} />
            <img src={m.src} alt="" width={m.width} height={m.height} className="auth-mascot__img" />
            <PixelChevron color={m.right} />
          </div>
        </section>

        <section className="auth-panel">{children}</section>
      </main>

      <AuthFooter />
    </div>
  );
}
