import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppLayout } from "@/components/AppLayout";
import Login from "@/routes/Login";
import Signup from "@/routes/Signup";
import Overview from "@/routes/Overview";
import Connect from "@/routes/Connect";
import Transactions from "@/routes/Transactions";
import Results from "@/routes/Results";
import ResultDetail from "@/routes/ResultDetail";
import Credentials from "@/routes/Credentials";
import Agents from "@/routes/Agents";
import Playground from "@/routes/Playground";
import Usage from "@/routes/Usage";
import Billing from "@/routes/Billing";
import Settings from "@/routes/Settings";
import Wallet from "@/routes/Wallet";
import { DEVELOPER_URL, safeNext } from "@kiba/shared/lib/sites";
import { useAuth } from "@kiba/shared/lib/auth";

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
// `?next=` permite volver a la web de desarrollador (misma sesión) tras el login.
function GuestOnly({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="p-10 text-sm text-[var(--color-fg-muted)]">Loading…</div>;
  if (user) {
    const next = safeNext(new URLSearchParams(location.search).get("next"));
    if (next && !next.startsWith("/")) return <ExternalRedirect to={next} />;
    return <Navigate to={next ?? "/app"} replace />;
  }
  return <>{children}</>;
}

function ExternalRedirect({ to }: { to: string }) {
  window.location.replace(to);
  return null;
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
        <Route path="results" element={<Results />} />
        <Route path="results/:id" element={<ResultDetail />} />
        <Route path="agents" element={<Agents />} />
        <Route path="playground" element={<Playground />} />
        <Route path="credentials" element={<Credentials />} />
        <Route path="billing" element={<Billing />} />
        <Route path="wallet" element={<Wallet />} />
        {/* /app/platform (Platform Revenue) retirada del dashboard de usuario final:
            mostraba la tesorería/comisión de Kiba — info interna, no una herramienta
            del usuario. Platform.tsx queda sin cablear por si vuelve como vista admin. */}
        <Route path="settings" element={<Settings />} />

      </Route>
      {/* Enlaces externos legacy (p.ej. el "View all agents" del landing apunta a
          /agents): normalizamos el path plano a su equivalente bajo /app. */}
      <Route path="/agents" element={<Navigate to="/app/agents" replace />} />
      {/* El área de publicador se mudó a la web de desarrollador. */}
      <Route path="/app/publisher/*" element={<ExternalRedirect to={DEVELOPER_URL} />} />
      <Route path="/" element={<Navigate to="/app" replace />} />
      <Route path="*" element={<Navigate to="/app" replace />} />
    </Routes>
  );
}
