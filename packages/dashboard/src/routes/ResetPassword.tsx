import { useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { api, ApiError, isRecoveryUnavailable } from "@/lib/api";
import { AuthShell } from "@/components/auth/AuthShell";

const MIN_LENGTH = 8;

/** El gateway rechazó el enlace: venció, ya se usó o no existe. */
function isBadLink(err: unknown) {
  return (
    err instanceof ApiError &&
    (err.code === "invalid_token" || err.code === "expired_token" || err.status === 410)
  );
}

/**
 * Crear una contraseña nueva desde el enlace del correo. El código del enlace viaja después de
 * «#» (/reset-password#<código>): así no queda en los registros del servidor ni sale del
 * navegador al seguir un enlace.
 */
export default function ResetPassword() {
  const { t } = useTranslation();
  const { hash } = useLocation();
  const token = hash.replace(/^#/, "").trim();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // El gateway rechazó el código. Sin código en la dirección, el enlace tampoco sirve.
  const [rejected, setRejected] = useState(false);
  const badLink = !token || rejected;
  const [done, setDone] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < MIN_LENGTH) {
      setError(t("auth.signup.password_too_short"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await api.resetPassword(token, password);
      setDone(true);
    } catch (err) {
      if (isBadLink(err)) setRejected(true);
      else setError(isRecoveryUnavailable(err) ? t("auth.forgot_page.unavailable") : t("auth.reset_page.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      headerPrompt={t("auth.forgot_page.header_prompt")}
      headerLinkLabel={t("auth.forgot_page.header_link")}
      headerLinkTo="/login"
      titleLead={t("auth.reset_page.title_1")}
      titleMark={t("auth.reset_page.title_2")}
      titleStacked
      subtitle={t("auth.reset_page.subtitle")}
      mascot="triangle"
    >
      {done ? (
        <div className="auth-form">
          <div className="auth-notice" role="status">
            <h2 className="auth-notice__title">{t("auth.reset_page.done_title")}</h2>
            <p>{t("auth.reset_page.done_text")}</p>
          </div>
          <Link to="/login" className="auth-submit auth-submit--link" data-kb-event="recuperar: ir a iniciar sesión">
            {t("auth.reset_page.go_login")}
          </Link>
        </div>
      ) : badLink ? (
        <div className="auth-form">
          <div className="auth-notice auth-notice--warn" role="alert">
            <h2 className="auth-notice__title">{t("auth.reset_page.bad_link_title")}</h2>
            <p>{t("auth.reset_page.bad_link_text")}</p>
          </div>
          <Link to="/forgot-password" className="auth-submit auth-submit--link" data-kb-event="recuperar: pedir otro enlace">
            {t("auth.reset_page.request_new")}
          </Link>
        </div>
      ) : (
        <form className="auth-form" onSubmit={onSubmit}>
          <div className="auth-field">
            <label className="auth-label" htmlFor="password">
              {t("auth.reset_page.new_password")}
            </label>
            <div className="auth-input-wrap">
              <input
                id="password"
                className="auth-input auth-input--toggle"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={MIN_LENGTH}
                autoComplete="new-password"
                placeholder={t("auth.password_placeholder_signup")}
                aria-invalid={!!error || undefined}
                aria-describedby={error ? "auth-error" : undefined}
              />
              <button
                type="button"
                className="auth-input-toggle"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? t("auth.hide_password") : t("auth.show_password")}
                aria-pressed={showPassword}
              >
                {showPassword ? t("auth.hide") : t("auth.show")}
              </button>
            </div>
          </div>

          {error && (
            <p className="auth-error" id="auth-error" role="alert">
              <span className="auth-error__icon" aria-hidden="true">
                !
              </span>
              {error}
            </p>
          )}

          <button type="submit" className="auth-submit" disabled={loading} data-kb-event="recuperar: guardar contraseña nueva">
            {loading ? t("auth.reset_page.submitting") : t("auth.reset_page.submit")}
          </button>
        </form>
      )}
    </AuthShell>
  );
}
