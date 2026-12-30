import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { solToUsd } from "@/components/AgentManager";
import { ErrorState } from "@/components/states/ErrorState";
import { serviceToName } from "@/lib/serviceNames";
import { Activity, Bot, Coins } from "lucide-react";
import "./publisher.css";

const BAR_COLORS = [
  "var(--color-primary)",
  "var(--color-success)",
  "#FFD54A",
  "#FF6EC7",
  "var(--c-purple)",
  "#00D1C2",
];

const ANALYTICS_DAYS = 30;

export default function PublisherAnalytics() {
  const { t } = useTranslation();
  const {
    data,
    isError: overviewIsError,
    error: overviewError,
    refetch: refetchOverview,
    isFetching: overviewFetching,
  } = useQuery({
    queryKey: ["publisher-overview"],
    queryFn: api.publisherOverview,
    refetchInterval: 20_000,
  });
  const {
    data: analytics,
    isError: seriesIsError,
    error: seriesError,
    refetch: refetchSeries,
    isFetching: seriesFetching,
  } = useQuery({
    queryKey: ["publisher-analytics"],
    queryFn: () => api.publisherAnalytics(ANALYTICS_DAYS),
    refetchInterval: 20_000,
  });
  // Falló la carga y no hay nada guardado: se dice, en vez de mostrar ceros o «aún no hay».
  // Si ya había datos y falla un refresco, se siguen viendo los últimos.
  const overviewFailed = overviewIsError && !data;
  const seriesFailed = seriesIsError && !analytics;
  // El aviso de arriba reintenta todo lo que falló, no solo el resumen.
  const retryAll = () => {
    refetchOverview();
    if (seriesFailed) refetchSeries();
  };

  const agents = (data?.agents ?? []).slice().sort((a, b) => b.totalCalls - a.totalCalls);
  const totalCalls = data?.totals.calls ?? 0;
  const feePct = data?.fee.pct ?? 5;

  // Serie diaria (una sola serie temporal → un solo color, sin leyenda).
  const series = analytics?.series ?? [];
  const maxDayCalls = Math.max(1, ...series.map((p) => p.calls));
  const hasSeriesData = series.some((p) => p.calls > 0);

  return (
    <div className="pub-page">
      <header className="pub-head">
        <div className="pub-head__copy">
          <h1 className="pub-title">{t("publisher.analytics.title")}</h1>
          <p className="pub-subtitle">{t("publisher.analytics.subtitle")}</p>
        </div>
      </header>

      {overviewFailed ? (
        <ErrorState error={overviewError} onRetry={retryAll} retrying={overviewFetching} />
      ) : (
        // Sin datos todavía se ve «—», nunca un cero.
        <div className="pub-kpis pub-kpis--3">
          <article className="pub-kpi">
            <div className="pub-kpi__row">
              <div>
                <p className="pub-kpi__label">{t("publisher.analytics.kpi_total_calls")}</p>
                <p className="pub-kpi__value">{!data ? "—" : totalCalls.toLocaleString()}</p>
              </div>
              <div className="pub-kpi__icon" style={{ background: "color-mix(in srgb, var(--color-primary) 14%, transparent)", color: "var(--color-primary)" }}>
                <Activity size={20} />
              </div>
            </div>
          </article>
          <article className="pub-kpi">
            <div className="pub-kpi__row">
              <div>
                <p className="pub-kpi__label">{t("publisher.analytics.kpi_total_revenue")}</p>
                <p className="pub-kpi__value pub-kpi__value--ok">
                  {!data ? "—" : formatUsd(data.totals.earned_usd ?? 0)}
                </p>
              </div>
              <div className="pub-kpi__icon" style={{ background: "color-mix(in srgb, var(--color-success) 14%, transparent)", color: "var(--color-success)" }}>
                <Coins size={20} />
              </div>
            </div>
          </article>
          <article className="pub-kpi">
            <div className="pub-kpi__row">
              <div>
                <p className="pub-kpi__label">{t("publisher.analytics.kpi_active_agents")}</p>
                <p className="pub-kpi__value">{!data ? "—" : String(data.totals.agents ?? 0)}</p>
              </div>
              <div className="pub-kpi__icon" style={{ background: "color-mix(in srgb, var(--c-purple) 14%, transparent)", color: "var(--c-purple)" }}>
                <Bot size={20} />
              </div>
            </div>
          </article>
        </div>
      )}

      {/* Si falló todo a la vez, basta con el aviso de arriba (que reintenta ambas cargas). */}
      {!(overviewFailed && seriesFailed) && (
        <section className="pub-card">
          <div className="pub-card__head">
            <div>
              <h2 className="pub-card__title">{t("publisher.analytics.calls_over_time")}</h2>
              <p className="pub-card__desc">
                {t("publisher.analytics.calls_over_time_range", { days: ANALYTICS_DAYS })}
              </p>
            </div>
          </div>
          <div className="pub-card__body">
            {seriesFailed ? (
              <ErrorState compact error={seriesError} onRetry={() => refetchSeries()} retrying={seriesFetching} />
            ) : !analytics ? (
              <p className="pub-loading">{t("publisher.analytics.loading")}</p>
            ) : !hasSeriesData ? (
              <div className="pub-empty">
                <img src="/agents/circulo.png" alt="" aria-hidden className="pub-empty__mascot" />
                <p className="pub-empty__title">{t("publisher.analytics.empty_calls_title")}</p>
                <p className="pub-empty__text">
                  {t("publisher.analytics.empty_calls_text")}
                </p>
              </div>
            ) : (
              <div className="pub-bars">
                {series.map((p) => {
                  const pct = (p.calls / maxDayCalls) * 100;
                  return (
                    <div key={p.day}>
                      <div className="pub-bar-row__head">
                        <span className="pub-bar-row__name">{p.day.slice(5)}</span>
                        <span className="pub-bar-row__meta">
                          {t("publisher.analytics.day_meta", {
                            count: p.calls,
                            formatted: p.calls.toLocaleString(),
                          })}{" "}
                          <span style={{ color: "var(--color-success)" }}>
                            {formatUsd(p.earned_usd)}
                          </span>
                        </span>
                      </div>
                      <div className="pub-bar-track">
                        <div
                          className="pub-bar-fill"
                          style={{
                            width: p.calls > 0 ? `${Math.max(2, pct)}%` : "0%",
                            background: BAR_COLORS[0],
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Sale del mismo resumen que las cifras de arriba: si falló, el aviso ya está arriba. */}
      {!overviewFailed && (
        <section className="pub-card">
          <div className="pub-card__head">
            <div>
              <h2 className="pub-card__title">{t("publisher.analytics.revenue_by_agent")}</h2>
              <p className="pub-card__desc">{t("publisher.analytics.revenue_by_agent_desc")}</p>
            </div>
          </div>
          <div className="pub-card__body">
            {!data ? (
              <p className="pub-loading">{t("publisher.analytics.loading")}</p>
            ) : agents.length === 0 ? (
              <div className="pub-empty">
                <img src="/agents/estrella.png" alt="" aria-hidden className="pub-empty__mascot" />
                <p className="pub-empty__text">{t("publisher.analytics.no_revenue")}</p>
              </div>
            ) : (
              <div className="pub-tiles">
                {agents.map((a) => (
                  <article key={a.service} className="pub-tile">
                    <p className="pub-tile__name">{serviceToName(a.service)}</p>
                    <p className="pub-tile__value">{formatUsd(solToUsd(a.totalEarnedSol))}</p>
                    <p className="pub-tile__hint">
                      {t("publisher.analytics.tile_calls", {
                        count: a.totalCalls,
                        formatted: a.totalCalls.toLocaleString(),
                      })}
                    </p>
                  </article>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      <p className="pub-banner">
        <strong>{t("publisher.analytics.banner_label")}</strong>{" "}
        {t("publisher.analytics.banner_text", { netPct: 100 - feePct })}
      </p>
    </div>
  );
}
