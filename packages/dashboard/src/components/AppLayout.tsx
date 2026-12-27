import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  LayoutDashboard,
  BarChart3,
  Inbox,
  Bot,
  CircleHelp,
  Coins,
  Settings as SettingsIcon,
  LogOut,
  Wallet,
  Tag,
  Rocket,
  Store,
  ArrowLeft,
  ArrowUpRight,
  Menu,
  X,
  ShieldAlert,
  Globe,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useMode, type DashboardMode } from "@/lib/mode";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "@/lib/api";
import { formatBalance } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { LanguageCycleButton } from "@/components/LanguageSwitcher";
import { DemoFab } from "@/components/DemoFab";
import { tutorialSeen } from "@/lib/tutorial";
import "./app-layout.css";

// `label` es una clave i18n; se resuelve con t() en el render.
// Menú del rebrand: lo esencial. Empezar, uso, facturación, transacciones, wallet y credenciales
// viven dentro de Configuración (ventana sobre el panel). El Tutorial no es una sección: se abre
// solo la primera vez y se vuelve a ver desde Empezar.
type NavItem = { to: string; label: string; icon: typeof LayoutDashboard; end?: boolean };

/** «Empezar» dentro de Configuración: a donde lleva el botón de ayuda «?». */
const HELP_PATH = "/app/settings/connect";

const consumerNav: NavItem[] = [
  { to: "/app", label: "nav.overview", icon: LayoutDashboard, end: true },
  { to: "/app/agents", label: "nav.explore_services", icon: Bot },
  { to: "/app/results", label: "nav.results", icon: Inbox },
  { to: "/app/settings", label: "nav.settings", icon: SettingsIcon },
];

const publisherNav: NavItem[] = [
  { to: "/app/publisher", label: "nav.revenue", icon: Coins, end: true },
  { to: "/app/publisher/agents", label: "nav.my_agents", icon: Bot },
  { to: "/app/publisher/analytics", label: "nav.analytics", icon: BarChart3 },
  { to: "/app/publisher/payouts", label: "nav.payouts", icon: Wallet },
  { to: "/app/publisher/pricing", label: "nav.pricing", icon: Tag },
  { to: "/app/publisher/publish", label: "nav.publish", icon: Rocket },
  { to: "/app/publisher/external", label: "nav.external", icon: Globe },
];

