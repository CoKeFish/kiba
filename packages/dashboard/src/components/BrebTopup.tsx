/**
 * Recarga fiat (Colombia) sobre el payment provider del gateway.
 *
 * Dos modos según el provider activo:
 *   - sandbox (bre-b-sandbox): QR + llave Bre-B + botón "simular pago" (webhook simulado).
 *   - redirect (wompi): redirige al Web Checkout real de Wompi; al volver con `?id=`
 *     verifica la transacción contra la API y acredita los Kibix.
 *
 * Se monta dentro del panel "Recargar" de Saldo; el método (provider) lo elige el panel.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { api, type PaymentCharge } from "@kiba/shared/lib/api";
import { Notice } from "@kiba/shared/ui/kit";
import { formatKibix, formatUsd } from "@kiba/shared/lib/format";
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  QrCode,
  RefreshCw,
  Smartphone,
  X,
} from "lucide-react";

const COP = new Intl.NumberFormat("es-CO", {
  style: "currency",
  currency: "COP",
  maximumFractionDigits: 0,
});

const QUICK_COP = [20_000, 50_000, 100_000, 200_000];
const PENDING_KEY = "kiba.payments.pending";

export function BrebTopup({ provider }: { provider: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [amountCop, setAmountCop] = useState<number>(50_000);
  const [charge, setCharge] = useState<PaymentCharge | null>(null);
  const [copied, setCopied] = useState(false);
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);

  const { data: config } = useQuery({ queryKey: ["payments-config"], queryFn: api.paymentsConfig });
  const methods = config?.methods ?? [];
  const selected = methods.find((m) => m.provider === provider) ?? methods[0];
  const isRedirect = selected?.mode === "redirect";
  const isStripe = selected?.provider === "stripe";

  const kibixFor = (cop: number) =>
    config ? Math.round((cop / config.cop_usd_rate) * config.kibix_per_usd) : 0;

  const create = useMutation({
    mutationFn: () =>
      api.createCharge(
        selected?.provider ?? "bre-b-sandbox",
        amountCop,
        `${window.location.origin}/app/billing`,
      ),
    onSuccess: (c) => {
      if (c.detail.checkoutUrl) {
        // Redirect provider (Wompi): guardamos el cobro y vamos al checkout.
        try {
          localStorage.setItem(PENDING_KEY, JSON.stringify({ chargeId: c.id }));
        } catch {
          /* ignore */
        }
        window.location.href = c.detail.checkoutUrl;
      } else {
        setCharge(c);
      }
    },
  });

  const simulate = useMutation({
    mutationFn: (id: string) => api.simulateBreb(id),
    onSuccess: (r) => {
      setCharge(r.charge);
      qc.invalidateQueries({ queryKey: ["balance"] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
    },
  });

  // Depósito cripto (Stellar): verifica on-chain por memo y acredita si llegó.
  const verifyDeposit = useMutation({
    mutationFn: (id: string) => api.verifyPayment(id, ""),
    onSuccess: (r) => {
      setCharge(r.charge);
      if (r.charge.status === "paid") {
        qc.invalidateQueries({ queryKey: ["balance"] });
        qc.invalidateQueries({ queryKey: ["transactions"] });
      }
    },
  });

  // Retorno del checkout de Wompi: ?id=<txId> + cobro guardado → verificar y acreditar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // Wompi devuelve ?id=<txId>; Stripe ?session_id=<id>; PayPal ?token=<orderId>.
    const txId = params.get("id") || params.get("session_id") || params.get("token");
    let pending: { chargeId?: string } = {};
    try {
      pending = JSON.parse(localStorage.getItem(PENDING_KEY) || "{}");
    } catch {
      /* ignore */
    }
    if (!txId || !pending.chargeId) return;

    (async () => {
      setVerifyMsg(t("payments.breb.verifying"));
      try {
        const r = await api.verifyPayment(pending.chargeId!, txId);
        setCharge(r.charge);
        if (r.charge.status === "paid") {
          qc.invalidateQueries({ queryKey: ["balance"] });
          qc.invalidateQueries({ queryKey: ["transactions"] });
          setVerifyMsg(null);
        } else {
          setVerifyMsg(t("payments.breb.payment_status_retry", { status: r.status }));
        }
      } catch (e) {
        setVerifyMsg((e as Error).message);
      } finally {
        localStorage.removeItem(PENDING_KEY);
        // Limpia el ?id= de la URL sin recargar.
        window.history.replaceState({}, "", window.location.pathname);
      }
    })();
  }, [qc]);

  const copyLlave = () => {
    const llave = charge?.detail.llave;
    if (!llave) return;
    navigator.clipboard?.writeText(llave).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  // Poll del estado mientras está pendiente. Depósito cripto (Stellar) → verifica
  // on-chain por memo; sandbox QR → lee el estado del cobro.
  useEffect(() => {
    if (!charge || charge.status !== "pending" || charge.detail.checkoutUrl) return;
    const isDeposit = !!charge.detail.depositAddress;
    const timer = setInterval(async () => {
      try {
        const fresh = isDeposit
          ? (await api.verifyPayment(charge.id, "")).charge
          : await api.getCharge(charge.id);
        if (fresh.status !== "pending") {
          setCharge(fresh);
          qc.invalidateQueries({ queryKey: ["balance"] });
          qc.invalidateQueries({ queryKey: ["transactions"] });
        }
      } catch {
        /* ignore */
      }
    }, isDeposit ? 6000 : 3000);
    return () => clearInterval(timer);
  }, [charge, qc]);

  const copyText = (text?: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const reset = () => {
    setCharge(null);
    setVerifyMsg(null);
    create.reset();
    simulate.reset();
    verifyDeposit.reset();
  };

  // ── Estado: pagado ──
  if (charge && charge.status === "paid") {
    return (
      <div className="k-empty">
        <CheckCircle2 size={40} style={{ color: "var(--color-success)" }} />
        <p className="k-empty__title">{t("payments.breb.paid_title")}</p>
        <p className="k-empty__text">
          {t("payments.breb.paid_credited_before")}{" "}
          <strong style={{ color: "var(--color-success)" }}>{formatKibix(charge.kibix)} Kibix</strong>{" "}
          {t("payments.breb.paid_credited_after", { cop: COP.format(charge.amount_cop) })}
        </p>
        <button type="button" className="k-btn k-btn--secondary" onClick={reset}>
          {t("payments.breb.another_topup")}
        </button>
      </div>
    );
  }

  // ── Estado: verificando el retorno de Wompi ──
  if (verifyMsg) {
    return (
      <div className="k-empty">
        <RefreshCw size={28} className="animate-spin" style={{ color: "var(--color-primary)" }} />
        <p className="k-empty__text">{verifyMsg}</p>
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={reset}>
          {t("payments.breb.back")}
        </button>
      </div>
    );
  }

  // ── Estado: depósito cripto pendiente (Stellar USDC) ──
  if (charge && charge.detail.depositAddress) {
    const d = charge.detail;
    // QR escaneable por wallets Stellar (SEP-0007): prefiere monto + memo.
    const sep7 =
      `web+stellar:pay?destination=${d.depositAddress}` +
      `&amount=${d.amountUsdc ?? charge.amount_usd}` +
      `&asset_code=${d.asset ?? "USDC"}` +
      (charge.detail.memo ? `&memo=${encodeURIComponent(charge.detail.memo)}&memo_type=MEMO_TEXT` : "");
    return (
      <div className="breb">
        <div className="breb__head">
          <div>
            <p className="breb__title">{t("payments.breb.deposit_title", { network: d.network ?? "Stellar" })}</p>
            <p className="k-hint">
              {t("payments.breb.deposit_send_before")}{" "}
              <strong style={{ color: "var(--color-fg)" }}>
                {(d.amountUsdc ?? charge.amount_usd).toFixed(2)} {d.asset ?? "USDC"}
              </strong>{" "}
              → {formatKibix(charge.kibix)} Kibix
            </p>
          </div>
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={reset} aria-label={t("payments.breb.back")}>
            <X size={16} />
          </button>
        </div>
        <div className="breb__pay">
          <div className="breb__qr">
            <QRCodeSVG value={sep7} size={148} level="M" />
          </div>
          <div className="breb__fields">
            <div className="k-field">
              <span className="k-label">{t("payments.breb.address_label", { network: d.network ?? "Stellar" })}</span>
              <div className="breb__value">
                <span className="k-mono">{d.depositAddress}</span>
                <button
                  type="button"
                  className="k-btn k-btn--ghost k-btn--sm"
                  onClick={() => copyText(d.depositAddress)}
                  aria-label={t("payments.breb.copy")}
                >
                  <Copy size={14} />
                </button>
              </div>
            </div>
            <div className="k-field">
              <span className="k-label">{t("payments.breb.memo_label")}</span>
              <div className="breb__value breb__value--warn">
                <span className="k-mono">{charge.detail.memo}</span>
                <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => copyText(charge.detail.memo)}>
                  <Copy size={14} />
                  {copied ? t("payments.breb.copied") : t("payments.breb.copy")}
                </button>
              </div>
              <p className="k-hint" style={{ color: "var(--color-warning)" }}>
                {t("payments.breb.memo_warning")}
              </p>
            </div>
          </div>
        </div>
        <div className="breb__foot">
          <span className="k-hint breb__wait">
            <RefreshCw size={13} className="animate-spin" />
            {t("payments.breb.waiting_onchain")}
          </span>
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--sm"
            onClick={() => verifyDeposit.mutate(charge.id)}
            disabled={verifyDeposit.isPending}
          >
            {verifyDeposit.isPending ? t("payments.breb.verifying_short") : t("payments.breb.already_sent_verify")}
          </button>
        </div>
        <p className="k-hint">{t("payments.breb.deposit_note", { network: d.network ?? "Stellar" })}</p>
      </div>
    );
  }

  // ── Estado: cobro QR pendiente (sandbox) ──
  if (charge && charge.detail.qrPayload) {
    return (
      <div className="breb">
        <div className="breb__head">
          <div>
            <p className="breb__title">{t("payments.breb.qr_title")}</p>
            <p className="k-hint">
              {COP.format(charge.amount_cop)} ·{" "}
              <strong style={{ color: "var(--color-fg)" }}>{formatKibix(charge.kibix)} Kibix</strong>
            </p>
          </div>
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={reset} aria-label={t("payments.breb.back")}>
            <X size={16} />
          </button>
        </div>
        <div className="breb__pay">
          <div className="breb__qr">
            <QRCodeSVG value={charge.detail.qrPayload} size={148} level="M" />
          </div>
          <div className="breb__fields">
            <p className="breb__instr">
              <Smartphone size={16} />
              <span>{t("payments.breb.qr_instructions")}</span>
            </p>
            <div className="k-field">
              <span className="k-label">{t("payments.breb.llave_label")}</span>
              <div className="breb__value">
                <span className="k-mono">{charge.detail.llave}</span>
                <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={copyLlave}>
                  <Copy size={14} />
                  {copied ? t("payments.breb.copied") : t("payments.breb.copy")}
                </button>
              </div>
            </div>
            <p className="k-hint">
              {t("payments.breb.reference_label")} <span className="k-mono">{charge.reference}</span>
            </p>
          </div>
        </div>
        <div className="breb__foot">
          <span className="k-hint breb__wait">
            <RefreshCw size={13} className="animate-spin" />
            {t("payments.breb.waiting_payment")}
          </span>
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--sm"
            onClick={() => simulate.mutate(charge.id)}
            disabled={simulate.isPending}
          >
            {simulate.isPending ? t("payments.breb.simulating") : t("payments.breb.simulate_payment")}
          </button>
        </div>
        <p className="k-hint">{t("payments.breb.sandbox_note")}</p>
        {simulate.isError && <Notice tone="err">{(simulate.error as Error).message}</Notice>}
      </div>
    );
  }

  // ── Estado: elegir monto ──
  return (
    <div className="breb">
      {(isStripe || selected?.country === "CO") && (
        <p className="k-hint">
          {(isStripe ? t("payments.breb.recharge_desc_stripe") : t("payments.breb.recharge_desc_co")).trim()}
        </p>
      )}

      <div className="k-choices" role="group" aria-label={t("money.billing.amount_label")}>
        {QUICK_COP.map((c) => (
          <button key={c} type="button" className="k-choice" aria-pressed={amountCop === c} onClick={() => setAmountCop(c)}>
            {COP.format(c)}
          </button>
        ))}
        <label className="billing-custom">
          <span>COP</span>
          <input
            type="number"
            min={1000}
            step={1000}
            value={amountCop}
            onChange={(e) => setAmountCop(Math.floor(Number(e.target.value) || 0))}
            className="k-input"
            aria-label={t("money.billing.custom_cop")}
          />
        </label>
      </div>

      {amountCop >= 1000 && (
        <p className="billing-convert">
          {COP.format(amountCop)} → <strong>{formatKibix(kibixFor(amountCop))} Kibix</strong>{" "}
          <span>(≈ {formatUsd(config ? amountCop / config.cop_usd_rate : 0)})</span>
        </p>
      )}

      {create.isError && <Notice tone="err">{(create.error as Error).message}</Notice>}

      <div>
        <button
          type="button"
          className="k-btn k-btn--primary k-btn--lg"
          onClick={() => create.mutate()}
          disabled={create.isPending || amountCop < 1000}
        >
          {isRedirect ? <ExternalLink size={16} /> : <QrCode size={16} />}
          {create.isPending
            ? isRedirect
              ? t("payments.breb.redirecting")
              : t("payments.breb.generating")
            : t("payments.breb.pay_with", {
                label: selected?.label ?? (isRedirect ? t("payments.breb.checkout_fallback") : "Bre-B"),
              })}
        </button>
      </div>
    </div>
  );
}
