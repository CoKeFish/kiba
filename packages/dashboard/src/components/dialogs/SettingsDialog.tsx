import { lazy, Suspense } from "react";
import { Link, Navigate, NavLink, useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { BarChart3, CirclePlay, CreditCard, Gauge, Key, Plug, Receipt, User, Wallet, X } from "lucide-react";
import { useAuth } from "@/lib/auth";
import Settings from "@/routes/Settings";
import Usage from "@/routes/Usage";
import Billing from "@/routes/Billing";
import Limits from "@/routes/Limits";
import Transactions from "@/routes/Transactions";
import Credentials from "@/routes/Credentials";
import { ConnectPanel } from "@/components/ConnectPanel";
import { useDialog } from "./useDialog";
import { HelpTip } from "@/components/HelpTip";
import "./dialogs.css";

// La wallet de pagos carga el SDK de Privy: solo se descarga al abrir su sección.
const PayWallet = lazy(() => import("@/components/paywallet/PayWallet"));

const SECTIONS = [
  { id: "general", icon: User },
  { id: "connect", icon: Plug },
  { id: "usage", icon: BarChart3 },
  { id: "billing", icon: CreditCard },
  { id: "limits", icon: Gauge },
  { id: "transactions", icon: Receipt },
  { id: "wallet", icon: Wallet },
  { id: "credentials", icon: Key },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

/**
 * Configuración como ventana sobre el panel, con su propio menú lateral.
 * Reúne lo que antes eran páginas sueltas: empezar, uso, facturación, límites, transacciones,
 * wallet y credenciales. «Empezar» también se abre desde el menú y desde el botón de ayuda «?».
 * Cada sección tiene su URL (/app/settings/:section) para poder enlazarla y volver atrás.
 */
export function SettingsDialog() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { section } = useParams<{ section?: string }>();
  const close = () => navigate("/app");
  const ref = useDialog(close);

  if (!section) return <Navigate to="/app/settings/general" replace />;
  if (!SECTIONS.some((s) => s.id === section)) return <Navigate to="/app/settings/general" replace />;
  const current = section as SectionId;

  return (
    <div className="kb-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={ref}
        className="kb-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kb-settings-title"
        tabIndex={-1}
      >
        <nav className="kb-dialog__nav" aria-label={t("settings_dialog.title")}>
          <p className="kb-dialog__nav-title">{t("settings_dialog.title")}</p>
          {SECTIONS.map(({ id, icon: Icon }) => (
            <NavLink
              key={id}
              to={`/app/settings/${id}`}
              replace
              className={({ isActive }: { isActive: boolean }) => `kb-dialog__tab${isActive ? " is-active" : ""}`}
              data-kb-event="configuración: cambiar sección"
              data-kb-seccion={id}
            >
              <Icon size={18} />
              {t(`settings_dialog.sections.${id}.label`)}
            </NavLink>
          ))}
        </nav>

        <div className="kb-dialog__body">
          <div className="kb-dialog__head">
            <div>
              <div className="kb-dialog__title-row">
                <h1 id="kb-settings-title" className="kb-dialog__title">
                  {t(`settings_dialog.sections.${current}.label`)}
                </h1>
                {current === "wallet" && (
                  <HelpTip label={t("settings_dialog.sections.wallet.help_label")}>
                    {t("settings_dialog.sections.wallet.help")}
                  </HelpTip>
                )}
              </div>
              <p className="kb-dialog__subtitle">{t(`settings_dialog.sections.${current}.desc`)}</p>
            </div>
            <button type="button" className="kb-dialog__close" onClick={close} aria-label={t("settings_dialog.close")}>
              <X size={16} />
            </button>
          </div>
          <hr className="kb-dialog__divider" />
          <div className="kb-dialog__section">
            {current === "general" && <Settings />}
            {current === "connect" && (
              <div className="kb-dialog__stack">
                {/* El tutorial solo se abre solo la primera vez; aquí se puede volver a ver. */}
                <div className="kb-dialog__callout">
                  <p>{t("settings_dialog.replay_tutorial_text")}</p>
                  <Link to="/app/tutorial" className="kb-dialog__callout-link" data-kb-event="empezar: ver tutorial">
                    <CirclePlay size={16} />
                    {t("settings_dialog.replay_tutorial")}
                  </Link>
                </div>
                <ConnectPanel />
              </div>
            )}
            {current === "usage" && <Usage />}
            {current === "billing" && <Billing />}
            {current === "limits" && <Limits />}
            {current === "transactions" && <Transactions />}
            {current === "wallet" && (
              <Suspense fallback={<p className="kb-dialog__subtitle">{t("settings_dialog.loading")}</p>}>
                {user && <PayWallet email={user.email} />}
              </Suspense>
            )}
            {current === "credentials" && <Credentials />}
          </div>
        </div>
      </div>
    </div>
  );
}
