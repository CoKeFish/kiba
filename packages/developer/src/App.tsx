import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "@kiba/shared/lib/auth";
import { APP_URL, DEVELOPER_URL } from "@kiba/shared/lib/sites";
import { Layout } from "@/components/Layout";
import { PublisherGate } from "@/components/PublisherGate";
import Overview from "@/routes/Overview";
import Agents from "@/routes/Agents";
import Analytics from "@/routes/Analytics";
import Payouts from "@/routes/Payouts";
import Pricing from "@/routes/Pricing";
import Publish from "@/routes/Publish";

// La cuenta y el login viven en la web de usuario; la sesión se comparte por cookie.
// Sin sesión, mandamos a su login con `next` para volver aquí.
function RequireSession({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="p-10 text-sm text-[var(--color-fg-muted)]">…</div>;
  if (!user) {
    const next = `${DEVELOPER_URL}${window.location.pathname}${window.location.search}`;
    window.location.replace(`${APP_URL}/login?next=${encodeURIComponent(next)}`);
    return null;
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route
        element={
          <RequireSession>
            <PublisherGate>
              <Layout />
            </PublisherGate>
          </RequireSession>
        }
      >
        <Route index element={<Overview />} />
        <Route path="services" element={<Agents />} />
        <Route path="publish" element={<Publish />} />
        <Route path="pricing" element={<Pricing />} />
        <Route path="analytics" element={<Analytics />} />
        <Route path="payouts" element={<Payouts />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
