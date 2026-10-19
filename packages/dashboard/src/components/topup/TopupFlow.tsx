/**
 * Recargar saldo en tres pasos: cómo pagas → cuánto → revisas y pagas.
 *
 * Los métodos vienen del gateway (`/v1/payments/config`) y se agrupan por país
 * (ver lib/paymentMethods). Según el modo del método, pagar abre:
 *   - qr (Bre-B): QR + llave dentro de la página; en sandbox, botón "simular pago".
 *   - redirect (Wompi, tarjeta, PayPal): checkout del proveedor; al volver con
 *     ?id= / ?session_id= / ?token= se verifica el cobro y se acredita.
 *   - deposit (USDC): dirección + memo; se verifica en la red.
 * Los créditos de prueba (POST /v1/topup) no pasan por ningún proveedor.
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { CheckCircle2, ChevronRight, Copy, ExternalLink, MapPin, RefreshCw, Smartphone, X } from "lucide-react";
import { api, type PaymentCharge } from "@kiba/shared/lib/api";
import { formatKibix } from "@kiba/shared/lib/format";
import { Notice } from "@kiba/shared/ui/kit";
import {
  DEFAULT_AMOUNT,
  MIN_AMOUNT,
  QUICK_AMOUNTS,
  TEST_METHOD,
  countriesWithMethods,
  countryName,
  describeMethod,
  formatMoney,
  formatMoneyShort,
  groupMethods,
  initialCountry,
  saveCountry,
  type MethodGroup,
  type MethodInfo,
} from "@/lib/paymentMethods";
import "./topup.css";

const PENDING_KEY = "kiba.payments.pending";
const MAX_USD = 1_000;
const MAX_COP = 4_000_000;

export function TopupFlow() {
  const { t, i18n } = useTranslation();
  const lang = (i18n.resolvedLanguage ?? "es").split("-")[0];
  const qc = useQueryClient();
  const { data: config } = useQuery({ queryKey: ["payments-config"], queryFn: api.paymentsConfig });

  const methods = useMemo(() => (config?.methods ?? []).map(describeMethod), [config]);
  const [country, setCountry] = useState<string | null>(initialCountry);
  const groups = useMemo(() => groupMethods(methods, country), [methods, country]);
  const allMethods = groups.flatMap((g) => g.methods);

  const [methodId, setMethodId] = useState<string>("");
  // Por defecto, el primer método del grupo más relevante (normalmente el local).
  useEffect(() => {
    if (config && !allMethods.some((m) => m.id === methodId)) setMethodId(allMethods[0]?.id ?? TEST_METHOD);
  }, [config, allMethods, methodId]);
  const method = allMethods.find((m) => m.id === methodId);

  const [amount, setAmount] = useState<number>(DEFAULT_AMOUNT.COP);
  const currency = method?.currency ?? "USD";
  useEffect(() => setAmount(DEFAULT_AMOUNT[currency]), [currency]);

  const [charge, setCharge] = useState<PaymentCharge | null>(null);
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);
  const [testDone, setTestDone] = useState<number | null>(null);

  const rate = config?.cop_usd_rate ?? 4000;
  const kibixPerUsd = config?.kibix_per_usd ?? 10_000;
  const usd = currency === "COP" ? amount / rate : amount;
  const kibix = Math.round(usd * kibixPerUsd);
  const max = currency === "COP" ? MAX_COP : MAX_USD;
  const amountOk = amount >= MIN_AMOUNT[currency] && amount <= max;
  const nameOf = (m: MethodInfo) => (m.nameKey ? t(m.nameKey) : m.label);

  const refreshMoney = () => {
    qc.invalidateQueries({ queryKey: ["balance"] });
    qc.invalidateQueries({ queryKey: ["transactions"] });
  };

  const create = useMutation({
    mutationFn: () =>
      api.createCharge(
        methodId,
        currency === "COP" ? Math.floor(amount) : Math.round(amount * rate),
        `${window.location.origin}/app/billing`,
      ),
    onSuccess: (c) => {
      if (c.detail.checkoutUrl) {
        try {
          localStorage.setItem(PENDING_KEY, JSON.stringify({ chargeId: c.id }));
        } catch {
          /* sin almacenamiento: el retorno no podrá verificarse solo */
        }
        window.location.href = c.detail.checkoutUrl;
      } else {
        setCharge(c);
      }
    },
  });

  const testTopup = useMutation({
    mutationFn: () => api.topup(amount),
    onSuccess: () => {
      setTestDone(kibix);
      refreshMoney();
    },
  });

  const simulate = useMutation({
    mutationFn: (id: string) => api.simulateBreb(id),
    onSuccess: (r) => {
      setCharge(r.charge);
      refreshMoney();
    },
  });

  const verifyDeposit = useMutation({
    mutationFn: (id: string) => api.verifyPayment(id, ""),
    onSuccess: (r) => {
      setCharge(r.charge);
      if (r.charge.status === "paid") refreshMoney();
    },
  });

  // Vuelta del checkout del proveedor: Wompi ?id=, Stripe ?session_id=, PayPal ?token=.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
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
          refreshMoney();
          setVerifyMsg(null);
        } else {
          setVerifyMsg(t("payments.breb.payment_status_retry", { status: r.status }));
        }
      } catch (e) {
        setVerifyMsg((e as Error).message);
      } finally {
        localStorage.removeItem(PENDING_KEY);
        window.history.replaceState({}, "", window.location.pathname);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mientras el cobro está pendiente: QR → lee su estado; depósito → verifica en la red.
  useEffect(() => {
    if (!charge || charge.status !== "pending" || charge.detail.checkoutUrl) return;
    const isDeposit = !!charge.detail.depositAddress;
    const timer = setInterval(async () => {
      try {
        const fresh = isDeposit ? (await api.verifyPayment(charge.id, "")).charge : await api.getCharge(charge.id);
        if (fresh.status !== "pending") {
          setCharge(fresh);
          refreshMoney();
        }
      } catch {
        /* reintenta en el siguiente tick */
      }
    }, isDeposit ? 6000 : 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [charge]);

  const reset = () => {
    setCharge(null);
    setVerifyMsg(null);
    setTestDone(null);
    create.reset();
    simulate.reset();
    verifyDeposit.reset();
    testTopup.reset();
  };

  // ── Resultado: saldo acreditado ──
  if ((charge && charge.status === "paid") || testDone !== null) {
    const credited = charge ? charge.kibix : testDone!;
    return (
      <div className="topup-done">
        <CheckCircle2 size={48} strokeWidth={2.25} />
        <p className="topup-done__title">{t("topup.done_title")}</p>
        <p className="topup-done__text">{t("topup.done_text", { kibix: formatKibix(credited) })}</p>
        <button type="button" className="k-btn k-btn--secondary" onClick={reset}>
          {t("payments.breb.another_topup")}
        </button>
      </div>
    );
  }

  if (verifyMsg) {
    return (
      <div className="topup-done">
        <RefreshCw size={32} className="animate-spin" />
        <p className="topup-done__text">{verifyMsg}</p>
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={reset}>
          {t("payments.breb.back")}
        </button>
      </div>
    );
  }

  if (charge && charge.detail.depositAddress) return <DepositView charge={charge} onBack={reset} verify={verifyDeposit} />;
  if (charge && charge.detail.qrPayload) return <QrView charge={charge} onBack={reset} simulate={simulate} />;

  const countries = countriesWithMethods(methods);
  const payLabel = method
    ? method.id === TEST_METHOD
      ? t("topup.pay_test", { kibix: formatKibix(kibix) })
      : t("topup.pay_with", { amount: formatMoney(amount, currency, lang), method: nameOf(method) })
    : "";
  const pending = create.isPending || testTopup.isPending;
  const error = (create.error ?? testTopup.error) as Error | null;

  return (
    <ol className="topup-steps">
      <li className="topup-step">
        <div className="topup-step__head">
          <h3 className="topup-step__title">{t("topup.step_method")}</h3>
          {countries.length > 0 && (
            <label className="topup-country">
              <MapPin size={15} />
              <span className="k-sr-only">{t("topup.country_label")}</span>
              <select
                className="topup-country__select"
                value={country ?? ""}
                onChange={(e) => {
                  const c = e.target.value || null;
                  setCountry(c);
                  saveCountry(c);
                }}
              >
                {[...new Set([...(country ? [country] : []), ...countries])].map((c) => (
                  <option key={c} value={c}>
                    {t("topup.paying_from", { country: countryName(c, lang) })}
                  </option>
                ))}
                <option value="">{t("topup.other_country")}</option>
              </select>
            </label>
          )}
        </div>
        {country && !groups.some((g) => g.key === "local") && (
          <Notice>{t("topup.no_local", { country: countryName(country, lang) })}</Notice>
        )}
        <div className="topup-groups" role="radiogroup" aria-label={t("topup.step_method")}>
          {groups.map((g) =>
            g.key === "other" ? (
              <details key={`other-${g.country}`} className="topup-group topup-group--folded">
                <summary>
                  <ChevronRight size={15} />
                  {t("topup.group_other", { country: countryName(g.country!, lang) })}
                </summary>
                <MethodCards group={g} selected={methodId} onSelect={setMethodId} nameOf={nameOf} />
              </details>
            ) : (
              <div key={g.key} className="topup-group">
                <p className="topup-group__title">
                  {g.key === "local" ? t("topup.group_local", { country: countryName(g.country!, lang) }) : t(`topup.group_${g.key}`)}
                </p>
                <MethodCards group={g} selected={methodId} onSelect={setMethodId} nameOf={nameOf} />
              </div>
            ),
          )}
        </div>
      </li>

      <li className="topup-step">
        <h3 className="topup-step__title">{t("topup.step_amount")}</h3>
        <div className="k-choices" role="group" aria-label={t("topup.step_amount")}>
          {QUICK_AMOUNTS[currency].map((q) => (
            <button key={q} type="button" className="k-choice" aria-pressed={amount === q} onClick={() => setAmount(q)}>
              {formatMoneyShort(q, currency, lang)}
            </button>
          ))}
          <label className="topup-custom">
            <span>{currency}</span>
            <input
              type="number"
              inputMode="decimal"
              min={MIN_AMOUNT[currency]}
              max={max}
              step={currency === "COP" ? 1000 : 1}
              value={amount || ""}
              onChange={(e) => setAmount(Number(e.target.value) || 0)}
              aria-label={t("topup.custom_amount", { currency })}
            />
          </label>
        </div>
        {!amountOk && amount > 0 && (
          <p className="k-hint topup-warn">
            {t("topup.amount_range", { min: formatMoney(MIN_AMOUNT[currency], currency, lang), max: formatMoney(max, currency, lang) })}
          </p>
        )}
      </li>

      <li className="topup-step">
        <h3 className="topup-step__title">{t("topup.step_pay")}</h3>
        <dl className="topup-summary">
          <div>
            <dt>{t("topup.you_pay")}</dt>
            <dd>{method?.id === TEST_METHOD ? t("topup.free") : formatMoney(amount, currency, lang)}</dd>
          </div>
          <div className="topup-summary__get">
            <dt>{t("topup.you_get")}</dt>
            <dd>{formatKibix(kibix)} Kibix</dd>
          </div>
          {method && (
            <div>
              <dt>{t("topup.with")}</dt>
              <dd>{nameOf(method)}</dd>
            </div>
          )}
        </dl>
        {error && <Notice tone="err">{error.message}</Notice>}
        <button
          type="button"
          className="k-btn k-btn--primary k-btn--lg topup-pay"
          disabled={!method || !amountOk || pending}
          onClick={() => (method?.id === TEST_METHOD ? testTopup.mutate() : create.mutate())}
        >
          {pending ? t("payments.breb.generating") : payLabel}
          {method && method.id !== TEST_METHOD && config?.methods.find((m) => m.provider === method.id)?.mode === "redirect" && (
            <ExternalLink size={17} />
          )}
        </button>
        {method && method.id !== TEST_METHOD && (
          <p className="k-hint">{t(config?.methods.find((m) => m.provider === method.id)?.mode === "redirect" ? "topup.redirect_note" : "topup.inapp_note")}</p>
        )}
      </li>
    </ol>
  );
}

function MethodCards({
  group,
  selected,
  onSelect,
  nameOf,
}: {
  group: MethodGroup;
  selected: string;
  onSelect: (id: string) => void;
  nameOf: (m: MethodInfo) => string;
}) {
  const { t } = useTranslation();
  return (
    <div className="topup-methods">
      {group.methods.map((m) => (
        <button
          key={m.id}
          type="button"
          role="radio"
          aria-checked={selected === m.id}
          className={`topup-method k-tone-${m.tone}`}
          onClick={() => onSelect(m.id)}
        >
          <span className="topup-method__icon">
            <m.icon size={22} strokeWidth={2.25} />
          </span>
          <span className="topup-method__body">
            <span className="topup-method__name">{nameOf(m)}</span>
            <span className="topup-method__desc">{t(m.descKey)}</span>
            <span className="topup-method__tags">
              <span className="k-badge">{t(m.etaKey)}</span>
              {m.id !== TEST_METHOD && <span className="k-badge">{m.currency}</span>}
              {m.sandbox && m.id !== TEST_METHOD && <span className="k-badge k-badge--warn">{t("topup.sandbox")}</span>}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (text?: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(text);
      setTimeout(() => setCopied(null), 1500);
    });
  };
  return { copied, copy };
}

function QrView({
  charge,
  onBack,
  simulate,
}: {
  charge: PaymentCharge;
  onBack: () => void;
  simulate: { mutate: (id: string) => void; isPending: boolean; isError: boolean; error: unknown };
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopy();
  return (
    <div className="topup-pay-view">
      <div className="topup-pay-view__head">
        <div>
          <h3 className="topup-step__title">{t("payments.breb.qr_title")}</h3>
          <p className="k-hint">
            {formatMoney(charge.amount_cop, "COP", "es")} → <strong>{formatKibix(charge.kibix)} Kibix</strong>
          </p>
        </div>
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onBack} aria-label={t("payments.breb.back")}>
          <X size={18} />
        </button>
      </div>
      <div className="topup-pay-view__body">
        <div className="topup-qr k-sticker">
          <QRCodeSVG value={charge.detail.qrPayload!} size={176} level="M" />
        </div>
        <div className="topup-pay-view__fields">
          <p className="topup-instr">
            <Smartphone size={18} />
            <span>{t("payments.breb.qr_instructions")}</span>
          </p>
          <div className="k-field">
            <span className="k-label">{t("payments.breb.llave_label")}</span>
            <div className="topup-value">
              <span className="k-mono">{charge.detail.llave}</span>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => copy(charge.detail.llave)}>
                <Copy size={15} />
                {copied === charge.detail.llave ? t("payments.breb.copied") : t("payments.breb.copy")}
              </button>
            </div>
          </div>
          <p className="k-hint">
            {t("payments.breb.reference_label")} <span className="k-mono">{charge.reference}</span>
          </p>
        </div>
      </div>
      <div className="topup-pay-view__foot">
        <span className="k-hint topup-wait">
          <RefreshCw size={14} className="animate-spin" />
          {t("payments.breb.waiting_payment")}
        </span>
        <button type="button" className="k-btn k-btn--secondary k-btn--sm" onClick={() => simulate.mutate(charge.id)} disabled={simulate.isPending}>
          {simulate.isPending ? t("payments.breb.simulating") : t("payments.breb.simulate_payment")}
        </button>
      </div>
      <p className="k-hint">{t("payments.breb.sandbox_note")}</p>
      {simulate.isError && <Notice tone="err">{(simulate.error as Error).message}</Notice>}
    </div>
  );
}

function DepositView({
  charge,
  onBack,
  verify,
}: {
  charge: PaymentCharge;
  onBack: () => void;
  verify: { mutate: (id: string) => void; isPending: boolean };
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopy();
  const d = charge.detail;
  const network = d.network ?? "Stellar";
  // QR para wallets Stellar (SEP-0007) con monto y memo.
  const sep7 =
    `web+stellar:pay?destination=${d.depositAddress}` +
    `&amount=${d.amountUsdc ?? charge.amount_usd}` +
    `&asset_code=${d.asset ?? "USDC"}` +
    (d.memo ? `&memo=${encodeURIComponent(d.memo)}&memo_type=MEMO_TEXT` : "");
  return (
    <div className="topup-pay-view">
      <div className="topup-pay-view__head">
        <div>
          <h3 className="topup-step__title">{t("payments.breb.deposit_title", { network })}</h3>
          <p className="k-hint">
            {t("payments.breb.deposit_send_before")}{" "}
            <strong>
              {(d.amountUsdc ?? charge.amount_usd).toFixed(2)} {d.asset ?? "USDC"}
            </strong>{" "}
            → {formatKibix(charge.kibix)} Kibix
          </p>
        </div>
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onBack} aria-label={t("payments.breb.back")}>
          <X size={18} />
        </button>
      </div>
      <div className="topup-pay-view__body">
        <div className="topup-qr k-sticker">
          <QRCodeSVG value={sep7} size={176} level="M" />
        </div>
        <div className="topup-pay-view__fields">
          <div className="k-field">
            <span className="k-label">{t("payments.breb.address_label", { network })}</span>
            <div className="topup-value">
              <span className="k-mono">{d.depositAddress}</span>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => copy(d.depositAddress)} aria-label={t("payments.breb.copy")}>
                <Copy size={15} />
              </button>
            </div>
          </div>
          <div className="k-field">
            <span className="k-label">{t("payments.breb.memo_label")}</span>
            <div className="topup-value topup-value--warn">
              <span className="k-mono">{d.memo}</span>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => copy(d.memo)}>
                <Copy size={15} />
                {copied === d.memo ? t("payments.breb.copied") : t("payments.breb.copy")}
              </button>
            </div>
            <p className="k-hint topup-warn">{t("payments.breb.memo_warning")}</p>
          </div>
        </div>
      </div>
      <div className="topup-pay-view__foot">
        <span className="k-hint topup-wait">
          <RefreshCw size={14} className="animate-spin" />
          {t("payments.breb.waiting_onchain")}
        </span>
        <button type="button" className="k-btn k-btn--primary k-btn--sm" onClick={() => verify.mutate(charge.id)} disabled={verify.isPending}>
          {verify.isPending ? t("payments.breb.verifying_short") : t("payments.breb.already_sent_verify")}
        </button>
      </div>
      <p className="k-hint">{t("payments.breb.deposit_note", { network })}</p>
    </div>
  );
}
