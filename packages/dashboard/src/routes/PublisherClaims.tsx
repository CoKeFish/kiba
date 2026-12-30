/**
 * Reclamos recibidos: la bandeja del publicador.
 *
 * Cada reclamo de una llamada a uno de sus servicios aparece aquí con el motivo, lo que escribió
 * quien reclama y lo que Kiba guardó de la llamada. El publicador tiene un plazo para responder,
 * una sola vez: aceptar la devolución total (que decide el reclamo en el momento), proponer una
 * devolución parcial o no aceptar. Si no responde, el reclamo se decide con lo que envió el usuario.
 *
 * Nada de lo que llega dice quién reclama. Las reglas están en el gateway (arbitration.ts).
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ApiError, type ClaimResponseBody, type PublisherClaim } from "@/lib/api";
import { STALE_CLAIM_CODES, checkClaimText, formatUsdc, parseUsdcAmount } from "@/lib/claim-stage";
import { loadProblem, useNowSeconds, useOffline, useSessionLost } from "@/lib/page-state";
import { serviceToName } from "@/lib/serviceNames";
import {
  CallEvidenceBlock,
  ClaimTextField,
  DecisionTxStatus,
  LoadState,
  StaleBanner,
  WrittenNote,
  categoryText,
  claimErrorText,
  claimMoment,
  fieldClass,
  labelClass,
  outcomeText,
  rulesUrl,
  statusText,
  timeLeftText,
} from "@/components/claims/ClaimParts";
import "./publisher/publisher.css";

/** Un doble clic sobre «Aceptar la devolución total» no cuenta como confirmación: hay que esperar esto. */
const CONFIRM_GUARD_MS = 500;

const usdc = (baseUnits: number) => `${formatUsdc(baseUnits)} USDC`;

type Option = "accept" | "partial" | "reject";

