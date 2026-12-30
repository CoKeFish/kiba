/**
 * Recargar la wallet Privy del usuario conectando una wallet externa (Stellar Wallets Kit)
 * y enviándole USDC directo. Sin memo, sin QR: el saldo on-chain sube y se relee de Horizon.
 *
 * Se monta en Billing junto a los demás métodos de recarga. `walletAddress` = destino = la
 * dirección Privy que expone `/v1/wallet`. Sigue el patrón de BrebTopup (mismo `Card`/`Button`).
 *
 * Lo que puede no salir a la primera tiene su estado (components/states/TxStatus.tsx):
 *   - la persona no firma en su wallet → aviso, con el monto intacto para reintentar;
 *   - el envío sale pero la red no responde → se sigue la transacción antes de dejar repetirla;
 *   - la red confirma pero el saldo en Kiba no sube → se comprueba un rato y se dice.
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ExternalLink, Loader2, Send, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DepositNotSeen, SignatureRejected, TxTracker } from "@/components/states/TxStatus";
import type { TxTarget } from "@/components/states/TxWatch";
import { api } from "@/lib/api";
import { chain } from "@/lib/chain";
import { isSignatureRejected, TxUnconfirmedError } from "@/lib/wallet-errors";

// `@/lib/stellar-wallet` arrastra @stellar/stellar-sdk + el Wallets Kit (~900 kB). Se importa
// dinámicamente al interactuar, para no inflar el bundle inicial del dashboard.

const QUICK_USDC = [1, 5, 10, 25];

/** Cada cuánto se mira el saldo en Kiba después de que la red confirma el envío. */
const ARRIVAL_POLL_MS = 3_000;
/** Tope de esa espera: pasado este tiempo se avisa de que el saldo aún no lo muestra. */
const ARRIVAL_WAIT_MS = 45_000;

/** La red ya confirmó el envío; falta ver que el saldo en Kiba lo refleje. */
type Arrival = "watching" | "arrived" | "late";

