import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "@kiba/shared/lib/api";
import { serviceToName } from "@kiba/shared/lib/agents";
import {
  formatUsd,
  lamportsToUsd,
  formatKibix,
  formatKibixLabel,
  usdToKibix,
  KIBIX_LABEL,
} from "@kiba/shared/lib/format";
import { Play } from "lucide-react";
import { EmptyState, Page, PageHeader, Panel, Stat } from "@kiba/shared/ui/kit";
import "./usage.css";

// Colores de las mascotas (tonos legibles sobre blanco) para las porciones por servicio.
const PALETTE = ["#2a7aa0", "#6c48ff", "#00b8aa", "#e0a100", "#e8559f", "#3f9a3f"];

const TOOLTIP_STYLE = {
  backgroundColor: "#fff",
  border: "1px solid var(--color-border)",
  borderRadius: 10,
  fontSize: 14,
};

function dayKey(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export default function Usage() {
  const { t } = useTranslation();
  const { data: txs = [], isLoading } = useQuery({
    queryKey: ["transactions", "usage"],
    queryFn: () => api.transactions(500),
  });

  const calls = useMemo(() => txs.filter((t) => t.type === "call"), [txs]);

  const stats = useMemo(() => {
    const totalSpent = calls.reduce((acc, t) => acc + lamportsToUsd(t.amount_lamports), 0);
    const channelCounts = calls.reduce<Record<string, number>>((acc, t) => {
      const ch = t.channel || "unknown";
      acc[ch] = (acc[ch] || 0) + 1;
      return acc;
    }, {});
    const channelEntries = Object.entries(channelCounts);
    let topChannel: string | undefined;
    let topCount = -Infinity;
    for (const [ch, count] of channelEntries) {
      if (count > topCount) {
        topCount = count;
        topChannel = ch;
      }
    }
    const avgCost = calls.length > 0 ? totalSpent / calls.length : 0;
    return {
      totalSpent,
      avgCost,
      // Llamadas sin canal registrado cuentan como "unknown": no lo mostramos como canal.
      topChannel: topChannel && topChannel !== "unknown" ? topChannel.toUpperCase() : "—",
    };
  }, [calls]);

  const dailySpend = useMemo(() => {
    const buckets: Record<string, { day: string; usd: number; calls: number }> = {};
    for (const t of calls) {
      const k = dayKey(t.created_at);
      if (!buckets[k]) buckets[k] = { day: k, usd: 0, calls: 0 };
      buckets[k].usd += lamportsToUsd(t.amount_lamports);
      buckets[k].calls += 1;
    }
    return Object.values(buckets)
      .sort((a, b) => {
        const [am, ad] = a.day.split("/").map(Number);
        const [bm, bd] = b.day.split("/").map(Number);
        return am === bm ? ad - bd : am - bm;
      })
      .slice(-14)
      .map((d) => ({ ...d, kibix: usdToKibix(d.usd) }));
  }, [calls]);

  const byAgent = useMemo(() => {
    const buckets: Record<string, { name: string; label: string; value: number; calls: number }> =
      {};
    for (const t of calls) {
      const k = t.service || "unknown";
      if (!buckets[k]) {
        buckets[k] = { name: k, label: serviceToName(k), value: 0, calls: 0 };
      }
      buckets[k].value += usdToKibix(lamportsToUsd(t.amount_lamports));
      buckets[k].calls += 1;
    }
    return Object.values(buckets).sort((a, b) => b.value - a.value);
  }, [calls]);

  return (
    <Page tone="yellow">
      <PageHeader
        title={t("usage.title")}
        description={t("money.usage.subtitle")}
        actions={
          <Link to="/app/playground" className="k-btn k-btn--secondary">
            <Play size={15} />
            {t("usage.cta_button")}
          </Link>
        }
      />

      <div className="usage-kpis">
        <Stat sticker tinted label={t("usage.total_spent")} value={formatKibixLabel(usdToKibix(stats.totalSpent))} hint={t("usage.approx_usd", { usd: formatUsd(stats.totalSpent) })} />
        <Stat label={t("usage.calls_made")} value={calls.length} hint={t("usage.calls_made_hint")} />
        <Stat
          label={t("usage.avg_cost")}
          value={calls.length > 0 ? formatKibixLabel(usdToKibix(stats.avgCost)) : "—"}
          hint={calls.length > 0 ? t("usage.avg_cost_per_call", { usd: formatUsd(stats.avgCost, 4) }) : t("usage.per_call")}
        />
        <Stat label={t("usage.primary_channel")} value={stats.topChannel === "—" ? t("usage2.no_data") : stats.topChannel} hint={t("usage.primary_channel_hint")} />
      </div>

      <div className="k-grid k-grid--2">
        <Panel
          title={t("usage.spend_by_agent")}
          description={byAgent.length === 0 ? t("usage.no_calls_yet") : t("usage.agent_count", { count: byAgent.length })}
        >
          {byAgent.length === 0 ? (
            <EmptyState mascot="/agents/morado-sentado.png" title={isLoading ? t("usage.loading") : t("usage.no_agent_usage")} />
          ) : (
            <div className="usage-chart">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={byAgent} dataKey="value" nameKey="label" cx="50%" cy="50%" outerRadius={88} innerRadius={56} paddingAngle={2}>
                    {byAgent.map((slice, i) => (
                      <Cell key={slice.name} fill={PALETTE[i % PALETTE.length]} />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    formatter={(v: number, name) => [`${formatKibix(v)} ${KIBIX_LABEL}`, name as string]}
                  />
                  <Legend wrapperStyle={{ fontSize: 14 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel
          title={t("usage.daily_spend", { label: KIBIX_LABEL })}
          description={dailySpend.length === 0 ? t("usage.no_calls_yet") : t("usage.last_days", { count: dailySpend.length })}
        >
          {dailySpend.length === 0 ? (
            <EmptyState mascot="/agents/estrella.png" title={isLoading ? t("usage.loading") : t("usage.no_spend_data")} />
          ) : (
            <div className="usage-chart">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dailySpend}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                  <XAxis dataKey="day" stroke="var(--color-fg-subtle)" fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis stroke="var(--color-fg-subtle)" fontSize={12} tickLine={false} axisLine={false} width={40} />
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    cursor={{ fill: "var(--color-bg-sunken)" }}
                    formatter={(v: number) => `${formatKibix(v)} ${KIBIX_LABEL}`}
                  />
                  <Bar dataKey="kibix" fill="var(--color-primary)" radius={[6, 6, 0, 0]} maxBarSize={40} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
      </div>
    </Page>
  );
}
