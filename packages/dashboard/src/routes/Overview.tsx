import { Link } from "react-router-dom";
import { Trans, useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { api } from "@kiba/shared/lib/api";
import { useAuth } from "@kiba/shared/lib/auth";
import { serviceToName } from "@kiba/shared/lib/agents";
import { mascotFor } from "@kiba/shared/lib/agentMascots";
import { baseUnitsToKibix, formatKibixLabel, formatUsd, lamportsToUsd, usdToKibix } from "@kiba/shared/lib/format";
import { EmptyState, Page, Panel, Split, Stat } from "@kiba/shared/ui/kit";
import { useAdvanced } from "@/lib/advanced";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import "./overview.css";

const WEEK_S = 7 * 24 * 60 * 60;

function displayName(email?: string) {
  const first = (email?.split("@")[0] ?? "").split(/[._-]/)[0] ?? "";
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : "";
}

/**
 * Inicio de la web de usuario. Responde tres preguntas, en este orden:
 * ¿mi asistente está conectado?, ¿cuánto saldo tengo?, ¿qué me ha entregado?
 */
export default function Overview() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { advanced } = useAdvanced();
  const locale = useDateLocale();
  const { data: balance } = useQuery({ queryKey: ["balance"], queryFn: api.balance });
  const { data: connections = [] } = useQuery({ queryKey: ["oauth-connections"], queryFn: api.oauthConnections });
  const { data: txs = [] } = useQuery({ queryKey: ["transactions", 100], queryFn: () => api.transactions(100) });
  const { data: results = [] } = useQuery({ queryKey: ["results", 5], queryFn: () => api.results(5) });

  // Conectado = autorizó un asistente por OAuth o ya llegó alguna llamada por MCP.
  const connected = connections.length > 0 || txs.some((tx) => tx.channel === "mcp");
  const clients = [...new Set(connections.map((c) => c.client_name))].join(", ");
  const now = Date.now() / 1000;
  const weekSpend = txs
    .filter((tx) => tx.type === "call" && now - tx.created_at < WEEK_S)
    .reduce((acc, tx) => acc + lamportsToUsd(tx.amount_lamports), 0);
  const name = displayName(user?.email) || t("overview.default_name");
  const ago = (s: number) => formatDistanceToNow(new Date(s * 1000), { addSuffix: true, locale });

  return (
    <Page tone={connected ? "purple" : "blue"}>
      <section className="k-hero">
        <div>
          <h1 className="k-hero__title">
            <Trans
              i18nKey={connected ? "home.ready_title_rich" : "home.connect_title_rich"}
              values={{ name }}
              components={{ mark: <span className="k-mark" /> }}
            />
          </h1>
          <p className="k-hero__text">
            {connected
              ? clients
                ? t("home.ready_text_clients", { clients })
                : t("home.ready_text")
              : t("home.connect_text")}
          </p>
          <div className="k-hero__actions">
            {connected ? (
              <>
                <Link to="/app/agents" className="k-btn k-btn--primary">{t("home.see_services")}</Link>
                <Link to="/app/results" className="k-btn k-btn--secondary">{t("home.see_results")}</Link>
              </>
            ) : (
              <>
                <Link to="/app/connect" className="k-btn k-btn--primary k-btn--lg">{t("home.connect_cta")}</Link>
                <Link to="/app/agents" className="k-btn k-btn--secondary k-btn--lg">{t("home.see_services")}</Link>
              </>
            )}
          </div>
        </div>
        <img
          src={connected ? "/agents/morado.png" : "/agents/estrella.png"}
          alt=""
          aria-hidden
          className="k-hero__mascot"
        />
      </section>

      <Split
        railFirst
        rail={
          <>
            <div className="k-panel k-panel--sticker k-panel--tone k-tone-green home-balance">
              <img src="/agents/circulo.png" alt="" aria-hidden className="home-balance__mascot" />
              <p className="k-stat__label">{t("home.balance")}</p>
              <p className={`k-stat__value${balance ? "" : " is-loading"}`}>
                {balance ? formatKibixLabel(usdToKibix(balance.balance_usd)) : "···"}
              </p>
              {balance && <p className="k-stat__hint">≈ {formatUsd(balance.balance_usd)}</p>}
              <Link to="/app/billing" className="k-btn k-btn--primary k-btn--block" style={{ marginTop: 16 }}>
                {t("home.top_up")}
              </Link>
            </div>
            <Stat
              label={t("home.week_spend")}
              value={formatKibixLabel(usdToKibix(weekSpend))}
              hint={`≈ ${formatUsd(weekSpend, 4)}`}
            />
          </>
        }
        main={
          <>
      <Panel
        title={t("home.results_title")}
        description={t("home.results_desc")}
        action={results.length > 0 && <Link to="/app/results" className="k-link">{t("home.see_all")}</Link>}
        flush
      >
        {results.length === 0 ? (
          <EmptyState mascot="/agents/cuadrado.png" title={t("home.results_empty_title")} text={t("home.results_empty_text")} />
        ) : (
          <ul className="k-list">
            {results.map((r) => (
              <li key={r.resultId}>
                <Link to={`/app/results/${r.resultId}`} className="k-row">
                  <img src={mascotFor(r.service)} alt="" aria-hidden width={32} height={32} style={{ objectFit: "contain" }} />
                  <div className="k-row__main">
                    <p className="k-row__title">{serviceToName(r.service)}</p>
                    <p className="k-row__meta">{ago(r.createdAt)}</p>
                  </div>
                  <span
                    className={`k-badge ${r.status === "done" ? "k-badge--ok" : r.status === "error" ? "k-badge--err" : "k-badge--warn"}`}
                  >
                    {t(`home.status_${r.status}`)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title={t("home.activity_title")}
        action={
          txs.length > 0 && (
            <Link to={advanced ? "/app/transactions" : "/app/billing"} className="k-link">
              {t("home.see_all")}
            </Link>
          )
        }
        flush
      >
        {txs.length === 0 ? (
          <EmptyState title={t("home.activity_empty_title")} text={t("home.activity_empty_text")} />
        ) : (
          <ul className="k-list">
            {txs.slice(0, 5).map((tx) => {
              const isCredit = tx.type !== "call";
              return (
                <li key={tx.id} className="k-row">
                  <div className="k-row__main">
                    <p className="k-row__title">
                      {tx.type === "topup"
                        ? t("home.tx_topup")
                        : tx.type === "refund"
                          ? t("home.tx_refund", { service: serviceToName(tx.service ?? "") })
                          : serviceToName(tx.service ?? "—")}
                    </p>
                    <p className="k-row__meta">{ago(tx.created_at)}</p>
                  </div>
                  <div className="k-row__end">
                    <p className={`k-row__title${isCredit ? " k-pos" : ""}`}>
                      {isCredit ? "+" : "−"}
                      {formatKibixLabel(baseUnitsToKibix(tx.amount_lamports))}
                    </p>
                    <p className="k-row__meta">≈ {formatUsd(lamportsToUsd(tx.amount_lamports), 4)}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
          </>
        }
      />
    </Page>
  );
}