function truncate(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

const usdc = (baseUnits: number) =>
  (Math.trunc(baseUnits / 1e3) / 1e4).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** USDC de la wallet de Kiba según el gateway (unidades base); null si no es esa wallet. */
async function kibaBalance(walletAddress: string): Promise<number | null> {
  const s = await api.spend();
  return s.address === walletAddress ? s.balanceBaseUnits : null;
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
  // En qué paso va el envío: esperando la firma o esperando a la red.
  const [step, setStep] = useState<"sign" | "submit" | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // La persona cerró o rechazó la ventana de su wallet.
  const [rejected, setRejected] = useState(false);
  // Enviada, pero sin saber si entró en la red.
  const [pendingTx, setPendingTx] = useState<TxTarget | null>(null);
  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  // Saldo en Kiba antes de enviar, para comprobar después que subió.
  const before = useRef<number | null>(null);
  const funded = useRef(onFunded);
  funded.current = onFunded;
  const sending = step !== null;

  const connect = async () => {
    setErr(null);
    setConnecting(true);
    try {
      const { connectStellarWallet } = await import("@/lib/stellar-wallet");
      setAddr(await connectStellarWallet());
    } catch (e) {
      // Cerrar el selector no es un error: la persona todavía no eligió wallet.
      if (!isSignatureRejected(e)) setErr((e as Error)?.message || t("payments.wallet.connect_error"));
    } finally {
      setConnecting(false);
    }
  };

  /** La red confirmó el envío: se muestra y se empieza a mirar el saldo en Kiba. */
  const confirmed = (h: string) => {
    setHash(h);
    setArrival(before.current === null ? null : "watching");
    funded.current?.();
  };

  const send = async () => {
    if (!addr || amount <= 0 || sending) return;
    setErr(null);
    setRejected(false);
    setStep("sign");
    // No se espera a esta lectura: la ventana de la wallet debe abrirse enseguida.
    const baseline = kibaBalance(walletAddress).catch(() => null);
    try {
      const { sendUsdc } = await import("@/lib/stellar-wallet");
      const h = await sendUsdc({ source: addr, destination: walletAddress, amount, onStep: setStep });
      before.current = await baseline;
      confirmed(h);
    } catch (e) {
      if (isSignatureRejected(e)) {
        setRejected(true);
      } else if (e instanceof TxUnconfirmedError) {
        // Pudo entrar en la red: se sigue antes de dejar enviar otra vez.
        before.current = await baseline;
        setPendingTx({ reason: e.reason, hash: e.hash, explorerHash: e.hash, validUntil: e.validUntil });
      } else {
        setErr((e as Error)?.message || t("payments.wallet.send_error"));
      }
    } finally {
      setStep(null);
    }
  };

  // Con el envío confirmado, se mira el saldo en Kiba hasta que suba o se agote la espera.
  useEffect(() => {
    if (!hash || arrival !== "watching") return;
    const base = before.current;
    if (base === null) return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      const now = await kibaBalance(walletAddress).catch(() => null);
      if (stopped) return;
      if (now !== null && now > base) {
        setBalance(now);
        setArrival("arrived");
        funded.current?.();
        return;
      }
      if (Date.now() - started >= ARRIVAL_WAIT_MS) {
        setArrival("late");
        return;
      }
      timer = setTimeout(tick, ARRIVAL_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [hash, arrival, walletAddress]);

  /** «Volver a comprobar» cuando el saldo en Kiba no subió a tiempo. */
  const recheck = async () => {
    setChecking(true);
    try {
      const now = await kibaBalance(walletAddress);
      setCheckedAt(Date.now());
      setCheckFailed(false);
      if (now !== null && before.current !== null && now > before.current) {
        setBalance(now);
        setArrival("arrived");
        funded.current?.();
      }
    } catch {
      setCheckFailed(true);
    } finally {
      setChecking(false);
    }
  };

  const reset = () => {
    setHash(null);
    setErr(null);
    setArrival(null);
    setBalance(null);
    setCheckedAt(null);
    setCheckFailed(false);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Wallet size={16} className="text-[var(--color-primary)]" />
          {t("payments.wallet.title")}
        </CardTitle>
        <CardDescription>{t("payments.wallet.description")}</CardDescription>
      </CardHeader>
      <CardBody className="space-y-4">
        {hash ? (
          <div className="space-y-3">
            <div className="flex items-start gap-2 text-sm">
              <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-[var(--color-success)]" />
              <div className="min-w-0">
                <div className="font-medium text-[var(--color-success)]">
                  {t("payments.wallet.sent_title")}
                </div>
                {arrival === "watching" ? (
                  <p className="text-[var(--color-fg-muted)] inline-flex items-start gap-2" role="status">
                    <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin" aria-hidden />
                    {t("payments.wallet.arrival_watching")}
                  </p>
                ) : arrival === "arrived" && balance !== null ? (
                  <p className="text-[var(--color-fg-muted)]" role="status">
                    {t("payments.wallet.arrival_done", { balance: usdc(balance) })}
                  </p>
                ) : (
                  <p className="text-[var(--color-fg-muted)]">{t("payments.wallet.confirmed_body")}</p>
                )}
                <a
                  href={chain.explorerTx(hash)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-[var(--color-primary)] hover:underline mt-1"
                >
                  {t("payments.wallet.view_tx")} <ExternalLink size={12} />
                </a>
              </div>
            </div>
            {arrival === "late" && (
              <DepositNotSeen
                title={t("payments.wallet.late_title")}
                body={t("payments.wallet.late_body")}
                checks={[]}
                account={walletAddress}
                onCheck={recheck}
                checking={checking}
                checkedAt={checkedAt}
                checkFailed={checkFailed}
              />
            )}
            <Button variant="subtle" size="sm" onClick={reset} data-kb-event="recarga wallet: hacer otra recarga">
              {t("payments.wallet.another_topup")}
            </Button>
          </div>
        ) : pendingTx ? (
          // Mientras no se sepa en qué quedó el envío, no se ofrece enviar otra vez.
          <TxTracker
            target={pendingTx}
            account={addr}
            duplicateRisk
            onSettled={(phase, explorerHash) => {
              if (phase !== "confirmed") return;
              const h = explorerHash ?? pendingTx.hash;
              setPendingTx(null);
              if (h) confirmed(h);
            }}
            onRetry={() => {
              // Solo se ofrece cuando la anterior ya no puede entrar: el monto sigue puesto.
              setPendingTx(null);
              void send();
            }}
          />
        ) : !addr ? (
          <Button size="sm" onClick={connect} disabled={connecting} data-kb-event="recarga wallet: conectar wallet">
            <Wallet size={14} />
            {connecting ? t("payments.wallet.connecting") : t("payments.wallet.connect")}
          </Button>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-[var(--color-fg-muted)]">
                {t("payments.wallet.connected_label")}{" "}
                <span className="font-mono">{truncate(addr)}</span>
              </span>
              <button
                type="button"
                onClick={() => setAddr(null)}
                disabled={sending}
                data-kb-event="recarga wallet: cambiar wallet"
                className="text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)] underline disabled:opacity-50"
              >
                {t("payments.wallet.change")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {QUICK_USDC.map((u) => (
                <button
                  key={u}
                  type="button"
                  onClick={() => setAmount(u)}
                  data-kb-event="recarga wallet: monto rápido"
                  data-kb-monto={u}
                  className={`rounded-full border px-3 py-1.5 text-sm transition-colors ${
                    amount === u
                      ? "border-[var(--color-primary)] bg-[color-mix(in_srgb,var(--color-primary)_12%,transparent)] text-[var(--color-fg)]"
                      : "border-[var(--color-border)] text-[var(--color-fg-muted)] hover:border-[var(--color-primary)]"
                  }`}
                >
                  {u} USDC
                </button>
              ))}
              <input
                type="number"
                min={0.1}
                step={1}
                value={amount}
                onChange={(e) => setAmount(Number(e.target.value) || 0)}
                className="w-24 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--color-primary)]"
                aria-label={t("payments.wallet.amount_aria")}
              />
            </div>

            <Button size="sm" onClick={send} disabled={sending || amount <= 0} data-kb-event="recarga wallet: enviar usdc">
              <Send size={14} className={sending ? "animate-pulse" : ""} />
              {sending ? t("payments.wallet.sending") : t("payments.wallet.send_button", { amount })}
            </Button>

            {/* Qué se está esperando: la firma en la wallet o la respuesta de la red. */}
            {sending && (
              <p className="text-xs text-[var(--color-fg-muted)] flex items-start gap-2" role="status">
                <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin" aria-hidden />
                {t(step === "submit" ? "payments.wallet.step_submit" : "payments.wallet.step_sign")}
              </p>
            )}
          </div>
        )}

        {rejected && !hash && !pendingTx && (
          <SignatureRejected onRetry={addr ? send : undefined} onDismiss={() => setRejected(false)}>
            {t("payments.wallet.rejected_body")}
          </SignatureRejected>
        )}
        {err && (
          <p className="text-sm text-[var(--color-danger)]" role="alert">
            {err}
          </p>
        )}
      </CardBody>
    </Card>
  );
}
