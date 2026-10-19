import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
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
        {/* Lado de marca (pantallas anchas): qué es Kiba, con los personajes de la landing. */}
        <aside className="auth-brand k-panel k-panel--sticker">
          <p className="auth-brand__title">
            <Trans i18nKey="auth2.hero_title" components={{ mark: <span className="k-mark" /> }} />
          </p>
          <ul className="auth-brand__points">
            <li>{t("auth2.point_1")}</li>
            <li>{t("auth2.point_2")}</li>
            <li>{t("auth2.point_3")}</li>
          </ul>
          <div className="auth-brand__cast">
            <img src="/agents/morado.png" alt="" className="auth-cast auth-cast--1" />
            <img src="/agents/corazon.png" alt="" className="auth-cast auth-cast--2" />
            <img src="/agents/estrella.png" alt="" className="auth-cast auth-cast--3" />
            <img src="/agents/circulo.png" alt="" className="auth-cast auth-cast--4" />
            <img src="/agents/triangulo.png" alt="" className="auth-cast auth-cast--5" />
          </div>
        </aside>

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
          <div className="k-panel k-panel--sticker auth-card">{children}</div>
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
