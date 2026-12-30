/**
 * Seguir una transacción de Stellar que se envió pero no se supo en qué quedó, y esperar con un
 * tope de tiempo. Las lecturas van directo a Horizon (la misma red que usa el panel para armar
 * y enviar): el gateway no tiene hoy una ruta para preguntar por una transacción.
 *
 * La interfaz está en TxStatus.tsx.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { chain } from "@/lib/chain";

/** Cada cuánto se pregunta a la red mientras se espera sola. */
export const TX_POLL_MS = 4_000;
/** Tope de la espera automática: pasado este tiempo se deja de preguntar y se avisa. */
export const TX_WAIT_MS = 60_000;

/**
 * Qué fue de una transacción:
 *   - `success` / `failed`: entró en la red (y salió bien o mal).
 *   - `not_found`: todavía no aparece.
 *   - `expired`: no aparece y su plazo ya pasó, así que ya no puede entrar.
 */
export type TxOutcome = "success" | "failed" | "not_found" | "expired";

async function horizon<T>(path: string): Promise<{ status: number; body: T | null }> {
  const res = await fetch(`${chain.horizonUrl}${path}`, { headers: { Accept: "application/json" } });
  if (res.status === 404) return { status: 404, body: null };
  if (!res.ok) throw new Error(`Horizon ${res.status}`);
  return { status: res.status, body: (await res.json()) as T };
}

/** ¿La red ya cerró un bloque posterior al plazo de la transacción? Entonces ya no puede entrar. */
async function networkPassed(validUntil: number): Promise<boolean> {
  const { body } = await horizon<{ _embedded?: { records?: { closed_at?: string }[] } }>("/ledgers?order=desc&limit=1");
  const closedAt = Date.parse(body?._embedded?.records?.[0]?.closed_at ?? "");
  return Number.isFinite(closedAt) && closedAt / 1000 > validUntil;
}

/**
 * Busca una transacción en la red por su hash. Sirve el hash de la que firmó la persona aunque
 * Kiba haya pagado la comisión; `hash` es entonces el de la que quedó en la red (para el explorador).
 * Lanza si no se pudo preguntar (sin conexión): eso no dice nada de la transacción.
 */
export async function lookupTx(hash: string, validUntil?: number | null): Promise<{ outcome: TxOutcome; hash: string }> {
  // El orden importa: primero se mira si la red ya pasó del plazo y después si la transacción
  // está. Si no está en una red que ya pasó de su plazo, no va a estar nunca.
  const late = validUntil != null && Date.now() / 1000 > validUntil ? await networkPassed(validUntil) : false;
  const { status, body } = await horizon<{ successful?: boolean; hash?: string; fee_bump_transaction?: { hash?: string } }>(
    `/transactions/${encodeURIComponent(hash)}`,
  );
  if (status === 404 || !body) return { outcome: late ? "expired" : "not_found", hash };
  return { outcome: body.successful ? "success" : "failed", hash: body.fee_bump_transaction?.hash ?? body.hash ?? hash };
}

/**
 * USDC que tiene una cuenta, en unidades base (1 USDC = 1e7), leído de Horizon. null si la cuenta
 * todavía no existe en la red o no acepta USDC.
 */
export async function usdcBalanceOf(address: string): Promise<number | null> {
  const { body } = await horizon<{ balances?: { asset_code?: string; asset_issuer?: string; balance?: string }[] }>(
    `/accounts/${encodeURIComponent(address)}`,
  );
  const line = body?.balances?.find((b) => b.asset_code === chain.usdcCode && b.asset_issuer === chain.usdcIssuer);
  return line ? Math.round(Number(line.balance ?? "0") * chain.baseUnitsPerToken) : null;
}

/** Una transacción enviada de la que no se sabe el resultado. */
export interface TxTarget {
  /** `timeout`: la red no la confirmó a tiempo. `connection`: se cortó la conexión al enviarla. */
  reason: "timeout" | "connection";
  /** Hash con el que buscarla en la red. Sin él solo se puede comprobar con `check`. */
  hash: string | null;
  /** Hash para el enlace al explorador, si ya se conoce. */
  explorerHash?: string | null;
  /** Hasta cuándo puede entrar en la red (segundos Unix), si se sabe. */
  validUntil?: number | null;
  /** Otra forma de comprobar (por ejemplo, el estado del depósito en Kiba) cuando no hay hash. */
  check?: () => Promise<TxOutcome>;
}

export type TxPhase =
  /** Preguntando a la red cada pocos segundos, dentro del tope. */
  | "waiting"
  /** Se llegó al tope y sigue sin aparecer: la persona decide cuándo volver a comprobar. */
  | "unconfirmed"
  | "confirmed"
  | "failed"
  | "expired";

