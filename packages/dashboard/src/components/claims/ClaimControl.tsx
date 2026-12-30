/**
 * Reclamo de una llamada del historial.
 *
 * Mientras la ganancia de esa llamada no se haya liberado al publicador, la persona puede
 * reclamarla: escoge uno de los cuatro motivos de las reglas y cuenta qué pasó. Después muestra en
 * qué va el reclamo: esperando al publicador, en revisión de Kiba, o cómo se decidió.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ApiError, type Claim, type ClaimInfo, type DecisionTx } from "@/lib/api";
import { CLAIM_CATEGORIES, STALE_CLAIM_CODES, checkClaimText, claimStage, isClaimCategory, type ClaimCategory } from "@/lib/claim-stage";
import { formatUsd, lamportsToUsd } from "@/lib/format";
import { useSessionLost } from "@/lib/page-state";
import {
  ClaimTextField,
  DecisionTxStatus,
  WrittenNote,
  claimErrorText,
  claimMoment,
  fieldClass,
  labelClass,
  outcomeText,
  publisherDidText,
  statusText,
} from "@/components/claims/ClaimParts";

const usd = (baseUnits: number) => formatUsd(lamportsToUsd(baseUnits));

export function ClaimControl({
  transactionId,
  info,
  now,
  decisionTxs,
}: {
  transactionId: number;
  info: ClaimInfo | undefined;
  /** La hora de ahora (unix s), para saber si el plazo del publicador sigue corriendo. */
  now?: number;
  /** La transacción de cada decisión, por número de reclamo: llega con la lista de reclamos de la cuenta. */
  decisionTxs?: ReadonlyMap<number, DecisionTx>;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const sessionLost = useSessionLost();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<ClaimCategory | "">("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  // El reclamo recién presentado, tal como lo devolvió el gateway: se muestra sin esperar a que
  // llegue otra vez la lista.
  const [sent, setSent] = useState<Claim | null>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const focusStatus = useRef(false);

  const claim = info?.claim ?? sent;

  // Al cancelar, el formulario desaparece: el foco vuelve al botón que lo abrió.
  useEffect(() => {
    if (wasOpen.current && !open && !claim) openButton.current?.focus();
    wasOpen.current = open;
  }, [open, claim]);

  // Al enviar, el foco pasa a cómo quedó el reclamo, para que se lea.
  useEffect(() => {
    if (!claim || !focusStatus.current) return;
    focusStatus.current = false;
    status.current?.focus();
  }, [claim]);

  const send = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Enviando…».
    networkMode: "always",
    mutationFn: (v: { category: ClaimCategory; reason: string }) => api.createClaim(transactionId, v.category, v.reason),
    onMutate: () => setError(null),
    onSuccess: (created) => {
      focusStatus.current = true;
      setSent(created);
      setOpen(false);
      setReason("");
      setCategory("");
      void qc.invalidateQueries({ queryKey: ["claims-info"] });
    },
    onError: (e: Error) => {
      if (sessionLost(e)) return;
      setError(claimErrorText(t, i18n.resolvedLanguage, "file", e));
      // Sin respuesta no se sabe si el reclamo entró; y hay errores que dicen que esta fila ya no
      // está al día (ya se reclamó, el plazo pasó). En los dos casos se vuelve a pedir.
      const code = e instanceof ApiError ? e.code : undefined;
      if (!(e instanceof ApiError) || (code && STALE_CLAIM_CODES.includes(code))) {
        void qc.invalidateQueries({ queryKey: ["claims-info"] });
      }
    },
  });

  if (claim) {
    return <ClaimStatus claim={claim} now={now ?? Math.floor(Date.now() / 1000)} decisionTx={decisionTxs?.get(Number(claim.id))} focusRef={status} />;
  }

  if (!info) return <span className="text-xs text-[var(--color-fg-muted)]">—</span>;

  if (!info.claimable) {
    return (
      <span className="text-xs text-[var(--color-fg-muted)]">
        {t(info.why === "license_purchase" ? "claims.license_purchase" : "claims.window_closed")}
      </span>
    );
  }

  if (!open) {
    return (
      <div className="space-y-1">
        <Button
          size="sm"
          variant="subtle"
          ref={openButton}
          onClick={() => {
            setError(null);
            setOpen(true);
          }}
          data-kb-event="reclamos: abrir formulario de reclamo"
        >
          {t("claims.claim")}
        </Button>
        {info.until && (
          <div className="text-xs text-[var(--color-fg-muted)]">
            {t("claims.until", { date: claimMoment(info.until, i18n.resolvedLanguage) })}
          </div>
        )}
      </div>
    );
  }

  const text = checkClaimText(reason);
  const ready = category !== "" && text.ok;
  const errorId = `${id}-error`;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (send.isPending || category === "" || !text.ok) return;
    send.mutate({ category, reason: text.text });
  }

  return (
    <form className="w-64 max-w-full min-w-0 space-y-2 text-left" onSubmit={submit} noValidate>
      <div className="space-y-1">
        <label htmlFor={`${id}-category`} className={labelClass}>
          {t("claims.category_label")}
        </label>
        <select
          id={`${id}-category`}
          value={category}
          onChange={(e) => {
            setCategory(isClaimCategory(e.target.value) ? e.target.value : "");
            setError(null);
          }}
          disabled={send.isPending}
          required
          autoFocus
          aria-describedby={category ? `${id}-example` : undefined}
          className={`${fieldClass} block w-full`}
        >
          <option value="" disabled>
            {t("claims.category_placeholder")}
          </option>
          {CLAIM_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {t(`claims.category.${c}`)}
            </option>
          ))}
        </select>
        {category && (
          <p id={`${id}-example`} className="text-xs text-[var(--color-fg-muted)]">
            {t("claims.example", { example: t(`claims.category_example.${category}`) })}
          </p>
        )}
      </div>
      <ClaimTextField
        label={t("claims.reason_label")}
        value={reason}
        onChange={(v) => {
          setReason(v);
          setError(null);
        }}
        disabled={send.isPending}
        placeholder={t("claims.reason_placeholder")}
        describedBy={error ? errorId : undefined}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" type="submit" disabled={send.isPending || !ready} data-kb-event="reclamos: enviar reclamo">
          {send.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {send.isPending ? t("claims.sending") : t("claims.send")}
        </Button>
        <button type="button" className="text-xs underline disabled:opacity-55" onClick={() => setOpen(false)} disabled={send.isPending}>
          {t("claims.cancel")}
        </button>
      </div>
      {error && (
        <p className="text-xs text-[var(--color-danger)]" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </form>
  );
}

/** En qué va un reclamo ya presentado, con palabras claras. */
function ClaimStatus({
  claim: c,
  now,
  decisionTx,
  focusRef,
}: {
  claim: Claim;
  now: number;
  decisionTx: DecisionTx | undefined;
  focusRef: RefObject<HTMLDivElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.resolvedLanguage;
  // `/v1/claims/info` no dice la etapa: sale de los campos del reclamo.
  const stage = claimStage(c, now);
  const publisherLine = publisherDidText(t, c, usd, now);
  const muted = "text-xs text-[var(--color-fg-muted)]";

  return (
    <div className="max-w-64 space-y-1 focus:outline-none" tabIndex={-1} ref={focusRef}>
      {stage === "publisher" && (
        <>
          <Badge tone="warning" className="whitespace-nowrap">
            {t("claims.stage.publisher")}
          </Badge>
          {c.publisherDueAt != null && <div className={muted}>{t("claims.until", { date: claimMoment(c.publisherDueAt, lang) })}</div>}
        </>
      )}

      {stage === "kiba" && (
        <>
          <Badge tone="info" className="whitespace-nowrap">
            {t("claims.stage.kiba")}
          </Badge>
          {c.kibaDueAt != null &&
            (now > c.kibaDueAt ? (
              <div className="text-xs text-[var(--color-fg)]">{t("claims.kiba_overdue", { date: claimMoment(c.kibaDueAt, lang) })}</div>
            ) : (
              <div className={muted}>{t("claims.until", { date: claimMoment(c.kibaDueAt, lang) })}</div>
            ))}
        </>
      )}

      {stage === "decided" && (
        <>
          <Badge tone={c.status === "refunded" ? "success" : "neutral"} className="whitespace-nowrap">
            {statusText(t, c)}
          </Badge>
          {c.status === "refunded" && <div className="text-xs text-[var(--color-fg)]">{outcomeText(t, c, usd)}</div>}
        </>
      )}

      {publisherLine && <div className={muted}>{publisherLine}</div>}
      {c.publisherNote && <WrittenNote title={t("claims.publisher_note")} text={c.publisherNote} />}

      {/* Cuando lo aceptó el publicador, la explicación que guarda el gateway es una frase fija: ya está dicha arriba. */}
      {stage === "decided" && c.decidedBy !== "publisher" && c.note && (
        <div className="text-xs">
          <span className="text-[var(--color-fg-muted)]">{t("claims.decision_note")}: </span>
          <span className="whitespace-pre-wrap break-words">{c.note}</span>
        </div>
      )}

      {/* La transacción propia de la decisión, que la deja anotada en Stellar. */}
      {stage === "decided" && decisionTx && (
        <div className="text-xs">
          <span className="text-[var(--color-fg-muted)]">{t("claims.tx.label")}: </span>
          <DecisionTxStatus tx={decisionTx} />
        </div>
      )}

      <div className={muted}>
        {t("claims.number", { id: c.id })}
        {stage === "decided" && (
          <>
            {" · "}
            <Link to="/arbitration" className="text-[var(--color-primary)] hover:underline">
              {t("claims.public_record")}
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
