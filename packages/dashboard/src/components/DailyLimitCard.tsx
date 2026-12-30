/**
 * Límite diario de gasto de la cuenta: lo máximo que asistentes y servicios pueden gastar en un
 * día calendario UTC. Solo la persona dueña de la cuenta lo cambia, y solo desde este panel.
 * Es un campo mínimo; la vista completa de límites se diseña aparte.
 */
import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Gauge } from "lucide-react";
import { api, ApiError, NetworkError } from "@/lib/api";
import { describeError, isForbidden } from "@/lib/errors";
import { ErrorState } from "@/components/states/ErrorState";
import { formatUsd } from "@/lib/format";

/** El gateway acepta hasta 7 decimales (1 USD = 1e7 unidades base). */
const UNITS_PER_USD = 1e7;

/** Lo escrito en el campo como número, o null si no es un número. */
function parseAmount(raw: string): number | null {
  const s = raw.trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function DailyLimitCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const id = useId();
  const {
    data,
    isError,
    error: loadError,
    fetchStatus,
    isFetching,
    refetch,
  } = useQuery({ queryKey: ["limits"], queryFn: api.limits });
  const daily = data?.daily;
  // Sin red, la consulta queda en pausa: no es «cargando», y se dice.
  const paused = fetchStatus === "paused";

  // Lo que la persona escribió; null = no tocó el campo y se muestra el límite guardado.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // El aviso de «guardado» se quita solo.
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 4000);
    return () => clearTimeout(timer);
  }, [saved]);

  const mutation = useMutation({
    mutationFn: (value: number | null) => api.setDailyLimit(value),
    onSuccess: (fresh) => {
      // El PUT responde lo mismo que el GET: se muestra de una vez y se vuelve a pedir.
      qc.setQueryData(["limits"], fresh);
      qc.invalidateQueries({ queryKey: ["limits"] });
      setDraft(null);
      setError(null);
      setSaved(true);
    },
    onError: (e: Error) => {
      setError(
        e instanceof ApiError && e.code === "invalid_limit"
          ? t("billing.limit_err_invalid", { max: daily?.max_usd })
          : e instanceof ApiError && e.status === 403
            ? t("billing.limit_err_forbidden")
            : // Lo demás (sin red, sesión cerrada, fallo de Kiba…) con su causa traducida.
              describeError(e, t, t("billing.limit_err_save")),
      );
    },
  });

  const titleId = `${id}-title`;
  const title = (
    <h2 className="billing-card__title" id={titleId}>
      <Gauge size={18} strokeWidth={2.25} />
      {t("billing.limit_title")}
    </h2>
  );

  // Sin datos: cargando, o no se pudo cargar. El resto de la pantalla no depende de esta tarjeta.
  if (!daily) {
    const failed = isError || paused;
    // Sin permiso no es un fallo: se explica quién puede cambiar el límite, y no hay nada que reintentar.
    const forbidden = !paused && isForbidden(loadError);
    return (
      <section className="billing-card billing-limit" aria-labelledby={titleId} aria-busy={!failed}>
        {title}
        {forbidden ? (
          <div className="billing-alert billing-alert--err" role="alert">
            <AlertCircle size={16} />
            {t("billing.limit_err_forbidden")}
          </div>
        ) : failed ? (
          // Sin conexión o un fallo al cargar: la causa traducida y, si sirve de algo, el reintento.
          // Sin red no hay botón: la consulta sigue sola cuando vuelve la conexión.
          <div className="mt-3">
            <ErrorState
              compact
              title={t("billing.limit_err_load")}
              error={paused ? new NetworkError(true) : loadError}
              onRetry={paused ? undefined : () => refetch()}
              retrying={isFetching}
              retryEvent="límite diario: reintentar la carga"
            />
          </div>
        ) : (
          <>
            <p className="billing-card__desc">{t("billing.limit_body")}</p>
            <p className="billing-limit__note" role="status">
              {t("common.loading")}
            </p>
          </>
        )}
      </section>
    );
  }

  const limit = daily.limit_usd;
  const max = daily.max_usd;
  const value = draft ?? String(limit);
  const typed = parseAmount(value);
  const next = typed === null ? null : Math.round(typed * UNITS_PER_USD) / UNITS_PER_USD;
  const unchanged = next === limit;

  // Con el límite en 0 la barra va llena: no queda nada por gastar.
  const pct = limit > 0 ? Math.min(100, Math.max(0, (daily.spent_usd / limit) * 100)) : 100;
  const today = t("billing.limit_today", {
    spent: formatUsd(daily.spent_usd),
    limit: formatUsd(limit),
  });
  const resetsAt = new Date(daily.resets_at * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const errorId = `${id}-error`;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (mutation.isPending || unchanged) return;
    setSaved(false);
    if (typed === null || next === null || typed < 0 || typed > max) {
      setError(t("billing.limit_err_invalid", { max }));
      return;
    }
    setError(null);
    mutation.mutate(next);
  }

  function resetToDefault() {
    if (mutation.isPending) return;
    setSaved(false);
    setError(null);
    mutation.mutate(null);
  }

  return (
    <section className="billing-card billing-limit" aria-labelledby={titleId}>
      {title}
      <p className="billing-card__desc">{t("billing.limit_body")}</p>

      <p className="billing-limit__today">{today}</p>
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
      <p className="billing-limit__note">{t("billing.limit_resets", { time: resetsAt })}</p>

      <form className="billing-limit__form" onSubmit={submit} noValidate>
        <label className="billing-limit__label" htmlFor={`${id}-input`}>
          {t("billing.limit_label")}
        </label>
        <div className="billing-limit__row">
          <input
            id={`${id}-input`}
            className="billing-limit__input"
            type="number"
            inputMode="decimal"
            min={0}
            max={max}
            step="any"
            value={value}
            readOnly={mutation.isPending}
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
            data-kb-event="límite diario: guardar"
          >
            {mutation.isPending ? t("billing.limit_saving") : t("billing.limit_save")}
          </button>
        </div>
      </form>

      {error && (
        <div className="billing-alert billing-alert--err" role="alert" id={errorId}>
          <AlertCircle size={16} />
          {error}
        </div>
      )}
      {saved && (
        <div className="billing-alert billing-alert--ok" role="status">
          {t("billing.limit_saved")}
        </div>
      )}

      {!daily.is_default && (
        <button
          type="button"
          className="billing-link billing-limit__reset"
          onClick={resetToDefault}
          disabled={mutation.isPending}
          data-kb-event="límite diario: volver al valor por defecto"
        >
          {t("billing.limit_reset_default", { amount: formatUsd(daily.default_usd) })}
        </button>
      )}

      <div className="billing-limit__notes">
        {limit === 0 && (
          <p className="billing-limit__note billing-limit__note--strong">{t("billing.limit_zero_note")}</p>
        )}
        {data?.mode !== "enforce" && <p className="billing-limit__note">{t("billing.limit_not_enforced")}</p>}
        <p className="billing-limit__note">{t("billing.limit_only_you")}</p>
      </div>
    </section>
  );
}
