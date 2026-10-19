import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Trans, useTranslation } from "react-i18next";
import { ArrowRight, ExternalLink, Plus } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { api } from "@kiba/shared/lib/api";
import { formatUsd } from "@kiba/shared/lib/format";
import { chain } from "@kiba/shared/lib/chain";
import { DOCS_URL } from "@kiba/shared/lib/sites";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { CopyCode, EmptyState, Notice, Page, PageHeader, Panel, Split } from "@kiba/shared/ui/kit";
import { serviceToName, solToUsd } from "@/components/AgentManager";

/**
 * Inicio de la web de desarrollador: cuánto han ganado mis servicios (la cifra
 * protagonista), cómo empezar si aún no hay ninguno, y el detalle por servicio.
 */
export default function PublisherOverview() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const { data, isLoading, error } = useQuery({
    queryKey: ["publisher-overview"],
    queryFn: api.publisherOverview,
    refetchInterval: 20_000,
  });
  const { data: settleData } = useQuery({
    queryKey: ["publisher-settlements"],
    queryFn: () => api.publisherSettlements(),
    refetchInterval: 20_000,
  });

  const feePct = data?.fee.pct ?? 5;
  const netPct = 100 - feePct;
  const hasServices = (data?.agents.length ?? 0) > 0;
  const settlements = (settleData?.settlements ?? []).slice(0, 5);
  const val = (v: string) => (isLoading ? "···" : v);

  const startPanel = (
    <Panel
      title={t("dev.home.start_title")}
      description={t("dev.home.start_desc")}
      sticker
      action={
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="k-link" style={{ whiteSpace: "nowrap" }}>
          {t("dev.home.read_docs")} <ExternalLink size={14} />
        </a>
      }
    >
      <ol className="k-steps">
        <li>
          <div>
            <p className="dev-step__title">{t("dev.home.step_sdk_title")}</p>
            <p className="dev-step__text">{t("dev.home.step_sdk_text")}</p>
            <CopyCode value="npm i kiba-sdk" />
          </div>
        </li>
        <li>
          <div>
            <p className="dev-step__title">{t("dev.home.step_publish_title")}</p>
            <p className="dev-step__text">{t("dev.home.step_publish_text")}</p>
            <Link to="/publish" className="k-btn k-btn--primary k-btn--sm">
              {t("dev.home.step_publish_cta")}
            </Link>
          </div>
        </li>
        <li>
          <div>
            <p className="dev-step__title">{t("dev.home.step_price_title")}</p>
            <p className="dev-step__text">{t("dev.home.step_price_text")}</p>
            <Link to="/pricing" className="k-btn k-btn--secondary k-btn--sm">
              {t("dev.home.step_price_cta")}
            </Link>
          </div>
        </li>
      </ol>
    </Panel>
  );

  const servicesPanel = data && (
    <Panel
      title={t("dev.home.services_title")}
      description={t("dev.home.services_desc")}
      action={<Link to="/services" className="k-link">{t("dev.home.manage")}</Link>}
      flush
    >
      <div className="k-table-wrap">
        <table className="k-table">
          <thead>
            <tr>
              <th>{t("publisher.overview.th_agent")}</th>
              <th className="is-right dev-hide-sm">{t("publisher.overview.th_price")}</th>
              <th className="is-right">{t("publisher.overview.th_calls")}</th>
              <th className="is-right">{t("publisher.overview.th_earned")}</th>
              <th className="is-right dev-hide-sm">
                <span className="k-sr-only">{t("publisher.overview.th_links")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.agents.map((a) => (
              <tr key={a.service}>
                <td className="dev-name-cell">
                  <strong>{serviceToName(a.service)}</strong>
                  <span className="dev-slug">{a.service}</span>
                </td>
                <td className="is-right k-num dev-hide-sm">{formatUsd(solToUsd(a.pricePerCallSol))}</td>
                <td className="is-right k-num">{a.totalCalls.toLocaleString()}</td>
                <td className="is-right k-num k-pos">
                  <strong>{formatUsd(solToUsd(a.totalEarnedSol))}</strong>
                </td>
                <td className="is-right dev-hide-sm">
                  <a
                    href={chain.explorerAddr(a.owner)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="k-btn k-btn--ghost k-btn--sm"
                    title={t("publisher.overview.explorer")}
                    aria-label={t("publisher.overview.explorer")}
                  >
                    <ExternalLink size={16} />
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );

  return (
    <Page tone="purple">
      <PageHeader
        title={t("dev.home.title")}
        description={t("dev.home.desc", { netPct })}
        actions={
          <Link to="/publish" className="k-btn k-btn--primary">
            <Plus size={18} />
            {t("dev.home.publish")}
          </Link>
        }
      />

      {error && <Notice tone="err">{(error as Error).message}</Notice>}

      {/* La cifra protagonista: lo ganado, como pegatina con el personaje. */}
      <section className="k-hero dev-earn">
        <div>
          <p className="dev-earn__label">{t("dev.home.earned")}</p>
          <p className={`dev-earn__value${isLoading ? " is-loading" : ""}`}>{val(formatUsd(data?.totals.earned_usd ?? 0))}</p>
          <p className="dev-earn__hint">
            {data ? (
              <Trans
                i18nKey="dev2.home.earned_hint_rich"
                values={{
                  amount: String(Number((data.totals.earned_asset ?? 0).toFixed(6))),
                  asset: data.asset,
                  netPct,
                }}
                components={{ mark: <span className="k-mark" /> }}
              />
            ) : (
              t("publisher.overview.hero_hint_empty")
            )}
          </p>
          <dl className="dev-earn__stats">
            {[
              { label: t("dev.home.calls"), value: val((data?.totals.calls ?? 0).toLocaleString()) },
              { label: t("dev.home.services"), value: val(String(data?.totals.agents ?? 0)) },
              { label: t("dev.home.pending"), value: val(formatUsd(data?.totals.pending_usd ?? 0)) },
              { label: t("dev.home.in_wallet"), value: val(formatUsd(data?.payout?.total_usd ?? data?.wallet.usd ?? 0)) },
            ].map((s) => (
              <div className="dev-earn__stat" key={s.label}>
                <dt>{s.label}</dt>
                <dd>{s.value}</dd>
              </div>
            ))}
          </dl>
        </div>
        <img src="/agents/morado-sentado.png" alt="" aria-hidden className="k-hero__mascot dev-earn__mascot" />
      </section>

      <Split
        main={
          <>
            {!isLoading && !hasServices && startPanel}
            {hasServices && servicesPanel}
          </>
        }
        rail={
          <>
            <div className="k-panel k-panel--sticker k-panel--tone k-tone-red dev-rail-card">
              <img src="/agents/cuadrado-peek.png" alt="" aria-hidden className="dev-rail-card__mascot" />
              <p className="k-stat__label">{t("dev.home.pending")}</p>
              <p className={`k-stat__value${isLoading ? " is-loading" : ""}`}>{val(formatUsd(data?.totals.pending_usd ?? 0))}</p>
              <p className="k-stat__hint">{t("dev2.home.pending_hint")}</p>
              <Link to="/payouts" className="k-btn k-btn--primary k-btn--block" style={{ marginTop: 16 }}>
                {t("dev2.home.go_payouts")} <ArrowRight size={17} />
              </Link>
            </div>

            <Panel
              title={t("dev.home.payouts_title")}
              action={settlements.length > 0 && <Link to="/payouts" className="k-link">{t("dev.home.see_all")}</Link>}
              flush
            >
              {settlements.length === 0 ? (
                <EmptyState title={t("dev.home.payouts_empty_title")} text={t("dev.home.payouts_empty_text")} />
              ) : (
                <ul className="k-list">
                  {settlements.map((s) => (
                    <li key={s.id} className="k-row">
                      <div className="k-row__main">
                        <p className="k-row__title">{serviceToName(s.service)}</p>
                        <p className="k-row__meta">
                          {formatDistanceToNow(new Date(s.created_at * 1000), { addSuffix: true, locale })}
                        </p>
                      </div>
                      <div className="k-row__end">
                        <p className="k-row__title k-pos">{formatUsd(s.net_usd)}</p>
                        <span
                          className={`k-badge ${s.status === "settled" ? "k-badge--ok" : s.status === "pending" ? "k-badge--warn" : "k-badge--err"}`}
                        >
                          {t(
                            s.status === "settled"
                              ? "publisher.payouts.badge_paid"
                              : s.status === "pending"
                                ? "publisher.payouts.badge_pending"
                                : "publisher.payouts.badge_failed",
                          )}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>

            {hasServices && (
              <Panel title={t("dev2.home.docs_title")} tinted>
                <p className="k-hint" style={{ marginBottom: 12 }}>{t("dev2.home.docs_text")}</p>
                <CopyCode value="npm i kiba-sdk" />
                <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="k-link" style={{ marginTop: 14 }}>
                  {t("dev.home.read_docs")} <ExternalLink size={14} />
                </a>
              </Panel>
            )}
          </>
        }
      />
    </Page>
  );
}
