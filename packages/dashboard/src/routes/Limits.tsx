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
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Bot, CircleStop, Key, Link2, Play, WifiOff } from "lucide-react";
import { api, ApiError, type LimitConnection, type LimitsResponse } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { LIMIT_DECIMALS, formatLimitUsd as usd, limitToInput, parseLimit, type LimitProblem } from "@/lib/limit-input";
import { DailyLimitCard } from "@/components/DailyLimitCard";
import "./billing.css";
import "./limits.css";

/** Un doble clic sobre «Reanudar el gasto» no cuenta como confirmación: hay que esperar esto. */
const CONFIRM_GUARD_MS = 500;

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

/**
 * La sesión se cerró (venció, o la persona salió en otra pestaña) y el panel todavía no lo sabe.
 * Devuelve `true` si el error era ese: se vuelve a comprobar la sesión y el panel lleva a iniciar
 * sesión, para volver a esta página después. Reintentar no serviría de nada.
 */
function useSessionLost(): (error: unknown) => boolean {
  const { refresh } = useAuth();
  return useCallback(
    (error: unknown) => {
      if (!(error instanceof ApiError) || error.status !== 401) return false;
      void refresh();
      return true;
    },
    [refresh],
  );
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
    // Al entrar se pide siempre: la persona puede venir de crear o revocar una credencial, o de
    // gastar en el Playground, y lo guardado de hace unos segundos ya no es cierto.
    staleTime: 0,
    refetchOnMount: "always",
  });
  const offline = useOffline();
  const sessionLost = useSessionLost();
  // Lo último que pasó, para quien usa lector de pantalla. La región está siempre en la página.
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    if (isError) sessionLost(error);
  }, [isError, error, sessionLost]);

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
              // Un enlace de verdad, con recarga: el panel vuelve a comprobar la sesión al cargar.
              <a href="/login" className="limits-btn">
                {t("limits.login")}
              </a>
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

  return (
    <div className="billing-page limits-page">
      {head}

      <p className="limits-sr" role="status" aria-live="polite">
        {announcement}
      </p>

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
      {data.mode === "observe" && (
        <div className="limits-banner limits-banner--warn" role="status">
          <AlertCircle size={18} />
          <p>{t("limits.observe_banner")}</p>
        </div>
      )}

      {data.spending && <StopControl spending={data.spending} />}

      <DailyLimitCard />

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
                <Link to="/app/settings/connect" className="billing-link">
                  {t("limits.conn_empty_connect")}
                </Link>
                <Link to="/app/settings/credentials" className="billing-link">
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
                  <ConnectionRow key={c.id} connection={c} accountLimit={data.daily.limit_usd} onAnnounce={setAnnouncement} />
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
  const sessionLost = useSessionLost();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmOpenedAt = useRef(0);
  const stoppedTitle = useRef<HTMLHeadingElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const resumeButton = useRef<HTMLButtonElement>(null);
  // El foco solo se mueve después de una acción hecha en esta página, no por un refresco.
  const focusAfterChange = useRef(false);
  const focusAfterCancel = useRef(false);

  // El estado cambió, por esta página o desde otro dispositivo: el error de un intento anterior
  // ya no dice nada cierto, y la confirmación abierta ya no aplica.
  useEffect(() => {
    setError(null);
    setConfirming(false);
    if (!focusAfterChange.current) return;
    focusAfterChange.current = false;
    (spending.stopped ? stoppedTitle.current : stopButton.current)?.focus();
  }, [spending.stopped]);

  // Al cancelar la confirmación, el foco vuelve al botón que la abrió.
  useEffect(() => {
    if (confirming || !focusAfterCancel.current) return;
    focusAfterCancel.current = false;
    resumeButton.current?.focus();
  }, [confirming]);

  const mutation = useMutation({
    // Sin red tiene que fallar en el momento y decirlo. Por defecto react-query lo dejaría en
    // «Deteniendo…» y lo mandaría solo al volver la red: la persona creería que ya detuvo el gasto.
    networkMode: "always",
    mutationFn: (action: "stop" | "resume") => (action === "stop" ? api.stopSpending() : api.resumeSpending()),
    onMutate: async () => {
      setError(null);
      // Un refresco que ya iba en camino no puede pisar después el resultado de esta acción.
      await qc.cancelQueries({ queryKey: ["limits"] });
    },
    onSuccess: async (fresh) => {
      focusAfterChange.current = true;
      await qc.cancelQueries({ queryKey: ["limits"] });
      // Las dos rutas responden lo mismo que el GET: se muestra de una vez y se vuelve a pedir.
      qc.setQueryData(["limits"], fresh);
      void qc.invalidateQueries({ queryKey: ["limits"] });
    },
    onError: (e: Error, action) => {
      if (sessionLost(e)) return;
      setError(t(action === "stop" ? "limits.err_stop" : "limits.err_resume"));
    },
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
      <section className="limits-banner limits-banner--stopped" aria-labelledby="limits-stopped-title">
        <CircleStop size={22} />
        <div className="limits-banner__text">
          <h2 className="limits-banner__title" id="limits-stopped-title" tabIndex={-1} ref={stoppedTitle}>
            {t("limits.stopped_title")}
          </h2>
          <p>{t("limits.stopped_body", { date: since })}</p>
          {confirming ? (
            <div className="limits-confirm">
              <p id="limits-resume-confirm">{t("limits.resume_confirm")}</p>
              <div className="limits-confirm__actions">
                <button
                  type="button"
                  className="limits-btn limits-btn--primary"
                  onClick={() => {
                    // El segundo clic de un doble clic sobre «Reanudar el gasto» cae aquí: no cuenta.
                    if (Date.now() - confirmOpenedAt.current < CONFIRM_GUARD_MS) return;
                    mutation.mutate("resume");
                  }}
                  disabled={mutation.isPending}
                  autoFocus
                  aria-describedby="limits-resume-confirm"
                  data-kb-event="límites: reanudar el gasto"
                >
                  {mutation.isPending ? t("limits.resuming") : t("limits.resume_yes")}
                </button>
                <button
                  type="button"
                  className="limits-btn"
                  onClick={() => {
                    focusAfterCancel.current = true;
                    setConfirming(false);
                  }}
                  disabled={mutation.isPending}
                >
                  {t("limits.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="limits-btn limits-btn--primary"
              ref={resumeButton}
              onClick={() => {
                confirmOpenedAt.current = Date.now();
                setError(null);
                setConfirming(true);
              }}
            >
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
        ref={stopButton}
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
function ConnectionRow({
  connection: c,
  accountLimit,
  onAnnounce,
}: {
  connection: LimitConnection;
  accountLimit: number;
  onAnnounce: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const sessionLost = useSessionLost();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<"saved" | "removed" | null>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);

  // El aviso de «guardado» se quita solo.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Al guardar o cancelar, el formulario desaparece: el foco vuelve al botón que lo abrió.
  useEffect(() => {
    if (wasEditing.current && !editing) openButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const mutation = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Guardando…».
    networkMode: "always",
    mutationFn: (value: number | null) => api.setConnectionLimit(c.id, value),
    onMutate: async () => {
      // Un refresco que ya iba en camino no puede pisar después lo que se guarde.
      await qc.cancelQueries({ queryKey: ["limits"] });
    },
    onSuccess: async (fresh, value) => {
      await qc.cancelQueries({ queryKey: ["limits"] });
      qc.setQueryData(["limits"], fresh);
      void qc.invalidateQueries({ queryKey: ["limits"] });
      setEditing(false);
      setError(null);
      setNotice(value === null ? "removed" : "saved");
      onAnnounce(`${name}: ${t(value === null ? "limits.removed" : "limits.saved")}`);
    },
    onError: (e: Error) => {
      if (sessionLost(e)) return;
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "connection_limit_over_account") {
        setError(t("limits.err_over_account", { account: usd(accountLimit) }));
        // El límite de la cuenta pudo cambiar en otra pestaña: se vuelve a pedir.
        void qc.invalidateQueries({ queryKey: ["limits"] });
      } else if (code === "invalid_limit") {
        setError(t("limits.err_invalid", { max: limitToInput(accountLimit) }));
      } else if (code === "connection_not_found") {
        // La revocaron mientras la página estaba abierta: se vuelve a pedir la lista.
        setError(t("limits.err_gone"));
        void qc.invalidateQueries({ queryKey: ["limits"] });
      } else {
        // El gateway respondió con un fallo, o ni siquiera respondió (sin red, caído, tardó de más).
        // En los dos casos un texto del panel, en su idioma.
        setError(t(e instanceof ApiError ? "limits.err_save_server" : "limits.err_save"));
      }
    },
  });

  // Una conexión activa sin nombre no está «eliminada»: solo no dijo cómo se llama.
  const name = c.name || t(c.active ? "limits.conn_no_name" : "limits.conn_unnamed");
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

  const parsed = parseLimit(draft);
  // Solo se apaga «Guardar» cuando lo escrito es exactamente el límite que ya tiene. Con algo que
  // no vale sigue encendido, para que al pulsarlo se diga qué falta.
  const unchanged = parsed.ok && parsed.value === limit;
  const titleId = `${id}-name`;
  const errorId = `${id}-error`;

  const problemText = (reason: LimitProblem) =>
    reason === "too_many_decimals"
      ? t("limits.err_decimals", { max: LIMIT_DECIMALS })
      : t("limits.err_invalid", { max: limitToInput(accountLimit) });

  function open() {
    setDraft(hasLimit ? limitToInput(limit) : "");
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
    if (mutation.isPending || unchanged) return;
    if (!parsed.ok) {
      setError(problemText(parsed.reason));
      return;
    }
    if (parsed.value > accountLimit) {
      setError(t("limits.err_over_account", { account: usd(accountLimit) }));
      return;
    }
    setError(null);
    mutation.mutate(parsed.value);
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
                {/* Campo de texto, no numérico: así «0,5» vale, y lo que no es un número se ve y
                    se explica en vez de que el navegador lo descarte en silencio. */}
                <input
                  id={`${id}-input`}
                  className="billing-limit__input"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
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
                  disabled={mutation.isPending || unchanged}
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
            <button
              type="button"
              className="limits-btn"
              ref={openButton}
              onClick={open}
              aria-label={t(hasLimit ? "limits.change_limit_of" : "limits.set_limit_of", { name })}
            >
              {t(hasLimit ? "limits.change_limit" : "limits.set_limit")}
            </button>
          )}
          {error && (
            <div className="billing-alert billing-alert--err" role="alert" id={errorId}>
              <AlertCircle size={16} />
              {error}
            </div>
          )}
          {/* Quien usa lector de pantalla lo oye por la región de arriba, que está siempre en la página. */}
          {notice && <div className="billing-alert billing-alert--ok">{t(notice === "saved" ? "limits.saved" : "limits.removed")}</div>}
        </div>
      )}
    </li>
  );
}
