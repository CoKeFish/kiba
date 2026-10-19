import { useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ExternalLink, WalletCards } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import {
  baseUnitsToKibix,
  explorerUrl,
  formatKibix,
  formatKibixLabel,
  formatUsd,
  lamportsToUsd,
  shortSig,
  usdToKibix,
} from "@kiba/shared/lib/format";
import { EmptyState, Page, PageHeader, Panel, Split } from "@kiba/shared/ui/kit";
import { TopupFlow } from "@/components/topup/TopupFlow";
import { useAdvanced } from "@/lib/advanced";
import "./billing.css";

const HISTORY_PREVIEW = 5;

/**
 * Saldo, pensado para cualquier persona: cuánto tengo, cómo recargo y qué he recargado.
 * Lo técnico (wallet propia con USDC, firmas, explorer) vive en Wallet de pagos (avanzado).
 */
export default function Billing() {
  const { t } = useTranslation();
  const { advanced } = useAdvanced();
  const locale = useDateLocale();
  const [showAll, setShowAll] = useState(false);
  const { data: balance } = useQuery({ queryKey: ["balance"], queryFn: api.balance });
  const { data: config } = useQuery({ queryKey: ["payments-config"], queryFn: api.paymentsConfig });
  const { data: txs = [] } = useQuery({
    queryKey: ["transactions", "billing"],
    queryFn: () => api.transactions(200),
  });
  const topups = txs.filter((tx) => tx.type === "topup");
  const shown = showAll ? topups : topups.slice(0, HISTORY_PREVIEW);
  const perUsd = config?.kibix_per_usd ?? usdToKibix(1);

  return (
    <Page tone="green">
      <PageHeader title={t("money.billing.title")} description={t("topup.subtitle")} />

      <section className="k-panel k-panel--sticker k-panel--tone billing-balance">
        <div>
          <p className="k-stat__label">{t("money.billing.balance_label")}</p>
          <p className={`k-stat__value${balance ? "" : " is-loading"}`}>
            {balance ? formatKibixLabel(usdToKibix(balance.balance_usd)) : "···"}
          </p>
          {balance && <p className="k-stat__hint">≈ {formatUsd(balance.balance_usd)}</p>}
        </div>
        <img src="/agents/circulo.png" alt="" aria-hidden className="billing-balance__mascot" />
      </section>

      <Split
        main={
          <Panel sticker>
            <TopupFlow />
          </Panel>
        }
        rail={
          <>
            <Panel title={t("topup.how_title")}>
              <ul className="billing-how">
                <li>{t("topup.how_1", { kibix: formatKibix(perUsd) })}</li>
                <li>{t("topup.how_2")}</li>
                <li>
                  {t("topup.how_3")}{" "}
                  <Link to="/app/agents" className="k-link">
                    {t("topup.how_3_link")}
                  </Link>
                </li>
              </ul>
              {advanced && (
                <Link to="/app/wallet" className="k-link billing-wallet-link">
                  <WalletCards size={16} />
                  {t("money.billing.wallet_link")}
                </Link>
              )}
            </Panel>

            <Panel title={t("money.billing.history_title")} flush>
              {topups.length === 0 ? (
                <EmptyState title={t("money.billing.history_empty_title")} text={t("money.billing.history_empty_text")} />
              ) : (
                <>
                  <ul className="k-list">
                    {shown.map((tx) => (
                      <li key={tx.id} className="k-row">
                        <div className="k-row__main">
                          <p className="k-row__title k-pos">+ {formatKibixLabel(baseUnitsToKibix(tx.amount_lamports))}</p>
                          <p className="k-row__meta">
                            {format(new Date(tx.created_at * 1000), "d MMM yyyy, HH:mm", { locale })}
                            {advanced && tx.tx_signature && (
                              <>
                                {" · "}
                                <a href={explorerUrl(tx.tx_signature)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">
                                  {shortSig(tx.tx_signature)}
                                  <ExternalLink size={12} />
                                </a>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="k-row__end">
                          <span className="k-badge k-badge--ok">{t("billing.status_completed")}</span>
                          <p className="k-row__meta">≈ {formatUsd(lamportsToUsd(tx.amount_lamports))}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {topups.length > HISTORY_PREVIEW && (
                    <div className="billing-more">
                      <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setShowAll((v) => !v)}>
                        {showAll ? t("topup.show_less") : t("topup.show_all", { count: topups.length })}
                      </button>
                    </div>
                  )}
                </>
              )}
            </Panel>
          </>
        }
      />
    </Page>
  );
}
