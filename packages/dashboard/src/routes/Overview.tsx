import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { api, NetworkError, type Transaction } from "@/lib/api";
import { movementToName } from "@/lib/serviceNames";
import { useAuth } from "@/lib/auth";
import {
  formatUsd,
  lamportsToUsd,
  formatKibix,
  formatKibixLabel,
  usdToKibix,
  baseUnitsToKibix,
  KIBIX_LABEL,
  shortSig,
  explorerUrl,
} from "@/lib/format";
import {
  ArrowUpRight,
  Receipt,
  Wallet,
  Activity,
  Bot,
  BookOpen,
  MessageCircle,
  Plus,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { ConnectPanel } from "@/components/ConnectPanel";
import { ErrorState } from "@/components/states/ErrorState";
import "./overview.css";

// Lista vacía fija, para no confundir «todavía no hay datos» con «no hay movimientos».
const NO_TXS: Transaction[] = [];

const MASCOTS = {
  purple: "/agents/morado.png",
  square: "/agents/cuadrado.png",
} as const;

function OverviewSparks() {
  return (
    <svg className="overview-sparks" viewBox="0 0 22 18" fill="none" aria-hidden="true">
      <path d="M11 10V3" stroke="var(--c-purple)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M11 10L17 6" stroke="var(--c-purple)" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M11 10L15 16" stroke="var(--c-purple)" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

function displayName(email?: string) {
  if (!email) return "";
  const local = email.split("@")[0] ?? "";
  const first = local.split(/[._-]/)[0] ?? local;
  if (!first) return "";
  return first.charAt(0).toUpperCase() + first.slice(1);
}

export default function Overview() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const balanceQuery = useQuery({ queryKey: ["balance"], queryFn: api.balance });
  const balance = balanceQuery.data;
  // Una sola consulta (la misma que usa Uso): de aquí salen los movimientos recientes y el
  // resumen de uso de los últimos 7 días.
  const txQuery = useQuery({
    queryKey: ["transactions", "usage"],
    queryFn: () => api.transactions(500),
  });
  const allTxs = txQuery.data ?? NO_TXS;
  const txs = allTxs.slice(0, 5);

  // Sin datos no se muestran ceros ni «aún no hay actividad»: o está cargando, o la carga falló,
  // o no hay red y la consulta quedó en pausa. Con datos en caché se siguen viendo.
  const balanceOffline = !balance && balanceQuery.fetchStatus === "paused";
  const balanceFailed = !balance && (balanceQuery.isError || balanceOffline);
  const txLoaded = txQuery.data !== undefined;
  const txOffline = !txLoaded && txQuery.fetchStatus === "paused";
  const txFailed = !txLoaded && (txQuery.isError || txOffline);
  // Un solo aviso para las dos consultas, con un solo reintento.
  const loadFailed = balanceFailed || txFailed;
  const loadOffline = (!balanceFailed || balanceOffline) && (!txFailed || txOffline);
  const loadError = loadOffline ? new NetworkError(true) : txFailed && !txOffline ? txQuery.error : balanceQuery.error;
  const retryLoad = () => {
    if (balanceFailed) balanceQuery.refetch();
    if (txFailed) txQuery.refetch();
  };
  // Lo que acompaña a un «—» en las tarjetas que dependen de las transacciones.
  const noDataHint = txFailed ? t("overview.err_kpi_hint") : t("common.loading");

  const weekAgo = Date.now() / 1000 - 7 * 24 * 60 * 60;
  const callTxs = allTxs.filter((t) => t.type === "call" && t.created_at >= weekAgo);
  const totalSpend = callTxs.reduce((acc, t) => acc + lamportsToUsd(t.amount_lamports), 0);
  const avgCost = callTxs.length > 0 ? totalSpend / callTxs.length : 0;
  const channelCounts = callTxs.reduce<Record<string, number>>((acc, t) => {
    const ch = t.channel || "—";
    acc[ch] = (acc[ch] || 0) + 1;
    return acc;
  }, {});
  const topChannel = Object.entries(channelCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "—";
  const name = displayName(user?.email) || t("overview.default_name");

  return (
    <div className="overview-page">
      <header className="overview-head">
        <div className="overview-title-wrap">
          <OverviewSparks />
          <h1 className="overview-title">{t("overview.title")}</h1>
        </div>
        <p className="overview-subtitle">{t("overview.subtitle")}</p>
      </header>

      <section className="overview-welcome">
        <div className="overview-welcome__dots" aria-hidden="true" />
        <div className="overview-welcome__copy">
          <p className="overview-welcome__greeting">{t("overview.welcome_greeting", { name })}</p>
          <p className="overview-welcome__tagline">{t("overview.welcome_tagline")}</p>
          <Link to="/app/agents" className="overview-explore-btn" data-kb-event="inicio: explorar servicios">
            <Bot size={17} strokeWidth={2.25} />
            {t("overview.explore_agents")}
          </Link>
        </div>
        <img
          src={MASCOTS.purple}
          alt=""
          aria-hidden
          className="overview-welcome__mascot"
        />
      </section>

      <ConnectPanel compact />

      <div className="overview-usage-head">
        <h2 className="overview-tx-title">{t("overview.usage_title")}</h2>
        <Link to="/app/settings/usage" className="overview-tx-link" data-kb-event="inicio: ver detalle de uso">
          {t("overview.usage_view_detail")} <ArrowUpRight size={14} />
        </Link>
      </div>

      {loadFailed && (
        <ErrorState
          compact
          title={t("overview.err_load_title")}
          error={loadError}
          onRetry={loadOffline ? undefined : retryLoad}
          retrying={balanceQuery.isFetching || txQuery.isFetching}
        />
      )}

      <div className="overview-kpis">
        <article className="overview-kpi">
          <div className="overview-kpi__row">
            <div>
              <p className="overview-kpi__label">{t("overview.kpi_balance_label")}</p>
              <p className="overview-kpi__value">
                {balance ? formatKibixLabel(usdToKibix(balance.balance_usd)) : "—"}
              </p>
              <p className="overview-kpi__hint">
                {balance
                  ? t("overview.kpi_balance_hint", {
                      usd: formatUsd(balance.balance_usd),
                      label: KIBIX_LABEL,
                    })
                  : balanceFailed
                    ? t("overview.err_kpi_hint")
                    : t("overview.kpi_balance_hint_empty", { label: KIBIX_LABEL })}
              </p>
            </div>
            <div
              className="overview-kpi__icon"
              style={{
                background: "color-mix(in srgb, var(--color-primary) 16%, transparent)",
                color: "var(--color-primary)",
              }}
            >
              <Wallet size={22} strokeWidth={2} />
            </div>
          </div>
        </article>

        <article className="overview-kpi">
          <div className="overview-kpi__row">
            <div>
              <p className="overview-kpi__label">{t("overview.kpi_calls_label")}</p>
              <p className="overview-kpi__value">{txLoaded ? callTxs.length : "—"}</p>
              <p className="overview-kpi__hint">
                {!txLoaded
                  ? noDataHint
                  : callTxs.length > 0
                    ? t("overview.kpi_calls_hint_active")
                    : t("overview.kpi_calls_hint_empty")}
              </p>
            </div>
            <div
              className="overview-kpi__icon"
              style={{
                background: "color-mix(in srgb, var(--c-purple) 14%, transparent)",
                color: "var(--c-purple)",
              }}
            >
              <Activity size={22} strokeWidth={2} />
            </div>
          </div>
        </article>

        <article className="overview-kpi">
          <div className="overview-kpi__row">
            <div>
              <p className="overview-kpi__label">{t("overview.kpi_spend_label")}</p>
              <p className="overview-kpi__value">
                {txLoaded ? formatKibixLabel(usdToKibix(totalSpend)) : "—"}
              </p>
              <p className="overview-kpi__hint">
                {txLoaded ? t("overview.kpi_spend_hint", { usd: formatUsd(totalSpend, 4) }) : noDataHint}
              </p>
            </div>
            <div
              className="overview-kpi__icon"
              style={{
                background: "color-mix(in srgb, var(--color-success) 14%, transparent)",
                color: "var(--color-success)",
              }}
            >
              <Receipt size={22} strokeWidth={2} />
            </div>
          </div>
        </article>

        <article className="overview-kpi">
          <div className="overview-kpi__row">
            <div>
              <p className="overview-kpi__label">{t("overview.kpi_avg_label")}</p>
              <p className="overview-kpi__value">
                {txLoaded ? formatKibixLabel(usdToKibix(avgCost)) : "—"}
              </p>
              <p className="overview-kpi__hint">{t("overview.kpi_avg_hint")}</p>
            </div>
          </div>
        </article>

        <article className="overview-kpi">
          <div className="overview-kpi__row">
            <div>
              <p className="overview-kpi__label">{t("overview.kpi_channel_label")}</p>
              <p className="overview-kpi__value">{topChannel.toUpperCase()}</p>
              <p className="overview-kpi__hint">{t("overview.kpi_channel_hint")}</p>
            </div>
          </div>
        </article>
      </div>

      <section className="overview-tx-card">
        <div className="overview-tx-head">
          <div>
            <h2 className="overview-tx-title">{t("overview.tx_title")}</h2>
            <p className="overview-tx-desc">{t("overview.tx_desc")}</p>
          </div>
          <Link to="/app/settings/transactions" className="overview-tx-link" data-kb-event="inicio: ver todos los movimientos">
            {t("overview.tx_view_all")} <ArrowUpRight size={14} />
          </Link>
        </div>
        <div className="overview-tx-body">
          {txs.length === 0 ? (
            <p
              className="text-sm text-center py-8"
              style={{ color: "var(--color-fg-muted)", fontFamily: "var(--font-sans)" }}
            >
              {/* El aviso con la causa y el reintento está arriba, junto a las tarjetas. */}
              {txFailed ? t("overview.err_tx") : !txLoaded ? t("common.loading") : t("overview.tx_empty")}
            </p>
          ) : (
            <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {txs.map((tx) => {
                const kibix = formatKibix(baseUnitsToKibix(tx.amount_lamports));
                const usd = formatUsd(lamportsToUsd(tx.amount_lamports));
                const isTopup = tx.type === "topup";

                return (
                  <li key={tx.id} className="overview-tx-row">
                    <div className="overview-tx-left">
                      {isTopup && (
                        <span className="overview-tx-plus">
                          <Plus size={16} strokeWidth={2.5} />
                        </span>
                      )}
                      <span className="overview-tx-badge">
                        {isTopup ? t("overview.tx_badge_topup") : tx.type}
                      </span>
                      <div className="overview-tx-meta">
                        <p className="overview-tx-service">{movementToName(tx)}</p>
                        <p className="overview-tx-time">
                          {formatDistanceToNow(new Date(tx.created_at * 1000), { addSuffix: true })}
                          {tx.tx_signature && (
                            <>
                              {" · "}
                              <a
                                href={explorerUrl(tx.tx_signature)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:underline"
                                style={{ color: "inherit" }}
                              >
                                {shortSig(tx.tx_signature)}
                              </a>
                            </>
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="overview-tx-amount">
                      <div>
                        {isTopup ? "+" : "-"}
                        {kibix} {KIBIX_LABEL}
                      </div>
                      <div className="overview-tx-amount-sub">= {usd}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <section className="overview-help">
        <img src={MASCOTS.square} alt="" aria-hidden className="overview-help__mascot" />
        <div className="overview-help__center">
          <div>
            <p className="overview-help__title">{t("overview.help_title")}</p>
            <p className="overview-help__text">{t("overview.help_text")}</p>
          </div>
          <div className="overview-help__actions">
            <a
              href="https://docs.kiba.tools/"
              target="_blank"
              rel="noopener noreferrer"
              className="overview-help-btn"
              data-kb-event="inicio: abrir documentación"
            >
              <BookOpen size={16} />
              {t("overview.help_view_docs")}
            </a>
            <a href="mailto:admin@kiba.tools" className="overview-help-btn" data-kb-event="inicio: contactar soporte">
              <MessageCircle size={16} />
              {t("overview.help_contact")}
            </a>
          </div>
        </div>
        <img src={MASCOTS.purple} alt="" aria-hidden className="overview-help__mascot" />
      </section>
    </div>
  );
}
