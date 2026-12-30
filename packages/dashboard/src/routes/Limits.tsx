/**
 * Límites: la vista de límites de la cuenta.
 *
 *   1. El límite diario de la cuenta (la misma tarjeta de Facturación).
 *   2. El botón que detiene todo el gasto hasta que la persona lo reanude.
 *   3. Cada conexión (un asistente conectado o una API key) con su límite propio y lo gastado hoy.
 *
 * Todo lo que cambia algo aquí exige la sesión del panel: un asistente o una API key no pueden
 * subirse el límite ni reanudar el gasto. Las reglas están en el gateway (limits.ts).
 */
import { useEffect, useId, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Bot, CircleStop, Key, Link2, Play, WifiOff } from "lucide-react";
import { api, ApiError, type LimitConnection, type LimitsResponse } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { DailyLimitCard } from "@/components/DailyLimitCard";
import "./billing.css";
import "./limits.css";

/** Cero se escribe «$0.00»: `formatUsd` usa cuatro decimales por debajo de 0,10 USD y un «$0.0000» parece un error. */
const usd = (n: number) => (n === 0 ? formatUsd(0, 2) : formatUsd(n));

/** El gateway acepta hasta 7 decimales (1 USD = 1e7 unidades base). */
const UNITS_PER_USD = 1e7;

