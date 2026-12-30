/**
 * Piezas que comparten las pantallas de reclamos: el campo de texto con su contador, lo que Kiba
 * guardó de la llamada, la transacción de una decisión y las frases de plazos, motivos y errores.
 *
 * Todo lo que escriben los usuarios, los publicadores y los servicios se pinta como texto.
 */
import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertCircle, ExternalLink, WifiOff } from "lucide-react";
import { ApiError, type CallEvidence, type DecisionTx } from "@/lib/api";
import {
  CLAIM_TEXT_MAX,
  CLAIM_TEXT_MIN,
  checkClaimText,
  claimErrorKey,
  formatCount,
  isClaimCategory,
  publisherNotAsked,
  timeLeft,
  type ClaimFlow,
} from "@/lib/claim-stage";

/** Dónde están publicadas las reglas de arbitraje. En portugués todavía no hay versión: va la de español. */
const RULES_URLS: Record<string, string> = {
  es: "https://github.com/CoKeFish/kiba/blob/main/docs/reglas-de-arbitraje.md",
  en: "https://github.com/CoKeFish/kiba/blob/main/docs/arbitration-rules.md",
};
export const rulesUrl = (lang: string | undefined): string => RULES_URLS[(lang ?? "").slice(0, 2)] ?? RULES_URLS.es;

