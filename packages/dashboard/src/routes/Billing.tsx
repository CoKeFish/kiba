import { lazy, Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { movementToName } from "@/lib/serviceNames";
import {
  formatUsd,
  formatBalance,
  lamportsToUsd,
  baseUnitsToUsd,
  formatKibix,
  formatKibixLabel,
  usdToKibix,
  baseUnitsToKibix,
  KIBIX_LABEL,
  shortSig,
  explorerUrl,
} from "@/lib/format";
import { format } from "date-fns";
import {
  AlertCircle,
  CreditCard,
  ExternalLink,
  FileText,
  Wallet,
  Zap,
} from "lucide-react";
import { BrebTopup } from "@/components/BrebTopup";
import { DailyLimitCard } from "@/components/DailyLimitCard";
import { RechargeWalletKit } from "@/components/RechargeWalletKit";
import { useAuth } from "@/lib/auth";

// La wallet de pagos trae el SDK de Privy (pesado): se carga solo al abrir Facturación.
const PayWallet = lazy(() => import("@/components/paywallet/PayWallet"));
import "./billing.css";

const QUICK_AMOUNTS = [5, 10, 25, 50, 100];

const MASCOTS = {
  circulo: "/agents/circulo.png",
  triangulo: "/agents/triangulo.png",
  morado: "/agents/morado.png",
} as const;

export default function Billing() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: balance } = useQuery({ queryKey: ["balance"], queryFn: api.balance });
  const { data: spend } = useQuery({ queryKey: ["spend"], queryFn: api.spend });
  const { user } = useAuth();
  const { data: txs = [] } = useQuery({
    queryKey: ["transactions", "billing"],
    queryFn: () => api.transactions(200),
  });
  const topups = txs.filter((t) => t.type === "topup");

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
    if (!Number.isFinite(n) || n <= 0) {
      setError(t("billing.err_amount_positive"));
      return;
    }
    if (n > 1000) {
      setError(t("billing.err_amount_cap"));
      return;
    }
    mutation.mutate(n);
  }

  return (
    <div className="billing-page">
      <header className="billing-head">
        <h1 className="billing-title">{t("billing.title")}</h1>
        <p className="billing-subtitle">{t("billing.subtitle")}</p>
      </header>

      <div className="billing-grid">
        <div>
          <section className="billing-card billing-balance">
            <div className="billing-balance__row">
              <div>
                <p className="billing-balance__label">{t("billing.available_balance")}</p>
                {/* Un solo saldo: lo regalado + la wallet de pagos, ya descontado lo usado. */}
                <p className="billing-balance__value">{balance ? formatBalance(balance.total_usd) : "—"}</p>
                <p className="billing-balance__hint">{t("billing.balance_hint_total")}</p>
                {balance?.credit && (
                  <p className="billing-balance__hint">
                    {t("billing.credit_cap", { cap: formatBalance(balance.credit.cap_usd) })}
                    {balance.credit.next_expiry &&
                      " " +
                        t("billing.credit_expiry", {
                          amount: formatBalance(balance.credit.next_expiry.usd),
                          date: new Date(balance.credit.next_expiry.at * 1000).toLocaleDateString(),
                        })}
                  </p>
                )}
              </div>
              <div className="billing-balance__icon">
                <Wallet size={22} strokeWidth={2} />
              </div>
            </div>
          </section>

          <DailyLimitCard />
          {/* El límite de cada conexión y el botón de detener viven en la vista «Límites». */}
          <Link to="/app/limits" className="billing-link billing-limit__more" data-kb-event="facturación: ir a límites">
            {t("billing.limit_more_link")}
          </Link>

          <section className="billing-tip">
            <p>
              <strong>{t("billing.tip_title")}</strong>
              {t("billing.tip_body")}
            </p>
            <img src={MASCOTS.circulo} alt="" aria-hidden className="billing-tip__mascot" />
          </section>
        </div>

        {spend?.address && (
          <RechargeWalletKit
            // Recargar es llevar USDC a la wallet que el usuario vinculó a su cuenta.
            walletAddress={spend.address}
            onFunded={() => {
              qc.invalidateQueries({ queryKey: ["balance"] });
              qc.invalidateQueries({ queryKey: ["spend"] });
            }}
          />
        )}
      </div>

      <Suspense fallback={null}>{user && <PayWallet email={user.email} />}</Suspense>

      <section className="billing-card billing-topup">
        <img src={MASCOTS.triangulo} alt="" aria-hidden className="billing-topup__mascot" />
        <h2 className="billing-card__title">
          <Zap size={18} strokeWidth={2.25} />
          {t("billing.topup_title")}
        </h2>
        <p className="billing-card__desc">
          {t("billing.topup_desc", {
            kibix_label: KIBIX_LABEL,
            rate: formatKibix(usdToKibix(1)),
          })}
        </p>

        <div className="billing-amounts">
          {QUICK_AMOUNTS.map((q) => (
            <button
              key={q}
              type="button"
              className={`billing-amount${amount === q ? " is-active" : ""}`}
              onClick={() => setAmount(q)}
              data-kb-event="recargas: monto rápido"
              data-kb-monto={q}
            >
              ${q}
            </button>
          ))}
          <label className="billing-custom">
            {t("billing.custom_label")}
            <input
              type="number"
              min={1}
              max={1000}
              value={amount}
              onChange={(e) => setAmount(Number(e.target.value))}
            />
          </label>
        </div>

        {amount > 0 && (
          <div className="billing-convert">
            {formatUsd(amount)} →{" "}
            <strong>{formatKibixLabel(usdToKibix(amount))}</strong>
          </div>
        )}

        {error && (
          <div className="billing-alert billing-alert--err">
            <AlertCircle size={16} />
            {error}
          </div>
        )}
        {success && <div className="billing-alert billing-alert--ok">{success}</div>}

        <button
          type="button"
          className="billing-submit"
          onClick={() => submit(amount)}
          disabled={mutation.isPending || amount <= 0}
          data-kb-event="recargas: añadir saldo"
        >
          <CreditCard size={16} />
          {mutation.isPending
            ? t("billing.processing")
            : t("billing.add_button", {
                kibix: formatKibixLabel(usdToKibix(amount)),
                usd: formatUsd(amount),
              })}
        </button>
      </section>

      <BrebTopup />

      <section className="billing-card">
        <div className="billing-invoices__head">
          <div>
            <h2 className="billing-card__title">
              <FileText size={18} strokeWidth={2.25} />
              {t("billing.invoices_title")}
            </h2>
            <p className="billing-card__desc" style={{ marginBottom: 0 }}>
              {topups.length === 0
                ? t("billing.no_topups")
                : t("billing.topup_count", { count: topups.length })}
            </p>
          </div>
        </div>
        <div className="billing-invoices__body">
          {topups.length === 0 ? (
            <div className="billing-empty">
              <img src={MASCOTS.morado} alt="" aria-hidden className="billing-empty__mascot" />
              <p className="billing-empty__text">{t("billing.empty_text")}</p>
            </div>
          ) : (
            <div className="billing-table-wrap">
              <table className="billing-table">
                <thead>
                  <tr>
                    <th>{t("billing.th_date")}</th>
                    <th>{t("billing.th_description")}</th>
                    <th>{t("billing.th_type")}</th>
                    <th>{t("billing.th_amount_kibix", { kibix_label: KIBIX_LABEL })}</th>
                    <th>{t("billing.th_amount_usd")}</th>
                    <th>{t("billing.th_status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {topups.map((t2) => (
                    <tr key={t2.id}>
                      <td className="billing-table__muted">
                        {format(new Date(t2.created_at * 1000), "MMM d, yyyy HH:mm")}
                      </td>
                      <td>
                        <div>{movementToName(t2)}</div>
                        {t2.tx_signature && (
                          <a
                            href={explorerUrl(t2.tx_signature)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="billing-link billing-table__mono"
                            style={{ fontSize: 11 }}
                          >
                            {shortSig(t2.tx_signature)}
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </td>
                      <td>
                        <span className="billing-badge">{t("billing.badge_topup")}</span>
                      </td>
                      <td className="billing-table__mono billing-table__ok">
                        + {formatKibixLabel(baseUnitsToKibix(t2.amount_lamports))}
                      </td>
                      <td className="billing-table__muted">
                        ≈ {formatUsd(lamportsToUsd(t2.amount_lamports))}
                      </td>
                      <td className="billing-table__ok">{t("billing.status_completed")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
