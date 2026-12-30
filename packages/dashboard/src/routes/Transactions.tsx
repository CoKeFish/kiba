import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { api, type Transaction } from "@/lib/api";
import { useNowSeconds } from "@/lib/page-state";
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
import { ExternalLink } from "lucide-react";
import { ClaimControl } from "@/components/claims/ClaimControl";
import { rulesUrl } from "@/components/claims/ClaimParts";

type Filter = "all" | "call" | "topup" | "refund";

/** Dinero que entra al saldo: una recarga, o lo que devuelve un reclamo. Lo demás sale. */
const isCredit = (tx: Transaction) => tx.type === "topup" || tx.type === "refund";

/** Día y hora de un movimiento, en el idioma del panel: «27 dic, 20:19:13». */
const movementMoment = (unixS: number, lang: string | undefined): string =>
  new Date(unixS * 1000).toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export default function Transactions() {
  const { t, i18n } = useTranslation();
  // La hora de ahora, para saber de cada reclamo si todavía espera al publicador.
  const now = useNowSeconds();
  const [filter, setFilter] = useState<Filter>("all");
  const { data: txs = [], isLoading } = useQuery({
    queryKey: ["transactions", "all"],
    queryFn: () => api.transactions(200),
  });

  const filtered = txs.filter((tx: Transaction) => filter === "all" || tx.type === filter);
  // Qué llamadas se pueden reclamar todavía y cuáles ya tienen reclamo.
  const callIds = txs.filter((tx) => tx.type === "call").map((tx) => Number(tx.id));
  const { data: claimInfo = {} } = useQuery({
    queryKey: ["claims-info", callIds.join(",")],
    queryFn: () => api.claimsInfo(callIds),
    enabled: callIds.length > 0,
  });
  // La transacción de cada decisión viene en la lista de reclamos de la cuenta, no en la consulta de arriba.
  const { data: myClaims = [] } = useQuery({
    queryKey: ["claims-mine"],
    queryFn: api.myClaims,
    enabled: callIds.length > 0,
  });
  const decisionTxs = new Map(myClaims.map((c) => [Number(c.id), c.decisionTx]));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("transactions.title")}</h1>
        <p className="text-sm text-[var(--color-fg-muted)]">
          {t("transactions.subtitle")}
        </p>
      </div>

      <Card>
        <CardHeader className="flex items-center justify-between flex-row flex-wrap gap-3">
          <div>
            <CardTitle>{t("transactions.card_title")}</CardTitle>
            <CardDescription>{t("transactions.entries", { count: filtered.length })}</CardDescription>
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
          {isLoading ? (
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
                      {movementMoment(tx.created_at, i18n.resolvedLanguage)}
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
                      <div className={isCredit(tx) ? "text-[var(--color-success)]" : ""}>
                        {isCredit(tx) ? "+" : "-"}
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
                        <ClaimControl transactionId={Number(tx.id)} info={claimInfo[tx.id]} now={now} decisionTxs={decisionTxs} />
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

      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[var(--color-fg-muted)]">
        <span>{t("claims.history_note")}</span>
        <a
          href={rulesUrl(i18n.resolvedLanguage)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[var(--color-primary)] hover:underline"
        >
          {t("claims.rules")} <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
        <Link to="/arbitration" className="text-[var(--color-primary)] hover:underline">
          {t("claims.public_record")}
        </Link>
      </p>
    </div>
  );
}
