// Piezas de página del sistema de diseño (clases k-* de styles/globals.css).
// Las dos webs (usuario y desarrollador) componen sus pantallas con esto.
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, CheckCircle2, ChevronRight, Copy, Info, TriangleAlert } from "lucide-react";
import { cn } from "@kiba/shared/lib/utils";

/** Personaje/color de cada sección (ver .k-tone-* en globals.css). */
export type Tone = "purple" | "blue" | "pink" | "red" | "green" | "yellow";

export function Page({ children, narrow, tone }: { children: ReactNode; narrow?: boolean; tone?: Tone }) {
  return <div className={cn("k-page", narrow && "k-page--narrow", tone && `k-tone-${tone}`)}>{children}</div>;
}

/**
 * Principal + carril lateral. Por debajo de 1240 px se apilan; `railFirst` pone el
 * carril arriba (cuando lleva lo más importante, p.ej. el saldo en Inicio).
 */
export function Split({ main, rail, railFirst }: { main: ReactNode; rail: ReactNode; railFirst?: boolean }) {
  return (
    <div className={cn("k-split", railFirst && "k-split--rail-first")}>
      <div className="k-split__main">{main}</div>
      <aside className="k-split__rail">{rail}</aside>
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  mascot,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** Personaje de la sección, asomado a la derecha del título (se oculta en móvil). */
  mascot?: string;
}) {
  return (
    <header className={cn("k-page-head", mascot && !actions && "k-page-head--mascot")}>
      {mascot && !actions && <img src={mascot} alt="" aria-hidden className="k-page-head__mascot" />}
      <div>
        <h1 className="k-page-head__title">{title}</h1>
        {description && <p className="k-page-head__desc">{description}</p>}
      </div>
      {actions && <div className="k-page-head__actions">{actions}</div>}
    </header>
  );
}

export function Panel({
  title,
  description,
  action,
  children,
  flush,
  sticker,
  tinted,
  className,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  /** Cuerpo sin relleno lateral (para listas y tablas de borde a borde). */
  flush?: boolean;
  /** Protagonista de la página: borde de acento y resplandor (como la tarjeta destacada de la landing). */
  sticker?: boolean;
  /** Fondo con el color de la sección. */
  tinted?: boolean;
  className?: string;
  id?: string;
}) {
  return (
    <section className={cn("k-panel", sticker && "k-panel--sticker", tinted && "k-panel--tone", className)} id={id}>
      {(title || action) && (
        <div className="k-panel__head">
          <div>
            {title && <h2 className="k-panel__title">{title}</h2>}
            {description && <p className="k-panel__desc">{description}</p>}
          </div>
          {action}
        </div>
      )}
      {children !== undefined && (
        <div className={flush ? "k-panel__body--flush" : "k-panel__body"}>{children}</div>
      )}
    </section>
  );
}

export function Stat({
  label,
  value,
  hint,
  sticker,
  tinted,
}: {
  label: ReactNode;
  /** `undefined` = cargando. */
  value: ReactNode;
  hint?: ReactNode;
  sticker?: boolean;
  tinted?: boolean;
}) {
  const loading = value === undefined || value === null;
  return (
    <div className={cn("k-panel k-stat", sticker && "k-panel--sticker", tinted && "k-panel--tone")}>
      <p className="k-stat__label">{label}</p>
      <p className={cn("k-stat__value", loading && "is-loading")}>{loading ? "···" : value}</p>
      {hint && <p className="k-stat__hint">{hint}</p>}
    </div>
  );
}

export function EmptyState({
  title,
  text,
  mascot,
  action,
}: {
  title: ReactNode;
  text?: ReactNode;
  mascot?: string;
  action?: ReactNode;
}) {
  return (
    <div className="k-empty">
      {mascot && <img src={mascot} alt="" aria-hidden />}
      <p className="k-empty__title">{title}</p>
      {text && <p className="k-empty__text">{text}</p>}
      {action}
    </div>
  );
}

const NOTICE_ICON = { info: Info, ok: CheckCircle2, err: AlertCircle, warn: TriangleAlert } as const;

export function Notice({
  tone = "info",
  children,
}: {
  tone?: keyof typeof NOTICE_ICON;
  children: ReactNode;
}) {
  const Icon = NOTICE_ICON[tone];
  return (
    <div className={cn("k-notice", tone !== "info" && `k-notice--${tone}`)} role={tone === "err" ? "alert" : "status"}>
      <Icon size={17} />
      <div>{children}</div>
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  id,
  disabled,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
  /** Nombre accesible si no hay <label> visible asociado. */
  label?: string;
  id?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="k-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function CopyCode({ value, display }: { value: string; display?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="k-code">
      <code>{display ?? value}</code>
      <button
        type="button"
        className="k-btn"
        onClick={() => {
          navigator.clipboard.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          });
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
        {copied ? t("common.copied") : t("common.copy")}
      </button>
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; icon?: ReactNode }[];
  label: string;
}) {
  return (
    <div className="k-tabs" role="tablist" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          className="k-tab"
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Desplegable para esconder detalles técnicos dentro de una pantalla simple. */
export function Details({ summary, children, defaultOpen }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details className="k-details" open={defaultOpen}>
      <summary>
        <ChevronRight size={15} />
        {summary}
      </summary>
      <div className="k-details__body">{children}</div>
    </details>
  );
}
