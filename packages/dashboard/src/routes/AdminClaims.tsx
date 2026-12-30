/**
 * Cola de reclamos, solo para administradores de Kiba.
 *
 * Cada reclamo espera primero al publicador y después lo decide Kiba: devolución total, parcial o
 * rechazo, siempre con su explicación. Lo devuelto vuelve al usuario por donde pagó y se descuenta
 * de la ganancia retenida del publicador. Quien es parte de un caso no lo decide, y mientras corre
 * el plazo del publicador solo cabe rechazar sin más trámite. Las reglas las aplica el gateway
 * (arbitration.ts); aquí solo se avisa antes de enviar.
 *
 * Debajo van el nivel de confianza de un publicador y la lista de las cuentas administradoras, con
 * la fecha en que se creó cada una, para que quien administra pueda ver si hay alguna que no reconoce.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Link, Navigate } from "react-router-dom";
import { ExternalLink, Loader2 } from "lucide-react";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  api,
  ApiError,
  type AdminAccount,
  type AdminClaim,
  type ClaimDecisionBody,
  type PublisherTrust,
  type PublisherTrustResult,
  type TrustAccount,
} from "@/lib/api";
import { STALE_CLAIM_CODES, checkClaimText, formatUsdc, parsePercent, parseUsdcAmount, refundOfPercent } from "@/lib/claim-stage";
import { loadProblem, useNowSeconds, useOffline, useSessionLost } from "@/lib/page-state";
import { serviceToName } from "@/lib/serviceNames";
import { useAuth } from "@/lib/auth";
import {
  CallEvidenceBlock,
  ClaimTextField,
  DecisionTxStatus,
  LoadState,
  Notice,
  StaleBanner,
  WrittenNote,
  categoryText,
  claimErrorText,
  claimMoment,
  fieldClass,
  labelClass,
  outcomeText,
  publisherDidText,
  rulesUrl,
  statusText,
  timeLeftText,
} from "@/components/claims/ClaimParts";

/** Un doble clic sobre «Rechazar sin más trámite» no cuenta como confirmación: hay que esperar esto. */
const CONFIRM_GUARD_MS = 500;

const TRUST_LEVELS: readonly PublisherTrust[] = ["new", "verified", "trusted"];

const usdc = (baseUnits: number) => `${formatUsdc(baseUnits)} USDC`;
const linkClass = "inline-flex items-center gap-1 text-sm text-[var(--color-primary)] hover:underline";
const termClass = "text-[var(--color-fg-muted)]";

