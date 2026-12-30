import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, NetworkError, type ClaimInfo, type Transaction } from "@/lib/api";
import { movementToName } from "@/lib/serviceNames";
import { Card, CardBody, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import {
  formatUsd,
  lamportsToUsd,
  formatKibix,
  baseUnitsToKibix,
  KIBIX_LABEL,
  shortSig,
  explorerUrl,
} from "@/lib/format";
import { format } from "date-fns";
import { ExternalLink } from "lucide-react";
import { ClaimControl } from "@/components/claims/ClaimControl";
import { ErrorState } from "@/components/states/ErrorState";

// Listas vacías fijas, para no confundir «todavía no hay datos» con «no hay nada».
const NO_TXS: Transaction[] = [];
const NO_CLAIM_INFO: Record<string, ClaimInfo> = {};

type Filter = "all" | "call" | "topup" | "refund";

export default function Transactions() {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<Filter>("all");
  const { data, isError, error, refetch, isFetching, fetchStatus } = useQuery({
    queryKey: ["transactions", "all"],
    queryFn: () => api.transactions(200),
  });
  const txs = data ?? NO_TXS;
  // Sin datos: o está cargando, o la carga falló, o no hay red y la consulta quedó en pausa.
  // Ninguno de los tres es «vacío». Con datos en caché se siguen viendo aunque el refresco falle.
  const loaded = data !== undefined;
  const offline = !loaded && fetchStatus === "paused";
  const failed = !loaded && (isError || offline);

  const filtered = txs.filter((tx: Transaction) => filter === "all" || tx.type === filter);
  // Qué llamadas se pueden reclamar todavía y cuáles ya tienen reclamo.
  const callIds = txs.filter((tx) => tx.type === "call").map((tx) => Number(tx.id));
  const claims = useQuery({
    queryKey: ["claims-info", callIds.join(",")],
    queryFn: () => api.claimsInfo(callIds),
    enabled: callIds.length > 0,
  });
  const claimInfo = claims.data ?? NO_CLAIM_INFO;
  // Si falla solo esto, la tabla se ve igual y un aviso explica por qué no se puede reclamar.
  const claimsOffline = claims.data === undefined && claims.fetchStatus === "paused";
  const claimsFailed = claims.data === undefined && (claims.isError || claimsOffline);
  const showsCalls = filtered.some((tx) => tx.type === "call");

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">{t("transactions.title")}</h1>
        <p className="text-sm text-[var(--color-fg-muted)]">
          {t("transactions.subtitle")}
        </p>
      </header>

      <Card>
        <CardHeader className="flex items-center justify-between flex-row flex-wrap gap-3">
          <div>
            <CardTitle>{t("transactions.card_title")}</CardTitle>
            {/* El conteo solo con datos: «0 entradas» sería falso mientras carga o si la carga falló. */}
            {loaded && <CardDescription>{t("transactions.entries", { count: filtered.length })}</CardDescription>}
          </div>
          <div className="flex gap-1 flex-wrap">
            {(["all", "call", "topup", "refund"] as Filter[]).map((f) => (
              <Button
                key={f}
                size="sm"
                variant={filter === f ? "default" : "subtle"}
                onClick={() => setFilter(f)}
                data-kb-event="movimientos: filtrar por tipo"
                data-kb-filtro={f}
              >
                {t(`transactions.filter.${f}`)}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardBody className="p-0">
          {/* Solo aparece con llamadas a la vista, es decir, encima de la tabla. */}
          {claimsFailed && showsCalls && (
            <div className="px-4 pt-4">
              <ErrorState
                compact
                title={t("transactions.claims_err_title")}
                fallback={t("transactions.claims_err_body")}
                error={claimsOffline ? new NetworkError(true) : claims.error}
                onRetry={claimsOffline ? undefined : () => claims.refetch()}
                retrying={claims.isFetching}
              />
            </div>
          )}
          {failed ? (
            <ErrorState
              error={offline ? new NetworkError(true) : error}
              onRetry={offline ? undefined : () => refetch()}
              retrying={isFetching}
            />
          ) : !loaded ? (
            <p className="p-6 text-sm text-[var(--color-fg-muted)]">{t("transactions.loading")}</p>
          ) : filtered.length === 0 ? (
            <p className="p-10 text-sm text-[var(--color-fg-muted)] text-center">
              {t("transactions.empty")}
            </p>
          ) : (
            <Table stack>
              <Thead>
                <Tr>
                  <Th>{t("transactions.col.time")}</Th>
                  <Th>{t("transactions.col.type")}</Th>
                  <Th>{t("transactions.col.service_channel")}</Th>
                  <Th>{t("transactions.col.status")}</Th>
                  <Th className="text-right">{t("transactions.col.amount")}</Th>
                  <Th>{t("transactions.col.tx")}</Th>
                  <Th>{t("transactions.col.claim")}</Th>
                </Tr>
              </Thead>
              <Tbody>
                {filtered.map((tx) => (
                  <Tr key={tx.id}>
                    <Td label={t("transactions.col.time")} className="text-xs text-[var(--color-fg-muted)] font-mono whitespace-nowrap">
                      {format(new Date(tx.created_at * 1000), "MMM d, HH:mm:ss")}
                    </Td>
                    <Td label={t("transactions.col.type")}>
                      <Badge
                        className="whitespace-nowrap"
                        tone={
                          tx.type === "topup" ? "success" : tx.type === "refund" ? "warning" : "info"
                        }
                      >
                        {t(`transactions.type.${tx.type}`, { defaultValue: tx.type })}
                      </Badge>
                    </Td>
                    <Td label={t("transactions.col.service_channel")}>
                      <div className="text-sm">{movementToName(tx)}</div>
                      {tx.channel && (
                        <div className="text-xs text-[var(--color-fg-muted)] uppercase tracking-wider">
                          {tx.channel}
                        </div>
                      )}
                    </Td>
                    <Td label={t("transactions.col.status")}>
                      <Badge
                        className="whitespace-nowrap"
                        tone={
                          tx.status === "success"
                            ? "success"
                            : tx.status === "failed"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {t(`transactions.status.${tx.status}`, { defaultValue: tx.status })}
                      </Badge>
                    </Td>
                    <Td label={t("transactions.col.amount")} className="text-right font-mono whitespace-nowrap">
                      <div className={tx.type === "topup" ? "text-[var(--color-success)]" : ""}>
                        {tx.type === "topup" ? "+" : "-"}
                        {formatKibix(baseUnitsToKibix(tx.amount_lamports))} {KIBIX_LABEL}
                      </div>
                      <div className="text-xs text-[var(--color-fg-muted)]">
                        {t("transactions.approx_usd", {
                          usd: formatUsd(lamportsToUsd(tx.amount_lamports)),
                        })}
                      </div>
                    </Td>
                    <Td label={t("transactions.col.tx")}>
                      {tx.tx_signature ? (
                        <a
                          href={explorerUrl(tx.tx_signature)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-xs font-mono text-[var(--color-primary)] hover:underline flex items-center gap-1"
                        >
                          {shortSig(tx.tx_signature)}
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      ) : (
                        <span className="text-xs text-[var(--color-fg-muted)]">
                          {t("transactions.off_chain")}
                        </span>
                      )}
                    </Td>
                    <Td label={t("transactions.col.claim")}>
                      {tx.type === "call" ? (
                        <ClaimControl transactionId={Number(tx.id)} info={claimInfo[tx.id]} />
                      ) : (
                        <span className="text-xs text-[var(--color-fg-muted)]">—</span>
                      )}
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
