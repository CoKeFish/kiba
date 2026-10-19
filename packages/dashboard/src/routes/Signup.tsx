import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Lock, Mail } from "lucide-react";
import { useAuth } from "@kiba/shared/lib/auth";
import { AuthShell } from "@kiba/shared/components/auth/AuthShell";
import { Notice } from "@kiba/shared/ui/kit";

export default function Signup() {
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  const { signup } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setError(t("auth.signup.password_too_short"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await signup(email, password);
      if (!new URLSearchParams(location.search).has("next")) navigate("/app");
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
      headerLinkTo={`/login${location.search}`}
      mascot="triangle"
    >
      <h1 className="auth-title">{t("auth_page.signup_title")}</h1>
      <p className="auth-subtitle">{t("auth_page.signup_subtitle")}</p>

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
                minLength={8}
              autoComplete="new-password"
              placeholder={t("auth.password_placeholder_signup")}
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
          {loading ? t("auth.signup.submitting") : t("auth_page.signup_submit")}
        </button>
      </form>

      <p className="auth-switch">
        {t("auth.signup.footer_prompt")}{" "}
        <Link to={`/login${location.search}`} className="k-link">
          {t("auth.signup.footer_link")}
        </Link>
      </p>
    </AuthShell>
  );
}
