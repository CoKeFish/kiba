/**
 * Recargar la wallet Privy del usuario conectando una wallet externa (Stellar Wallets Kit)
 * y enviándole USDC directo. Sin memo, sin QR: el saldo on-chain sube y se relee de Horizon.
 *
 * Se monta en Wallet de pagos (opción avanzada). `walletAddress` = destino = la wallet de
 * pagos del usuario o, si no tiene, la dirección que expone `/v1/wallet`.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Send, Wallet } from "lucide-react";
import { Notice, Panel } from "@kiba/shared/ui/kit";
import { chain } from "@kiba/shared/lib/chain";

// `@/lib/stellar-wallet` arrastra @stellar/stellar-sdk + el Wallets Kit (~900 kB). Se importa
// dinámicamente al interactuar, para no inflar el bundle inicial del dashboard.

const QUICK_USDC = [1, 5, 10, 25];

function truncate(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

export function RechargeWalletKit({
  walletAddress,
  onFunded,
}: {
  walletAddress: string;
  onFunded?: () => void;
}) {
  const { t } = useTranslation();
  const [addr, setAddr] = useState<string | null>(null);
  const [amount, setAmount] = useState<number>(5);
  const [connecting, setConnecting] = useState(false);
  const [sending, setSending] = useState(false);
  const [hash, setHash] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const connect = async () => {
    setErr(null);
    setConnecting(true);
    try {
      const { connectStellarWallet } = await import("@/lib/stellar-wallet");
      setAddr(await connectStellarWallet());
    } catch (e) {
      setErr((e as Error).message || t("payments.wallet.connect_error"));
    } finally {
      setConnecting(false);
    }
  };

  const send = async () => {
    if (!addr || amount <= 0) return;
    setErr(null);
    setSending(true);
    try {
      const { sendUsdc } = await import("@/lib/stellar-wallet");
      const h = await sendUsdc({ source: addr, destination: walletAddress, amount });
      setHash(h);
      onFunded?.();
    } catch (e) {
      setErr((e as Error).message || t("payments.wallet.send_error"));
    } finally {
      setSending(false);
    }
  };

  const reset = () => {
    setHash(null);
    setErr(null);
  };

  return (
    <Panel title={t("payments.wallet.title")} description={t("payments.wallet.description")}>
      <div className="wallet-stack">
        {hash ? (
          <>
            <Notice tone="ok">
              <strong>{t("payments.wallet.sent_title")}</strong> {t("payments.wallet.sent_body")}{" "}
              <a href={chain.explorerTx(hash)} target="_blank" rel="noreferrer" className="k-link">
                {t("payments.wallet.view_tx")} <ExternalLink size={12} />
              </a>
            </Notice>
            <div>
              <button type="button" className="k-btn k-btn--secondary k-btn--sm" onClick={reset}>
                {t("payments.wallet.another_topup")}
              </button>
            </div>
          </>
        ) : !addr ? (
          <div>
            <button type="button" className="k-btn k-btn--primary" onClick={connect} disabled={connecting}>
              <Wallet size={15} />
              {connecting ? t("payments.wallet.connecting") : t("payments.wallet.connect")}
            </button>
          </div>
        ) : (
          <>
            <p className="k-hint">
              {t("payments.wallet.connected_label")} <span className="k-mono">{truncate(addr)}</span>{" "}
              <button type="button" className="wallet-textbtn" onClick={() => setAddr(null)}>
                {t("payments.wallet.change")}
              </button>
            </p>
            <div className="k-choices">
              {QUICK_USDC.map((u) => (
                <button key={u} type="button" className="k-choice" aria-pressed={amount === u} onClick={() => setAmount(u)}>
                  {u} USDC
                </button>
              ))}
              <input
                type="number"
                min={0.1}
                step={1}
                value={amount}
                onChange={(e) => setAmount(Number(e.target.value) || 0)}
                className="k-input wallet-amount"
                aria-label={t("payments.wallet.amount_aria")}
              />
            </div>
            <div>
              <button type="button" className="k-btn k-btn--primary" onClick={send} disabled={sending || amount <= 0}>
                <Send size={15} className={sending ? "animate-pulse" : ""} />
                {sending ? t("payments.wallet.sending") : t("payments.wallet.send_button", { amount })}
              </button>
            </div>
          </>
        )}

        {err && <Notice tone="err">{err}</Notice>}
      </div>
    </Panel>
  );
}
