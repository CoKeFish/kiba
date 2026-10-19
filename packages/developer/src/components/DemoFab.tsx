import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ExternalLink, Zap } from "lucide-react";
import { useAuth } from "@kiba/shared/lib/auth";
import { api } from "@kiba/shared/lib/api";
import { APP_URL } from "@kiba/shared/lib/sites";

// ─── Config de la demo (editar aquí) ─────────────────────────────────────────
// Solo el publisher dueño de DEMO_SERVICE ve el FAB. Los links del panel se
// editan aquí: `to` navega dentro del dashboard, `href` abre en pestaña nueva.
const DEMO_SERVICE = "web-scraper";
type DemoLink = { labelKey: string } & ({ to: string } | { href: string });
const DEMO_LINKS: DemoLink[] = [
  { to: "/", labelKey: "demo_fab.links.overview" },
  { to: "/payouts", labelKey: "demo_fab.links.payouts" },
  { to: "/analytics", labelKey: "demo_fab.links.analytics" },
  { href: `${APP_URL}/app/transactions`, labelKey: "demo_fab.links.transactions" },
  { href: "https://www.npmjs.com/package/kiba-mcp", labelKey: "demo_fab.links.mcp" },
  { href: "https://www.npmjs.com/package/kiba-sdk", labelKey: "demo_fab.links.sdk" },
];

const FAB_SIZE = 52;
const MARGIN = 8;
const POS_KEY = "kiba:demo-fab-pos";
/** Menos de esto (px acumulados) en un pointer down→up se trata como click, no drag. */
const CLICK_SLOP = 4;

function clampPos(x: number, y: number) {
  return {
    x: Math.min(Math.max(MARGIN, x), window.innerWidth - FAB_SIZE - MARGIN),
    y: Math.min(Math.max(MARGIN, y), window.innerHeight - FAB_SIZE - MARGIN),
  };
}

/** Zona del logo y la marca (arriba a la izquierda): el FAB nunca arranca ahí. */
const LOGO_ZONE = { w: 300, h: 120 };

function defaultPos() {
  return clampPos(window.innerWidth - FAB_SIZE - 24, window.innerHeight - FAB_SIZE - 24);
}

/** Posición guardada tras arrastrar, o null (= esquina inferior derecha). */
function savedPos(): { x: number; y: number } | null {
  try {
    const saved = localStorage.getItem(POS_KEY);
    if (saved) {
      const p = JSON.parse(saved) as { x?: unknown; y?: unknown };
      if (typeof p.x === "number" && typeof p.y === "number" && !(p.x < LOGO_ZONE.w && p.y < LOGO_ZONE.h)) {
        return clampPos(p.x, p.y);
      }
    }
  } catch {
    // localStorage corrupto/inaccesible → default
  }
  return null;
}

function initialPos() {
  return savedPos() ?? defaultPos();
}

/**
 * Herramienta para demos en vivo: FAB draggable visible SOLO para el publisher dueño de
 * DEMO_SERVICE. Despliega un panel con accesos directos y el fondeo de 1 USDC al escrow
 * (requiere DEMO_TOOLS=1 en el gateway; sin flag el endpoint devuelve 404).
 */
export function DemoFab() {
  const { user } = useAuth();
  const { data: myAgents } = useQuery({
    queryKey: ["my-agents"],
    queryFn: () => api.myAgents(),
    enabled: !!user?.is_publisher,
    staleTime: 5 * 60_000,
  });
  // En dev (vite local) se muestra siempre para poder probarlo; en prod (build) solo
  // lo ve el publisher dueño de DEMO_SERVICE.
  if (!import.meta.env.DEV && !myAgents?.some((a) => a.service === DEMO_SERVICE)) return null;
  return <DemoFabInner />;
}

