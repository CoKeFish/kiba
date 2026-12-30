import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/lib/auth";
import { AuthShell } from "@/components/auth/AuthShell";

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = location.state as { from?: string; expired?: boolean } | null;
  const from = state?.from;
  // La sesión se cerró mientras usaba el panel: se le dice por qué está aquí.
  const expired = state?.expired === true;
  const { t } = useTranslation();
  const { login } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await login(email, password);
      navigate(from?.startsWith("/app") ? from : "/app");
    } catch (err: any) {
      setError(err.message || t("auth.login.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      headerPrompt={t("auth.login.header_prompt")}
      headerLinkLabel={t("auth.login.header_link")}
      headerLinkTo="/signup"
      titleLead={t("auth.login.title_1")}
      titleMark={t("auth.login.title_2")}
      titleStacked
      subtitle={t("auth.login.subtitle")}
      mascot="star"
    >
      <form className="auth-form" onSubmit={onSubmit}>
          {expired && (
            <div className="auth-notice" role="status">
              <h2 className="auth-notice__title">{t("states.session_expired.title")}</h2>
              <p>{t("states.session_expired.body")}</p>
            </div>
          )}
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
            />
          </div>

          <div className="auth-field">
            <label className="auth-label" htmlFor="password">
              {t("auth.password")}
            </label>
            <div className="auth-input-wrap">
              <input
                id="password"
                className="auth-input auth-input--toggle"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                placeholder={t("auth.password_placeholder_login")}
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

          <p className="auth-forgot-wrap">
            <Link to="/forgot-password" className="auth-forgot" data-kb-event="acceso: olvidé mi contraseña">
              {t("auth.forgot")}
            </Link>
          </p>

          {error && (
            <p className="auth-error" id="auth-error" role="alert">
              <span className="auth-error__icon" aria-hidden="true">
                !
              </span>
              {error}
            </p>
          )}

          <button type="submit" className="auth-submit" disabled={loading} data-kb-event="acceso: iniciar sesión">
            {loading ? t("auth.login.submitting") : t("auth.login.submit")}
          </button>

          <div className="auth-divider">
            <span className="auth-divider-line" />
            <span>{t("auth.or")}</span>
            <span className="auth-divider-line" />
          </div>

          <p className="auth-footer-link">
            {t("auth.login.footer_prompt")}
            <Link to="/signup" data-kb-event="acceso: ir a registro desde el pie">{t("auth.login.footer_link")}</Link>
          </p>
      </form>
    </AuthShell>
  );
}