/** Lo escrito en el campo como número, o null si no es un número. */
function parseAmount(raw: string): number | null {
  const s = raw.trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Si el navegador se sabe sin red. Hace falta mirarlo aparte: sin red, react-query no llega a
 * pedir nada y deja la consulta en pausa, sin error, así que la página se quedaría mostrando
 * «cargando» o los datos de antes sin avisar.
 */
function useOffline(): boolean {
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return offline;
}

/** Por qué no se pudo cargar: sin red, sin permiso, o cualquier otra cosa. */
function loadProblem(error: unknown): "offline" | "forbidden" | "error" {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return "forbidden";
  return "error";
}

export default function Limits() {
  const { t } = useTranslation();
  const { data, error, isError, isFetching, refetch } = useQuery({
    queryKey: ["limits"],
    queryFn: api.limits,
    // Lo gastado hoy cambia mientras los asistentes llaman.
    refetchInterval: 30_000,
  });
  const offline = useOffline();

  const head = (
    <header className="billing-head">
      <h1 className="billing-title">{t("limits.title")}</h1>
      <p className="billing-subtitle">{t("limits.subtitle")}</p>
    </header>
  );

  // Sin datos: cargando, o no se pudo cargar.
  if (!data) {
    const problem = offline ? "offline" : isError ? loadProblem(error) : null;
    return (
      <div className="billing-page limits-page">
        {head}
        {problem === null ? (
          <section className="billing-card limits-state" aria-busy="true">
            <p className="limits-state__text">{t("limits.loading")}</p>
          </section>
        ) : (
          <section className="billing-card limits-state" role="alert">
            {problem === "offline" ? <WifiOff size={20} /> : <AlertCircle size={20} />}
            <p className="limits-state__text">{t(`limits.err_${problem}`)}</p>
            {problem === "forbidden" ? (
              <Link to="/login" className="limits-btn">
                {t("limits.login")}
              </Link>
            ) : (
              <button type="button" className="limits-btn" onClick={() => refetch()} disabled={isFetching}>
                {t("limits.retry")}
              </button>
            )}
          </section>
        )}
      </div>
    );
  }

  // Un gateway anterior a esta vista no manda ni el botón ni las conexiones: se muestra lo que hay.
  const connections = data.connections;
  const stopped = data.spending?.stopped ?? false;

  return (
    <div className="billing-page limits-page">
      {head}

      {(offline || isError) && (
        <div className="limits-banner limits-banner--warn" role="alert">
          {offline ? <WifiOff size={18} /> : <AlertCircle size={18} />}
          <p>{t(offline || loadProblem(error) === "offline" ? "limits.err_offline" : "limits.err_refresh")}</p>
          <button type="button" className="limits-btn" onClick={() => refetch()} disabled={isFetching}>
            {t("limits.retry")}
          </button>
        </div>
      )}

      {data.mode === "off" && (
        <div className="limits-banner limits-banner--warn" role="status">
          <AlertCircle size={18} />
          <p>{t("limits.off_banner")}</p>
        </div>
      )}

      {data.spending && <StopControl spending={data.spending} />}

      <div className={stopped ? "limits-dimmed" : undefined}>
        <DailyLimitCard />
      </div>

      {connections && (
        <section className="billing-card limits-conns" aria-labelledby="limits-conns-title">
          <h2 className="billing-card__title" id="limits-conns-title">
            <Link2 size={18} strokeWidth={2.25} />
            {t("limits.conn_title")}
          </h2>
          <p className="billing-card__desc">{t("limits.conn_body")}</p>

          {connections.length === 0 ? (
            <div className="billing-empty">
              <p className="billing-empty__text">{t("limits.conn_empty")}</p>
              <div className="limits-empty__links">
                <Link to="/app/connect" className="billing-link">
                  {t("limits.conn_empty_connect")}
                </Link>
                <Link to="/app/credentials" className="billing-link">
                  {t("limits.conn_empty_key")}
                </Link>
              </div>
            </div>
          ) : (
            <ul className="limits-list">
              {/* Las que ya no pueden pagar van al final. */}
              {[...connections]
                .sort((a, b) => Number(b.active) - Number(a.active))
                .map((c) => (
                  <ConnectionRow key={c.id} connection={c} accountLimit={data.daily.limit_usd} />
                ))}
            </ul>
          )}

          {data.panel && data.panel.spent_usd > 0 && (
            <p className="billing-limit__note limits-conns__panel">
              {t("limits.panel_spent", { spent: usd(data.panel.spent_usd) })}
            </p>
          )}
        </section>
      )}
    </div>
  );
}

/** El botón de detener todo el gasto y, con el gasto detenido, la banda con el de reanudar. */
function StopControl({ spending }: { spending: NonNullable<LimitsResponse["spending"]> }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    // Sin red tiene que fallar en el momento y decirlo. Por defecto react-query lo dejaría en
    // «Deteniendo…» y lo mandaría solo al volver la red: la persona creería que ya detuvo el gasto.
    networkMode: "always",
    mutationFn: (action: "stop" | "resume") => (action === "stop" ? api.stopSpending() : api.resumeSpending()),
    onSuccess: (fresh) => {
      // Las dos rutas responden lo mismo que el GET.
      qc.setQueryData(["limits"], fresh);
      setConfirming(false);
      setError(null);
    },
    onError: (_e: Error, action) => setError(t(action === "stop" ? "limits.err_stop" : "limits.err_resume")),
  });

  const failure = error && (
    <div className="billing-alert billing-alert--err" role="alert">
      <AlertCircle size={16} />
      {error}
    </div>
  );

  if (spending.stopped) {
    const since = spending.stopped_at
      ? new Date(spending.stopped_at * 1000).toLocaleString(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" })
      : "";
    return (
      <section className="limits-banner limits-banner--stopped" role="status" aria-labelledby="limits-stopped-title">
        <CircleStop size={22} />
        <div className="limits-banner__text">
          <h2 className="limits-banner__title" id="limits-stopped-title">
            {t("limits.stopped_title")}
          </h2>
          <p>{t("limits.stopped_body", { date: since })}</p>
          {confirming ? (
            <div className="limits-confirm">
              <p>{t("limits.resume_confirm")}</p>
              <div className="limits-confirm__actions">
                <button
                  type="button"
                  className="limits-btn limits-btn--primary"
                  onClick={() => mutation.mutate("resume")}
                  disabled={mutation.isPending}
                  data-kb-event="límites: reanudar el gasto"
                >
                  {mutation.isPending ? t("limits.resuming") : t("limits.resume_yes")}
                </button>
                <button type="button" className="limits-btn" onClick={() => setConfirming(false)} disabled={mutation.isPending}>
                  {t("limits.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="limits-btn limits-btn--primary" onClick={() => setConfirming(true)}>
              <Play size={15} />
              {t("limits.resume_button")}
            </button>
          )}
          {failure}
        </div>
      </section>
    );
  }

  return (
    <section className="billing-card limits-stop" aria-labelledby="limits-stop-title">
      <div className="limits-stop__text">
        <h2 className="billing-card__title" id="limits-stop-title">
          <CircleStop size={18} strokeWidth={2.25} />
          {t("limits.stop_title")}
        </h2>
        <p className="billing-card__desc">{t("limits.stop_body")}</p>
        <p className="billing-limit__note">{t("limits.stop_only_you")}</p>
        {failure}
      </div>
      {/* Detener no pide confirmación: es la acción de urgencia. Reanudar sí. */}
      <button
        type="button"
        className="limits-btn limits-btn--danger"
        onClick={() => mutation.mutate("stop")}
        disabled={mutation.isPending}
        data-kb-event="límites: detener todo el gasto"
      >
        <CircleStop size={15} />
        {mutation.isPending ? t("limits.stopping") : t("limits.stop_button")}
      </button>
    </section>
  );
}

/** Una conexión: quién es, lo que gastó hoy, su límite propio y el campo para cambiarlo. */
function ConnectionRow({ connection: c, accountLimit }: { connection: LimitConnection; accountLimit: number }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<"saved" | "removed" | null>(null);

  // El aviso de «guardado» se quita solo.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const mutation = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Guardando…».
    networkMode: "always",
    mutationFn: (value: number | null) => api.setConnectionLimit(c.id, value),
    onSuccess: (fresh, value) => {
      qc.setQueryData(["limits"], fresh);
      setEditing(false);
      setError(null);
      setNotice(value === null ? "removed" : "saved");
    },
    onError: (e: Error) => {
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "connection_limit_over_account") {
        setError(t("limits.err_over_account", { account: usd(accountLimit) }));
      } else if (code === "invalid_limit") {
        setError(t("limits.err_invalid", { max: accountLimit }));
      } else if (code === "connection_not_found") {
        // La revocaron mientras la página estaba abierta: se vuelve a pedir la lista.
        setError(t("limits.err_gone"));
        qc.invalidateQueries({ queryKey: ["limits"] });
      } else {
        // Lo que dice el gateway; si ni siquiera llegó (sin red, gateway caído), un texto propio.
        setError(e instanceof ApiError ? e.message : t("limits.err_save"));
      }
    },
  });

  const name = c.name || t("limits.conn_unnamed");
  const limit = c.limit_usd;
  const hasLimit = limit !== null;
  const day = (s: number) =>
    new Date(s * 1000).toLocaleDateString(i18n.resolvedLanguage, { day: "numeric", month: "short", year: "numeric" });
  const moment = (s: number) =>
    new Date(s * 1000).toLocaleString(i18n.resolvedLanguage, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  // Con el límite en 0 la barra va llena: no queda nada por gastar.
  const pct = hasLimit ? (limit > 0 ? Math.min(100, Math.max(0, (c.spent_usd / limit) * 100)) : 100) : 0;
  const today = hasLimit
    ? t("limits.today_of", { spent: usd(c.spent_usd), limit: usd(limit) })
    : t("limits.today_no_limit", { spent: usd(c.spent_usd) });
  const reached = hasLimit && limit > 0 && c.remaining_usd !== null && c.remaining_usd <= 0;

  const typed = parseAmount(draft);
  const next = typed === null ? null : Math.round(typed * UNITS_PER_USD) / UNITS_PER_USD;
  const titleId = `${id}-name`;
  const errorId = `${id}-error`;

  function open() {
    setDraft(hasLimit ? String(limit) : "");
    setError(null);
    setNotice(null);
    setEditing(true);
  }

  /** Cancelar: el campo se cierra y el error que hubiera se va con él. */
  function close() {
    setEditing(false);
    setError(null);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (mutation.isPending) return;
    if (typed === null || next === null || typed < 0) {
      setError(t("limits.err_invalid", { max: accountLimit }));
      return;
    }
    if (next > accountLimit) {
      setError(t("limits.err_over_account", { account: usd(accountLimit) }));
      return;
    }
    setError(null);
    mutation.mutate(next);
  }

  return (
    <li className={`limits-row${c.active ? "" : " is-inactive"}`} aria-labelledby={titleId}>
      <div className="limits-row__who">
        <span className="limits-row__icon" aria-hidden="true">
          {c.kind === "assistant" ? <Bot size={18} /> : <Key size={18} />}
        </span>
        <div className="limits-row__id">
          <p className="limits-row__name" id={titleId}>
            <span>{name}</span>
            <span className="limits-chip">{t(c.kind === "assistant" ? "limits.kind_assistant" : "limits.kind_api_key")}</span>
            {!c.active && <span className="limits-chip limits-chip--off">{t("limits.conn_inactive")}</span>}
          </p>
          <p className="limits-row__meta">
            {c.connected_at !== null && (
              <span>{t(c.kind === "assistant" ? "limits.connected_on" : "limits.created_on", { date: day(c.connected_at) })}</span>
            )}
            <span>{c.last_used_at !== null ? t("limits.last_used", { date: moment(c.last_used_at) }) : t("limits.never_used")}</span>
          </p>
        </div>
      </div>

      <div className="limits-row__spend">
        <p className="limits-row__today">
          {today}
          {!hasLimit && <span className="limits-chip limits-chip--plain">{t("limits.no_own_limit")}</span>}
        </p>
        {hasLimit && (
          <div
            className="billing-limit__bar"
            role="progressbar"
            aria-labelledby={titleId}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
            aria-valuetext={today}
          >
            <div className="billing-limit__bar-fill" style={{ width: `${pct}%` }} />
          </div>
        )}
        {!c.active && <p className="billing-limit__note">{t("limits.conn_inactive_note")}</p>}
        {c.active && hasLimit && limit === 0 && <p className="billing-limit__note billing-limit__note--strong">{t("limits.zero_note")}</p>}
        {c.active && reached && <p className="billing-limit__note billing-limit__note--strong">{t("limits.reached")}</p>}
        {c.active && c.above_account_limit && (
          <p className="billing-limit__note billing-limit__note--strong">
            {t("limits.above_account", { account: usd(accountLimit) })}
          </p>
        )}
      </div>

      {c.active && (
        <div className={`limits-row__edit${editing ? " is-editing" : ""}`}>
          {editing ? (
            <form className="limits-form" onSubmit={submit} noValidate>
              <label className="billing-limit__label" htmlFor={`${id}-input`}>
                {t("limits.limit_label", { name })}
              </label>
              <div className="billing-limit__row">
                <input
                  id={`${id}-input`}
                  className="billing-limit__input"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={accountLimit}
                  step="any"
                  value={draft}
                  readOnly={mutation.isPending}
                  autoFocus
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                />
                <button
                  type="submit"
                  className="billing-limit__save"
                  disabled={mutation.isPending || next === limit}
                  data-kb-event="límites: guardar el límite de una conexión"
                >
                  {mutation.isPending ? t("limits.saving") : t("limits.save")}
                </button>
                <button type="button" className="limits-btn" onClick={close} disabled={mutation.isPending}>
                  {t("limits.cancel")}
                </button>
              </div>
              {hasLimit && (
                <button
                  type="button"
                  className="billing-link limits-form__remove"
                  onClick={() => mutation.mutate(null)}
                  disabled={mutation.isPending}
                  data-kb-event="límites: quitar el límite de una conexión"
                >
                  {t("limits.remove_limit")}
                </button>
              )}
            </form>
          ) : (
            <button type="button" className="limits-btn" onClick={open}>
              {t(hasLimit ? "limits.change_limit" : "limits.set_limit")}
            </button>
          )}
          {error && (
            <div className="billing-alert billing-alert--err" role="alert" id={errorId}>
              <AlertCircle size={16} />
              {error}
            </div>
          )}
          {notice && (
            <div className="billing-alert billing-alert--ok" role="status">
              {t(notice === "saved" ? "limits.saved" : "limits.removed")}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
