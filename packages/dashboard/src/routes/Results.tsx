import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { api, type CallResult } from "@/lib/api";
import { serviceToName } from "@/lib/serviceNames";
import { Card, CardBody, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { ErrorState } from "@/components/states/ErrorState";
import { formatKibix, baseUnitsToKibix, KIBIX_LABEL } from "@/lib/format";
import { format } from "date-fns";

export function statusTone(status: CallResult["status"]) {
  return status === "done" ? "success" : status === "error" ? "danger" : "warning";
}

export default function Results() {
  const { t } = useTranslation();
  const { data, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["results"],
    queryFn: () => api.results(100),
    // Mientras haya llamadas en curso, refresca para que pasen a "listo" solas.
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === "pending") ? 5000 : false),
  });
  // Sin datos todavía: se está cargando o no se pudo cargar, que no es lo mismo que «no hay
  // pedidos». Si ya hay datos y un refresco falla, se siguen mostrando.
  const results = data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("results.title")}</h1>
        <p className="text-sm text-[var(--color-fg-muted)]">{t("results.subtitle")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("results.card_title")}</CardTitle>
          {/* El conteo solo se dice cuando se conoce; mientras tanto se guarda su hueco. */}
          <CardDescription>{data ? t("results.entries", { count: results.length }) : "\u00A0"}</CardDescription>
        </CardHeader>
        <CardBody className="p-0">
          {!data && isError ? (
            <ErrorState error={error} onRetry={() => refetch()} retrying={isFetching} />
          ) : !data ? (
            <p className="p-6 text-sm text-[var(--color-fg-muted)]" role="status">{t("results.loading")}</p>
          ) : results.length === 0 ? (
            <p className="p-10 text-sm text-[var(--color-fg-muted)] text-center">
              {t("results.empty")}
            </p>
          ) : (
            <Table stack>
              <Thead>
                <Tr>
                  <Th>{t("results.col.time")}</Th>
                  <Th>{t("results.col.service")}</Th>
                  <Th>{t("results.col.status")}</Th>
                  <Th className="text-right">{t("results.col.cost")}</Th>
                  <Th />
                </Tr>
              </Thead>
              <Tbody>
                {results.map((r) => (
                  <Tr key={r.resultId}>
                    <Td label={t("results.col.time")} className="text-xs text-[var(--color-fg-muted)] font-mono whitespace-nowrap">
                      {format(new Date(r.createdAt * 1000), "MMM d, HH:mm:ss")}
                    </Td>
                    <Td label={t("results.col.service")} className="text-sm">{serviceToName(r.service)}</Td>
                    <Td label={t("results.col.status")}>
                      <Badge tone={statusTone(r.status)}>{t(`results.status.${r.status}`)}</Badge>
                    </Td>
                    <Td label={t("results.col.cost")} className="text-right font-mono text-sm whitespace-nowrap">
                      {r.costBaseUnits != null
                        ? `${formatKibix(baseUnitsToKibix(r.costBaseUnits))} ${KIBIX_LABEL}`
                        : "—"}
                    </Td>
                    <Td className="text-right">
                      <Link
                        to={`/app/results/${r.resultId}`}
                        className="text-xs text-[var(--color-primary)] hover:underline"
                        data-kb-event="resultados: abrir resultado"
                      >
                        {t("results.open")}
                      </Link>
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
