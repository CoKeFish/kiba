import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { api, isRecoveryUnavailable } from "@/lib/api";
import { AuthShell } from "@/components/auth/AuthShell";

/**
 * «¿Olvidaste tu contraseña?»: pide el correo y avisa que se envió el enlace. El gateway responde
 * igual exista o no la cuenta, así que el aviso tampoco lo dice.
 */
export default function ForgotPassword() {
  const { t, i18n } = useTranslation();
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Correo al que se pidió el enlace: mientras tenga valor se muestra el aviso en vez del formulario.
  const [sentTo, setSentTo] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await api.requestPasswordReset(email.trim(), i18n.language);
      setSentTo(email.trim());
    } catch (err) {
      setError(isRecoveryUnavailable(err) ? t("auth.forgot_page.unavailable") : t("auth.forgot_page.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      headerPrompt={t("auth.forgot_page.header_prompt")}
      headerLinkLabel={t("auth.forgot_page.header_link")}
      headerLinkTo="/login"
      titleLead={t("auth.forgot_page.title_1")}
      titleMark={t("auth.forgot_page.title_2")}
      titleStacked
      subtitle={t("auth.forgot_page.subtitle")}
      mascot="star"
    >
      {sentTo ? (
        <div className="auth-form">
          <div className="auth-notice" role="status">
            <h2 className="auth-notice__title">{t("auth.forgot_page.sent_title")}</h2>
            <p>{t("auth.forgot_page.sent_text", { email: sentTo })}</p>
            <p>{t("auth.forgot_page.sent_hint")}</p>
          </div>

          <Link to="/login" className="auth-submit auth-submit--link" data-kb-event="recuperar: volver a iniciar sesión">
            {t("auth.forgot_page.back_to_login")}
          </Link>

          <p className="auth-footer-link">
            {t("auth.forgot_page.retry_prompt")}
            <button type="button" className="auth-text-btn" onClick={() => setSentTo(null)}>
              {t("auth.forgot_page.retry")}
            </button>
          </p>
        </div>
      ) : (
        <form className="auth-form" onSubmit={onSubmit}>
          <div className="auth-field">
            <label className="auth-label" htmlFor="email">
              {t("auth.email")}
            </label>
            <input
              id="email"
              className="auth-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              placeholder={t("auth.email_placeholder")}
              aria-invalid={!!error || undefined}
              aria-describedby={error ? "auth-error" : undefined}
            />
          </div>

          {error && (
            <p className="auth-error" id="auth-error" role="alert">
              <span className="auth-error__icon" aria-hidden="true">
                !
              </span>
              {error}
            </p>
          )}

          <button type="submit" className="auth-submit" disabled={loading} data-kb-event="recuperar: pedir enlace">
            {loading ? t("auth.forgot_page.submitting") : t("auth.forgot_page.submit")}
          </button>

          <p className="auth-footer-link">
            {t("auth.forgot_page.footer_prompt")}
            <Link to="/login" data-kb-event="recuperar: ir a iniciar sesión desde el pie">
              {t("auth.forgot_page.footer_link")}
            </Link>
          </p>
        </form>
      )}
    </AuthShell>
  );
}
