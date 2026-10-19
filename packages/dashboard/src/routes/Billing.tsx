import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ExternalLink, FlaskConical, WalletCards } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import {
  baseUnitsToKibix,
  baseUnitsToUsd,
  explorerUrl,
  formatKibix,
  formatKibixLabel,
  formatUsd,
  lamportsToUsd,
  shortSig,
  usdToKibix,
} from "@kiba/shared/lib/format";
import { EmptyState, Notice, Page, PageHeader, Panel, Stat, Tabs } from "@kiba/shared/ui/kit";
import { BrebTopup } from "@/components/BrebTopup";
import { useAdvanced } from "@/lib/advanced";
import "./billing.css";

const QUICK_AMOUNTS = [5, 10, 25, 50, 100];
const TEST_METHOD = "test";

/**
 * Saldo, pensado para cualquier persona: cuánto tengo, cómo recargo y qué he recargado.
 * Lo técnico (wallet propia con USDC, firmas, explorer) vive en Wallet de pagos (avanzado).
 */
export default function Billing() {
  const { t } = useTranslation();
  const { advanced } = useAdvanced();
  const { data: balance } = useQuery({ queryKey: ["balance"], queryFn: api.balance });
  const { data: config } = useQuery({ queryKey: ["payments-config"], queryFn: api.paymentsConfig });
  const { data: txs = [] } = useQuery({
    queryKey: ["transactions", "billing"],
    queryFn: () => api.transactions(200),
  });
  const topups = txs.filter((tx) => tx.type === "topup");
  const methods = config?.methods ?? [];

  // Método por defecto: el primer pago local; si no hay, los créditos de prueba.
  const [method, setMethod] = useState<string>("");
  useEffect(() => {
    if (!method && config) setMethod(methods[0]?.provider ?? TEST_METHOD);
  }, [config, method, methods]);

  const methodOptions = [
    ...methods.map((m) => ({ value: m.provider, label: m.label })),
    { value: TEST_METHOD, label: t("money.billing.method_test"), icon: <FlaskConical size={14} /> },
  ];

  return (
    <Page>
      <PageHeader title={t("money.billing.title")} description={t("money.billing.subtitle")} />

      <Stat
        label={t("money.billing.balance_label")}
        value={balance ? formatKibixLabel(usdToKibix(balance.balance_usd)) : "—"}
        hint={
          balance
            ? t("money.billing.balance_hint", { usd: formatUsd(balance.balance_usd), rate: formatKibix(usdToKibix(1)) })
            : undefined
        }
      />

      <Panel title={t("money.billing.topup_title")} description={t("money.billing.topup_desc")}>
        <div className="billing-topup">
          {methodOptions.length > 1 && (
            <Tabs label={t("money.billing.method_label")} value={method} onChange={setMethod} options={methodOptions} />
          )}
          {method === TEST_METHOD ? <TestCredits /> : method ? <BrebTopup provider={method} /> : null}
        </div>
      </Panel>

      {advanced && (
        <Notice>
          {t("money.billing.wallet_notice")}{" "}
          <Link to="/app/wallet" className="k-link">
            <WalletCards size={14} />
            {t("money.billing.wallet_link")}
          </Link>
        </Notice>
      )}

      <Panel
        title={t("money.billing.history_title")}
        description={topups.length > 0 ? t("billing.topup_count", { count: topups.length }) : undefined}
        flush
      >
        {topups.length === 0 ? (
          <EmptyState
            mascot="/agents/morado.png"
            title={t("money.billing.history_empty_title")}
            text={t("money.billing.history_empty_text")}
          />
        ) : (
          <div className="k-table-wrap">
            <table className="k-table">
              <thead>
                <tr>
                  <th>{t("money.billing.th_date")}</th>
                  <th>{t("money.billing.th_amount")}</th>
                  <th>{t("money.billing.th_status")}</th>
                  {advanced && <th>{t("money.billing.th_receipt")}</th>}
                </tr>
              </thead>
              <tbody>
                {topups.map((tx) => (
                  <tr key={tx.id}>
                    <td className="k-num">{format(new Date(tx.created_at * 1000), "MMM d, yyyy HH:mm")}</td>
                    <td className="k-num">
                      <span className="k-pos">+ {formatKibixLabel(baseUnitsToKibix(tx.amount_lamports))}</span>
                      <span className="billing-usd"> ≈ {formatUsd(lamportsToUsd(tx.amount_lamports))}</span>
                    </td>
                    <td>
                      <span className="k-badge k-badge--ok">{t("billing.status_completed")}</span>
                    </td>
                    {advanced && (
                      <td>
                        {tx.tx_signature ? (
                          <a href={explorerUrl(tx.tx_signature)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">
                            {shortSig(tx.tx_signature)}
                            <ExternalLink size={12} />
                          </a>
                        ) : (
                          <span className="k-hint">—</span>
                        )}
                      </td>
                    )}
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

/** Créditos gratis de la red de pruebas (POST /v1/topup). */
function TestCredits() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [amount, setAmount] = useState<number>(10);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (n: number) => api.topup(n),
    onSuccess: (data) => {
      const newBaseUnits = data.new_balance_base_units ?? data.new_balance_lamports;
      setSuccess(
        t("billing.topup_success", {
          added: formatKibixLabel(usdToKibix(amount)),
          new_balance: formatKibixLabel(baseUnitsToKibix(newBaseUnits)),
          usd: formatUsd(baseUnitsToUsd(newBaseUnits)),
        }),
      );
      setError(null);
      qc.invalidateQueries({ queryKey: ["balance"] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      setTimeout(() => setSuccess(null), 4000);
    },
    onError: (e: Error) => {
      setError(e.message);
      setTimeout(() => setError(null), 4000);
    },
  });

  function submit(n: number) {
    if (!Number.isFinite(n) || n <= 0) return setError(t("billing.err_amount_positive"));
    if (n > 1000) return setError(t("billing.err_amount_cap"));
    mutation.mutate(n);
  }

  return (
    <div className="breb">
      <p className="k-hint">{t("money.billing.test_desc")}</p>
      <div className="k-choices" role="group" aria-label={t("money.billing.amount_label")}>
        {QUICK_AMOUNTS.map((q) => (
          <button key={q} type="button" className="k-choice" aria-pressed={amount === q} onClick={() => setAmount(q)}>
            ${q}
          </button>
        ))}
        <label className="billing-custom">
          <span>USD</span>
          <input
            type="number"
            min={1}
            max={1000}
            value={amount}
            onChange={(e) => setAmount(Number(e.target.value))}
            className="k-input"
            aria-label={t("money.billing.custom_usd")}
          />
        </label>
      </div>
      {amount > 0 && (
        <p className="billing-convert">
          {formatUsd(amount)} → <strong>{formatKibixLabel(usdToKibix(amount))}</strong>
        </p>
      )}
      {error && <Notice tone="err">{error}</Notice>}
      {success && <Notice tone="ok">{success}</Notice>}
      <div>
        <button
          type="button"
          className="k-btn k-btn--primary k-btn--lg"
          onClick={() => submit(amount)}
          disabled={mutation.isPending || amount <= 0}
        >
          {mutation.isPending
            ? t("billing.processing")
            : t("money.billing.test_button", { kibix: formatKibixLabel(usdToKibix(amount)) })}
        </button>
      </div>
    </div>
  );
}
