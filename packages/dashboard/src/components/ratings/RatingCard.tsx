/**
 * «¿Te sirvió?»: calificar un servicio desde la página de un resultado.
 *
 * Pulgar arriba o abajo y un motivo. La calificación la firma el usuario con su wallet y queda
 * pública en Stellar; Kiba paga la comisión. El gateway decide quién puede calificar (hay que
 * haber pagado el servicio, no ser quien lo publicó, una vez cada 24 horas): aquí solo se
 * muestra lo que responde.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, ThumbsDown, ThumbsUp } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";
import { RegistrySigner } from "@/components/paywallet/RegistrySigner";
import { SignatureRejected, TxUnconfirmed } from "@/components/states/TxStatus";
import { useDeadline } from "@/components/states/TxWatch";
import { api, type Rating, type Thumb } from "@/lib/api";
import { isSignatureRejected } from "@/lib/wallet-errors";
import { RATING_CONFIRM_WAIT_MS, ratingDate, ratingErrorText, reasonText, useSignRating } from "./useSignRating";

/** Motivos por los que el usuario no puede hacer nada: la tarjeta no se muestra. */
const HIDDEN = new Set(["disabled", "invalid", "external", "not_published", "no_identity", "own_service", "not_paid"]);

/** La opción elegida: mismo botón, con el borde y el fondo del color principal. */
const SELECTED =
  "border-[var(--color-primary)] bg-[var(--color-accent)] hover:border-[var(--color-primary)]";

/** Pulgar y motivo de una calificación, en una línea. */
export function RatingSummary({ rating }: { rating: Pick<Rating, "thumb" | "reason"> }) {
  const { t } = useTranslation();
  const Icon = rating.thumb === "up" ? ThumbsUp : ThumbsDown;
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <Icon className="w-4 h-4 shrink-0" aria-hidden />
      <span className="font-medium">{t(`ratings.${rating.thumb}`)}</span>
      <span className="text-[var(--color-fg-muted)]">· {reasonText(t, rating.reason)}</span>
    </span>
  );
}