function DemoFabInner() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [pos, setPos] = useState(initialPos);
  const [open, setOpen] = useState(false);
  const drag = useRef<{ pointerId: number; dx: number; dy: number; startX: number; startY: number; moved: number } | null>(null);

  useEffect(() => {
    // Sin posición guardada sigue anclado abajo a la derecha (la ventana puede
    // arrancar con un tamaño provisional y crecer después).
    const onResize = () => setPos((p) => (savedPos() ? clampPos(p.x, p.y) : defaultPos()));
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const fund = useMutation({
    mutationFn: () => api.demoFund(DEMO_SERVICE),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["publisher-overview"] });
      qc.invalidateQueries({ queryKey: ["my-agents"] });
    },
  });

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // capture best-effort: sin ella el drag sigue mientras el puntero quede sobre el botón
    }
    drag.current = {
      pointerId: e.pointerId,
      dx: e.clientX - pos.x,
      dy: e.clientY - pos.y,
      startX: e.clientX,
      startY: e.clientY,
      moved: 0,
    };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    d.moved = Math.max(d.moved, Math.hypot(e.clientX - d.startX, e.clientY - d.startY));
    if (d.moved >= CLICK_SLOP) setOpen(false);
    setPos(clampPos(e.clientX - d.dx, e.clientY - d.dy));
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    if (d.moved < CLICK_SLOP) {
      setOpen((o) => !o);
    } else {
      setPos((p) => {
        try {
          localStorage.setItem(POS_KEY, JSON.stringify(p));
        } catch {
          // sin persistencia no pasa nada; la posición vive en el estado
        }
        return p;
      });
    }
  };

  // El panel abre hacia el cuadrante con espacio (FAB pegado a un borde no lo saca de pantalla).
  const rightHalf = pos.x + FAB_SIZE / 2 > window.innerWidth / 2;
  const bottomHalf = pos.y + FAB_SIZE / 2 > window.innerHeight / 2;
  const panelStyle: CSSProperties = {
    ...(rightHalf
      ? { right: Math.max(MARGIN, window.innerWidth - pos.x - FAB_SIZE) }
      : { left: pos.x }),
    ...(bottomHalf
      ? { bottom: Math.min(window.innerHeight - MARGIN, window.innerHeight - pos.y + MARGIN) }
      : { top: pos.y + FAB_SIZE + MARGIN }),
  };

  return (
    <>
      {open && (
        <div className="k-panel dev-fab-panel" style={panelStyle}>
          <div className="dev-fab-panel__head">
            <strong style={{ fontSize: 14 }}>{t("demo_fab.title")}</strong>
            <span className="k-badge k-badge--brand">{DEMO_SERVICE}</span>
          </div>

          <nav className="dev-fab-panel__links">
            {DEMO_LINKS.map((l) =>
              "href" in l ? (
                <a key={l.href} href={l.href} target="_blank" rel="noreferrer" onClick={() => setOpen(false)}>
                  {t(l.labelKey)} <ExternalLink size={12} style={{ color: "var(--color-fg-subtle)" }} />
                </a>
              ) : (
                <Link key={l.to} to={l.to} onClick={() => setOpen(false)}>
                  {t(l.labelKey)}
                </Link>
              ),
            )}
          </nav>

          <button
            type="button"
            className="k-btn k-btn--primary k-btn--sm k-btn--block"
            onClick={() => fund.mutate()}
            disabled={fund.isPending}
          >
            {fund.isPending ? t("demo_fab.funding") : t("demo_fab.fund_button")}
          </button>

          {fund.isSuccess && (
            <p className="dev-fab-panel__msg">
              {fund.data.funded ? t("demo_fab.funded") : t("demo_fab.funded_offchain")}
              {fund.data.explorer_url && (
                <a href={fund.data.explorer_url} target="_blank" rel="noreferrer" className="k-link" style={{ marginLeft: 6 }}>
                  {t("demo_fab.view_tx")} <ExternalLink size={12} />
                </a>
              )}
            </p>
          )}
          {fund.isError && (
            <p className="dev-fab-panel__msg" style={{ color: "var(--color-danger)" }}>
              {t("demo_fab.error")}: {(fund.error as Error).message}
            </p>
          )}
        </div>
      )}

      <button
        type="button"
        className="dev-fab"
        aria-label={t("demo_fab.title")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        style={{ left: pos.x, top: pos.y }}
      >
        <Zap size={22} />
      </button>
    </>
  );
}
