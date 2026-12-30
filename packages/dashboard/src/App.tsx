import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AppLayout } from "@/components/AppLayout";
import Login from "@/routes/Login";
import Signup from "@/routes/Signup";
import ForgotPassword from "@/routes/ForgotPassword";
import ResetPassword from "@/routes/ResetPassword";
import Legal from "@/routes/Legal";
import Overview from "@/routes/Overview";
import AdminClaims from "@/routes/AdminClaims";
import Results from "@/routes/Results";
import ResultDetail from "@/routes/ResultDetail";
import Rate from "@/routes/Rate";
import Verify from "@/routes/Verify";
import Agents from "@/routes/Agents";
import MediaCatalog from "@/routes/MediaCatalog";
import PublisherOverview from "@/routes/publisher/Overview";
import PublisherAgents from "@/routes/publisher/Agents";
import PublisherAnalytics from "@/routes/publisher/Analytics";
import PublisherPayouts from "@/routes/publisher/Payouts";
import PublisherPricing from "@/routes/publisher/Pricing";
import PublisherPublish from "@/routes/publisher/Publish";
import PublisherExternal from "@/routes/publisher/External";
import { PublisherGate } from "@/components/PublisherGate";
import { SettingsDialog } from "@/components/dialogs/SettingsDialog";
import { TutorialDialog } from "@/components/dialogs/TutorialDialog";
import { TryDialog } from "@/components/dialogs/TryDialog";
import { ConnectionBanner } from "@/components/states/ConnectionBanner";
import { ConnectionScreen } from "@/components/states/ConnectionScreen";
import { useAuth } from "@/lib/auth";

// Mientras se comprueba la sesión.
function Checking() {
  const { t } = useTranslation();
  return (
    <div className="p-10 text-sm text-[var(--color-fg-muted)]" role="status">
      {t("common.loading")}
    </div>
  );
}

function Protected({ children }: { children: React.ReactNode }) {
  const { user, loading, sessionExpired, checkFailed } = useAuth();
  const location = useLocation();
  if (loading) return <Checking />;
  // No se pudo comprobar la sesión (sin red o Kiba no responde): no es lo mismo que no tenerla.
  if (!user && checkFailed) return <ConnectionScreen />;
  // `from`: tras el login vuelve a la página pedida (p.ej. el link de un resultado guardado).
  // `expired`: la sesión se cerró a mitad de uso y el acceso lo explica.
  if (!user)
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: `${location.pathname}${location.search}`, expired: sessionExpired }}
      />
    );
  return <>{children}</>;
}

// Rutas públicas de auth: si el usuario ya tiene sesión válida (cookie), no le mostramos
// el formulario otra vez — lo mandamos al app. Sin esto, entrar al dashboard desde el
// landing (cuyos CTAs apuntan a /login y /signup) parecía "perder la sesión".
function GuestOnly({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <Checking />;
  // Si venía de una página del panel (`from`), vuelve a ella: sin esto, esta redirección le
  // ganaba a la del formulario y siempre se acababa en el Resumen.
  const from = (location.state as { from?: string } | null)?.from;
  if (user) return <Navigate to={from?.startsWith("/app") ? from : "/app"} replace />;
  return <>{children}</>;
}

// Páginas que se movieron en el rebrand: se conserva la URL vieja (enlaces guardados, retornos de
// pasarelas de pago) redirigiendo a la nueva, sin perder la query ni el hash.
function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} replace />;
}

export default function App() {
  return (
    <>
    <ConnectionBanner />
    <Routes>
      <Route path="/login" element={<GuestOnly><Login /></GuestOnly>} />
      <Route path="/signup" element={<GuestOnly><Signup /></GuestOnly>} />
      <Route path="/forgot-password" element={<GuestOnly><ForgotPassword /></GuestOnly>} />
      {/* Sin GuestOnly: el enlace del correo tiene que abrir aunque haya una sesión en este navegador. */}
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/privacy" element={<Legal doc="privacy" />} />
      <Route path="/terms" element={<Legal doc="terms" />} />
      <Route
        path="/app"
        element={
          <Protected>
            <AppLayout />
          </Protected>
        }
      >
        <Route index element={<Overview />} />
        <Route path="connect" element={<Moved to="/app/settings/connect" />} />
        <Route path="usage" element={<Moved to="/app/settings/usage" />} />
        <Route path="transactions" element={<Moved to="/app/settings/transactions" />} />
        <Route path="admin/claims" element={<AdminClaims />} />
        <Route path="results" element={<Results />} />
        <Route path="results/:id" element={<ResultDetail />} />
        {/* Firmar una calificación pendiente (no está en el menú): el enlace que da el asistente. */}
        <Route path="rate/:id" element={<Rate />} />
        <Route path="agents" element={<Agents />} />
        {/* Vista secundaria (no está en el menú): catálogos de medios con licencia. */}
        <Route path="agents/media" element={<MediaCatalog />} />
        <Route path="playground" element={<Moved to="/app/try" />} />
        {/* Probar un servicio: el Playground en una ventana sobre el catálogo. */}
        <Route path="try" element={<><Agents /><TryDialog /></>} />
        {/* El tutorial y Configuración (con «Empezar» dentro) son ventanas sobre el Resumen. */}
        <Route path="tutorial" element={<><Overview /><TutorialDialog /></>} />
        <Route path="credentials" element={<Moved to="/app/settings/credentials" />} />
        <Route path="billing" element={<Moved to="/app/settings/billing" />} />
        {/* «Límites» (D2) vive como sección de Configuración; se conserva la URL que tenía en main. */}
        <Route path="limits" element={<Moved to="/app/settings/limits" />} />
        {/* /app/platform (Platform Revenue) retirada del dashboard de usuario final:
            mostraba la tesorería/comisión de Kiba — info interna, no una herramienta
            del usuario. Platform.tsx queda sin cablear por si vuelve como vista admin. */}
        <Route path="settings/:section?" element={<><Overview /><SettingsDialog /></>} />

        {/* Publisher area — same account, gated by "Become a publisher" onboarding */}
        <Route path="publisher" element={<PublisherGate><PublisherOverview /></PublisherGate>} />
        <Route path="publisher/agents" element={<PublisherGate><PublisherAgents /></PublisherGate>} />
        <Route path="publisher/analytics" element={<PublisherGate><PublisherAnalytics /></PublisherGate>} />
        <Route path="publisher/payouts" element={<PublisherGate><PublisherPayouts /></PublisherGate>} />
        <Route path="publisher/pricing" element={<PublisherGate><PublisherPricing /></PublisherGate>} />
        <Route path="publisher/publish" element={<PublisherGate><PublisherPublish /></PublisherGate>} />
        <Route path="publisher/external" element={<PublisherGate><PublisherExternal /></PublisherGate>} />
      </Route>
      {/* Verificación pública de una licencia (la URL que acompaña a la licencia). Sin sesión. */}
      <Route path="/verify/:id" element={<Verify />} />
      {/* Enlaces externos legacy (p.ej. el "View all agents" del landing apunta a
          /agents): normalizamos el path plano a su equivalente bajo /app. */}
      <Route path="/agents" element={<Navigate to="/app/agents" replace />} />
      <Route path="/" element={<Navigate to="/app" replace />} />
      <Route path="*" element={<Navigate to="/app" replace />} />
    </Routes>
    </>
  );
}
