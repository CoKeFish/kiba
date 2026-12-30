/**
 * Estados de una operación en Stellar que no salió a la primera. Son tres casos y los tres dicen
 * qué pasó con el dinero y qué puede hacer la persona:
 *
 *   - `SignatureRejected`: no firmó en su wallet. No se envió nada; puede volver a intentarlo.
 *   - `TxTracker`: se envió pero no se supo si entró en la red. Espera con tope de tiempo, luego
 *     «enviada, todavía sin confirmar» con el enlace al explorador y «volver a comprobar».
 *   - `DepositNotSeen`: envió USDC y todavía no se ve. Qué revisar y «volver a comprobar».
 *
 * Van dentro de la tarjeta donde ocurrió la operación (no son pantallas). Las esperas llevan
 * `role="status"`; lo que necesita atención, `role="alert"`.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { CheckCircle2, ClockAlert, ExternalLink, Loader2, PenOff, SearchX, XCircle } from "lucide-react";
import { chain } from "@/lib/chain";
import { clockTime, useTxWatch, type TxPhase, type TxTarget } from "./TxWatch";
import "./states.css";
import "./stellar-states.css";

/** Correo público de ayuda de Kiba (el mismo del Resumen y de la documentación). */
export const SUPPORT_EMAIL = "admin@kiba.tools";

type Tone = "info" | "warning" | "danger" | "success";

interface TxNoticeProps {
  tone: Tone;
  /** "status" para una espera o un aviso; "alert" para algo que necesita atención. */
  role: "status" | "alert";
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  /** Botones: siempre al menos una salida cuando la persona tiene algo que hacer. */
  actions?: ReactNode;
}

/** La caja común de todos los estados. */
export function TxNotice({ tone, role, icon, title, children, actions }: TxNoticeProps) {
  return (
    <div className={`kb-tx kb-tx--${tone}`} role={role}>
      <span className="kb-tx__icon" aria-hidden="true">
        {icon}
      </span>
      <div className="kb-tx__main">
        <strong className="kb-tx__title">{title}</strong>
        {children}
        {actions && <div className="kb-tx__actions">{actions}</div>}
      </div>
    </div>
  );
}

