import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router-dom";
import { api, ApiError } from "@/lib/api";
import { serviceToName } from "@/lib/serviceNames";
import { ErrorState } from "@/components/states/ErrorState";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ResultPreview, latestState } from "@/components/results/ResultPreview";
import { LicenseCard } from "@/components/results/LicenseCard";
import { RatingCard } from "@/components/ratings/RatingCard";
import { field } from "@/components/results/content";
import { formatKibix, baseUnitsToKibix, KIBIX_LABEL } from "@/lib/format";
import { format } from "date-fns";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { statusTone } from "@/routes/Results";

export default function ResultDetail() {
  const { id = "" } = useParams();
  const { t } = useTranslation();
  const { data: r, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["result", id],
    queryFn: () => api.result(id),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 5000 : false),
    // Un pedido que no existe no va a aparecer por reintentar: se dice de una vez.
    retry: (failures, err) => !(err instanceof ApiError && err.status === 404) && failures < 1,
  });
  // «No existe» es una respuesta del gateway (404); cualquier otro fallo es un error con reintento.
  const notFound = error instanceof ApiError && error.status === 404;

  const latest = r ? latestState(r) : undefined;
  const history = r?.related?.length
    ? [r, ...r.related].sort((a, b) => a.createdAt - b.createdAt)
    : [];

  return (
    <div className="space-y-6">
      <Link
        to="/app/results"
        className="text-sm text-[var(--color-fg-muted)] hover:underline inline-flex items-center gap-1"
      >
        <ArrowLeft className="w-4 h-4" /> {t("results.back")}
      </Link>

      {!r && isError && !notFound ? (
        <ErrorState error={error} onRetry={() => refetch()} retrying={isFetching} className="m-0!" />
      ) : !r && !isError ? (
        <p className="text-sm text-[var(--color-fg-muted)]" role="status">{t("results.loading")}</p>
      ) : !r || !latest ? (
        <p className="text-sm text-[var(--color-fg-muted)]">{t("results.not_found")}</p>
      ) : (
        <>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-semibold">{serviceToName(r.service)}</h1>
            <Badge tone={statusTone(r.status)}>{t(`results.status.${r.status}`)}</Badge>
          </div>
          <p className="text-sm text-[var(--color-fg-muted)]">
            {format(new Date(r.createdAt * 1000), "MMM d yyyy, HH:mm:ss")}
            {r.costBaseUnits != null &&
              ` · ${formatKibix(baseUnitsToKibix(r.costBaseUnits))} ${KIBIX_LABEL}`}
            {r.explorerUrl && (
              <>
                {" · "}
                <a
                  href={r.explorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--color-primary)] hover:underline inline-flex items-center gap-1"
                >
                  {t("results.onchain")} <ExternalLink className="w-3 h-3" />
                </a>
              </>
            )}
          </p>

          {latest.status === "pending" ? (
            <Card>
              <CardBody>
                <p className="text-sm">{t("results.pending_hint")}</p>
              </CardBody>
            </Card>
          ) : latest.status === "error" ? (
            <Card>
              <CardBody>
                {/* Qué pasó, en el idioma del panel; el texto que guardó el gateway va como detalle. */}
                <p className="text-sm text-[var(--color-danger)]">
                  {latest.error
                    ? t("errors.with_detail", { message: t("results.failed"), detail: latest.error })
                    : t("results.failed")}
                </p>
              </CardBody>
            </Card>
          ) : (
            <Card>
              <CardHeader>
                <CardTitle>{t("results.content")}</CardTitle>
              </CardHeader>
              {/* data-replay-block: el contenido comprado no entra en las grabaciones de sesión. */}
              <CardBody data-replay-block>
                <ResultPreview call={latest} />
              </CardBody>
            </Card>
          )}

          {/* Con la respuesta ya en pantalla (buena o fallida), se puede calificar el servicio. */}
          {latest.status !== "pending" && <RatingCard service={r.service} />}

          {r.license && <LicenseCard license={r.license} />}

          {r.subCalls && r.subCalls.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>{t("results.subcalls.title")}</CardTitle>
              </CardHeader>
              <CardBody className="space-y-3">
                <p className="text-sm text-[var(--color-fg-muted)]">
                  {t("results.subcalls.hint", { service: serviceToName(r.service) })}
                </p>
                <ol className="space-y-2">
                  {r.subCalls.map((s) => (
                    <li key={s.resultId} className="flex items-center gap-3 text-sm flex-wrap">
                      <span className="font-mono text-xs text-[var(--color-fg-muted)] whitespace-nowrap">
                        {format(new Date(s.createdAt * 1000), "HH:mm:ss")}
                      </span>
                      <span className="font-medium">{serviceToName(s.service)}</span>
                      <Badge tone={statusTone(s.status)}>{t(`results.status.${s.status}`)}</Badge>
                      {s.costBaseUnits != null && (
                        <span className="text-[var(--color-fg-muted)]">
                          {formatKibix(baseUnitsToKibix(s.costBaseUnits))} {KIBIX_LABEL}
                        </span>
                      )}
                      {s.explorerUrl && (
                        <a
                          href={s.explorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ml-auto text-xs text-[var(--color-primary)] hover:underline inline-flex items-center gap-1"
                        >
                          {t("results.onchain")} <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </li>
                  ))}
                </ol>
                <p className="text-sm">
                  {t("results.subcalls.total", {
                    amount: formatKibix(
                      baseUnitsToKibix(r.subCalls.reduce((sum, s) => sum + (s.costBaseUnits ?? 0), 0)),
                    ),
                    label: KIBIX_LABEL,
                    count: r.subCalls.length,
                  })}
                </p>
              </CardBody>
            </Card>
          )}

          {history.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>{t("results.history")}</CardTitle>
              </CardHeader>
              <CardBody>
                <ol className="space-y-2">
                  {history.map((h) => (
                    <li key={h.resultId} className="flex items-center gap-3 text-sm">
                      <span className="font-mono text-xs text-[var(--color-fg-muted)] whitespace-nowrap">
                        {format(new Date(h.createdAt * 1000), "HH:mm:ss")}
                      </span>
                      <Badge tone={statusTone(h.status)}>{t(`results.status.${h.status}`)}</Badge>
                      <span className="text-[var(--color-fg-muted)]">
                        {String(field(h.result, "status") ?? "")}
                      </span>
                      {h.resultId !== r.resultId && (
                        <Link
                          to={`/app/results/${h.resultId}`}
                          className="ml-auto text-xs text-[var(--color-primary)] hover:underline"
                          data-kb-event="resultados: abrir entrada del historial"
                        >
                          {t("results.open")}
                        </Link>
                      )}
                    </li>
                  ))}
                </ol>
              </CardBody>
            </Card>
          )}

          <Card>
            <CardBody className="space-y-3">
              {latest.result != null && (
                <details>
                  <summary className="text-sm font-medium cursor-pointer" data-kb-event="resultados: desplegar respuesta">{t("results.output")}</summary>
                  <pre className="mt-2 text-xs font-mono whitespace-pre-wrap break-all">
                    {JSON.stringify(latest.result, null, 2)}
                  </pre>
                </details>
              )}
              <details>
                <summary className="text-sm font-medium cursor-pointer" data-kb-event="resultados: desplegar solicitud">{t("results.input")}</summary>
                <pre className="mt-2 text-xs font-mono whitespace-pre-wrap break-all">
                  {JSON.stringify(r.payload, null, 2)}
                </pre>
              </details>
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}
