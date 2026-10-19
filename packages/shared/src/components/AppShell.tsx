import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, LogOut, Menu, X, type LucideIcon } from "lucide-react";
import { useAuth } from "@kiba/shared/lib/auth";
import { LanguageSwitcher } from "@kiba/shared/components/LanguageSwitcher";
import type { Tone } from "@kiba/shared/ui/kit";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  /** Enlace a otro sitio (se abre con <a>, con flecha de salida). */
  external?: boolean;
  /** Color del personaje de la sección: tiñe la ficha del icono cuando está activa. */
  tone?: Tone;
}

export interface NavGroup {
  /** Título del grupo; sin título = grupo principal. */
  title?: string;
  icon?: LucideIcon;
  items: NavItem[];
}

/**
 * Esqueleto común de las dos webs: barra lateral (cajón en móvil) + contenido.
 * Cada web aporta su navegación, su etiqueta de sitio y lo que va al pie.
 */
export function AppShell({
  homeTo,
  siteLabel,
  groups,
  footer,
}: {
  homeTo: string;
  /** Etiqueta junto al logo ("para desarrolladores"). */
  siteLabel?: string;
  groups: NavGroup[];
  /** Contenido extra al pie de la barra (saldo, accesos a la otra web…). */
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const location = useLocation();
  const [open, setOpen] = useState(false);

  // Cerrar el cajón al navegar.
  useEffect(() => setOpen(false), [location.pathname]);

  const brand = (
    <Link to={homeTo} className="kiba-brand-link" aria-label={t("shell.home")}>
      <img src="/logo.png" alt="Kiba" className="kiba-logo" />
      {siteLabel && <span className="k-side__site">{siteLabel}</span>}
    </Link>
  );

  return (
    <div className={`k-shell${open ? " is-open" : ""}`}>
      <div className="k-mobilebar">
        {brand}
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setOpen(true)} aria-label={t("shell.open_menu")}>
          <Menu size={20} />
        </button>
      </div>

      <aside className="k-side" aria-label={t("shell.navigation")}>
        <div className="k-side__brand">
          {brand}
          {open && (
            <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setOpen(false)} aria-label={t("shell.close_menu")}>
              <X size={18} />
            </button>
          )}
        </div>

        <nav className="k-side__nav">
          {groups.map((g, i) => (
            <div className="k-nav-group" key={g.title ?? i}>
              {g.title && (
                <p className="k-nav-group__title">
                  {g.icon && <g.icon size={13} />}
                  {g.title}
                </p>
              )}
              {g.items.map((item) =>
                item.external ? (
                  <a key={item.to} href={item.to} className="k-nav-item">
                    <span className="k-nav-item__icon"><item.icon size={18} /></span>
                    {item.label}
                    <ArrowUpRight size={14} className="k-nav-item__ext" />
                  </a>
                ) : (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) => `k-nav-item${isActive ? " active" : ""}${item.tone ? ` k-tone-${item.tone}` : ""}`}
                  >
                    <span className="k-nav-item__icon"><item.icon size={18} /></span>
                    {item.label}
                  </NavLink>
                ),
              )}
            </div>
          ))}
        </nav>

        <div className="k-side__foot">
          {footer}
          <LanguageSwitcher />
          <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 4 }}>
            <span
              title={user?.email}
              style={{ flex: 1, minWidth: 0, fontSize: 13, color: "var(--color-fg-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {user?.email}
            </span>
            <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => logout()} title={t("nav.logout")}>
              <LogOut size={15} />
              <span className="k-sr-only">{t("nav.logout")}</span>
            </button>
          </div>
        </div>
      </aside>
      <div className="k-scrim" onClick={() => setOpen(false)} aria-hidden />

      <main className="k-main">
        <Outlet />
      </main>
    </div>
  );
}
