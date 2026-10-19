/**
 * Vista de la wallet de pagos (sin dependencias de Privy: el firmante llega por props).
 * Ver PayWallet.tsx para el modelo.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { QRCodeSVG } from "qrcode.react";
import { ArrowDownToLine, ArrowUpFromLine, Copy, ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { Notice, Panel } from "@kiba/shared/ui/kit";
import { api, type PreparedTx, type SpendStatus } from "@kiba/shared/lib/api";
import { chain } from "@kiba/shared/lib/chain";

export interface PayWalletSigner {
  kind: "privy" | "external";
  /** Dirección de la wallet (puede abrir el login de Privy o el selector de wallets). */
  address(): Promise<string>;
  /** Firma una transacción preparada por el gateway y devuelve el cuerpo para /v1/spend/submit. */
  sign(tx: PreparedTx, address: string): Promise<{ hash: string; signature: string } | { xdr: string }>;
}

type Step = "login" | "account" | "trustline" | "permit" | "withdraw" | "revoke" | "migrate";
type Panel = null | "topup" | "withdraw";

/** USDC con 2–4 decimales, truncando (un saldo nunca debe mostrarse redondeado hacia arriba). */
const usdc = (baseUnits: number) =>
  (Math.trunc(baseUnits / 1e3) / 1e4).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const truncate = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);
const RENEW_WARNING_S = 30 * 86_400;

