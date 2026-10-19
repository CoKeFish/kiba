import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LanguageSwitcher } from "@kiba/shared/components/LanguageSwitcher";
import "./auth.css";

// Una sola mascota asomándose por encima de la tarjeta.
const MASCOTS = {
  triangle: "/agents/triangle.png",
  heart: "/agents/heart-peek.png",
} as const;

type MascotKind = keyof typeof MASCOTS;

type AuthShellProps = {
  headerPrompt: string;
  headerLinkLabel: string;
  headerLinkTo: string;
  headerLinkAccent?: boolean;
  mascot?: MascotKind | false;
  children: ReactNode;
};

export function AuthShell({
  headerPrompt,
  headerLinkLabel,
  headerLinkTo,
  headerLinkAccent = false,
  mascot = "triangle",
  children,
}: AuthShellProps) {
  const { t } = useTranslation();

  return (
    <div className="auth-page">
      <header className="auth-header">
        <Link to="/" className="kiba-brand-link" aria-label={t("shell.home")}>
          <img src="/logo.png" alt="Kiba" className="kiba-logo" />
        </Link>
        <div className="auth-header__cta">
          <span className="auth-header__prompt">{headerPrompt}</span>
          <Link
            to={headerLinkTo}
            className={`k-btn k-btn--sm ${headerLinkAccent ? "k-btn--primary" : "k-btn--secondary"}`}
          >
            {headerLinkLabel}
          </Link>
        </div>
      </header>

      <main className="auth-main">
        <div className="auth-card-wrap">
          {mascot && (
            <img
              src={MASCOTS[mascot]}
              alt=""
              className="auth-mascot"
              width={120}
              height={120}
              aria-hidden="true"
            />
          )}
          <div className="k-panel auth-card">{children}</div>
        </div>
      </main>

      <footer className="auth-footer">
        <div className="auth-footer__lang">
          <LanguageSwitcher variant="floating" />
        </div>
        <span>{t("auth.footer_copyright")}</span>
      </footer>
    </div>
  );
}
