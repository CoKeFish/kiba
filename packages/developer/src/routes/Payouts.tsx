import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, type SettlementRef } from "@kiba/shared/lib/api";
import { formatUsd, shortSig } from "@kiba/shared/lib/format";
import { chain } from "@kiba/shared/lib/chain";
import { serviceToName } from "@/components/AgentManager";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { EmptyState, Notice, Page, PageHeader, Panel, Split, Stat, Switch } from "@kiba/shared/ui/kit";

/** URL del explorer para una ref on-chain de settlement (tx / contract). null = sin link. */
function refUrl(r: SettlementRef): string | null {
  if (r.kind === "tx") return chain.explorerTx(r.ref);
  if (r.kind === "contract") return chain.explorerContract(r.ref);
  return null;
}

export default function PublisherPayouts() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["publisher-overview"],
    queryFn: api.publisherOverview,
    refetchInterval: 20_000,
  });
  const { data: settleData } = useQuery({
    queryKey: ["publisher-settlements"],
    queryFn: () => api.publisherSettlements(),
    refetchInterval: 20_000,
  });
  const [copied, setCopied] = useState<string | null>(null);

  const feePct = data?.fee.pct ?? 5;
  const netPct = 100 - feePct;
  const autoSettleOn = data?.auto_settle ?? false;

  // Toggle opt-in a la liquidación automática por lotes (cron).
  const autoSettleMut = useMutation({
    mutationFn: (enabled: boolean) => api.setAutoSettle(enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["publisher-overview"] }),
  });

  // Liquidación bajo demanda (on-chain vía TW; puede tardar ~1 min).
  const settleMut = useMutation({
    mutationFn: () => api.publisherSettle(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["publisher-overview"] });
      qc.invalidateQueries({ queryKey: ["publisher-settlements"] });
    },
  });

  const settleSummary = (() => {
    if (settleMut.isError) return { kind: "error" as const, text: t("publisher.payouts.settle_error") };
    const s = settleMut.data?.settlements;
    if (!s) return null;
    const settled = s.filter((x) => x.status === "settled").length;
    if (settled > 0) return { kind: "ok" as const, text: t("publisher.payouts.settle_success", { count: settled }) };
    return { kind: "muted" as const, text: t("publisher.payouts.settle_none") };
  })();

  // Wallets OWNER (donde caen los payouts); fallback a la custodial si aún no hay agentes.
  const wallets =
    data?.payout?.wallets && data.payout.wallets.length > 0
      ? data.payout.wallets
      : data?.wallet.pubkey
        ? [{ address: data.wallet.pubkey, base_units: 0, asset_amount: 0, usd: 0 }]
        : [];
  const availableUsd = data?.payout?.total_usd ?? data?.wallet.usd ?? 0;
  const availableAsset = data?.payout?.total_asset_amount ?? data?.wallet.asset_amount ?? 0;
  const pendingAsset = data?.totals.pending_asset ?? 0;
  const pendingUsd = data?.totals.pending_usd ?? 0;
  const asset = data?.asset ?? chain.asset;
  // Umbral mínimo para liquidar (viene del gateway; fallback 0.01).
  const minAsset = data?.min_payout?.asset_amount ?? 0.01;

  const settlements = settleData?.settlements ?? [];

  const copy = (address: string) => {
    navigator.clipboard?.writeText(address).then(() => {
      setCopied(address);
      setTimeout(() => setCopied(null), 1500);
    });
  };

  const badgeClass = (status: string) =>
    status === "settled" ? "k-badge--ok" : status === "pending" ? "k-badge--warn" : "k-badge--err";

  return (
    <Page tone="red">
      <PageHeader
        title={t("dev.payouts.title")}
        description={t("publisher.payouts.subtitle", { network: chain.networkLabel, netPct })}
        mascot="/agents/cuadrado-peek.png"
      />

      <Split
        railFirst
        rail={
          <>
        <Stat
          label={t("publisher.payouts.kpi_to_settle")}
          value={isLoading ? undefined : formatUsd(pendingUsd)}
          hint={t("publisher.payouts.kpi_to_settle_hint", { min: minAsset.toFixed(2), asset })}
          sticker
          tinted
        />
        <Stat
          label={t("publisher.payouts.kpi_in_wallet")}
          value={isLoading ? undefined : formatUsd(availableUsd)}
          hint={data ? `${availableAsset.toFixed(4)} ${asset} · ${t("publisher.payouts.kpi_in_wallet_hint")}` : undefined}
        />
        <Stat
          label={t("publisher.payouts.kpi_lifetime")}
          value={isLoading ? undefined : formatUsd(data?.totals.earned_usd ?? 0)}
          hint={t("publisher.payouts.kpi_lifetime_hint", { feePct })}
        />
          </>
        }
        main={
          <>
      <Panel title={t("publisher.payouts.wallet_title")} description={t("publisher.payouts.wallet_desc", { netPct })} sticker>
        {wallets.map((w) => (
          <div className="dev-wallet" key={w.address}>
            <span title={w.address}>{w.address}</span>
            <button
              type="button"
              className="k-btn k-btn--ghost k-btn--sm"
              onClick={() => copy(w.address)}
              aria-label={t("publisher.payouts.copy_address")}
            >
              {copied === w.address ? <Check size={16} /> : <Copy size={16} />}
            </button>
            <a
              href={chain.explorerAddr(w.address)}
              target="_blank"
              rel="noopener noreferrer"
              className="k-btn k-btn--ghost k-btn--sm"
              aria-label={t("publisher.payouts.open_explorer")}
            >
              <ExternalLink size={16} />
            </a>
          </div>
        ))}
        {wallets.length === 0 && (
          <div className="dev-wallet">
            <span>—</span>
          </div>
        )}

        <div style={{ marginTop: 14 }}>
          <Notice>{t("publisher.payouts.info", { asset, min: minAsset.toFixed(2) })}</Notice>
        </div>

        <div className="k-toggle-row" style={{ marginTop: 18 }}>
          <div>
            <p className="k-toggle-row__title">{t("publisher.payouts.auto_settle_title")}</p>
            <p className="k-toggle-row__desc">{t("publisher.payouts.auto_settle_desc", { netPct })}</p>
          </div>
          <Switch
            checked={autoSettleOn}
            label={t("dev.payouts.auto_settle_aria")}
            onChange={(v) => {
              if (!autoSettleMut.isPending && data) autoSettleMut.mutate(v);
            }}
          />
        </div>

        <div className="dev-payout-actions">
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--lg"
            onClick={() => settleMut.mutate()}
            disabled={settleMut.isPending}
          >
            {settleMut.isPending ? (
              <>
                <Loader2 size={16} className="dev-spin" /> {t("publisher.payouts.settling")}
              </>
            ) : (
              t("publisher.payouts.request_payout")
            )}
          </button>
          {settleSummary ? (
            <p
              className="dev-payout-msg"
              role="status"
              style={{
                color:
                  settleSummary.kind === "ok"
                    ? "var(--color-success)"
                    : settleSummary.kind === "error"
                      ? "var(--color-danger)"
                      : undefined,
              }}
            >
              {settleSummary.text}
            </p>
          ) : (
            !settleMut.isPending && (
              <p className="dev-payout-msg">
                {pendingAsset <= 0
                  ? t("publisher.payouts.nothing_pending")
                  : pendingAsset < minAsset
                    ? t("publisher.payouts.below_min", {
                        amount: pendingAsset.toFixed(4),
                        min: minAsset.toFixed(2),
                        asset,
                      })
                    : t("publisher.payouts.pending_hint", {
                        amount: pendingAsset.toFixed(4),
                        asset,
                      })}
              </p>
            )
          )}
        </div>
      </Panel>

      <Panel title={t("publisher.payouts.history_title")} description={t("publisher.payouts.history_desc")} flush>
        {settlements.length === 0 ? (
          <EmptyState
            mascot="/agents/corazon.png"
            title={t("publisher.payouts.empty_title")}
            text={t("publisher.payouts.empty_text")}
          />
        ) : (
          <div className="k-table-wrap">
            <table className="k-table">
              <thead>
                <tr>
                  <th>{t("publisher.payouts.th_date")}</th>
                  <th>{t("publisher.payouts.th_agent")}</th>
                  <th className="is-right">{t("publisher.payouts.th_amount")}</th>
                  <th>{t("publisher.payouts.th_status")}</th>
                  <th className="is-right">{t("publisher.payouts.th_link")}</th>
                </tr>
              </thead>
              <tbody>
                {settlements.map((s) => {
                  const link = s.refs.map((r) => ({ r, url: refUrl(r) })).find((x) => x.url);
                  const badgeKey =
                    s.status === "settled"
                      ? "publisher.payouts.badge_paid"
                      : s.status === "pending"
                        ? "publisher.payouts.badge_pending"
                        : "publisher.payouts.badge_failed";
                  return (
                    <tr key={s.id}>
                      <td className="k-num">
                        {new Date(s.created_at * 1000).toLocaleDateString(i18n.resolvedLanguage, { year: "numeric", month: "short", day: "numeric" })}
                      </td>
                      <td className="dev-nowrap">{serviceToName(s.service)}</td>
                      <td className="is-right k-num k-pos">{formatUsd(s.net_usd)}</td>
                      <td>
                        <span className={`k-badge ${badgeClass(s.status)}`}>{t(badgeKey)}</span>
                      </td>
                      <td className="is-right">
                        {link?.url ? (
                          <a href={link.url} target="_blank" rel="noopener noreferrer" className="k-link k-mono dev-nowrap">
                            {shortSig(link.r.ref)} <ExternalLink size={12} />
                          </a>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
          </>
        }
      />
    </Page>
  );
}