export function PayWalletBody({
  st,
  privy,
  external,
  privySession,
}: {
  st: SpendStatus;
  privy: PayWalletSigner | null;
  external: PayWalletSigner;
  privySession?: { logout: () => Promise<void> } | null;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [step, setStep] = useState<Step | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ text: string; hash?: string } | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  const linked = Boolean(st.address);
  const active = linked && st.allowanceBaseUnits > 0;
  const signer = st.kind === "privy" ? privy : external;
  const available = Math.max(0, Math.min(st.balanceBaseUnits, st.allowanceBaseUnits) - Math.max(st.debtBaseUnits, 0));
  const expiringSoon = active && st.expiresAt !== null && st.expiresAt - Date.now() / 1000 < RENEW_WARNING_S;

  const run = async (fn: () => Promise<{ text: string; hash?: string } | void>) => {
    setErr(null);
    setDone(null);
    try {
      const r = await fn();
      if (r) setDone(r);
    } catch (e) {
      if ((e as Error).name !== "Cancelled") setErr((e as Error).message || t("paywallet.err_generic"));
    } finally {
      setStep(null);
      qc.invalidateQueries({ queryKey: ["spend"] });
      qc.invalidateQueries({ queryKey: ["balance"] });
    }
  };

  /** Firma y envía una transacción preparada. */
  const signAndSend = async (s: PayWalletSigner, tx: PreparedTx, address: string) =>
    api.spendSubmit(await s.sign(tx, address));

  const permit = async (s: PayWalletSigner, address: string) => {
    setStep("permit");
    const p = await api.spendPrepare({ address, kind: s.kind });
    return signAndSend(s, p, address);
  };

  const activate = (s: PayWalletSigner) =>
    run(async () => {
      setStep("login");
      const address = await s.address();
      setStep("account");
      const a = await api.spendActivate(address);
      if (!a.ready && a.tx) {
        setStep("trustline");
        await signAndSend(s, a.tx, address);
      }
      const r = await permit(s, address);
      return { text: t("paywallet.activated"), hash: r.hash };
    });

  const renew = () =>
    run(async () => {
      if (!signer || !st.address) return;
      const r = await permit(signer, st.address);
      return { text: t("paywallet.renewed"), hash: r.hash };
    });

  const revoke = () =>
    run(async () => {
      if (!signer || !st.address) return;
      setStep("revoke");
      const p = await api.spendPrepare({ address: st.address, amount: 0, kind: signer.kind });
      const r = await signAndSend(signer, p, st.address);
      setConfirmRevoke(false);
      return { text: t("paywallet.revoked"), hash: r.hash };
    });

  const withdraw = () =>
    run(async () => {
      if (!signer || !st.address) return;
      const n = amount.trim() === "" ? undefined : Number(amount);
      if (n !== undefined && !(n > 0)) throw new Error(t("paywallet.err_amount"));
      setStep("withdraw");
      const w = await api.spendWithdraw(to.trim(), n);
      const r = await signAndSend(signer, w, st.address);
      setPanel(null);
      setTo("");
      setAmount("");
      return { text: t("paywallet.withdrawn", { amount: usdc(w.amountBaseUnits) }), hash: r.hash };
    });

  const migrate = () =>
    run(async () => {
      setStep("migrate");
      const r = await api.spendMigrate();
      return { text: t("paywallet.migrated", { amount: usdc(r.amountBaseUnits) }), hash: r.hash };
    });

  const busy = step !== null;
  const stepLabel = step ? t(`paywallet.step.${step}`) : "";

  return (
    <Panel
      sticker
      title={
        <span className="wallet-title">
          {t("paywallet.title")}
          {linked && (
            <span className={`k-badge ${st.blocked ? "k-badge--err" : active ? "k-badge--ok" : ""}`}>
              {st.blocked ? t("paywallet.state.blocked") : active ? t("paywallet.state.active") : t("paywallet.state.inactive")}
            </span>
          )}
        </span>
      }
      description={t("paywallet.description")}
    >
      <div className="wallet-stack">
        {!linked ? (
          <>
            <ul className="wallet-points">
              <li>{t("paywallet.point_dedicated")}</li>
              <li>{t("paywallet.point_free_spend")}</li>
              <li>{t("paywallet.point_yours")}</li>
              <li>{t("paywallet.point_no_xlm")}</li>
            </ul>
            <div className="wallet-actions">
              {privy && (
                <button type="button" className="k-btn k-btn--primary" onClick={() => activate(privy)} disabled={busy}>
                  <ShieldCheck size={15} />
                  {t("paywallet.create")}
                </button>
              )}
              <button type="button" className="k-btn k-btn--ghost" onClick={() => activate(external)} disabled={busy}>
                {t("paywallet.use_external")}
              </button>
            </div>
            {privy && <p className="k-hint">{t("paywallet.create_hint")}</p>}
          </>
        ) : (
          <>
            <div className="wallet-addr">
              <span>{st.kind === "privy" ? t("paywallet.kind_privy") : t("paywallet.kind_external")}</span>
              <a href={chain.explorerAddr(st.address!)} target="_blank" rel="noreferrer" className="k-link k-mono">
                {truncate(st.address!)} <ExternalLink size={11} />
              </a>
              <CopyButton value={st.address!} />
              {privySession && (
                <button type="button" onClick={() => void privySession.logout()} className="wallet-textbtn wallet-addr__end">
                  {t("paywallet.privy_logout")}
                </button>
              )}
            </div>

            <dl className="wallet-stats">
              <Stat label={t("paywallet.balance")} value={`${usdc(st.balanceBaseUnits)} USDC`} strong />
              <Stat label={t("paywallet.available")} value={active ? `${usdc(available)} USDC` : "—"} />
              <Stat label={t("paywallet.pending")} value={`${usdc(Math.max(st.debtBaseUnits, 0))} USDC`} />
              <Stat
                label={t("paywallet.expires")}
                value={active && st.expiresAt ? format(new Date(st.expiresAt * 1000), "MMM d yyyy") : "—"}
              />
            </dl>
            {active && !st.unlimited && <p className="k-hint">{t("paywallet.capped", { amount: usdc(st.allowanceBaseUnits) })}</p>}

            {st.blocked && <Notice tone="err">{t("paywallet.blocked_hint", { amount: usdc(st.debtBaseUnits) })}</Notice>}
            {!active && <Notice tone="warn">{t("paywallet.inactive_hint")}</Notice>}
            {expiringSoon && <Notice tone="warn">{t("paywallet.expiring_hint")}</Notice>}
            {st.legacy && st.legacy.balanceBaseUnits > 0 && (
              <div className="wallet-box">
                <p className="wallet-box__text">{t("paywallet.legacy_hint", { amount: usdc(st.legacy.balanceBaseUnits) })}</p>
                <button type="button" className="k-btn k-btn--secondary k-btn--sm" onClick={migrate} disabled={busy}>
                  {t("paywallet.legacy_move", { amount: usdc(st.legacy.balanceBaseUnits) })}
                </button>
              </div>
            )}

            <div className="wallet-actions">
              <button
                type="button"
                className={`k-btn k-btn--sm ${panel === "topup" ? "k-btn--primary" : "k-btn--secondary"}`}
                aria-expanded={panel === "topup"}
                onClick={() => setPanel(panel === "topup" ? null : "topup")}
              >
                <ArrowDownToLine size={14} />
                {t("paywallet.topup")}
              </button>
              <button
                type="button"
                className={`k-btn k-btn--sm ${panel === "withdraw" ? "k-btn--primary" : "k-btn--secondary"}`}
                aria-expanded={panel === "withdraw"}
                onClick={() => setPanel(panel === "withdraw" ? null : "withdraw")}
                disabled={busy || st.balanceBaseUnits <= 0}
              >
                <ArrowUpFromLine size={14} />
                {t("paywallet.withdraw")}
              </button>
              <button
                type="button"
                className={`k-btn k-btn--sm ${expiringSoon || !active ? "k-btn--primary" : "k-btn--secondary"}`}
                onClick={renew}
                disabled={busy}
              >
                <ShieldCheck size={14} />
                {active ? t("paywallet.renew") : t("paywallet.reactivate")}
              </button>
              {active &&
                (confirmRevoke ? (
                  <span className="wallet-confirm">
                    {t("paywallet.revoke_confirm")}
                    <button type="button" className="k-btn k-btn--danger k-btn--sm" onClick={revoke} disabled={busy}>
                      {t("paywallet.revoke_yes")}
                    </button>
                    <button type="button" className="wallet-textbtn" onClick={() => setConfirmRevoke(false)}>
                      {t("paywallet.cancel")}
                    </button>
                  </span>
                ) : (
                  <button type="button" onClick={() => setConfirmRevoke(true)} className="k-btn k-btn--ghost k-btn--sm">
                    {t("paywallet.revoke")}
                  </button>
                ))}
            </div>

            {panel === "topup" && (
              <div className="wallet-box wallet-box--row">
                <div className="wallet-qr">
                  <QRCodeSVG value={st.address!} size={112} />
                </div>
                <div className="wallet-box__col">
                  <p className="wallet-box__text">{t("paywallet.topup_hint")}</p>
                  <p className="k-mono wallet-break">{st.address}</p>
                  <CopyButton value={st.address!} label={t("paywallet.copy_address")} />
                  <p className="k-hint">{t("paywallet.topup_kit_hint")}</p>
                </div>
              </div>
            )}

            {panel === "withdraw" && (
              <div className="wallet-box">
                <p className="wallet-box__text">{t("paywallet.withdraw_hint")}</p>
                <input
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  placeholder={t("paywallet.withdraw_to")}
                  className="k-input k-mono"
                  aria-label={t("paywallet.withdraw_to")}
                />
                <div className="wallet-actions">
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder={t("paywallet.withdraw_all")}
                    className="k-input wallet-amount"
                    aria-label={t("paywallet.withdraw_amount")}
                  />
                  <span className="k-hint">USDC</span>
                  <button
                    type="button"
                    className="k-btn k-btn--primary k-btn--sm"
                    onClick={withdraw}
                    disabled={busy || !/^G[A-Z2-7]{55}$/.test(to.trim())}
                  >
                    {t("paywallet.withdraw_button")}
                  </button>
                </div>
                <p className="k-hint">{t("paywallet.withdraw_note")}</p>
              </div>
            )}

            {st.charges.length > 0 && (
              <div>
                <p className="k-label">{t("paywallet.charges")}</p>
                <ul className="wallet-charges">
                  {st.charges.slice(0, 5).map((c, i) => (
                    <li key={i}>
                      <span className="k-hint wallet-charges__date">{format(new Date(c.createdAt * 1000), "MMM d, HH:mm")}</span>
                      <span className="k-num">{usdc(c.amount)} USDC</span>
                      <span
                        className={`k-badge ${c.status === "settled" ? "k-badge--ok" : c.status === "failed" ? "k-badge--err" : ""}`}
                      >
                        {t(`paywallet.charge_status.${c.status}`)}
                      </span>
                      {c.txHash && c.status === "settled" && (
                        <a href={chain.explorerTx(c.txHash)} target="_blank" rel="noreferrer" className="k-link">
                          {t("paywallet.view_tx")} <ExternalLink size={11} />
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {busy && (
          <p className="k-hint wallet-busy" role="status">
            <Loader2 size={14} className="animate-spin" />
            {stepLabel}
          </p>
        )}
        {done && (
          <Notice tone="ok">
            {done.text}{" "}
            {done.hash && (
              <a href={chain.explorerTx(done.hash)} target="_blank" rel="noreferrer" className="k-link">
                {t("paywallet.view_tx")} <ExternalLink size={11} />
              </a>
            )}
          </Notice>
        )}
        {err && <Notice tone="err">{err}</Notice>}
      </div>
    </Panel>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <dt className="k-hint">{label}</dt>
      <dd className={strong ? "wallet-stats__strong" : undefined}>{value}</dd>
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="k-btn k-btn--ghost k-btn--sm"
      aria-label={t("paywallet.copy_address")}
    >
      <Copy size={13} />
      {copied ? t("paywallet.copied") : label}
    </button>
  );
}