export default function PublisherClaims() {
  const { t, i18n } = useTranslation();
  const now = useNowSeconds();
  const offline = useOffline();
  const sessionLost = useSessionLost();
  const { data, error, isError, isFetching, refetch } = useQuery({
    queryKey: ["publisher-claims"],
    queryFn: api.publisherClaims,
    // Un reclamo nuevo, o un plazo que vence, tiene que verse sin recargar.
    refetchInterval: 30_000,
    staleTime: 0,
    refetchOnMount: "always",
  });
  // Las horas del plazo las fijan las reglas: se piden, y si no llegan vale lo publicado.
  const { data: rules } = useQuery({ queryKey: ["arbitration-rules"], queryFn: api.arbitrationRules, staleTime: Infinity, retry: false });
  // Lo último que pasó, para quien usa lector de pantalla. La región está siempre en la página.
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    if (isError) sessionLost(error);
  }, [isError, error, sessionLost]);

  const head = (
    <header className="pub-head">
      <div className="pub-head__copy">
        <h1 className="pub-title">{t("publisher_claims.title")}</h1>
        <p className="pub-subtitle">{t("publisher_claims.subtitle", { hours: rules?.publisherResponseHours ?? 48 })}</p>
      </div>
      <div className="pub-actions flex-wrap">
        <a href={rulesUrl(i18n.resolvedLanguage)} target="_blank" rel="noopener noreferrer" className="pub-link">
          {t("claims.rules")} <ExternalLink size={12} aria-hidden="true" />
        </a>
        <Link to="/arbitration" className="pub-link">
          {t("claims.public_record")}
        </Link>
      </div>
    </header>
  );

  // Sin datos: cargando, o no se pudo cargar.
  if (!data) {
    return (
      <div className="pub-page">
        {head}
        <section className="pub-card">
          <LoadState
            problem={offline ? "offline" : isError ? loadProblem(error) : null}
            loadingText={t("publisher_claims.loading")}
            errorText={t("publisher_claims.err_error")}
            onRetry={() => refetch()}
            retrying={isFetching}
          />
        </section>
      </div>
    );
  }

  // Primero los que esperan respuesta, y entre ellos el que vence antes.
  const waiting = data.filter((c) => c.canRespond).sort((a, b) => (a.publisherDueAt ?? Infinity) - (b.publisherDueAt ?? Infinity));
  const ordered = [...waiting, ...data.filter((c) => !c.canRespond)];

  return (
    <div className="pub-page">
      {head}

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {(offline || isError) && <StaleBanner offline={offline || loadProblem(error) === "offline"} onRetry={() => refetch()} retrying={isFetching} />}

      <section className="pub-card" aria-labelledby="publisher-claims-list">
        <div className="pub-card__head">
          <div>
            <h2 className="pub-card__title" id="publisher-claims-list">
              {waiting.length > 0 ? t("publisher_claims.waiting_count", { count: waiting.length }) : t("publisher_claims.waiting_none")}
            </h2>
            {data.length > 0 && <p className="pub-card__desc">{t("publisher_claims.once")}</p>}
          </div>
        </div>
        <div className="pub-card__body">
          {data.length === 0 ? (
            <div className="pub-empty">
              <p className="pub-empty__title">{t("publisher_claims.empty_title")}</p>
              <p className="pub-empty__text">{t("publisher_claims.empty_text")}</p>
            </div>
          ) : (
            <ul className="space-y-4">
              {ordered.map((c) => (
                <li key={c.id}>
                  <InboxClaim claim={c} now={now} onAnnounce={setAnnouncement} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

/** Un reclamo de la bandeja: lo que se reclama, la llamada, y la respuesta o cómo quedó. */
function InboxClaim({ claim: c, now, onAnnounce }: { claim: PublisherClaim; now: number; onAnnounce: (text: string) => void }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.resolvedLanguage;
  const qc = useQueryClient();
  const sessionLost = useSessionLost();
  const id = useId();
  const [option, setOption] = useState<Option | null>(null);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const optionButtons = useRef<Partial<Record<Option, HTMLButtonElement | null>>>({});
  const lastOption = useRef<Option | null>(null);
  const confirmOpenedAt = useRef(0);
  // El foco solo se mueve después de algo hecho en esta tarjeta, no por un refresco.
  const focusAfterChange = useRef(false);
  const focusAfterCancel = useRef(false);

  // Dejó de esperar respuesta, por esta página o porque venció el plazo: lo que estaba abierto ya
  // no aplica y el error de un intento anterior ya no dice nada cierto.
  useEffect(() => {
    setOption(null);
    setError(null);
    if (!focusAfterChange.current) return;
    focusAfterChange.current = false;
    heading.current?.focus();
  }, [c.canRespond]);

  // Al cancelar, el foco vuelve al botón de la respuesta que se había abierto.
  useEffect(() => {
    if (option !== null || !focusAfterCancel.current) return;
    focusAfterCancel.current = false;
    if (lastOption.current) optionButtons.current[lastOption.current]?.focus();
  }, [option]);

  const youDid = (claim: PublisherClaim): string | null =>
    claim.publisherResponse === "accepted"
      ? t("publisher_claims.you_did.accepted")
      : claim.publisherResponse === "partial"
        ? t("publisher_claims.you_did.partial", { amount: usdc(claim.publisherAmountBaseUnits ?? 0) })
        : claim.publisherResponse === "rejected"
          ? t("publisher_claims.you_did.rejected")
          : // No se le pregunta: lo presentó esta misma cuenta sobre un servicio suyo. Un gateway anterior
            // lo manda sin respuesta y sin plazo.
            claim.publisherResponse === "not_asked" || (claim.publisherResponse == null && claim.publisherDueAt == null)
            ? t("publisher_claims.you_did.own_claim")
            : // Con el plazo vencido y sin marcar todavía, tampoco hubo respuesta.
              claim.publisherResponse === "none" || (claim.publisherResponse == null && claim.status === "open" && !claim.canRespond)
              ? claim.publisherDueAt != null
                ? t("publisher_claims.you_did.none", { date: claimMoment(claim.publisherDueAt, lang) })
                : t("publisher_claims.you_did.none_no_date")
              : null;

  const respond = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Enviando…».
    networkMode: "always",
    mutationFn: (body: ClaimResponseBody) => api.respondToClaim(c.id, body),
    onMutate: async () => {
      setError(null);
      // Un refresco que ya iba en camino no puede pisar después lo que se responda.
      await qc.cancelQueries({ queryKey: ["publisher-claims"] });
    },
    onSuccess: async (fresh) => {
      focusAfterChange.current = true;
      await qc.cancelQueries({ queryKey: ["publisher-claims"] });
      // La ruta responde el reclamo como queda: se muestra de una vez y se vuelve a pedir la lista.
      qc.setQueryData<PublisherClaim[]>(["publisher-claims"], (list) => list?.map((x) => (x.id === fresh.id ? fresh : x)));
      void qc.invalidateQueries({ queryKey: ["publisher-claims"] });
      onAnnounce(`${t("claims.number", { id: c.id })}: ${youDid(fresh) ?? ""}`);
    },
    onError: (e: Error) => {
      if (sessionLost(e)) return;
      const text = claimErrorText(t, lang, "respond", e);
      setError(text);
      // Sin respuesta no se sabe si entró; y hay errores que dicen que el reclamo ya no espera
      // respuesta (ya se decidió, venció el plazo). En los dos casos se vuelve a pedir la lista.
      const code = e instanceof ApiError ? e.code : undefined;
      if (!(e instanceof ApiError) || (code && STALE_CLAIM_CODES.includes(code))) {
        // Si la tarjeta cambia al llegar la lista, el porqué queda dicho en la región de avisos.
        focusAfterChange.current = true;
        onAnnounce(`${t("claims.number", { id: c.id })}: ${text}`);
        void qc.invalidateQueries({ queryKey: ["publisher-claims"] });
      }
    },
  });

  const pending = respond.isPending;
  const parsedAmount = parseUsdcAmount(amount, c.amountBaseUnits, { partial: true });
  const text = checkClaimText(note);
  const amountProblem = !parsedAmount.ok && parsedAmount.reason !== "empty" ? parsedAmount.reason : null;
  const total = formatUsdc(c.amountBaseUnits);
  const titleId = `${id}-title`;
  const errorId = `${id}-error`;
  const left = c.publisherDueAt != null ? timeLeftText(t, "publisher_claims.left", c.publisherDueAt, now) : null;

  function open(o: Option) {
    lastOption.current = o;
    confirmOpenedAt.current = Date.now();
    setError(null);
    setOption(o);
  }

  function cancel() {
    focusAfterCancel.current = true;
    setError(null);
    setOption(null);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (pending || !text.ok) return;
    if (option === "partial") {
      if (!parsedAmount.ok) return;
      respond.mutate({ response: "partial", amount: parsedAmount.text, note: text.text });
    } else if (option === "reject") {
      respond.mutate({ response: "reject", note: text.text });
    }
  }

  const failure = error && (
    <p className="text-sm text-[var(--color-danger)]" role="alert" id={errorId}>
      {error}
    </p>
  );
  const cancelButton = (
    <Button size="sm" variant="subtle" onClick={cancel} disabled={pending}>
      {t("claims.cancel")}
    </Button>
  );
  const byPublisher = c.decidedBy === "publisher";

  return (
    <article className="space-y-3 rounded-[16px] border border-[var(--color-border)] p-4" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 id={titleId} tabIndex={-1} ref={heading} className="text-base font-semibold focus:outline-none">
          {t("claims.number", { id: c.id })} · <span title={c.service}>{serviceToName(c.service)}</span>
        </h3>
        <Badge
          tone={c.canRespond ? "warning" : c.status === "open" ? "info" : c.status === "refunded" ? "success" : "neutral"}
          className="whitespace-nowrap"
        >
          {c.canRespond
            ? t("publisher_claims.badge_waiting")
            : c.status === "open"
              ? t("claims.stage.kiba")
              : statusText(t, c)}
        </Badge>
        <span className="ml-auto text-sm font-semibold tabular-nums">{usdc(c.amountBaseUnits)}</span>
      </div>

      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-[var(--color-fg-muted)]">{t("claims.category_label")}</dt>
        <dd>{categoryText(t, c.category)}</dd>
        <dt className="text-[var(--color-fg-muted)]">{t("publisher_claims.filed")}</dt>
        <dd>{claimMoment(c.createdAt, lang)}</dd>
      </dl>

      <div className="space-y-1">
        <p className={labelClass}>{t("publisher_claims.claimant_text")}</p>
        <p className="whitespace-pre-wrap break-words text-sm">{c.reason}</p>
      </div>

      <CallEvidenceBlock call={c.call} />

      {c.canRespond ? (
        <div className="space-y-3 border-t border-[var(--color-border)] pt-3">
          {c.publisherDueAt != null && (
            <p className="text-sm font-semibold">
              {left
                ? t("publisher_claims.deadline", { left, date: claimMoment(c.publisherDueAt, lang) })
                : t("publisher_claims.deadline_until", { date: claimMoment(c.publisherDueAt, lang) })}
            </p>
          )}

          {option === null && (
            <div className="flex flex-wrap gap-2" role="group" aria-label={t("publisher_claims.options_label", { id: c.id })}>
              <Button
                size="sm"
                ref={(el) => {
                  optionButtons.current.accept = el;
                }}
                onClick={() => open("accept")}
              >
                {t("publisher_claims.option_accept")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                ref={(el) => {
                  optionButtons.current.partial = el;
                }}
                onClick={() => open("partial")}
              >
                {t("publisher_claims.option_partial")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                ref={(el) => {
                  optionButtons.current.reject = el;
                }}
                onClick={() => open("reject")}
              >
                {t("publisher_claims.option_reject")}
              </Button>
            </div>
          )}

          {option === "accept" && (
            <div className="space-y-2">
              <p id={`${id}-accept`} className="text-sm">
                {t("publisher_claims.accept_confirm", { amount: total })}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  className="h-auto min-h-8 py-1.5 text-left"
                  onClick={() => {
                    // El segundo clic de un doble clic sobre «Aceptar la devolución total» cae aquí: no cuenta.
                    if (Date.now() - confirmOpenedAt.current < CONFIRM_GUARD_MS) return;
                    respond.mutate({ response: "accept" });
                  }}
                  disabled={pending}
                  autoFocus
                  aria-describedby={error ? `${id}-accept ${errorId}` : `${id}-accept`}
                  data-kb-event="reclamos: el publicador acepta la devolución total"
                >
                  {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {pending ? t("publisher_claims.sending") : t("publisher_claims.accept_yes", { amount: total })}
                </Button>
                {cancelButton}
              </div>
            </div>
          )}

          {option === "partial" && (
            <form className="space-y-3" onSubmit={submit} noValidate>
              <div className="space-y-1">
                <label htmlFor={`${id}-amount`} className={labelClass}>
                  {t("publisher_claims.partial_amount_label")}
                </label>
                {/* Campo de texto, no numérico: así «0,05» vale, y lo que no es un monto se explica. */}
                <input
                  id={`${id}-amount`}
                  className={`${fieldClass} block w-40 max-w-full font-mono`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  value={amount}
                  readOnly={pending}
                  autoFocus
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={amountProblem ? true : undefined}
                  aria-describedby={`${id}-amount-hint`}
                />
                <p id={`${id}-amount-hint`} className={`text-xs ${amountProblem ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]"}`}>
                  {amountProblem ? t(`claims.amount_problem.${amountProblem}`, { total }) : t("publisher_claims.partial_amount_hint", { total })}
                </p>
              </div>
              <ClaimTextField
                label={t("publisher_claims.partial_note_label")}
                value={note}
                onChange={(v) => {
                  setNote(v);
                  setError(null);
                }}
                disabled={pending}
                describedBy={error ? errorId : undefined}
              />
              <p className="text-xs text-[var(--color-fg-muted)]">{t("publisher_claims.kiba_decides")}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  type="submit"
                  disabled={pending || !parsedAmount.ok || !text.ok}
                  data-kb-event="reclamos: el publicador propone una devolución parcial"
                >
                  {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {pending ? t("publisher_claims.sending") : t("publisher_claims.partial_send")}
                </Button>
                {cancelButton}
              </div>
            </form>
          )}

          {option === "reject" && (
            <form className="space-y-3" onSubmit={submit} noValidate>
              <ClaimTextField
                label={t("publisher_claims.reject_note_label")}
                value={note}
                onChange={(v) => {
                  setNote(v);
                  setError(null);
                }}
                disabled={pending}
                autoFocus
                describedBy={error ? errorId : undefined}
              />
              <p className="text-xs text-[var(--color-fg-muted)]">{t("publisher_claims.kiba_decides")}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" type="submit" disabled={pending || !text.ok} data-kb-event="reclamos: el publicador no acepta">
                  {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {pending ? t("publisher_claims.sending") : t("publisher_claims.reject_send")}
                </Button>
                {cancelButton}
              </div>
            </form>
          )}

          {failure}
        </div>
      ) : (
        <div className="space-y-2 border-t border-[var(--color-border)] pt-3 text-sm">
          {youDid(c) && <p className="font-semibold">{youDid(c)}</p>}
          {c.publisherNote && <WrittenNote title={t("publisher_claims.your_note")} text={c.publisherNote} />}

          {c.status === "open" ? (
            <p className="text-[var(--color-fg-muted)]">
              {c.kibaDueAt == null
                ? t("publisher_claims.kiba_review")
                : now > c.kibaDueAt
                  ? t("claims.kiba_overdue", { date: claimMoment(c.kibaDueAt, lang) })
                  : t("publisher_claims.kiba_until", { date: claimMoment(c.kibaDueAt, lang) })}
            </p>
          ) : (
            <>
              <p>{outcomeText(t, c, usdc)}</p>
              {/* Cuando lo aceptó el publicador, la explicación guardada es una frase fija: ya está dicha arriba. */}
              {!byPublisher && c.note && (
                <div className="space-y-1">
                  <p className={labelClass}>{t("claims.decision_note")}</p>
                  <p className="whitespace-pre-wrap break-words">{c.note}</p>
                </div>
              )}
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span>
                  <span className="text-[var(--color-fg-muted)]">{t("claims.tx.label")}: </span>
                  <DecisionTxStatus tx={c.decisionTx} />
                </span>
                <Link to="/arbitration" className="text-[var(--color-primary)] hover:underline">
                  {t("claims.public_record")}
                </Link>
              </p>
            </>
          )}
        </div>
      )}
    </article>
  );
}
