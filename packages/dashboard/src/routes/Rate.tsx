/**
 * Firmar una calificación pendiente: `/app/rate/:id`.
 *
 * Aquí llega quien calificó un servicio desde su asistente: el asistente no puede firmar por él,
 * así que le da este enlace. La calificación ya está guardada; al firmarla con su wallet queda
 * pública en Stellar. Kiba paga la comisión.
 */
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";
import { RegistrySigner } from "@/components/paywallet/RegistrySigner";
import { RatingSummary } from "@/components/ratings/RatingCard";
import { RATING_CONFIRM_WAIT_MS, ratingDate, ratingErrorText, useSignRating } from "@/components/ratings/useSignRating";
import { SignatureRejected, TxUnconfirmed } from "@/components/states/TxStatus";
import { useDeadline } from "@/components/states/TxWatch";
import { api, type Rating } from "@/lib/api";
import { isSignatureRejected } from "@/lib/wallet-errors";
import { serviceToName } from "@/lib/serviceNames";

export default function Rate() {
  const { id = "" } = useParams();
  const { t } = useTranslation();
  const sign = useSignRating();
  // Tras enviar la firma, si el gateway aún no la da por confirmada se consulta hasta que lo esté.
  const sent = sign.data?.status === "needs_signature";
  // La espera tiene tope: pasado ese tiempo se deja de consultar sola y la persona decide.
  const wait = useDeadline(sent, RATING_CONFIRM_WAIT_MS);
  const { data, isLoading, error, refetch, isFetching, dataUpdatedAt, isRefetchError } = useQuery({
    queryKey: ["rating", id],
    queryFn: () => api.rating(id),
    retry: false,
    refetchInterval: (q) =>
      sent && !wait.expired && q.state.data?.status === "needs_signature" && !q.state.data.error ? 5000 : false,
  });
  const { data: wallet } = useQuery({ queryKey: ["spend"], queryFn: api.spend });

  // La respuesta de la firma es más reciente que la consulta hasta que esta se actualiza.
  const r: Rating | undefined = sign.data?.status === "confirmed" ? sign.data : data;
  const confirming = sent && r?.status === "needs_signature" && !r.error;
  const noWallet = wallet !== undefined && !wallet.address;
  // No firmar es una decisión de la persona, no un fallo: se muestra como aviso.
  const signRejected = isSignatureRejected(sign.error);

  return (
    <div className="space-y-6 max-w-2xl">
      <Link
        to="/app/results"
        className="text-sm text-[var(--color-fg-muted)] hover:underline inline-flex items-center gap-1"
      >
        <ArrowLeft className="w-4 h-4" /> {t("results.back")}
      </Link>
      <h1 className="text-2xl font-semibold">{t("ratings.page.title")}</h1>

      {isLoading ? (
        <p className="text-sm text-[var(--color-fg-muted)]">{t("results.loading")}</p>
      ) : (error && !data) || !r ? (
        <p className="text-sm text-[var(--color-fg-muted)]">{t("ratings.page.not_found")}</p>
      ) : (
        <Card>
          {r.status === "needs_signature" && <RegistrySigner />}
          <CardBody className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center gap-3 flex-wrap">
                <span className="text-base font-semibold" style={{ fontFamily: "var(--font-display)" }}>
                  {serviceToName(r.service)}
                </span>
                <Badge tone={r.status === "confirmed" ? "success" : r.status === "expired" ? "neutral" : "warning"}>
                  {t(`ratings.page.status.${r.status}`)}
                </Badge>
              </div>
              <RatingSummary rating={r} />
            </div>

            {r.status === "confirmed" ? (
              <div className="space-y-2">
                <p className="text-sm">{t("ratings.page.done")}</p>
                {r.explorerUrl && (
                  <a
                    href={r.explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm text-[var(--color-primary)] hover:underline inline-flex items-center gap-1"
                  >
                    {t("ratings.see_tx")} <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            ) : r.status === "expired" ? (
              <p className="text-sm">{t("ratings.page.expired")}</p>
            ) : confirming && wait.expired ? (
              // Se llegó al tope de la espera: enviada, todavía sin confirmar.
              <TxUnconfirmed
                title={t("ratings.unconfirmed_title")}
                body={t("ratings.unconfirmed_body")}
                explorerHash={r.txHash}
                onCheck={() => void refetch()}
                checking={isFetching}
                checkedAt={dataUpdatedAt || null}
                checkFailed={isRefetchError}
                onRetry={() => sign.mutate(r.ratingId)}
                retryLabel={t("ratings.sign_again")}
              />
            ) : confirming ? (
              <p className="text-sm inline-flex items-center gap-2" role="status">
                <Loader2 size={14} className="animate-spin" /> {t("ratings.confirming")}
              </p>
            ) : noWallet ? (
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
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-[var(--color-fg-muted)]">{t("ratings.hint")}</p>
                <Button
                  disabled={sign.isPending}
                  onClick={() => sign.mutate(r.ratingId)}
                  data-kb-event="calificaciones: firmar desde el enlace"
                >
                  {sign.isPending && <Loader2 size={14} className="animate-spin" />}
                  {sign.isPending ? t("ratings.signing") : t("ratings.page.sign")}
                </Button>
                <p className="text-xs text-[var(--color-fg-muted)]">
                  {t("ratings.page.expires", { date: ratingDate(r.expiresAt) })}
                </p>
                {r.error && !sign.error && (
                  <p className="text-xs text-[var(--color-danger)]" role="alert">
                    {t("ratings.page.last_error", { error: r.error })}
                  </p>
                )}
                {signRejected && (
                  <SignatureRejected onDismiss={() => sign.reset()}>{t("ratings.rejected_body")}</SignatureRejected>
                )}
                {sign.error && !signRejected && (
                  <p className="text-xs text-[var(--color-danger)]" role="alert">
                    {ratingErrorText(t, sign.error)}
                  </p>
                )}
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  );
}