export function RatingCard({ service }: { service: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);

  const { data: st } = useQuery({
    queryKey: ["rating-state", service],
    queryFn: () => api.ratingState(service),
    retry: false,
  });
  const sign = useSignRating();
  const save = useMutation({
    mutationFn: () => api.createRating(service, thumb!, reason!),
    onSuccess: (r) => {
      setChanging(false);
      qc.invalidateQueries({ queryKey: ["rating-state", service] });
      sign.mutate(r.ratingId);
    },
  });

  // La firma se envió pero el gateway aún no la da por confirmada: se consulta hasta que lo esté.
  const sentId = sign.data?.status === "needs_signature" ? sign.data.ratingId : null;
  // La espera tiene tope: pasado ese tiempo se deja de consultar sola y la persona decide.
  const wait = useDeadline(sentId !== null, RATING_CONFIRM_WAIT_MS);
  const sent = useQuery({
    queryKey: ["rating", sentId],
    queryFn: () => api.rating(sentId!),
    enabled: sentId !== null,
    refetchInterval: (q) =>
      wait.expired || (q.state.data && q.state.data.status !== "needs_signature") ? false : 5000,
  });

  if (!st) return null;

  const justConfirmed = [sent.data, sign.data].find((r) => r?.status === "confirmed") ?? null;
  const rated = justConfirmed ?? (st.blocked?.code === "too_soon" ? st.last : null);
  if (!rated && st.blocked && HIDDEN.has(st.blocked.code)) return null;

  // Enviada y sin noticia de error: se espera. Si la red la rechazó, vuelve a quedar por firmar.
  const sentFailed = sent.data?.status === "needs_signature" ? sent.data.error : null;
  const confirming = sentId !== null && !sentFailed && sent.data?.status !== "expired";
  const busy = save.isPending || sign.isPending;
  const failure = save.error ?? sign.error;
  // No firmar es una decisión de la persona, no un fallo: se muestra como aviso.
  const signRejected = !save.error && isSignatureRejected(sign.error);
  const pending = st.pending;

  const pick = (next: Thumb) => {
    if (next !== thumb) setReason(null);
    setThumb(next);
  };

  let body: React.ReactNode;
  if (rated) {
    body = (
      <div className="space-y-2">
        <div className="flex items-center gap-3 flex-wrap">
          <Badge tone="success">{t("ratings.rated")}</Badge>
          <RatingSummary rating={rated} />
          {rated.explorerUrl && (
            <a
              href={rated.explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-[var(--color-primary)] hover:underline inline-flex items-center gap-1"
            >
              {t("ratings.see_tx")} <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
        {st.blocked?.code === "too_soon" && st.blocked.retryAt && (
          <p className="text-xs text-[var(--color-fg-muted)]">
            {t("ratings.again_at", { date: ratingDate(st.blocked.retryAt) })}
          </p>
        )}
      </div>
    );
  } else if (confirming && wait.expired) {
    // Se llegó al tope de la espera: enviada, todavía sin confirmar.
    body = (
      <TxUnconfirmed
        title={t("ratings.unconfirmed_title")}
        body={t("ratings.unconfirmed_body")}
        explorerHash={sent.data?.txHash}
        onCheck={() => void sent.refetch()}
        checking={sent.isFetching}
        checkedAt={sent.dataUpdatedAt || null}
        checkFailed={sent.isRefetchError}
        onRetry={() => sign.mutate(sentId!)}
        retryLabel={t("ratings.sign_again")}
      />
    );
  } else if (confirming) {
    body = (
      <p className="text-sm inline-flex items-center gap-2" role="status">
        <Loader2 size={14} className="animate-spin" /> {t("ratings.confirming")}
      </p>
    );
  } else if (!st.hasWallet) {
    body = (
      <div className="flex items-center gap-3 flex-wrap">
        <p className="text-sm">{t("ratings.no_wallet")}</p>
        <Link
          to="/app/settings/billing"
          className="text-sm text-[var(--color-primary)] hover:underline"
          data-kb-event="calificaciones: ir a activar la wallet"
        >
          {t("ratings.no_wallet_cta")}
        </Link>
      </div>
    );
  } else if (st.blocked) {
    body = (
      <p className="text-sm text-[var(--color-fg-muted)]">
        {t(`ratings.error.${st.blocked.code}`, {
          defaultValue: st.blocked.message,
          date: st.blocked.retryAt ? ratingDate(st.blocked.retryAt) : "",
        })}
      </p>
    );
  } else if (pending && !changing) {
    body = (
      <div className="space-y-3">
        <div className="flex items-center gap-3 flex-wrap">
          <Badge tone="warning">{t("ratings.unsigned")}</Badge>
          <RatingSummary rating={pending} />
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => sign.mutate(pending.ratingId)}
            data-kb-event="calificaciones: firmar calificación pendiente"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {busy ? t("ratings.signing") : t("ratings.sign")}
          </Button>
          {!busy && (
            <button
              type="button"
              className="text-xs underline"
              onClick={() => {
                setThumb(pending.thumb);
                setReason(pending.reason);
                setChanging(true);
                // El error del intento anterior ya no aplica a lo que elija ahora.
                save.reset();
                sign.reset();
              }}
              data-kb-event="calificaciones: cambiar calificación pendiente"
            >
              {t("ratings.change")}
            </button>
          )}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          {(["up", "down"] as const).map((v) => {
            const Icon = v === "up" ? ThumbsUp : ThumbsDown;
            return (
              <Button
                key={v}
                size="sm"
                variant="outline"
                className={thumb === v ? SELECTED : undefined}
                aria-pressed={thumb === v}
                disabled={busy}
                onClick={() => pick(v)}
                data-kb-event={`calificaciones: elegir pulgar ${v === "up" ? "arriba" : "abajo"}`}
              >
                <Icon className="w-4 h-4" aria-hidden /> {t(`ratings.${v}`)}
              </Button>
            );
          })}
        </div>
        {thumb && (
          <div className="space-y-2">
            <p className="text-sm font-medium" id={`rating-why-${service}`}>
              {t(`ratings.why_${thumb}`)}
            </p>
            <div className="flex items-center gap-2 flex-wrap" role="group" aria-labelledby={`rating-why-${service}`}>
              {st.reasons[thumb].map((r) => (
                <Button
                  key={r.code}
                  size="sm"
                  variant="outline"
                  className={reason === r.code ? SELECTED : undefined}
                  aria-pressed={reason === r.code}
                  disabled={busy}
                  onClick={() => setReason(r.code)}
                  data-kb-event="calificaciones: elegir motivo"
                >
                  {reasonText(t, r.code, r.label)}
                </Button>
              ))}
            </div>
          </div>
        )}
        {thumb && (
          <div className="flex items-center gap-3 flex-wrap">
            <Button
              size="sm"
              disabled={busy || !reason}
              onClick={() => save.mutate()}
              data-kb-event="calificaciones: calificar y firmar"
            >
              {busy && <Loader2 size={14} className="animate-spin" />}
              {save.isPending ? t("ratings.saving") : sign.isPending ? t("ratings.signing") : t("ratings.submit")}
            </Button>
            {changing && !busy && (
              <button type="button" className="text-xs underline" onClick={() => setChanging(false)}>
                {t("ratings.cancel")}
              </button>
            )}
          </div>
        )}
        {st.last && !changing && (
          <p className="text-xs text-[var(--color-fg-muted)] inline-flex items-center gap-2 flex-wrap">
            {t("ratings.last")} <RatingSummary rating={st.last} />
          </p>
        )}
      </div>
    );
  }

  const acting = !rated && !confirming && st.hasWallet && !st.blocked;
  return (
    <Card>
      {/* La firma con una wallet de Privy solo se carga cuando el usuario ya empezó a calificar. */}
      {acting && (thumb || pending) && <RegistrySigner />}
      <CardBody className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-base font-semibold" style={{ fontFamily: "var(--font-display)" }}>
            {t("ratings.title")}
          </h3>
          {/* Explica por qué se firma: sobra si ya se publicó, se está enviando o no se puede calificar. */}
          {!rated && !confirming && !st.blocked && (
            <p className="text-sm text-[var(--color-fg-muted)]">{t("ratings.hint")}</p>
          )}
        </div>
        {body}
        {acting && !st.counts && <p className="text-xs text-[var(--color-fg-muted)]">{t("ratings.not_counted")}</p>}
        {acting && sentFailed && (
          <p className="text-xs text-[var(--color-danger)]" role="alert">
            {sentFailed}
          </p>
        )}
        {acting && signRejected && (
          <SignatureRejected onDismiss={() => sign.reset()}>{t("ratings.rejected_body")}</SignatureRejected>
        )}
        {acting && failure && !signRejected && (
          <p className="text-xs text-[var(--color-danger)]" role="alert">
            {ratingErrorText(t, failure)}
          </p>
        )}
      </CardBody>
    </Card>
  );
}