export interface TxWatch {
  phase: TxPhase;
  /** Hay una comprobación en curso (pedida por la persona). */
  checking: boolean;
  /** Cuándo se comprobó por última vez con respuesta de la red (ms), o null. */
  checkedAt: number | null;
  /** La última comprobación no se pudo hacer (sin conexión). */
  checkFailed: boolean;
  /** Hash para el explorador: el que respondió la red o, si no, el que se conocía. */
  explorerHash: string | null;
  /** Vuelve a comprobar una vez. */
  check: () => void;
}

const SETTLED: Record<Exclude<TxOutcome, "not_found">, TxPhase> = {
  success: "confirmed",
  failed: "failed",
  expired: "expired",
};

/**
 * Sigue una transacción sin confirmar: pregunta sola durante `TX_WAIT_MS` y después se detiene.
 * `target` debe ser estable (guardado en estado): al cambiar, la espera empieza de nuevo.
 */
export function useTxWatch(target: TxTarget | null): TxWatch {
  const [phase, setPhase] = useState<TxPhase>("waiting");
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [foundHash, setFoundHash] = useState<string | null>(null);
  // Evita que una respuesta vieja (de otra transacción o de un componente ya cerrado) cambie el estado.
  const current = useRef<TxTarget | null>(null);

  const probe = useCallback(async (t: TxTarget): Promise<TxOutcome | null> => {
    try {
      let outcome: TxOutcome = "not_found";
      if (t.hash) {
        const r = await lookupTx(t.hash, t.validUntil);
        outcome = r.outcome;
        if (current.current === t && outcome !== "not_found" && outcome !== "expired") setFoundHash(r.hash);
      }
      // Sin hash, o si la red aún no la muestra, vale la otra forma de comprobar.
      if (outcome === "not_found" && t.check) outcome = await t.check();
      if (current.current !== t) return null;
      setCheckedAt(Date.now());
      setCheckFailed(false);
      if (outcome !== "not_found") setPhase(SETTLED[outcome]);
      return outcome;
    } catch {
      if (current.current === t) setCheckFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    current.current = target;
    setPhase(target && (target.hash || target.check) ? "waiting" : "unconfirmed");
    setChecking(false);
    setCheckedAt(null);
    setCheckFailed(false);
    setFoundHash(null);
    if (!target || !(target.hash || target.check)) return;

    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      const outcome = await probe(target);
      if (stopped || current.current !== target) return;
      if (outcome && outcome !== "not_found") return;
      // Tope de tiempo: se deja de preguntar y la persona ve que sigue sin confirmar.
      if (Date.now() - started >= TX_WAIT_MS) {
        setPhase("unconfirmed");
        return;
      }
      timer = setTimeout(tick, TX_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (current.current === target) current.current = null;
    };
  }, [target, probe]);

  // Cuando pasa el plazo de la transacción se comprueba sola un par de veces más: si ya no puede
  // entrar, la persona lo ve (y puede reintentar) sin tener que pulsar nada.
  const validUntil = target?.validUntil ?? null;
  useEffect(() => {
    if (!target || phase !== "unconfirmed" || validUntil == null || !target.hash) return;
    const timers = [20_000, 60_000]
      .map((after) => validUntil * 1000 + after - Date.now())
      .filter((wait) => wait > 0)
      .map((wait) => setTimeout(() => void probe(target), wait));
    return () => timers.forEach(clearTimeout);
  }, [target, phase, validUntil, probe]);

  const check = useCallback(() => {
    if (!target || checking) return;
    setChecking(true);
    void probe(target).finally(() => {
      if (current.current === target) setChecking(false);
    });
  }, [target, checking, probe]);

  return { phase, checking, checkedAt, checkFailed, explorerHash: foundHash ?? target?.explorerHash ?? null, check };
}

/**
 * Tope de tiempo para una espera que hace otro (por ejemplo, una consulta que se repite).
 * `expired` pasa a true cuando `active` lleva `ms` seguido; `restart` vuelve a contar.
 */
export function useDeadline(active: boolean, ms: number): { expired: boolean; restart: () => void } {
  const [expired, setExpired] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    setExpired(false);
    if (!active) return;
    const id = setTimeout(() => setExpired(true), ms);
    return () => clearTimeout(id);
  }, [active, ms, round]);
  const restart = useCallback(() => setRound((n) => n + 1), []);
  return { expired: active && expired, restart };
}

/** Hora local corta (HH:MM) de un momento en milisegundos. */
export function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