/** Solo se enlaza lo que es una dirección https: lo demás se muestra sin enlace. */
export const httpsUrl = (url: string | undefined): string | undefined => (url && /^https:\/\//i.test(url) ? url : undefined);

/** Fecha y hora local, corta: «28 dic, 14:05». */
export const claimMoment = (unixS: number, lang: string | undefined): string =>
  new Date(unixS * 1000).toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** El motivo de un reclamo con las palabras de las reglas. Uno anterior al arbitraje no tiene. */
export function categoryText(t: TFunction, category: string | null | undefined): string {
  return isClaimCategory(category) ? t(`claims.category.${category}`) : t("claims.category_none");
}

/**
 * Lo que falta para un plazo, en horas o en minutos, con la frase de quien lo mira: «Te quedan 5
 * horas para responder» al publicador, «quedan 5 horas» en la cola. null si ya pasó.
 */
export function timeLeftText(t: TFunction, base: "publisher_claims.left" | "admin_claims.left", dueAtS: number, nowS: number): string | null {
  const left = timeLeft(dueAtS, nowS);
  if (left.expired) return null;
  return t(`${base}.${left.unit}`, { count: left.count });
}

/** Cómo quedó un reclamo decidido, en una o dos palabras: para la etiqueta. */
export function statusText(t: TFunction, c: { status: string; summaryRejection?: boolean }): string {
  if (c.status === "refunded") return t("claims.status.refunded");
  return t(c.summaryRejection ? "claims.status.rejected_summary" : "claims.status.rejected");
}

/** Cómo se decidió un reclamo, con las palabras de las reglas: devolución total, parcial o rechazo. */
export function outcomeText(
  t: TFunction,
  c: { status: string; refundedBaseUnits: number; amountBaseUnits: number; summaryRejection?: boolean },
  money: (baseUnits: number) => string,
): string {
  if (c.status === "refunded") {
    return c.refundedBaseUnits >= c.amountBaseUnits
      ? t("claims.outcome.refund_full", { amount: money(c.refundedBaseUnits) })
      : t("claims.outcome.refund_partial", { amount: money(c.refundedBaseUnits), total: money(c.amountBaseUnits) });
  }
  return t(c.summaryRejection ? "claims.outcome.rejected_summary" : "claims.outcome.rejected");
}

/** Lo que hizo el publicador con un reclamo, dicho de él. null si no hay nada que decir. */
export function publisherDidText(
  t: TFunction,
  c: {
    status: string;
    category?: string | null;
    publisherResponse?: string | null;
    publisherDueAt?: number | null;
    publisherAmountBaseUnits?: number | null;
    decidedBy?: string | null;
  },
  money: (baseUnits: number) => string,
  nowS: number,
): string | null {
  if (c.decidedBy === "publisher" || c.publisherResponse === "accepted") return t("claims.publisher_did.accepted");
  if (c.publisherResponse === "partial") return t("claims.publisher_did.partial", { amount: money(c.publisherAmountBaseUnits ?? 0) });
  if (c.publisherResponse === "rejected") return t("claims.publisher_did.rejected");
  // Sin etapa del publicador (ninguna cuenta responde por esa llamada, o quien reclama es quien
  // publica) no es que no respondiera: no se le preguntó.
  if (publisherNotAsked(c)) return t("claims.publisher_did.not_asked");
  if (c.publisherResponse === "none") return t("claims.publisher_did.none");
  // Con el plazo vencido y sin marcar todavía, tampoco respondió.
  if (c.publisherResponse == null && c.status === "open" && c.publisherDueAt != null && nowS >= c.publisherDueAt) {
    return t("claims.publisher_did.none");
  }
  return null;
}

/**
 * La frase de un fallo del gateway, en el idioma del panel y por su código. Nunca el texto del
 * gateway, que viene en español.
 */
export function claimErrorText(t: TFunction, lang: string | undefined, flow: ClaimFlow, error: unknown): string {
  const reached = error instanceof ApiError;
  const key = claimErrorKey(flow, { reached, code: reached ? error.code : undefined });
  return t(key, { min: CLAIM_TEXT_MIN, max: formatCount(CLAIM_TEXT_MAX, lang) });
}

export const fieldClass =
  "rounded-md border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-2 py-1.5 text-sm text-[var(--color-fg)] focus:outline-none focus:border-[var(--color-primary)]";
export const labelClass = "block text-xs font-medium text-[var(--color-fg-muted)]";

/**
 * Un texto de 10 a 2.000 caracteres (el reclamo, la respuesta o la explicación de una decisión),
 * con su etiqueta y un contador que cuenta como el gateway.
 */
export function ClaimTextField({
  label,
  value,
  onChange,
  disabled = false,
  rows = 3,
  autoFocus = false,
  placeholder,
  describedBy,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  rows?: number;
  autoFocus?: boolean;
  placeholder?: string;
  /** El id de un mensaje de error que también describe el campo. */
  describedBy?: string;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const lang = i18n.resolvedLanguage;
  const check = checkClaimText(value);
  const max = formatCount(CLAIM_TEXT_MAX, lang);
  const tooLong = !check.ok && check.reason === "too_long";
  // Con el largo bien pero sin una sola letra ni un número: no dice qué pasó.
  const noWords = !check.ok && check.reason === "no_words";
  const wrong = tooLong || noWords;
  const counter =
    check.length === 0
      ? t("claims.text.hint", { min: CLAIM_TEXT_MIN, max })
      : check.ok
        ? t("claims.text.count", { length: formatCount(check.length, lang), max })
        : tooLong
          ? t("claims.text.extra", { count: check.length - CLAIM_TEXT_MAX, max })
          : noWords
            ? t("claims.text.no_words")
            : t("claims.text.missing", { count: CLAIM_TEXT_MIN - check.length, min: CLAIM_TEXT_MIN });

  return (
    <div className="space-y-1">
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={rows}
        readOnly={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-invalid={wrong ? true : undefined}
        aria-describedby={describedBy ? `${id}-count ${describedBy}` : `${id}-count`}
        className={`${fieldClass} block w-full`}
      />
      <p id={`${id}-count`} className={`text-xs ${wrong ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]"}`}>
        {counter}
      </p>
    </div>
  );
}

const preClass =
  "max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[color-mix(in_srgb,var(--color-fg)_3%,white)] p-3 text-left font-mono text-xs text-[var(--color-fg)]";

/** Un texto de la llamada, tal como Kiba lo guardó: texto plano, nunca como HTML. */
function EvidenceText({ label, text }: { label: string; text: string }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <p id={id} className={labelClass}>
        {label}
      </p>
      {/* Con foco para poder recorrerlo con el teclado cuando es más largo que su caja. */}
      <pre className={preClass} tabIndex={0} aria-labelledby={id}>
        {text}
      </pre>
    </div>
  );
}

/**
 * Lo que Kiba guardó de la llamada reclamada (sección 6 de las reglas): lo que se le envió al
 * servicio y lo que respondió, plegado. Avisa si algún texto llegó recortado.
 */
export function CallEvidenceBlock({ call }: { call: CallEvidence | null }) {
  const { t, i18n } = useTranslation();
  if (!call) return <p className="text-xs text-[var(--color-fg-muted)]">{t("claims.call.missing")}</p>;
  const status = ["done", "error", "pending"].includes(call.status) ? t(`claims.call.status.${call.status}`) : call.status;
  return (
    <details className="rounded-md border border-[var(--color-border)] text-left">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{t("claims.call.title")}</summary>
      <div className="space-y-3 border-t border-[var(--color-border)] px-3 py-3">
        <p className="text-xs text-[var(--color-fg-muted)]">
          {t("claims.call.at", { date: claimMoment(call.at, i18n.resolvedLanguage) })} · {status}
        </p>
        <EvidenceText label={t("claims.call.request")} text={call.request} />
        {call.response ? (
          <EvidenceText label={t("claims.call.response")} text={call.response} />
        ) : (
          <p className="text-xs text-[var(--color-fg-muted)]">{t("claims.call.no_response")}</p>
        )}
        {call.error && <EvidenceText label={t("claims.call.error")} text={call.error} />}
        {call.truncated && <p className="text-xs font-medium text-[var(--color-fg)]">{t("claims.call.truncated")}</p>}
      </div>
    </details>
  );
}

/** La transacción propia de una decisión: en la red con su enlace, en camino, o sin transacción. */
export function DecisionTxStatus({ tx }: { tx: DecisionTx }) {
  const { t } = useTranslation();
  const url = tx.status === "anchored" ? httpsUrl(tx.url) : undefined;
  if (url) {
    return (
      // En línea, con el icono pegado a la última palabra: en una columna angosta el texto se parte.
      <a href={url} target="_blank" rel="noopener noreferrer" className="text-[var(--color-primary)] hover:underline">
        {t("claims.tx.anchored")} <ExternalLink size={11} aria-hidden="true" className="inline align-baseline" />
      </a>
    );
  }
  return (
    <span className="text-[var(--color-fg-muted)]">
      {t(tx.status === "anchored" ? "claims.tx.anchored_no_link" : tx.status === "pending" ? "claims.tx.pending" : "claims.tx.none")}
    </span>
  );
}

/** Un texto que escribió una de las partes, plegado bajo su título. */
export function WrittenNote({ title, text }: { title: string; text: string }) {
  return (
    <details className="text-left text-xs">
      <summary className="cursor-pointer text-[var(--color-fg-muted)]">{title}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words text-[var(--color-fg)]">{text}</p>
    </details>
  );
}

/**
 * Lo que una página de reclamos muestra mientras no tiene datos: cargando, sin red, sin permiso
 * o un fallo, con su botón para volver a intentar.
 */
export function LoadState({
  problem,
  loadingText,
  errorText,
  onRetry,
  retrying,
}: {
  problem: "offline" | "forbidden" | "error" | null;
  loadingText: string;
  errorText: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useTranslation();
  if (problem === null) {
    return (
      <div className="flex flex-col items-center gap-3 px-5 py-10 text-center text-sm text-[var(--color-fg-muted)]" aria-busy="true">
        <p>{loadingText}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3 px-5 py-10 text-center text-sm text-[var(--color-fg-muted)]" role="alert">
      {problem === "offline" ? <WifiOff size={20} aria-hidden="true" /> : <AlertCircle size={20} aria-hidden="true" />}
      <p className="max-w-md">
        {problem === "offline" ? t("claims.load.offline") : problem === "forbidden" ? t("claims.load.forbidden") : errorText}
      </p>
      {problem === "forbidden" ? (
        // Un enlace de verdad, con recarga: el panel vuelve a comprobar la sesión al cargar.
        <a href="/login" className={plainButtonClass}>
          {t("claims.load.login")}
        </a>
      ) : (
        <button type="button" className={plainButtonClass} onClick={onRetry} disabled={retrying}>
          {t("claims.load.retry")}
        </button>
      )}
    </div>
  );
}

/** Con datos en pantalla que no se pudieron renovar: se avisa de que pueden no estar al día. */
export function StaleBanner({ offline, onRetry, retrying }: { offline: boolean; onRetry: () => void; retrying: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-[16px] border border-[color-mix(in_srgb,var(--color-warning)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_10%,white)] px-4 py-3 text-sm"
      role="alert"
    >
      {offline ? <WifiOff size={18} aria-hidden="true" /> : <AlertCircle size={18} aria-hidden="true" />}
      <p className="min-w-0 flex-1 basis-60">{t(offline ? "claims.load.offline" : "claims.load.refresh")}</p>
      <button type="button" className={plainButtonClass} onClick={onRetry} disabled={retrying}>
        {t("claims.load.retry")}
      </button>
    </div>
  );
}

export const plainButtonClass =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[var(--color-border-strong)] bg-white px-4 text-[13px] font-bold text-[var(--color-fg)] no-underline disabled:cursor-not-allowed disabled:opacity-55";

/** Un aviso dentro de una tarjeta: algo que quien mira tiene que saber antes de actuar. */
export function Notice({ tone = "warn", children }: { tone?: "warn" | "danger" | "info"; children: ReactNode }) {
  const color = tone === "danger" ? "var(--color-danger)" : tone === "info" ? "var(--color-primary)" : "var(--color-warning)";
  return (
    <p
      className="rounded-md border px-3 py-2 text-left text-sm text-[var(--color-fg)]"
      style={{
        borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
        background: `color-mix(in srgb, ${color} 9%, white)`,
      }}
    >
      {children}
    </p>
  );
}
