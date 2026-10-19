import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Lock, Mail } from "lucide-react";
import { useAuth } from "@kiba/shared/lib/auth";
import { AuthShell } from "@kiba/shared/components/auth/AuthShell";
import { Notice } from "@kiba/shared/ui/kit";

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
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
      // Con ?next= (p.ej. viene de la web de desarrollador) redirige GuestOnly al
      // actualizarse la sesión; si no, volvemos a la página pedida.
      if (!new URLSearchParams(location.search).has("next")) {
        navigate(from?.startsWith("/app") ? from : "/app");
      }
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
      headerLinkTo={`/signup${location.search}`}
      headerLinkAccent
      mascot="heart"
    >
      <h1 className="auth-title">{t("auth_page.login_title")}</h1>
      <p className="auth-subtitle">{t("auth_page.login_subtitle")}</p>

      <form onSubmit={onSubmit} className="auth-form">
        <div className="k-field">
          <label className="k-label" htmlFor="email">
            {t("auth.email")}
          </label>
          <div className="auth-input-wrap">
            <Mail size={17} className="auth-input-icon" aria-hidden />
            <input
              id="email"
              className="k-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              placeholder={t("auth.email_placeholder")}
            />
          </div>
        </div>

        <div className="k-field">
          <label className="k-label" htmlFor="password">
            {t("auth.password")}
          </label>
          <div className="auth-input-wrap">
            <Lock size={17} className="auth-input-icon" aria-hidden />
            <input
              id="password"
              className="k-input"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
              placeholder={t("auth.password_placeholder_login")}
            />
            <button
              type="button"
              className="auth-input-toggle"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? t("auth.hide_password") : t("auth.show_password")}
            >
              {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
        </div>

        {error && <Notice tone="err">{error}</Notice>}

        <button type="submit" className="k-btn k-btn--primary k-btn--lg k-btn--block" disabled={loading}>
          {loading ? t("auth.login.submitting") : t("auth_page.login_submit")}
        </button>
      </form>

      <p className="auth-switch">
        {t("auth.login.footer_prompt")}{" "}
        <Link to={`/signup${location.search}`} className="k-link">
          {t("auth.login.footer_link")}
        </Link>
      </p>
    </AuthShell>
  );
}
