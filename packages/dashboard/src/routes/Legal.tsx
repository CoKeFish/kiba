import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LanguageCycleButton } from "@/components/LanguageSwitcher";
import { AuthFooter } from "@/components/auth/AuthShell";
import { useAuth } from "@/lib/auth";
import "@/components/auth/auth.css";

type Section = { title: string; body: string[] };

/**
 * Páginas de «Privacidad» y «Términos». Son públicas: se leen con o sin sesión. El texto vive en
 * `legal.<doc>` de cada idioma, una sección por entrada, para poder corregirlo sin tocar código.
 */
export default function Legal({ doc }: { doc: "privacy" | "terms" }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const sections = t(`legal.${doc}.sections`, { returnObjects: true }) as Section[];
  const back = user ? "/app" : "/login";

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
          <Link to={back} className="auth-header-btn" data-kb-event="legal: volver" data-kb-destino={back}>
            {user ? t("legal.back_app") : t("legal.back_login")}
          </Link>
        </div>
      </header>

      <main className="legal-main">
        <article className="legal-doc">
          <p className="legal-eyebrow">{t("legal.eyebrow")}</p>
          <h1 className="legal-title">{t(`legal.${doc}.title`)}</h1>
          <p className="legal-updated">{t("legal.updated")}</p>
          <p className="legal-draft" role="note">
            {t("legal.draft")}
          </p>

          {Array.isArray(sections) &&
            sections.map((section) => (
              <section key={section.title} className="legal-section">
                <h2>{section.title}</h2>
                {section.body.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              </section>
            ))}

          <section className="legal-section">
            <h2>{t("legal.contact_title")}</h2>
            <p>
              {t("legal.contact_text")}{" "}
              <a href="mailto:admin@kiba.tools">admin@kiba.tools</a>
            </p>
          </section>
        </article>
      </main>

      <AuthFooter />
    </div>
  );
}