/** Enlace al explorador de Stellar: a la transacción si hay hash; si no, a la cuenta. */
export function ExplorerLink({ hash, account, label }: { hash?: string | null; account?: string | null; label?: string }) {
  const { t } = useTranslation();
  if (!hash && !account) return null;
  return (
    <a
      href={hash ? chain.explorerTx(hash) : chain.explorerAddr(account!)}
      target="_blank"
      rel="noopener noreferrer"
      className="kb-tx__link"
      data-kb-event="estados stellar: abrir el explorador"
    >
      {label ?? t(hash ? "stellar_states.view_tx" : "stellar_states.view_account")}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

/** «Escríbenos a …»: solo donde la persona ya hizo lo que podía hacer. */
function SupportLine({ i18nKey }: { i18nKey: string }) {
  return (
    <p className="kb-tx__meta">
      <Trans
        i18nKey={i18nKey}
        values={{ email: SUPPORT_EMAIL }}
        components={{ a: <a href={`mailto:${SUPPORT_EMAIL}`} className="kb-tx__link" data-kb-event="estados stellar: escribir a soporte" /> }}
      />
    </p>
  );
}

// ─── 1. Firma rechazada ──────────────────────────────────────────────────────

interface SignatureRejectedProps {
  /** Vuelve a pedir la firma con lo que ya estaba escrito. Sin él no se muestra el botón. */
  onRetry?: () => void;
  retryLabel?: string;
  /** Quita el aviso. */
  onDismiss?: () => void;
  /** Texto propio, ya traducido, cuando hay algo más preciso que decir (qué quedó guardado). */
  children?: ReactNode;
}

/**
 * La persona cerró o rechazó la ventana de su wallet. Es una decisión suya, no un fallo: se
 * muestra como aviso, dice que no se envió nada y deja volver a intentarlo.
 */
export function SignatureRejected({ onRetry, retryLabel, onDismiss, children }: SignatureRejectedProps) {
  const { t } = useTranslation();
  return (
    <TxNotice
      tone="warning"
      role="status"
      icon={<PenOff size={18} />}
      title={t("stellar_states.rejected.title")}
      actions={
        (onRetry || onDismiss) && (
          <>
            {onRetry && (
              <button type="button" className="kb-conn__btn" onClick={onRetry} data-kb-event="estados stellar: volver a intentar la firma">
                {retryLabel ?? t("stellar_states.retry")}
              </button>
            )}
            {onDismiss && (
              <button type="button" className="kb-tx__dismiss" onClick={onDismiss}>
                {t("stellar_states.close")}
              </button>
            )}
          </>
        )
      }
    >
      <p className="kb-tx__body">{children ?? t("stellar_states.rejected.body")}</p>
    </TxNotice>
  );
}

// ─── 2. Pago que no se confirma ──────────────────────────────────────────────

/** Espera en curso: un indicador, qué se espera y, si ayuda, cuánto suele tardar. */
export function TxWaiting({ label, hint, children }: { label: string; hint?: string; children?: ReactNode }) {
  return (
    <TxNotice tone="info" role="status" icon={<Loader2 size={18} className="kb-tx__spin" />} title={label}>
      {hint && <p className="kb-tx__body">{hint}</p>}
      {children}
    </TxNotice>
  );
}

interface TxUnconfirmedProps {
  /** `timeout`: la red no confirmó a tiempo. `connection`: se cortó la conexión al enviarla. */
  reason?: "timeout" | "connection";
  /** Título y texto propios, ya traducidos (por ejemplo, para una calificación). */
  title?: string;
  body?: string;
  explorerHash?: string | null;
  /** Cuenta que mostrar en el explorador cuando no hay hash. */
  account?: string | null;
  /** Hasta cuándo puede entrar en la red (segundos Unix), si se sabe. */
  validUntil?: number | null;
  /** Repetir la operación podría pagar dos veces: se advierte. */
  duplicateRisk?: boolean;
  /** Vuelve a comprobar. Sin él no hay botón (no existe forma de comprobar). */
  onCheck?: () => void;
  checking?: boolean;
  /** Última comprobación con respuesta (ms). */
  checkedAt?: number | null;
  checkFailed?: boolean;
  /** Repetir la operación, solo cuando no hay riesgo de duplicarla. */
  onRetry?: () => void;
  retryLabel?: string;
  children?: ReactNode;
}

/** Se llegó al tope de la espera: «enviada, todavía sin confirmar». */
export function TxUnconfirmed({
  reason = "timeout",
  title,
  body,
  explorerHash,
  account,
  validUntil,
  duplicateRisk,
  onCheck,
  checking,
  checkedAt,
  checkFailed,
  onRetry,
  retryLabel,
  children,
}: TxUnconfirmedProps) {
  const { t } = useTranslation();
  const connection = reason === "connection";
  return (
    <TxNotice
      tone="warning"
      role="alert"
      icon={<ClockAlert size={18} />}
      title={title ?? t(connection ? "stellar_states.unconfirmed.title_connection" : "stellar_states.unconfirmed.title")}
      actions={
        (onCheck || onRetry) && (
          <>
            {onCheck && (
              <button type="button" className="kb-conn__btn" onClick={onCheck} disabled={checking} data-kb-event="estados stellar: volver a comprobar la transacción">
                {checking ? t("stellar_states.checking") : t("stellar_states.check")}
              </button>
            )}
            {onRetry && !duplicateRisk && (
              <button type="button" className="kb-tx__dismiss" onClick={onRetry} disabled={checking}>
                {retryLabel ?? t("stellar_states.retry")}
              </button>
            )}
          </>
        )
      }
    >
      <p className="kb-tx__body">
        {body ?? t(connection ? "stellar_states.unconfirmed.body_connection" : "stellar_states.unconfirmed.body")}
      </p>
      {duplicateRisk && <p className="kb-tx__body kb-tx__body--strong">{t("stellar_states.unconfirmed.no_duplicate")}</p>}
      {duplicateRisk && validUntil != null && (
        <p className="kb-tx__body">{t("stellar_states.unconfirmed.valid_until", { time: clockTime(validUntil * 1000) })}</p>
      )}
      {children}
      <ExplorerLink hash={explorerHash} account={account} />
      {/* El resultado de la última comprobación, para que pulsar el botón siempre se note. */}
      {checkFailed ? (
        <p className="kb-tx__meta">{t("stellar_states.check_failed")}</p>
      ) : (
        checkedAt != null && <p className="kb-tx__meta">{t("stellar_states.unconfirmed.checked_at", { time: clockTime(checkedAt) })}</p>
      )}
    </TxNotice>
  );
}

interface TxTrackerProps {
  /** La transacción enviada sin confirmar. Debe ser estable (guardada en estado). */
  target: TxTarget;
  /** Cuenta que mostrar en el explorador mientras no haya enlace a la transacción. */
  account?: string | null;
  /** Repetir la operación podría pagar dos veces. */
  duplicateRisk?: boolean;
  /** Se supo el resultado (una sola vez): para actualizar lo que muestra la pantalla. */
  onSettled?: (phase: Extract<TxPhase, "confirmed" | "failed" | "expired">, explorerHash: string | null) => void;
  /** Repetir la operación: tras un fallo, o sin confirmar cuando no hay riesgo de duplicar. */
  onRetry?: () => void;
  /** Quita el aviso cuando ya se confirmó. */
  onClose?: () => void;
  /** Texto propio, ya traducido, para cuando se confirma (qué se hizo). */
  confirmedBody?: string;
  /** Siguiente paso tras confirmarse, si la operación tenía más de uno. */
  confirmedAction?: { label: string; onClick: () => void };
  /** Avisar de que el panel puede tardar en mostrarlo y a quién escribir si no lo muestra. */
  panelNote?: boolean;
}

/**
 * Sigue una transacción que se envió sin saber el resultado. Mientras espera (con tope) lo dice;
 * pasado el tope, «todavía sin confirmar» con enlace al explorador y «volver a comprobar»; y
 * cuando se sabe, lo que pasó: entró, la red la rechazó o venció sin entrar.
 */
export function TxTracker({
  target,
  account,
  duplicateRisk,
  onSettled,
  onRetry,
  onClose,
  confirmedBody,
  confirmedAction,
  panelNote,
}: TxTrackerProps) {
  const { t } = useTranslation();
  const watch = useTxWatch(target);
  const { phase, explorerHash } = watch;

  const settled = useRef(onSettled);
  settled.current = onSettled;
  const told = useRef<TxTarget | null>(null);
  useEffect(() => {
    if (phase === "waiting" || phase === "unconfirmed" || told.current === target) return;
    told.current = target;
    settled.current?.(phase, explorerHash);
  }, [phase, target, explorerHash]);

  if (phase === "waiting") {
    return (
      <TxWaiting
        label={t(target.reason === "connection" ? "stellar_states.tracking.title_connection" : "stellar_states.tracking.title")}
        hint={t("stellar_states.tracking.hint")}
      >
        {duplicateRisk && <p className="kb-tx__body kb-tx__body--strong">{t("stellar_states.unconfirmed.no_duplicate")}</p>}
      </TxWaiting>
    );
  }

  if (phase === "confirmed") {
    return (
      <TxNotice
        tone="success"
        role="status"
        icon={<CheckCircle2 size={18} />}
        title={t("stellar_states.confirmed.title")}
        actions={
          (confirmedAction || onClose) && (
            <>
              {confirmedAction && (
                <button type="button" className="kb-conn__btn" onClick={confirmedAction.onClick}>
                  {confirmedAction.label}
                </button>
              )}
              {onClose && (
                <button type="button" className="kb-tx__dismiss" onClick={onClose}>
                  {t("stellar_states.close")}
                </button>
              )}
            </>
          )
        }
      >
        <p className="kb-tx__body">{confirmedBody ?? t("stellar_states.confirmed.body")}</p>
        <ExplorerLink hash={explorerHash} account={account} />
        {panelNote && <SupportLine i18nKey="stellar_states.confirmed.panel_note" />}
      </TxNotice>
    );
  }

  if (phase === "failed" || phase === "expired") {
    return (
      <TxNotice
        tone={phase === "failed" ? "danger" : "warning"}
        role="alert"
        icon={<XCircle size={18} />}
        title={t(`stellar_states.${phase}.title`)}
        actions={
          onRetry && (
            <button type="button" className="kb-conn__btn" onClick={onRetry} data-kb-event="estados stellar: volver a intentar tras fallo">
              {t("stellar_states.retry")}
            </button>
          )
        }
      >
        <p className="kb-tx__body">{t(`stellar_states.${phase}.body`)}</p>
        {phase === "failed" && <ExplorerLink hash={explorerHash} />}
      </TxNotice>
    );
  }

  const canCheck = Boolean(target.hash || target.check);
  return (
    <TxUnconfirmed
      reason={target.reason}
      explorerHash={explorerHash}
      account={account}
      validUntil={target.validUntil}
      duplicateRisk={duplicateRisk}
      onCheck={canCheck ? watch.check : undefined}
      checking={watch.checking}
      checkedAt={watch.checkedAt}
      checkFailed={watch.checkFailed}
      onRetry={onRetry}
    />
  );
}

// ─── 3. Depósito que no llega ────────────────────────────────────────────────

interface DepositNotSeenProps {
  /** Lo que hay que revisar, ya traducido: red, activo, memo, dirección… */
  checks: ReactNode[];
  onCheck: () => void;
  checking?: boolean;
  checkedAt?: number | null;
  checkFailed?: boolean;
  /** Dirección que recibe, para verla en el explorador. */
  account?: string | null;
  /** Título y texto propios, ya traducidos, en lugar de los generales. */
  title?: string;
  body?: string;
  children?: ReactNode;
}

/** Se buscó el depósito un tiempo razonable y no apareció: qué revisar y cómo volver a comprobar. */
export function DepositNotSeen({ checks, onCheck, checking, checkedAt, checkFailed, account, title, body, children }: DepositNotSeenProps) {
  const { t } = useTranslation();
  return (
    <TxNotice
      tone="warning"
      role="alert"
      icon={<SearchX size={18} />}
      title={title ?? t("stellar_states.deposit.not_seen_title")}
      actions={
        <button type="button" className="kb-conn__btn" onClick={onCheck} disabled={checking} data-kb-event="estados stellar: volver a comprobar el depósito">
          {checking ? t("stellar_states.checking") : t("stellar_states.check")}
        </button>
      }
    >
      <p className="kb-tx__body">{body ?? t("stellar_states.deposit.not_seen_body")}</p>
      {checks.length > 0 && (
        <ul className="kb-tx__list">
          {checks.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      )}
      {children}
      <ExplorerLink account={account} label={t("stellar_states.deposit.view_account")} />
      {checkFailed ? (
        <p className="kb-tx__meta">{t("stellar_states.check_failed")}</p>
      ) : (
        checkedAt != null && <p className="kb-tx__meta">{t("stellar_states.deposit.checked_at", { time: clockTime(checkedAt) })}</p>
      )}
      <SupportLine i18nKey="stellar_states.deposit.support" />
    </TxNotice>
  );
}