export default function AdminClaims() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const now = useNowSeconds();
  const offline = useOffline();
  const sessionLost = useSessionLost();
  const { data, error, isError, isFetching, refetch } = useQuery({
    queryKey: ["admin-claims"],
    queryFn: api.adminClaims,
    enabled: Boolean(user?.is_admin),
    refetchInterval: 30_000,
    staleTime: 0,
    refetchOnMount: "always",
  });
  // Lo último que pasó, para quien usa lector de pantalla. La región está siempre en la página.
  const [announcement, setAnnouncement] = useState("");
  // El reclamo que se acaba de decidir: cuando aparece entre los decididos, el foco va a él.
  const [justDecided, setJustDecided] = useState<number | null>(null);

  useEffect(() => {
    if (isError) sessionLost(error);
  }, [isError, error, sessionLost]);

  useEffect(() => {
    if (justDecided == null || !data?.some((c) => c.id === justDecided && c.status !== "open")) return;
    document.getElementById(`admin-claim-${justDecided}`)?.focus();
    setJustDecided(null);
  }, [data, justDecided]);

  if (user && !user.is_admin) return <Navigate to="/app" replace />;

  const open = data?.filter((c) => c.status === "open") ?? [];
  const closed = data?.filter((c) => c.status !== "open") ?? [];

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">{t("admin_claims.title")}</h1>
        <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.subtitle")}</p>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <a href={rulesUrl(i18n.resolvedLanguage)} target="_blank" rel="noopener noreferrer" className={linkClass}>
            {t("claims.rules")} <ExternalLink size={12} aria-hidden="true" />
          </a>
          <Link to="/arbitration" className={linkClass}>
            {t("claims.public_record")}
          </Link>
        </p>
      </div>

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {data && (offline || isError) && (
        <StaleBanner offline={offline || loadProblem(error) === "offline"} onRetry={() => refetch()} retrying={isFetching} />
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t("admin_claims.open_title")}</CardTitle>
          {data && <CardDescription>{t("admin_claims.open_count", { count: open.length })}</CardDescription>}
        </CardHeader>
        <CardBody className="space-y-4">
          {!data ? (
            <LoadState
              problem={offline ? "offline" : isError ? loadProblem(error) : null}
              loadingText={t("admin_claims.loading")}
              errorText={t("admin_claims.err_error")}
              onRetry={() => refetch()}
              retrying={isFetching}
            />
          ) : open.length === 0 ? (
            <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.empty")}</p>
          ) : (
            open.map((c) => <OpenClaim key={c.id} claim={c} now={now} onDecided={setJustDecided} onAnnounce={setAnnouncement} />)
          )}
        </CardBody>
      </Card>

      {closed.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t("admin_claims.closed_title")}</CardTitle>
          </CardHeader>
          <CardBody>
            <ul className="divide-y divide-[var(--color-border)] text-sm">
              {closed.map((c) => (
                <ClosedClaim key={c.id} claim={c} now={now} />
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      <PublisherTrustCard />
      <AdminAccountsCard />
    </div>
  );
}

/** Un reclamo ya decidido: cómo quedó y la transacción que lo deja en la red. */
function ClosedClaim({ claim: c, now }: { claim: AdminClaim; now: number }) {
  const { t, i18n } = useTranslation();
  const publisherLine = publisherDidText(t, c, usdc, now);
  // A quien es parte del caso el gateway no le dice quién es la otra parte.
  const hidden = c.youAreParty ? t("admin_claims.hidden_party") : null;
  return (
    <li id={`admin-claim-${c.id}`} tabIndex={-1} className="space-y-1.5 py-3 focus:outline-none">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={c.status === "refunded" ? "success" : "neutral"} className="whitespace-nowrap">
          {statusText(t, c)}
        </Badge>
        <span className="font-medium">
          {t("claims.number", { id: c.id })} · <span title={c.service}>{serviceToName(c.service)}</span>
        </span>
        <span className="ml-auto tabular-nums">{outcomeText(t, c, usdc)}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--color-fg-muted)]">
        <span className="break-all">
          {t("admin_claims.claimant")}: {c.userEmail ?? hidden ?? "—"}
        </span>
        <span className="break-all">
          {t("admin_claims.publisher")}: {c.publisherEmail ?? hidden ?? t("admin_claims.no_publisher")}
        </span>
        {c.resolvedAt != null && <span>{t("admin_claims.decided_at", { date: claimMoment(c.resolvedAt, i18n.resolvedLanguage) })}</span>}
        {publisherLine && <span>{publisherLine}</span>}
      </div>
      <p className="text-xs">
        <span className="text-[var(--color-fg-muted)]">{t("claims.tx.label")}: </span>
        <DecisionTxStatus tx={c.decisionTx} />
      </p>
      {c.decisionTxStuck && <Notice tone="danger">{t("admin_claims.tx_stuck")}</Notice>}
      {/* Cuando lo aceptó el publicador, la explicación guardada es una frase fija: ya está dicha arriba. */}
      {c.decidedBy !== "publisher" && c.note && <WrittenNote title={t("claims.decision_note")} text={c.note} />}
    </li>
  );
}

type Choice = "full" | "amount" | "percent" | "reject";

