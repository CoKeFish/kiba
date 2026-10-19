import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { format } from "date-fns";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { ExternalLink } from "lucide-react";
import { api, type Transaction } from "@kiba/shared/lib/api";
import {
  formatUsd,
  lamportsToUsd,
  formatKibix,
  baseUnitsToKibix,
  KIBIX_LABEL,
  shortSig,
  explorerUrl,
} from "@kiba/shared/lib/format";
import { EmptyState, Page, PageHeader, Panel, Tabs } from "@kiba/shared/ui/kit";

type Filter = "all" | "call" | "topup" | "refund";

const TYPE_BADGE: Record<Transaction["type"], string> = {
  topup: "k-badge--ok",
  refund: "k-badge--warn",
  call: "k-badge--brand",
};
const STATUS_BADGE: Record<Transaction["status"], string> = {
  success: "k-badge--ok",
  failed: "k-badge--err",
  pending: "",
};

export default function Transactions() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const [filter, setFilter] = useState<Filter>("all");
  const { data: txs = [], isLoading } = useQuery({
    queryKey: ["transactions", "all"],
    queryFn: () => api.transactions(200),
  });

  const filtered = txs.filter((tx: Transaction) => filter === "all" || tx.type === filter);

  return (
    <Page tone="green">
      <PageHeader title={t("transactions.title")} description={t("money.transactions.subtitle")} mascot="/agents/circulo-peek.png" />

      <Panel
        sticker
        title={t("transactions.card_title")}
        description={t("transactions.entries", { count: filtered.length })}
        action={
          <Tabs
            label={t("transactions.card_title")}
            value={filter}
            onChange={setFilter}
            options={(["all", "call", "topup", "refund"] as Filter[]).map((f) => ({
              value: f,
              label: t(`transactions.filter.${f}`),
            }))}
          />
        }
        flush
      >
        {isLoading ? (
          <p className="k-hint" style={{ padding: "16px 20px" }}>{t("transactions.loading")}</p>
        ) : filtered.length === 0 ? (
          <EmptyState title={t("transactions.empty")} />
        ) : (
          <div className="k-table-wrap">
            <table className="k-table">
              <thead>
                <tr>
                  <th>{t("transactions.col.time")}</th>
                  <th>{t("transactions.col.type")}</th>
                  <th>{t("transactions.col.service_channel")}</th>
                  <th>{t("transactions.col.status")}</th>
                  <th style={{ textAlign: "right" }}>{t("transactions.col.amount")}</th>
                  <th>{t("transactions.col.tx")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((tx) => (
                  <tr key={tx.id}>
                    <td className="k-mono k-num" style={{ color: "var(--color-fg-muted)" }}>
                      {format(new Date(tx.created_at * 1000), "d MMM, HH:mm:ss", { locale })}
                    </td>
                    <td>
                      <span className={`k-badge ${TYPE_BADGE[tx.type] ?? ""}`}>
                        {t(`transactions.type.${tx.type}`, { defaultValue: tx.type })}
                      </span>
                    </td>
                    <td>
                      <div>{tx.service || "—"}</div>
                      {tx.channel && <div className="k-mono k-hint">{tx.channel}</div>}
                    </td>
                    <td>
                      <span className={`k-badge ${STATUS_BADGE[tx.status] ?? ""}`}>
                        {t(`transactions.status.${tx.status}`, { defaultValue: tx.status })}
                      </span>
                    </td>
                    <td className="k-num" style={{ textAlign: "right" }}>
                      <div className={tx.type === "topup" ? "k-pos" : undefined} style={{ fontWeight: 600 }}>
                        {tx.type === "topup" ? "+" : "−"}
                        {formatKibix(baseUnitsToKibix(tx.amount_lamports))} {KIBIX_LABEL}
                      </div>
                      <div className="k-hint">
                        {t("transactions.approx_usd", { usd: formatUsd(lamportsToUsd(tx.amount_lamports)) })}
                      </div>
                    </td>
                    <td>
                      {tx.tx_signature ? (
                        <a href={explorerUrl(tx.tx_signature)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">
                          {shortSig(tx.tx_signature)}
                          <ExternalLink size={12} />
                        </a>
                      ) : (
                        <span className="k-hint">{t("transactions.off_chain")}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </Page>
  );
}
