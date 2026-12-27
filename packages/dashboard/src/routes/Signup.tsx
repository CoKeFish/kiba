import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/lib/auth";
import { AuthShell } from "@/components/auth/AuthShell";

export default function Signup() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { signup } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // El error es de la contraseña (demasiado corta): se marca ese campo.
  const [passwordInvalid, setPasswordInvalid] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setError(t("auth.signup.password_too_short"));
      setPasswordInvalid(true);
      return;
    }
    setPasswordInvalid(false);
    setLoading(true);
    setError(null);
    try {
      await signup(email, password);
      navigate("/app");
    } catch (err: any) {
      setError(err.message || t("auth.signup.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      headerPrompt={t("auth.signup.header_prompt")}
      headerLinkLabel={t("auth.signup.header_link")}
      headerLinkTo="/login"
      titleLead={t("auth.signup.title_1")}
      titleMark={t("auth.signup.title_2")}
      subtitle={t("auth.signup.subtitle")}
      mascot="triangle"
    >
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
                minLength={8}
                autoComplete="new-password"
                placeholder={t("auth.password_placeholder_signup")}
                aria-invalid={passwordInvalid || undefined}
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

          <button type="submit" className="auth-submit" disabled={loading} data-kb-event="registro: crear cuenta">
            {loading ? t("auth.signup.submitting") : t("auth.signup.submit")}
          </button>

          <div className="auth-divider">
            <span className="auth-divider-line" />
            <span>{t("auth.or")}</span>
            <span className="auth-divider-line" />
          </div>

          <p className="auth-footer-link">
            {t("auth.signup.footer_prompt")}
            <Link to="/login" data-kb-event="registro: ir a acceso desde el pie">{t("auth.signup.footer_link")}</Link>
          </p>
      </form>
    </AuthShell>
  );
}