export function AppLayout() {
  const { user, logout } = useAuth();
  const { mode, setMode } = useMode();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  // Cajón lateral (solo tiene efecto en pantallas estrechas; en escritorio la barra es fija).
  const [menuOpen, setMenuOpen] = useState(false);

  // La cola de reclamos solo la ven los administradores de Kiba.
  const nav: NavItem[] = [
    ...(mode === "publisher" ? publisherNav : consumerNav),
    ...(user?.is_admin ? [{ to: "/app/admin/claims", label: "nav.admin_claims", icon: ShieldAlert }] : []),
  ];

  // Primera vez que esta cuenta abre el panel: se muestra el tutorial (se puede reabrir desde el menú).
  useEffect(() => {
    if (!user || mode !== "consumer") return;
    if (location.pathname === "/app" && !tutorialSeen(user.id)) navigate("/app/tutorial", { replace: true });
  }, [user, mode, location.pathname, navigate]);

  // Fondo reactivo: un halo sigue al puntero (se omite si el usuario pidió menos movimiento).
  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = shellRef.current;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frame = 0;
    const onMove = (e: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.setProperty("--mx", `${(e.clientX / window.innerWidth) * 100}%`);
        el.style.setProperty("--my", `${(e.clientY / window.innerHeight) * 100}%`);
      });
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(frame);
    };
  }, []);

  // Al cambiar de página se cierra el cajón.
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  // Con el cajón abierto: Escape lo cierra y la página de detrás no hace scroll.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [menuOpen]);

  const switchMode = (m: DashboardMode) => {
    setMode(m);
    navigate(m === "publisher" ? "/app/publisher" : "/app");
  };
  const { data: balance } = useQuery({
    queryKey: ["balance"],
    queryFn: api.balance,
    refetchInterval: 15_000,
  });

  const handleLogout = async () => {
    await logout();
    navigate("/login");
  };

  return (
    <div className="app-shell" ref={shellRef}>
      <div
        className={`app-backdrop${menuOpen ? " is-open" : ""}`}
        onClick={() => setMenuOpen(false)}
        aria-hidden="true"
      />

      {/* Sidebar */}
      <aside
        id="app-sidebar"
        className={`app-sidebar${menuOpen ? " is-open" : ""}`}
        aria-label={t("nav.menu")}
      >
        {/* Brand — misma altura que la barra superior para que los dos bordes queden en línea */}
        <div className="app-sidebar__brand">
          <Link to="/app" className="kiba-brand-link" aria-label="Kiba home">
            <img src="/logo.png" alt="Kiba" className="kiba-logo kiba-logo--sidebar" />
          </Link>
          <button
            type="button"
            className="app-icon-btn app-sidebar__close"
            onClick={() => setMenuOpen(false)}
            aria-label={t("nav.close_menu")}
          >
            <X size={18} />
          </button>
        </div>

        {/* Nav */}
        <nav className="app-sidebar__nav">
          {nav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }: { isActive: boolean }) =>
                `app-nav-item${isActive ? " is-active" : ""}`
              }
            >
              <item.icon size={18} />
              {t(item.label)}
            </NavLink>
          ))}
        </nav>

        {/* Bottom: language + user + logout */}
        <div className="app-sidebar__foot">
          {/* Mismo usuario, dos paneles: el de publicadores se abre desde aquí (antes era un interruptor
              arriba). Quien aún no publica ve la invitación; al entrar le sale el alta de publicador. */}
          <button
            type="button"
            className="app-nav-item app-sidebar__link"
            onClick={() => switchMode(mode === "publisher" ? "consumer" : "publisher")}
            data-kb-event="barra: cambiar modo"
            data-kb-modo={mode === "publisher" ? "consumer" : "publisher"}
          >
            {mode === "publisher" ? <ArrowLeft size={18} /> : <Store size={18} />}
            {t(
              mode === "publisher"
                ? "nav.back_to_account"
                : user?.is_publisher
                  ? "nav.publisher_panel"
                  : "nav.become_publisher",
            )}
            {mode !== "publisher" && <ArrowUpRight size={14} className="app-nav-item__ext" />}
          </button>
          {user?.email && <div className="app-sidebar__email">{user.email}</div>}
          <div className="app-sidebar__session">
            <button type="button" onClick={handleLogout} className="app-logout" data-kb-event="barra: cerrar sesión">
              <LogOut size={15} />
              {t("nav.logout")}
            </button>
            <LanguageCycleButton />
          </div>
        </div>
      </aside>

      {/* Main area */}
      <div className="app-main">
        {/* Top bar */}
        <header className="app-topbar">
          <div className="app-topbar__left">
            <button
              type="button"
              className="app-icon-btn app-menu-btn"
              onClick={() => setMenuOpen(true)}
              aria-label={t("nav.menu")}
              aria-controls="app-sidebar"
              aria-expanded={menuOpen}
              data-kb-event="barra: abrir menú"
            >
              <Menu size={20} />
            </button>
            <Link to="/app" className="kiba-brand-link app-topbar__brand" aria-label="Kiba home">
              <img src="/logo.png" alt="Kiba" className="kiba-logo" />
            </Link>
            <div className="app-topbar__email">{user?.email}</div>
          </div>
          <div className="app-topbar__actions">
            {/* Ayuda siempre a mano: abre «Empezar» (cómo conectar Kiba y el tutorial). */}
            <button
              type="button"
              className="app-icon-btn app-help-btn"
              onClick={() => navigate(HELP_PATH)}
              aria-label={t("nav.help")}
              title={t("nav.help")}
              data-kb-event="barra: abrir ayuda"
            >
              <CircleHelp size={20} />
            </button>
          <div className="app-topbar__right">
            <div className="app-topbar__balance">
              <span className="app-topbar__balance-label">{t("topbar.balance")} </span>
              {/* Un solo saldo: lo regalado + la wallet de pagos, ya descontado lo usado. */}
              <strong>{balance ? formatBalance(balance.total_usd) : "—"}</strong>
            </div>
            <Button size="md" className="whitespace-nowrap" onClick={() => navigate("/app/settings/billing")} data-kb-event="barra: ir a recargar">
              {t("topbar.top_up")}
            </Button>
          </div>
          </div>
        </header>

        <main className="app-content">
          <Outlet />
        </main>
      </div>

      <DemoFab />
    </div>
  );
}
