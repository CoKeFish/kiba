/**
 * Depósito retirable: el usuario deja en un canal de pago de Stellar lo que quiera gastar.
 *
 * El depósito sigue siendo suyo: Kiba solo cobra lo consumido. Depositar, recargar y el retiro
 * con espera los firma el usuario con su wallet (Privy o externa); retirar liquida el canal y
 * devuelve el resto a la wallet en la misma transacción. Las transacciones las arma el gateway.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ArrowDownToLine, ArrowUpFromLine, CheckCircle2, ExternalLink, Loader2, PiggyBank } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { StellarDepositCheck } from "@/components/states/StellarDepositCheck";
import { SignatureRejected, TxTracker } from "@/components/states/TxStatus";
import type { TxOutcome, TxTarget } from "@/components/states/TxWatch";
import { api, type ChannelStatus, type PreparedTx } from "@/lib/api";
import { chain } from "@/lib/chain";
import { asUnconfirmed, isSignatureRejected, submitTracked, TxUnconfirmedError } from "@/lib/wallet-errors";
import { Alert, CopyButton, failureText, toTxTarget, truncate, usdc, type PayWalletSigner } from "./PayWalletBody";

type Step = "login" | "account" | "trustline" | "open" | "topup" | "liquidate" | "close_start" | "refund";
type Confirm = null | "withdraw" | "exit";
type ChannelState = NonNullable<ChannelStatus["channel"]>["state"];
/** Lo último que se intentó, para poder repetirlo con lo que haya escrito ahora. */
type Action =
  | { kind: "open"; external: boolean }
  | { kind: "topup" }
  | { kind: "liquidate"; from: ChannelState }
  | { kind: "exit" }
  | { kind: "refund" };
/** Una transacción enviada de la que no se sabe el resultado, y de qué operación era. */
type Pending = { target: TxTarget; action: Action; txKind: string | null };

const inputClass =
  "w-40 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--color-primary)]";