/** Un reclamo abierto: de quién es, en qué va, lo que se guardó de la llamada y la decisión. */
function OpenClaim({
  claim: c,
  now,
  onDecided,
  onAnnounce,
}: {
  claim: AdminClaim;
  now: number;
  onDecided: (id: number) => void;
  onAnnounce: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.resolvedLanguage;
  const qc = useQueryClient();
  const sessionLost = useSessionLost();
  const id = useId();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [amount, setAmount] = useState("");
  const [percent, setPercent] = useState("");
  const [note, setNote] = useState("");
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const summaryButton = useRef<HTMLButtonElement>(null);
  const confirmOpenedAt = useRef(0);
  const focusAfterCancel = useRef(false);

  // Cuando deja de correr el plazo del publicador ya se puede decidir de verdad: el rechazo sin
  // más trámite que estaba abierto deja de ser lo único que cabe.
  useEffect(() => {
    setSummaryOpen(false);
    setError(null);
  }, [c.canDecide]);

  // Al cancelar, el foco vuelve al botón que abrió la confirmación.
  useEffect(() => {
    if (summaryOpen || !focusAfterCancel.current) return;
    focusAfterCancel.current = false;
    summaryButton.current?.focus();
  }, [summaryOpen]);

  const decide = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Enviando…».
    networkMode: "always",
    mutationFn: (body: ClaimDecisionBody) => api.adminResolveClaim(c.id, body),
    onMutate: () => setError(null),
    onSuccess: (fresh) => {
      onAnnounce(`${t("claims.number", { id: c.id })}: ${outcomeText(t, fresh, usdc)}`);
      onDecided(c.id);
      // La respuesta no trae la transacción de la decisión: se vuelve a pedir la lista. Sin esperarla:
      // mientras llega, la tarjeta dice que la decisión quedó guardada.
      void qc.invalidateQueries({ queryKey: ["admin-claims"] });
    },
    onError: (e: Error) => {
      if (sessionLost(e)) return;
      const text = claimErrorText(t, lang, "decide", e);
      setError(text);
      // Sin respuesta no se sabe si la decisión entró; y hay errores que dicen que el reclamo ya no
      // está como se ve (otro lo decidió, cambió de etapa). En los dos casos se vuelve a pedir.
      const code = e instanceof ApiError ? e.code : undefined;
      if (!(e instanceof ApiError) || (code && STALE_CLAIM_CODES.includes(code))) {
        onAnnounce(`${t("claims.number", { id: c.id })}: ${text}`);
        void qc.invalidateQueries({ queryKey: ["admin-claims"] });
      }
    },
  });

  const pending = decide.isPending;
  const total = formatUsdc(c.amountBaseUnits);
  const text = checkClaimText(note);
  const parsedAmount = parseUsdcAmount(amount, c.amountBaseUnits, { partial: true });
  const amountProblem = !parsedAmount.ok && parsedAmount.reason !== "empty" ? parsedAmount.reason : null;
  const parsedPercent = parsePercent(percent);
  const percentUnits = parsedPercent.ok ? refundOfPercent(c.amountBaseUnits, parsedPercent.hundredths) : null;
  // Un porcentaje que da todo lo reclamado no es una parte: para eso está la devolución total.
  const percentProblem = !parsedPercent.ok
    ? parsedPercent.reason === "empty"
      ? null
      : parsedPercent.reason
    : percentUnits != null && percentUnits >= c.amountBaseUnits
      ? "not_partial"
      : null;

  // Lo que se va a enviar, o null mientras falte algo. Una parte nunca va sin su monto: para el
  // gateway, una devolución sin monto ni porcentaje es total.
  const body: ClaimDecisionBody | null = !text.ok
    ? null
    : choice === "full"
      ? { decision: "refund", note: text.text }
      : choice === "amount"
        ? parsedAmount.ok
          ? { decision: "refund", note: text.text, amount: parsedAmount.text }
          : null
        : choice === "percent"
          ? parsedPercent.ok && percentProblem === null
            ? { decision: "refund", note: text.text, percent: parsedPercent.value }
            : null
          : choice === "reject"
            ? { decision: "reject", note: text.text }
            : null;
  const refundUnits =
    choice === "full"
      ? c.amountBaseUnits
      : choice === "amount" && parsedAmount.ok
        ? parsedAmount.baseUnits
        : choice === "percent" && parsedPercent.ok && percentProblem === null
          ? percentUnits
          : null;
  const submitLabel =
    choice === "reject"
      ? t("admin_claims.submit_reject")
      : refundUnits != null
        ? t("admin_claims.submit_refund", { amount: usdc(refundUnits) })
        : t("admin_claims.submit");

  function submit(e: FormEvent) {
    e.preventDefault();
    if (pending || !body) return;
    decide.mutate(body);
  }

  function submitSummary(e: FormEvent) {
    e.preventDefault();
    // El segundo clic de un doble clic sobre «Rechazar sin más trámite» cae aquí: no cuenta.
    if (pending || !text.ok || Date.now() - confirmOpenedAt.current < CONFIRM_GUARD_MS) return;
    decide.mutate({ decision: "reject", note: text.text, summary: true });
  }

  const titleId = `${id}-title`;
  const errorId = `${id}-error`;
  const failure = error && (
    <p className="text-sm text-[var(--color-danger)]" role="alert" id={errorId}>
      {error}
    </p>
  );
  const noteField = (autoFocus: boolean) => (
    <div className="space-y-1">
      <ClaimTextField
        label={t("admin_claims.note_label")}
        value={note}
        onChange={(v) => {
          setNote(v);
          setError(null);
        }}
        disabled={pending}
        autoFocus={autoFocus}
        describedBy={error ? errorId : undefined}
      />
      <p className="text-xs text-[var(--color-fg-muted)]">{t("admin_claims.note_help")}</p>
    </div>
  );
  const radio = (value: Choice, label: string) => (
    <label className="flex items-start gap-2 text-sm">
      <input
        type="radio"
        name={`${id}-choice`}
        className="mt-1"
        checked={choice === value}
        disabled={pending}
        onChange={() => {
          setChoice(value);
          setError(null);
        }}
      />
      <span>{label}</span>
    </label>
  );
  const publisherLine = publisherDidText(t, c, usdc, now);
  // A quien es parte del caso el gateway no le dice quién es la otra parte.
  const hidden = c.youAreParty ? t("admin_claims.hidden_party") : null;
  // Sin plazo del publicador: nadie responde por esa llamada, o quien reclama es quien publica.
  const noDeadline = t(c.selfClaim ? "admin_claims.self_claim_no_deadline" : "admin_claims.no_publisher_deadline");
  const publisherLeft = c.stage === "publisher" && c.publisherDueAt != null ? timeLeftText(t, "admin_claims.left", c.publisherDueAt, now) : null;
  const kibaLeft = c.kibaDueAt != null && !c.kibaOverdue ? timeLeftText(t, "admin_claims.left", c.kibaDueAt, now) : null;

  return (
    <article className="space-y-3 rounded-md border border-[var(--color-border)] p-4" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h4 id={titleId} className="text-sm font-semibold">
          {t("claims.number", { id: c.id })} · <span title={c.service}>{serviceToName(c.service)}</span>
        </h4>
        <Badge tone={c.stage === "publisher" ? "warning" : "info"} className="whitespace-nowrap">
          {t(c.stage === "publisher" ? "claims.stage.publisher" : "claims.stage.kiba")}
        </Badge>
        {c.kibaOverdue && (
          <Badge tone="danger" className="whitespace-nowrap">
            {t("admin_claims.overdue_badge")}
          </Badge>
        )}
        <span className="ml-auto text-sm font-semibold tabular-nums">{usdc(c.amountBaseUnits)}</span>
      </div>

      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt className={termClass}>{t("claims.category_label")}</dt>
        <dd>{categoryText(t, c.category)}</dd>
        <dt className={termClass}>{t("admin_claims.filed")}</dt>
        <dd>
          {claimMoment(c.createdAt, lang)} · {t("admin_claims.call_id", { id: c.transactionId })}
        </dd>
        <dt className={termClass}>{t("admin_claims.claimant")}</dt>
        <dd className="break-all">{c.userEmail ?? hidden ?? "—"}</dd>
        <dt className={termClass}>{t("admin_claims.publisher")}</dt>
        <dd className="break-all">{c.publisherEmail ?? hidden ?? t("admin_claims.no_publisher")}</dd>
        <dt className={termClass}>{t("admin_claims.publisher_deadline")}</dt>
        <dd>
          {c.publisherDueAt == null
            ? noDeadline
            : c.stage === "publisher"
              ? publisherLeft
                ? t("admin_claims.deadline_left", { date: claimMoment(c.publisherDueAt, lang), left: publisherLeft })
                : claimMoment(c.publisherDueAt, lang)
              : t("admin_claims.deadline_passed", { date: claimMoment(c.publisherDueAt, lang) })}
        </dd>
        <dt className={termClass}>{t("admin_claims.kiba_deadline")}</dt>
        <dd>
          {c.kibaDueAt == null
            ? t("admin_claims.kiba_deadline_later")
            : c.kibaOverdue
              ? t("admin_claims.kiba_deadline_overdue", { date: claimMoment(c.kibaDueAt, lang) })
              : kibaLeft
                ? t("admin_claims.deadline_left", { date: claimMoment(c.kibaDueAt, lang), left: kibaLeft })
                : claimMoment(c.kibaDueAt, lang)}
        </dd>
      </dl>

      {c.selfClaim && <Notice>{t("admin_claims.self_claim")}</Notice>}
      {c.kibaOverdue && <Notice tone="danger">{t("admin_claims.overdue_note")}</Notice>}

      <div className="space-y-1">
        <p className={labelClass}>{t("admin_claims.claimant_text")}</p>
        <p className="whitespace-pre-wrap break-words text-sm">{c.reason}</p>
      </div>

      <div className="space-y-1">
        <p className={labelClass}>{t("admin_claims.publisher_answer")}</p>
        <p className="text-sm">
          {c.stage === "publisher"
            ? t("admin_claims.publisher_waiting")
            : (publisherLine ?? (c.publisherDueAt == null ? noDeadline : t("claims.publisher_did.none")))}
        </p>
        {c.publisherNote && <p className="whitespace-pre-wrap break-words text-sm">{c.publisherNote}</p>}
      </div>

      <CallEvidenceBlock call={c.call} />

      <div className="space-y-3 border-t border-[var(--color-border)] pt-3">
        {decide.isSuccess ? (
          // La lista todavía no se renovó: que no quede el formulario de un reclamo ya decidido.
          <Notice tone="info">{t("admin_claims.saved", { outcome: outcomeText(t, decide.data, usdc) })}</Notice>
        ) : c.youAreParty ? (
          <Notice>{t("admin_claims.party")}</Notice>
        ) : !c.canDecide ? (
          <>
            <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.wait_publisher")}</p>
            {!summaryOpen ? (
              <Button
                size="sm"
                variant="outline"
                ref={summaryButton}
                onClick={() => {
                  confirmOpenedAt.current = Date.now();
                  setError(null);
                  setSummaryOpen(true);
                }}
              >
                {t("admin_claims.summary_open")}
              </Button>
            ) : (
              <form className="space-y-3" onSubmit={submitSummary} noValidate>
                {noteField(true)}
                <p id={`${id}-summary`} className="text-sm">
                  {t("admin_claims.summary_confirm")}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    type="submit"
                    disabled={pending || !text.ok}
                    aria-describedby={`${id}-summary`}
                    data-kb-event="reclamos: rechazar sin más trámite"
                  >
                    {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                    {pending ? t("admin_claims.sending") : t("admin_claims.summary_yes")}
                  </Button>
                  <Button
                    size="sm"
                    variant="subtle"
                    disabled={pending}
                    onClick={() => {
                      focusAfterCancel.current = true;
                      setError(null);
                      setSummaryOpen(false);
                    }}
                  >
                    {t("claims.cancel")}
                  </Button>
                </div>
              </form>
            )}
            {failure}
          </>
        ) : (
          <form className="space-y-3" onSubmit={submit} noValidate>
            <fieldset className="space-y-2">
              <legend className={`${labelClass} mb-1`}>{t("admin_claims.decide_legend")}</legend>
              {radio("full", t("admin_claims.choice_full", { amount: usdc(c.amountBaseUnits) }))}
              {radio("amount", t("admin_claims.choice_amount"))}
              {choice === "amount" && (
                <div className="space-y-1 pl-6">
                  <label htmlFor={`${id}-amount`} className={labelClass}>
                    {t("admin_claims.amount_label")}
                  </label>
                  {/* Campo de texto, no numérico: así «0,05» vale, y lo que no es un monto se explica.
                      Sin foco automático: con las flechas se recorre la lista de decisiones sin salir de ella. */}
                  <input
                    id={`${id}-amount`}
                    className={`${fieldClass} block w-40 max-w-full font-mono`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    value={amount}
                    readOnly={pending}
                    onChange={(e) => {
                      setAmount(e.target.value);
                      setError(null);
                    }}
                    aria-invalid={amountProblem ? true : undefined}
                    aria-describedby={`${id}-amount-hint`}
                  />
                  <p id={`${id}-amount-hint`} className={`text-xs ${amountProblem ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]"}`}>
                    {amountProblem ? t(`claims.amount_problem.${amountProblem}`, { total }) : t("admin_claims.amount_hint", { total })}
                  </p>
                </div>
              )}
              {radio("percent", t("admin_claims.choice_percent"))}
              {choice === "percent" && (
                <div className="space-y-1 pl-6">
                  <label htmlFor={`${id}-percent`} className={labelClass}>
                    {t("admin_claims.percent_label")}
                  </label>
                  <input
                    id={`${id}-percent`}
                    className={`${fieldClass} block w-28 max-w-full font-mono`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    value={percent}
                    readOnly={pending}
                    onChange={(e) => {
                      setPercent(e.target.value);
                      setError(null);
                    }}
                    aria-invalid={percentProblem ? true : undefined}
                    aria-describedby={`${id}-percent-hint`}
                  />
                  <p id={`${id}-percent-hint`} className={`text-xs ${percentProblem ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]"}`}>
                    {percentProblem
                      ? t(`claims.percent_problem.${percentProblem}`)
                      : percentUnits != null
                        ? t("admin_claims.percent_preview", { amount: usdc(percentUnits), total: usdc(c.amountBaseUnits) })
                        : t("admin_claims.percent_hint")}
                  </p>
                </div>
              )}
              {radio("reject", t("admin_claims.choice_reject"))}
            </fieldset>
            {noteField(false)}
            <p id={`${id}-final`} className="text-xs text-[var(--color-fg-muted)]">
              {t("admin_claims.irreversible")}
            </p>
            <Button
              size="sm"
              type="submit"
              variant={choice === "reject" ? "destructive" : "default"}
              disabled={pending || !body}
              aria-describedby={`${id}-final`}
              data-kb-event={choice === "reject" ? "reclamos: rechazar reclamo" : "reclamos: devolver al usuario"}
            >
              {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {pending ? t("admin_claims.sending") : submitLabel}
            </Button>
            {failure}
          </form>
        )}
      </div>
    </article>
  );
}

/** Las cuentas que trae un 409 `ambiguous_email`, si de verdad vienen como se espera. */
function trustAccountsOf(body: unknown): TrustAccount[] {
  const list = (body as { accounts?: unknown } | null | undefined)?.accounts;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (a): a is TrustAccount => typeof a === "object" && a !== null && typeof (a as TrustAccount).id === "string" && typeof (a as TrustAccount).email === "string",
  );
}

/**
 * El nivel de confianza de un publicador, que decide cuántos días espera su ganancia antes de
 * liberarse. Se busca por su correo; si ese correo es de más de una cuenta, hay que decir cuál.
 */
function PublisherTrustCard() {
  const { t } = useTranslation();
  const sessionLost = useSessionLost();
  const id = useId();
  const [email, setEmail] = useState("");
  const [trust, setTrust] = useState<PublisherTrust>("verified");
  const [result, setResult] = useState<PublisherTrustResult | null>(null);
  const [accounts, setAccounts] = useState<TrustAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    // Sin red falla en el momento, en vez de quedarse en «Guardando…».
    networkMode: "always",
    mutationFn: (v: { who: { email: string } | { userId: string }; trust: PublisherTrust }) => api.adminSetPublisherTrust(v.who, v.trust),
    onMutate: () => {
      setError(null);
      setResult(null);
    },
    onSuccess: (saved) => {
      setAccounts(null);
      setResult(saved);
    },
    onError: (e: Error) => {
      if (sessionLost(e)) return;
      if (e instanceof ApiError && e.code === "ambiguous_email") {
        const list = trustAccountsOf(e.body);
        if (list.length > 0) {
          setAccounts(list);
          return;
        }
      }
      setAccounts(null);
      // Aquí los fallos del gateway no traen código: un 400 es que no hay cuenta con ese correo.
      setError(
        t(
          !(e instanceof ApiError)
            ? "claims.error.network"
            : e.status === 400
              ? "admin_claims.trust.err_not_found"
              : e.status === 403
                ? "claims.load.forbidden"
                : "claims.error.generic",
        ),
      );
    },
  });

  const typed = email.trim();
  const pending = save.isPending;
  const levelName = (level: string) => (TRUST_LEVELS.includes(level as PublisherTrust) ? t(`admin_claims.trust.level.${level}`) : level);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (pending || typed === "") return;
    save.mutate({ who: { email: typed }, trust });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("admin_claims.trust.title")}</CardTitle>
        <CardDescription>{t("admin_claims.trust.desc")}</CardDescription>
      </CardHeader>
      <CardBody className="space-y-4 text-sm">
        <form className="flex flex-wrap items-end gap-3" onSubmit={submit} noValidate>
          <div className="min-w-0 flex-1 basis-56 space-y-1">
            <label htmlFor={`${id}-email`} className={labelClass}>
              {t("admin_claims.trust.email_label")}
            </label>
            <input
              id={`${id}-email`}
              type="email"
              autoComplete="off"
              spellCheck={false}
              value={email}
              readOnly={pending}
              onChange={(e) => {
                setEmail(e.target.value);
                setError(null);
                setAccounts(null);
              }}
              className={`${fieldClass} block w-full`}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${id}-level`} className={labelClass}>
              {t("admin_claims.trust.level_label")}
            </label>
            <select
              id={`${id}-level`}
              value={trust}
              disabled={pending}
              onChange={(e) => {
                const level = TRUST_LEVELS.find((l) => l === e.target.value);
                if (level) setTrust(level);
                setError(null);
              }}
              className={`${fieldClass} block`}
            >
              {TRUST_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {t(`admin_claims.trust.level.${level}`)}
                </option>
              ))}
            </select>
          </div>
          <Button size="sm" type="submit" disabled={pending || typed === ""} data-kb-event="reclamos: cambiar la confianza de un publicador">
            {pending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {pending ? t("admin_claims.trust.saving") : t("admin_claims.trust.save")}
          </Button>
        </form>

        {accounts && (
          <div className="space-y-2" role="group" aria-label={t("admin_claims.trust.ambiguous")}>
            <p>{t("admin_claims.trust.ambiguous")}</p>
            <ul className="divide-y divide-[var(--color-border)]">
              {accounts.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="break-all">{a.email}</span>
                  <span className="text-xs text-[var(--color-fg-muted)]">
                    {t("admin_claims.accounts.created", { date: format(new Date(a.createdAt * 1000), "yyyy-MM-dd") })}
                    {" · "}
                    {a.isPublisher
                      ? a.publisherName
                        ? t("admin_claims.trust.account_publisher", { name: a.publisherName })
                        : t("admin_claims.trust.account_publisher_unnamed")
                      : t("admin_claims.trust.account_not_publisher")}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    disabled={pending}
                    onClick={() => save.mutate({ who: { userId: a.id }, trust })}
                    aria-label={t("admin_claims.trust.choose_named", { email: a.email, date: format(new Date(a.createdAt * 1000), "yyyy-MM-dd") })}
                  >
                    {t("admin_claims.trust.choose")}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div aria-live="polite">
          {result && <p>{t("admin_claims.trust.saved", { email: result.email, level: levelName(result.trust), count: result.retentionDays })}</p>}
        </div>
        {error && (
          <p className="text-[var(--color-danger)]" role="alert">
            {error}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

/** Las cuentas administradoras que hay y desde cuándo existe cada una. */
function AdminAccountsCard() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin-accounts"],
    queryFn: api.adminAccounts,
    enabled: Boolean(user?.is_admin),
  });
  const row = (a: AdminAccount) => (
    <li key={a.id} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="break-all">{a.email}</span>
      <span className="text-xs text-[var(--color-fg-muted)] ml-auto">
        {t("admin_claims.accounts.created", { date: format(new Date(a.createdAt * 1000), "yyyy-MM-dd") })}
      </span>
    </li>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("admin_claims.accounts.title")}</CardTitle>
        <CardDescription>{t("admin_claims.accounts.desc")}</CardDescription>
      </CardHeader>
      <CardBody className="space-y-4 text-sm">
        {isLoading && <p className="text-[var(--color-fg-muted)]">{t("admin_claims.loading")}</p>}
        {isError && <p className="text-[var(--color-danger)]">{t("admin_claims.accounts.error")}</p>}
        {data && <ul className="divide-y divide-[var(--color-border)]">{data.admins.map(row)}</ul>}
        {data && data.duplicates.length > 0 && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="warning">{t("admin_claims.accounts.duplicates_badge")}</Badge>
              <span>{t("admin_claims.accounts.duplicates_desc")}</span>
            </div>
            <ul className="divide-y divide-[var(--color-border)]">{data.duplicates.map(row)}</ul>
          </div>
        )}
        {data && data.withoutAccount.length > 0 && (
          <div className="space-y-1">
            <p>{t("admin_claims.accounts.without_account")}</p>
            <ul className="text-[var(--color-fg-muted)]">
              {data.withoutAccount.map((email) => (
                <li key={email} className="break-all">
                  {email}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
