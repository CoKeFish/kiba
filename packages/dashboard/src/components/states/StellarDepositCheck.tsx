/**
 * «Ya lo envié · Comprobar»: para cuando la persona envía USDC a una dirección suya desde fuera
 * (otra wallet o un exchange) y quiere saber si llegó.
 *
 * Mira el saldo de la dirección en la red durante un tiempo razonable. Si sube, lo dice; si no,
 * muestra «todavía no vemos tu depósito» con lo que hay que revisar y deja volver a comprobar.
 * El saldo de partida se toma al mostrarse (antes de que la persona envíe nada).
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2 } from "lucide-react";
import { chain } from "@/lib/chain";
import { DepositNotSeen, TxNotice, TxWaiting } from "./TxStatus";
import { usdcBalanceOf } from "./TxWatch";

/** Cada cuánto se mira el saldo mientras se busca. */
const SEARCH_POLL_MS = 5_000;
/** Tope de la búsqueda: un pago en Stellar se confirma en segundos; dos minutos dan margen. */
const SEARCH_MS = 120_000;

const usdc = (baseUnits: number) =>
  (baseUnits / chain.baseUnitsPerToken).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);

interface StellarDepositCheckProps {
  /** Dirección (G…) que recibe el USDC. */
  address: string;
  /** Llegó: para actualizar los saldos que muestra la pantalla. */
  onArrived?: () => void;
  /** Qué hacer ahora que llegó, ya traducido (por ejemplo «pulsa Depositar»). */
  arrivedHint?: string;
}

type Phase = "idle" | "searching" | "arrived" | "not_seen";

export function StellarDepositCheck({ address, onArrived, arrivedHint }: StellarDepositCheckProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("idle");
  const [round, setRound] = useState(0);
  const [gained, setGained] = useState(0);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  // La cuenta no existe en la red o no acepta USDC: ningún envío puede llegarle.
  const [cannotReceive, setCannotReceive] = useState(false);
  // Saldo antes del envío. undefined = todavía no se pudo leer.
  const baseline = useRef<number | undefined>(undefined);
  const arrived = useRef(onArrived);
  arrived.current = onArrived;

  useEffect(() => {
    let alive = true;
    baseline.current = undefined;
    setPhase("idle");
    usdcBalanceOf(address)
      .then((b) => {
        if (alive && baseline.current === undefined) baseline.current = b ?? 0;
      })
      .catch(() => {
        /* se toma en la primera comprobación */
      });
    return () => {
      alive = false;
    };
  }, [address]);

  useEffect(() => {
    if (phase !== "searching") return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      try {
        const read = await usdcBalanceOf(address);
        if (stopped) return;
        const now = read ?? 0;
        setCheckedAt(Date.now());
        setCheckFailed(false);
        setCannotReceive(read === null);
        if (baseline.current === undefined) {
          // No se pudo leer al abrir: se compara desde ahora.
          baseline.current = now;
        } else if (now > baseline.current) {
          setGained(now - baseline.current);
          // Lo que llegue después se cuenta desde aquí.
          baseline.current = now;
          setPhase("arrived");
          arrived.current?.();
          return;
        }
      } catch {
        if (stopped) return;
        setCheckFailed(true);
      }
      // Tope de tiempo: se deja de buscar y se dice qué revisar.
      if (Date.now() - started >= SEARCH_MS) {
        setPhase("not_seen");
        return;
      }
      timer = setTimeout(tick, SEARCH_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [phase, round, address]);

  const search = () => {
    setRound((n) => n + 1);
    setPhase("searching");
  };

  if (phase === "searching") {
    return <TxWaiting label={t("stellar_states.deposit.searching")} hint={t("stellar_states.deposit.searching_hint")} />;
  }

  if (phase === "arrived") {
    return (
      <TxNotice
        tone="success"
        role="status"
        icon={<CheckCircle2 size={18} />}
        title={t("stellar_states.deposit.arrived", { amount: usdc(gained) })}
        actions={
          <button type="button" className="kb-tx__dismiss" onClick={search}>
            {t("stellar_states.deposit.check_another")}
          </button>
        }
      >
        {arrivedHint && <p className="kb-tx__body">{arrivedHint}</p>}
      </TxNotice>
    );
  }

  if (phase === "not_seen") {
    return (
      <DepositNotSeen
        account={address}
        onCheck={search}
        checkedAt={checkedAt}
        checkFailed={checkFailed}
        checks={[
          ...(cannotReceive ? [<strong key="cannot">{t("stellar_states.deposit.check_cannot_receive")}</strong>] : []),
          t("stellar_states.deposit.check_network"),
          t("stellar_states.deposit.check_asset"),
          <>
            {t("stellar_states.deposit.check_address")} <span className="kb-tx__mono">{short(address)}</span>
          </>,
          t("stellar_states.deposit.check_no_memo"),
        ]}
      />
    );
  }

  return (
    <button type="button" className="kb-conn__btn" onClick={search} data-kb-event="estados stellar: ya lo envié, comprobar">
      {t("stellar_states.deposit.sent_check")}
    </button>
  );
}