export function DepositCard({ privy, external }: { privy: PayWalletSigner | null; external: PayWalletSigner }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: st } = useQuery({ queryKey: ["channel"], queryFn: api.channel, refetchInterval: 15_000 });
  const [step, setStep] = useState<Step | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fundAddress, setFundAddress] = useState<string | null>(null);
  const [done, setDone] = useState<{ text: string; hash?: string } | null>(null);
  const [amount, setAmount] = useState("");
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  // Ya firmada: lo que se espera es a la red, no a la persona.
  const [sending, setSending] = useState(false);
  // La persona cerró o rechazó la ventana de su wallet: no se envió lo que iba a firmar.
  const [rejected, setRejected] = useState(false);
  const [last, setLast] = useState<Action | null>(null);
  const [pendingTx, setPendingTx] = useState<Pending | null>(null);

  if (!st?.enabled) return null;
  const ch = st.channel;
  const live = ch && ch.state !== "closed" ? ch : null;
  const signer = live ? (live.kind === "privy" && privy ? privy : external) : null;
  // Mientras no se sepa en qué quedó una transacción, no se deja hacer otra: podría duplicarse.
  const busy = step !== null || pendingTx !== null;
  const refundReady = live?.state === "closing" && live.refundAt !== null && live.refundAt <= Date.now() / 1000;
  // Sin uso, el depósito se devuelve a la wallet: se avisa en los últimos días.
  const idleSoon =
    live?.state === "open" &&
    live.idleReturnAt !== null &&
    live.idleReturnAt - Date.now() / 1000 < st.idleNoticeDays * 86_400;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["channel"] });
    qc.invalidateQueries({ queryKey: ["spend"] });
    qc.invalidateQueries({ queryKey: ["balance"] });
  };

  /** Sin hash que buscar en la red, el retiro que envía Kiba se comprueba con el estado del depósito. */
  const liquidationCheck = async (from: ChannelState): Promise<TxOutcome> => {
    const fresh = await qc.fetchQuery({ queryKey: ["channel"], queryFn: api.channel, staleTime: 0 });
    const now = fresh.channel?.state;
    return now === "closed" || (now === "closing" && from === "open") ? "success" : "not_found";
  };

  const run = async (action: Action, fn: () => Promise<{ text: string; hash?: string } | void>) => {
    setErr(null);
    setDone(null);
    setFundAddress(null);
    setRejected(false);
    setLast(action);
    try {
      const r = await fn();
      if (r) setDone(r);
    } catch (e) {
      if (isSignatureRejected(e)) {
        setRejected(true);
      } else if (e instanceof TxUnconfirmedError) {
        // Pudo entrar en la red: se sigue antes de dejar repetirla.
        const target = toTxTarget(e);
        if (action.kind === "liquidate") target.check = () => liquidationCheck(action.from);
        setPendingTx({ target, action, txKind: e.kind });
      } else {
        setErr(failureText(e, t));
      }
    } finally {
      setStep(null);
      setSending(false);
      setConfirm(null);
      refresh();
    }
  };

  const signAndSend = async (s: PayWalletSigner, tx: PreparedTx, address: string) => {
    const signed = await s.sign(tx, address);
    // Ya está firmada: lo que queda es esperar a la red.
    setSending(true);
    try {
      return await submitTracked(() => api.spendSubmit(signed), tx);
    } finally {
      setSending(false);
    }
  };

  /** Monto escrito por el usuario, en USDC. Vacío = el mínimo. */
  const parsedAmount = (fallback: number) => {
    const n = amount.trim() === "" ? fallback : Number(amount);
    if (!(n > 0)) throw new Error(t("deposit.err_amount"));
    return n;
  };

  const open = (s: PayWalletSigner) =>
    run({ kind: "open", external: s.kind === "external" }, async () => {
      const n = parsedAmount(st.minDepositBaseUnits / 1e7);
      setStep("login");
      const address = await s.address();
      setStep("account");
      const a = await api.spendActivate(address, s.kind);
      if (!a.ready && a.tx) {
        setStep("trustline");
        await signAndSend(s, a.tx, address);
      }
      setStep("open");
      let p;
      try {
        p = await api.channelOpen({ address, amount: n, kind: s.kind });
      } catch (e) {
        // Wallet recién creada o sin fondos: mostrar adónde enviar el USDC.
        setFundAddress(address);
        throw e;
      }
      const r = await signAndSend(s, p, address);
      setAmount("");
      return { text: t("deposit.opened"), hash: r.hash };
    });

  const topUp = () =>
    run({ kind: "topup" }, async () => {
      if (!signer || !live) return;
      const n = parsedAmount(0);
      setStep("topup");
      const r = await signAndSend(signer, await api.channelTopUp(n), live.address);
      setAmount("");
      setTopUpOpen(false);
      return { text: t("deposit.topped"), hash: r.hash };
    });

  const liquidate = () =>
    run({ kind: "liquidate", from: live?.state ?? "open" }, async () => {
      setStep("liquidate");
      // Este retiro lo envía Kiba en una sola petición: si se corta, no se sabe si salió.
      const r = await api.channelLiquidate().catch((e) => {
        throw asUnconfirmed(e) ?? e;
      });
      return {
        text: t("deposit.liquidated", { amount: usdc(r.refundedBaseUnits), paid: usdc(r.paidBaseUnits) }),
        hash: r.hash,
      };
    });

  const exitStart = () =>
    run({ kind: "exit" }, async () => {
      if (!signer || !live) return;
      setStep("close_start");
      const r = await signAndSend(signer, await api.channelCloseStart(), live.address);
      return { text: t("deposit.exit_started"), hash: r.hash };
    });

  const refund = () =>
    run({ kind: "refund" }, async () => {
      if (!signer || !live) return;
      setStep("refund");
      const p = await api.channelRefund();
      const r = await signAndSend(signer, p, live.address);
      return { text: t("deposit.refunded", { amount: usdc(p.amountBaseUnits) }), hash: r.hash };
    });

  /** Repite una operación con lo que haya escrito ahora (el monto no se pierde). */
  const repeat = (a: Action) => {
    if (a.kind === "open") void open(a.external ? external : (privy ?? external));
    else if (a.kind === "topup") void topUp();
    else if (a.kind === "liquidate") void liquidate();
    else if (a.kind === "exit") void exitStart();
    else void refund();
  };

  const waitText = (ledgers: number) => {
    const mins = Math.round((ledgers * 5) / 60);
    return mins >= 120 ? t("deposit.wait_h", { n: Math.round(mins / 60) }) : t("deposit.wait_min", { n: Math.max(1, mins) });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 flex-wrap">
          <PiggyBank size={16} className="text-[var(--color-primary)]" />
          {t("deposit.title")}
          {live && (
            <Badge tone={live.state === "open" ? "success" : "neutral"}>{t(`deposit.state.${live.state}`)}</Badge>
          )}
        </CardTitle>
        <CardDescription>{t("deposit.description")}</CardDescription>
      </CardHeader>
      <CardBody className="space-y-4">
        {!live ? (
          <div className="space-y-4">
            {ch?.state === "closed" && (
              <p className="text-xs text-[var(--color-fg-muted)]">
                {t(ch.closedReason === "idle" ? "deposit.last_closed_idle" : "deposit.last_closed")}
              </p>
            )}
            <ul className="text-sm text-[var(--color-fg-muted)] list-disc pl-5 space-y-1">
              <li>{t("deposit.point_yours")}</li>
              <li>{t("deposit.point_pay_used")}</li>
              <li>{t("deposit.point_withdraw")}</li>
              <li>{t("deposit.point_no_xlm")}</li>
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="deposit-amount"
                type="number"
                min={st.minDepositBaseUnits / 1e7}
                step="0.5"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder={String(st.minDepositBaseUnits / 1e7)}
                className={inputClass}
                aria-label={t("deposit.amount_label")}
              />
              <span className="text-xs text-[var(--color-fg-muted)]">USDC</span>
              <Button size="sm" onClick={() => open(privy ?? external)} disabled={busy} data-kb-event="depósito: depositar">
                <ArrowDownToLine size={14} />
                {t("deposit.open")}
              </Button>
            </div>
            <p className="text-xs text-[var(--color-fg-muted)]">
              {t("deposit.min_hint", { amount: usdc(st.minDepositBaseUnits) })}
            </p>
            {privy && (
              <button
                type="button"
                onClick={() => open(external)}
                disabled={busy}
                data-kb-event="depósito: depositar con wallet propia"
                className="text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] underline disabled:opacity-50"
              >
                {t("paywallet.use_external")}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)] flex-wrap">
              <span>{live.kind === "privy" ? t("paywallet.kind_privy") : t("paywallet.kind_external")}</span>
              <a
                href={chain.explorerAddr(live.address)}
                target="_blank"
                rel="noreferrer"
                className="font-mono hover:underline inline-flex items-center gap-1"
              >
                {truncate(live.address)} <ExternalLink size={11} />
              </a>
            </div>

            <dl className="grid grid-cols-3 gap-3 text-sm">
              <Figure label={t("deposit.available")} value={usdc(live.availableBaseUnits)} strong />
              <Figure label={t("deposit.deposited")} value={usdc(live.depositedBaseUnits)} />
              <Figure label={t("deposit.spent")} value={usdc(live.spentBaseUnits)} />
            </dl>

            {idleSoon && (
              <Alert tone="warning">
                {t("deposit.idle_hint", { date: format(new Date(live.idleReturnAt! * 1000), "MMM d") })}
              </Alert>
            )}

            {live.state === "closing" && live.refundAt !== null && (
              <Alert tone="warning">
                {refundReady
                  ? t("deposit.closing_ready")
                  : t("deposit.closing_hint", { date: format(new Date(live.refundAt * 1000), "MMM d, HH:mm") })}
              </Alert>
            )}

            <div className="flex flex-wrap gap-2 items-center">
              {live.state === "open" && (
                <Button size="sm" variant={topUpOpen ? "default" : "subtle"} onClick={() => setTopUpOpen(!topUpOpen)} disabled={busy} data-kb-event="depósito: abrir recarga">
                  <ArrowDownToLine size={14} />
                  {t("deposit.topup")}
                </Button>
              )}
              {live.state !== "liquidating" && (
                <Button size="sm" variant={confirm === "withdraw" ? "default" : "subtle"} onClick={() => setConfirm("withdraw")} disabled={busy} data-kb-event="depósito: retirar">
                  <ArrowUpFromLine size={14} />
                  {t("deposit.withdraw")}
                </Button>
              )}
              {refundReady && (
                <Button size="sm" variant="subtle" onClick={refund} disabled={busy} data-kb-event="depósito: retirar lo que queda">
                  {t("deposit.refund")}
                </Button>
              )}
              {live.state === "open" && (
                <button
                  type="button"
                  onClick={() => setConfirm("exit")}
                  disabled={busy}
                  data-kb-event="depósito: retirar sin pasar por kiba"
                  className="text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] underline disabled:opacity-50"
                >
                  {t("deposit.exit")}
                </button>
              )}
            </div>

            {topUpOpen && live.state === "open" && (
              <div className="rounded-md border border-[var(--color-border)] p-4 flex flex-wrap items-center gap-2">
                <input
                  id="deposit-topup-amount"
                  type="number"
                  min={0}
                  step="0.5"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className={inputClass}
                  aria-label={t("deposit.amount_label")}
                />
                <span className="text-xs text-[var(--color-fg-muted)]">USDC</span>
                <Button size="sm" onClick={topUp} disabled={busy || !(Number(amount) > 0)} data-kb-event="depósito: recargar">
                  {t("deposit.topup")}
                </Button>
              </div>
            )}

            {confirm === "withdraw" && (
              <div className="rounded-md border border-[var(--color-border)] p-4 space-y-3 text-sm">
                <p>
                  {t("deposit.withdraw_confirm", {
                    spent: usdc(Math.max(0, live.spentBaseUnits - live.settledBaseUnits)),
                    amount: usdc(live.availableBaseUnits),
                  })}
                </p>
                <div className="flex gap-2 items-center">
                  <Button size="sm" onClick={liquidate} disabled={busy} data-kb-event="depósito: confirmar retiro">
                    {t("deposit.withdraw_yes")}
                  </Button>
                  <button type="button" className="text-xs underline" onClick={() => setConfirm(null)}>
                    {t("paywallet.cancel")}
                  </button>
                </div>
              </div>
            )}

            {confirm === "exit" && (
              <div className="rounded-md border border-[var(--color-border)] p-4 space-y-3 text-sm">
                <p>{t("deposit.exit_hint", { wait: waitText(live.waitLedgers) })}</p>
                <div className="flex gap-2 items-center">
                  <Button size="sm" variant="subtle" onClick={exitStart} disabled={busy} data-kb-event="depósito: confirmar retiro sin kiba">
                    {t("deposit.exit_yes")}
                  </Button>
                  <button type="button" className="text-xs underline" onClick={() => setConfirm(null)}>
                    {t("paywallet.cancel")}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {ch && st.moves.length > 0 && <Moves moves={st.moves} />}

        {step && (
          <p className="text-sm text-[var(--color-fg-muted)] flex items-start gap-2" role="status">
            <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin" aria-hidden />
            <span>
              {sending ? t("paywallet.step.sending") : t(`deposit.step.${step}`)}
              {(sending || step === "liquidate") && <span className="block text-xs">{t("paywallet.step_sending_hint")}</span>}
            </span>
          </p>
        )}
        {rejected && !step && last && (
          <SignatureRejected onRetry={() => repeat(last)} onDismiss={() => setRejected(false)}>
            {t("deposit.rejected_body")}
          </SignatureRejected>
        )}
        {pendingTx && (
          <TxTracker
            target={pendingTx.target}
            account={live?.address}
            // Depositar o recargar dos veces sí mueve dinero dos veces; pedir un retiro dos veces, no.
            duplicateRisk={pendingTx.action.kind === "open" || pendingTx.action.kind === "topup"}
            confirmedBody={pendingTx.txKind === "trustline" ? t("deposit.confirmed_trustline") : undefined}
            confirmedAction={
              pendingTx.txKind === "trustline"
                ? {
                    label: t("deposit.confirmed_continue"),
                    onClick: () => {
                      const a = pendingTx.action;
                      setPendingTx(null);
                      repeat(a);
                    },
                  }
                : undefined
            }
            panelNote={pendingTx.txKind !== "trustline"}
            onSettled={refresh}
            onRetry={() => {
              const a = pendingTx.action;
              setPendingTx(null);
              repeat(a);
            }}
            onClose={() => setPendingTx(null)}
          />
        )}
        {done && (
          <p className="text-sm inline-flex items-center gap-2 flex-wrap text-[var(--color-success)]" role="status">
            <CheckCircle2 size={16} />
            {done.text}
            {done.hash && (
              <a href={chain.explorerTx(done.hash)} target="_blank" rel="noreferrer" className="text-xs text-[var(--color-primary)] hover:underline inline-flex items-center gap-1">
                {t("paywallet.view_tx")} <ExternalLink size={11} />
              </a>
            )}
          </p>
        )}
        {err && <Alert tone="danger">{err}</Alert>}
        {fundAddress && (
          <div className="rounded-md border border-[var(--color-border)] p-3 text-sm space-y-2">
            <p>{t("deposit.need_usdc")}</p>
            <p className="font-mono text-xs break-all">{fundAddress}</p>
            <CopyButton value={fundAddress} label={t("paywallet.copy_address")} />
            {/* Tras enviar el USDC desde fuera: comprobar si llegó y, si no, qué revisar. */}
            <StellarDepositCheck address={fundAddress} onArrived={refresh} arrivedHint={t("deposit.fund_arrived")} />
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function Figure({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-[var(--color-fg-muted)]">{label}</dt>
      <dd className={`tabular-nums ${strong ? "text-lg font-semibold" : ""}`}>{value}</dd>
    </div>
  );
}

function Moves({ moves }: { moves: ChannelStatus["moves"] }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      <p className="text-xs text-[var(--color-fg-muted)]">{t("deposit.moves")}</p>
      <ul className="text-xs divide-y divide-[var(--color-border)]">
        {moves.map((m, i) => (
          <li key={`${m.txHash}-${m.kind}-${i}`} className="py-1.5 flex items-center gap-2 flex-wrap">
            <span className="min-w-28">{t(`deposit.move.${m.kind}`)}</span>
            <span className="tabular-nums">{m.kind === "close_start" ? "" : `${usdc(m.amount)} USDC`}</span>
            <span className="text-[var(--color-fg-muted)] ml-auto">{format(new Date(m.createdAt * 1000), "MMM d, HH:mm")}</span>
            {m.txHash && (
              <a href={chain.explorerTx(m.txHash)} target="_blank" rel="noreferrer" className="text-[var(--color-primary)] hover:underline inline-flex items-center gap-1">
                {t("paywallet.view_tx")} <ExternalLink size={11} />
              </a>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
