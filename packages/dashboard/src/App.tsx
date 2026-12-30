import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppLayout } from "@/components/AppLayout";
import Login from "@/routes/Login";
import Signup from "@/routes/Signup";
import Overview from "@/routes/Overview";
import Connect from "@/routes/Connect";
import Transactions from "@/routes/Transactions";
import AdminClaims from "@/routes/AdminClaims";
import Results from "@/routes/Results";
import ResultDetail from "@/routes/ResultDetail";
import Rate from "@/routes/Rate";
import Verify from "@/routes/Verify";
import ArbitrationRecord from "@/routes/ArbitrationRecord";
import Credentials from "@/routes/Credentials";
import Agents from "@/routes/Agents";
import MediaCatalog from "@/routes/MediaCatalog";
import Playground from "@/routes/Playground";
import Usage from "@/routes/Usage";
import Billing from "@/routes/Billing";
import Limits from "@/routes/Limits";
import Settings from "@/routes/Settings";
import PublisherOverview from "@/routes/publisher/Overview";
import PublisherAgents from "@/routes/publisher/Agents";
import PublisherAnalytics from "@/routes/publisher/Analytics";
import PublisherPayouts from "@/routes/publisher/Payouts";
import PublisherPricing from "@/routes/publisher/Pricing";
import PublisherPublish from "@/routes/publisher/Publish";
import PublisherExternal from "@/routes/publisher/External";
import PublisherClaims from "@/routes/PublisherClaims";
import { PublisherGate } from "@/components/PublisherGate";
import { useAuth } from "@/lib/auth";

function Protected({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="p-10 text-sm text-[var(--color-fg-muted)]">Loading…</div>;
  // `from`: tras el login vuelve a la página pedida (p.ej. el link de un resultado guardado).
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <>{children}</>;
}

// Rutas públicas de auth: si el usuario ya tiene sesión válida (cookie), no le mostramos
// el formulario otra vez — lo mandamos al app. Sin esto, entrar al dashboard desde el
// landing (cuyos CTAs apuntan a /login y /signup) parecía "perder la sesión".
function GuestOnly({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="p-10 text-sm text-[var(--color-fg-muted)]">Loading…</div>;
  if (user) {
    // Quien llegó aquí porque se le cerró la sesión vuelve a la página en la que estaba (`from` lo
    // pone `Protected`). Sin esto, esta guarda ganaba la carrera y mandaba siempre al inicio.
    const from = (location.state as { from?: string } | null)?.from;
    return <Navigate to={from?.startsWith("/app") ? from : "/app"} replace />;
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<GuestOnly><Login /></GuestOnly>} />
      <Route path="/signup" element={<GuestOnly><Signup /></GuestOnly>} />
      <Route
        path="/app"
        element={
          <Protected>
            <AppLayout />
          </Protected>
        }
      >
        <Route index element={<Overview />} />
        <Route path="connect" element={<Connect />} />
        <Route path="usage" element={<Usage />} />
        <Route path="transactions" element={<Transactions />} />
        <Route path="admin/claims" element={<AdminClaims />} />
        <Route path="results" element={<Results />} />
        <Route path="results/:id" element={<ResultDetail />} />
        {/* Firmar una calificación pendiente (no está en el menú): el enlace que da el asistente. */}
        <Route path="rate/:id" element={<Rate />} />
        <Route path="agents" element={<Agents />} />
        {/* Vista secundaria (no está en el menú): catálogos de medios con licencia. */}
        <Route path="agents/media" element={<MediaCatalog />} />
        <Route path="playground" element={<Playground />} />
        <Route path="credentials" element={<Credentials />} />
        <Route path="billing" element={<Billing />} />
        {/* La vista de límites: límite de la cuenta, botón de detener y límite de cada conexión. */}
        <Route path="limits" element={<Limits />} />
        {/* /app/platform (Platform Revenue) retirada del dashboard de usuario final:
            mostraba la tesorería/comisión de Kiba — info interna, no una herramienta
            del usuario. Platform.tsx queda sin cablear por si vuelve como vista admin. */}
        <Route path="settings" element={<Settings />} />

        {/* Publisher area — same account, gated by "Become a publisher" onboarding */}
        <Route path="publisher" element={<PublisherGate><PublisherOverview /></PublisherGate>} />
        <Route path="publisher/agents" element={<PublisherGate><PublisherAgents /></PublisherGate>} />
        <Route path="publisher/analytics" element={<PublisherGate><PublisherAnalytics /></PublisherGate>} />
        <Route path="publisher/payouts" element={<PublisherGate><PublisherPayouts /></PublisherGate>} />
        <Route path="publisher/pricing" element={<PublisherGate><PublisherPricing /></PublisherGate>} />
        <Route path="publisher/publish" element={<PublisherGate><PublisherPublish /></PublisherGate>} />
        <Route path="publisher/external" element={<PublisherGate><PublisherExternal /></PublisherGate>} />
        {/* Los reclamos de llamadas a sus servicios: verlos y responderlos dentro del plazo. */}
        <Route path="publisher/claims" element={<PublisherGate><PublisherClaims /></PublisherGate>} />
      </Route>
      {/* Verificación pública de una licencia (la URL que acompaña a la licencia). Sin sesión. */}
      <Route path="/verify/:id" element={<Verify />} />
      {/* Registro público de las decisiones de arbitraje. Sin sesión. */}
      <Route path="/arbitration" element={<ArbitrationRecord />} />
      {/* Enlaces externos legacy (p.ej. el "View all agents" del landing apunta a
          /agents): normalizamos el path plano a su equivalente bajo /app. */}
      <Route path="/agents" element={<Navigate to="/app/agents" replace />} />
      <Route path="/" element={<Navigate to="/app" replace />} />
      <Route path="*" element={<Navigate to="/app" replace />} />
    </Routes>
  );
}
