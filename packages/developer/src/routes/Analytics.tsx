import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "@kiba/shared/lib/api";
import { formatUsd } from "@kiba/shared/lib/format";
import { EmptyState, Notice, Page, PageHeader, Panel, Stat } from "@kiba/shared/ui/kit";
import { serviceToName, solToUsd } from "@/components/AgentManager";

const ANALYTICS_DAYS = 30;

/** Lee un token CSS del sitio (recharts necesita el color resuelto, no `var(...)`). */
function useToken(name: string, fallback: string) {
  const [value, setValue] = useState(fallback);
  useEffect(() => {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if (v) setValue(v);
  }, [name]);
  return value;
}

// Paleta de las mascotas, en orden, para repartir colores entre servicios.
const MASCOT_COLORS = ["--c-purple", "--c-blue", "--c-green", "--c-yellow", "--c-pink", "--c-red"];

export default function PublisherAnalytics() {
  const { t } = useTranslation();
  const barColor = useToken("--c-green", "#4fb94f");
  const ink = useToken("--c-ink", "#1e1830");
  const grid = useToken("--color-bg-sunken", "#f8fafc");
  const axis = useToken("--paper-400", "#e2e8f0");
  const { data, isLoading } = useQuery({
    queryKey: ["publisher-overview"],
    queryFn: api.publisherOverview,
    refetchInterval: 20_000,
  });
  const { data: analytics } = useQuery({
    queryKey: ["publisher-analytics"],
    queryFn: () => api.publisherAnalytics(ANALYTICS_DAYS),
    refetchInterval: 20_000,
  });

  const agents = (data?.agents ?? []).slice().sort((a, b) => b.totalEarnedSol - a.totalEarnedSol);
  const totalCalls = data?.totals.calls ?? 0;
  const feePct = data?.fee.pct ?? 5;
  const totalEarnedSol = agents.reduce((s, a) => s + a.totalEarnedSol, 0);

  // Serie diaria: una sola serie temporal → un solo color, sin leyenda.
  const series = (analytics?.series ?? []).map((p) => ({ ...p, label: p.day.slice(5) }));
  const hasSeriesData = series.some((p) => p.calls > 0);

  return (
    <Page tone="green">
      <PageHeader title={t("publisher.analytics.title")} description={t("publisher.analytics.subtitle")} mascot="/agents/circulo-peek.png" />

      <div className="k-grid k-grid--3">
        <Stat
          label={t("publisher.analytics.kpi_total_revenue")}
          value={isLoading ? undefined : formatUsd(data?.totals.earned_usd ?? 0)}
          sticker
          tinted
        />
        <Stat label={t("publisher.analytics.kpi_total_calls")} value={isLoading ? undefined : totalCalls.toLocaleString()} />
        <Stat label={t("publisher.analytics.kpi_active_agents")} value={isLoading ? undefined : String(data?.totals.agents ?? 0)} />
      </div>

      <Panel
        title={t("publisher.analytics.calls_over_time")}
        description={t("publisher.analytics.calls_over_time_range", { days: ANALYTICS_DAYS })}
        sticker
      >
        {isLoading ? (
          <p className="k-hint">{t("publisher.analytics.loading")}</p>
        ) : !hasSeriesData ? (
          <EmptyState
            mascot="/agents/circulo.png"
            title={t("publisher.analytics.empty_calls_title")}
            text={t("publisher.analytics.empty_calls_text")}
          />
        ) : (
          <div className="dev-chart">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={series} margin={{ top: 4, right: 4, bottom: 0, left: -20 }}>
                <CartesianGrid vertical={false} stroke={grid} />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={{ stroke: axis }}
                  tick={{ fontSize: 13, fill: ink }}
                  interval="preserveStartEnd"
                  minTickGap={16}
                />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={{ fontSize: 13, fill: ink }} />
                <Tooltip
                  cursor={{ fill: grid }}
                  contentStyle={{ borderRadius: 12, border: "1px solid var(--color-border)", boxShadow: "var(--shadow-2)", fontSize: 14 }}
                  formatter={(value: number, _name, item) => [
                    `${value.toLocaleString()} · ${formatUsd((item.payload as { earned_usd: number }).earned_usd)}`,
                    t("dev.analytics.calls"),
                  ]}
                />
                <Bar dataKey="calls" fill={barColor} radius={[6, 6, 0, 0]} maxBarSize={30} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </Panel>

      <Panel
        title={t("publisher.analytics.revenue_by_agent")}
        description={t("publisher.analytics.revenue_by_agent_desc")}
        flush
      >
        {isLoading ? (
          <p className="k-hint" style={{ padding: "0 24px 16px" }}>{t("publisher.analytics.loading")}</p>
        ) : agents.length === 0 ? (
          <EmptyState mascot="/agents/estrella.png" title={t("publisher.analytics.no_revenue")} />
        ) : (
          <ul className="k-list">
            {agents.map((a, i) => {
              const color = `var(${MASCOT_COLORS[i % MASCOT_COLORS.length]})`;
              const share = totalEarnedSol > 0 ? Math.round((a.totalEarnedSol / totalEarnedSol) * 100) : 0;
              return (
                <li key={a.service} className="k-row">
                  <span className="dev-dot" style={{ background: color }} aria-hidden />
                  <div className="k-row__main">
                    <p className="k-row__title">{serviceToName(a.service)}</p>
                    <p className="k-row__meta">
                      {t("publisher.analytics.tile_calls", { count: a.totalCalls, formatted: a.totalCalls.toLocaleString() })}
                    </p>
                  </div>
                  <div className="dev-share" title={t("dev.analytics.share", { share })}>
                    <div className="dev-share__track">
                      <div className="dev-share__fill" style={{ width: `${share}%`, background: color }} />
                    </div>
                    <span className="k-hint k-num">{share}%</span>
                  </div>
                  <div className="k-row__end">
                    <p className="k-row__title k-pos">{formatUsd(solToUsd(a.totalEarnedSol))}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <Notice>{t("publisher.analytics.banner_text", { netPct: 100 - feePct })}</Notice>
    </Page>
  );
}
