/**
 * Registro PÚBLICO de decisiones de arbitraje (sin cuenta): /arbitration.
 *
 * Cada reclamo decidido queda aquí con lo que dicen las reglas (sección 11): número, servicio,
 * días, motivo, qué hizo el publicador, decisión, montos, versión de las reglas y los enlaces de
 * sus transacciones en Stellar. No trae nada que identifique a nadie ni lo que escribieron las
 * partes. De cada decisión se puede ver el texto exacto de sus datos y su huella, para comprobar
 * que el registro no cambió después.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { api, type EscrowLink, type PublicDecision } from "@/lib/api";
import { trimUsdcText } from "@/lib/claim-stage";
import { loadProblem, useOffline } from "@/lib/page-state";
import { serviceToName } from "@/lib/serviceNames";
import { Card } from "@/components/ui/card";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { DecisionTxStatus, LoadState, StaleBanner, categoryText, httpsUrl, labelClass, plainButtonClass, rulesUrl } from "@/components/claims/ClaimParts";

const PAGE_SIZE = 20;
const COLUMNS = 13;

// Lo que el panel sabe nombrar. Un valor que no conoce se muestra tal como llega.
const PUBLISHER_DID: readonly string[] = ["accepted", "partial", "rejected", "none", "not_asked"];
const DECISIONS: readonly string[] = ["rejected", "refund_full", "refund_partial"];
const ESCROW_STATES: readonly string[] = ["held", "released", "split", "void", "pending", "none"];

const linkClass = "inline-flex items-center gap-1 text-[var(--color-primary)] hover:underline";
// Trece columnas: márgenes cortos, para que a 1280 px se vean todas sin desplazar la tabla.
const head = "px-2";
const cell = "px-2 py-3 align-top";

export default function ArbitrationRecord() {
  const { t, i18n } = useTranslation();
  const offline = useOffline();
  const [params, setParams] = useSearchParams();
  const asked = Number(params.get("page"));
  const page = Number.isSafeInteger(asked) && asked >= 1 ? asked : 1;
  const { data, error, isError, isFetching, isPlaceholderData, refetch } = useQuery({
    queryKey: ["arbitration-decisions", page],
    queryFn: () => api.publicDecisions(page, PAGE_SIZE),
    // Al pasar de página se sigue viendo la anterior hasta que llega la nueva.
    placeholderData: (previous) => previous,
    staleTime: 30_000,
  });
  // La decisión que tiene sus datos a la vista. Una a la vez.
  const [shown, setShown] = useState<number | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusOnPage = useRef(false);

  // Al pasar de página, el foco va al título de la lista: el botón que se pulsó puede quedar apagado.
  useEffect(() => {
    if (!focusOnPage.current || !data || isPlaceholderData) return;
    focusOnPage.current = false;
    heading.current?.focus();
  }, [data, isPlaceholderData]);

  function go(to: number) {
    focusOnPage.current = true;
    setShown(null);
    setParams(to <= 1 ? {} : { page: String(to) });
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize))) : 1;
  // Solo cuando lo que se ve es de verdad la página pedida: mientras llega, sigue la anterior.
  const current = data && !isPlaceholderData ? data : null;
  const problem = loadProblem(error);

  return (
    <div className="min-h-screen bg-[var(--color-bg)] text-[var(--color-fg)]">
      <div className="mx-auto max-w-7xl space-y-6 px-4 py-10">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <a href="https://kiba.tools" className="text-lg font-semibold">
            Kiba
          </a>
          <a href={rulesUrl(i18n.resolvedLanguage)} target="_blank" rel="noopener noreferrer" className={`${linkClass} text-sm`}>
            {t("claims.rules")} <ExternalLink size={12} aria-hidden="true" />
          </a>
        </header>

        <div className="max-w-3xl space-y-2">
          <h1 className="text-2xl font-semibold">{t("arbitration.title")}</h1>
          <p className="text-sm text-[var(--color-fg-muted)]">{t("arbitration.intro")}</p>
          <p className="text-sm text-[var(--color-fg-muted)]">{t("arbitration.intro_private")}</p>
          <p className="text-sm text-[var(--color-fg-muted)]">{t("arbitration.intro_chain")}</p>
        </div>

        {!data ? (
          <Card>
            <LoadState
              // Esta página no pide sesión: un fallo de permiso aquí es un fallo como cualquier otro.
              problem={offline ? "offline" : isError ? (problem === "forbidden" ? "error" : problem) : null}
              loadingText={t("arbitration.loading")}
              errorText={t("arbitration.err_error")}
              onRetry={() => refetch()}
              retrying={isFetching}
            />
          </Card>
        ) : (
          <section className="space-y-4" aria-labelledby="arbitration-list">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="arbitration-list" ref={heading} tabIndex={-1} className="text-lg font-semibold focus:outline-none">
                {t("arbitration.list_title", { count: data.total })}
              </h2>
              <p className="text-xs text-[var(--color-fg-muted)]">
                {t("arbitration.rules_version", { version: data.rulesVersion })} · {t("arbitration.days_utc")}
              </p>
            </div>

            {(offline || isError) && <StaleBanner offline={offline || problem === "offline"} onRetry={() => refetch()} retrying={isFetching} />}

            {data.total === 0 ? (
              <Card className="px-5 py-10 text-center text-sm text-[var(--color-fg-muted)]">{t("arbitration.empty")}</Card>
            ) : data.decisions.length === 0 ? (
              <Card className="space-y-3 px-5 py-10 text-center text-sm text-[var(--color-fg-muted)]">
                <p>{t("arbitration.empty_page")}</p>
                <button type="button" className={plainButtonClass} onClick={() => go(1)}>
                  {t("arbitration.first_page")}
                </button>
              </Card>
            ) : (
              <Card className="overflow-hidden" aria-busy={isPlaceholderData}>
                <Table stack className="ui-table--wrap-head">
                  <Thead>
                    <tr>
                      <Th className={head}>{t("arbitration.col.number")}</Th>
                      <Th className={head}>{t("arbitration.col.service")}</Th>
                      <Th className={head}>{t("arbitration.col.filed")}</Th>
                      <Th className={head}>{t("arbitration.col.decided")}</Th>
                      <Th className={head}>{t("arbitration.col.category")}</Th>
                      <Th className={head}>{t("arbitration.col.publisher")}</Th>
                      <Th className={head}>{t("arbitration.col.decision")}</Th>
                      <Th className={`${head} text-right`}>{t("arbitration.col.claimed")}</Th>
                      <Th className={`${head} text-right`}>{t("arbitration.col.refunded")}</Th>
                      <Th className={head}>{t("arbitration.col.rules")}</Th>
                      <Th className={head}>{t("arbitration.col.tx")}</Th>
                      <Th className={head}>{t("arbitration.col.escrow")}</Th>
                      <Th className={head}>{t("arbitration.col.data")}</Th>
                    </tr>
                  </Thead>
                  <Tbody>
                    {data.decisions.map((d) => (
                      <DecisionRow key={d.number} decision={d} shown={shown === d.number} onToggle={() => setShown(shown === d.number ? null : d.number)} />
                    ))}
                  </Tbody>
                </Table>
              </Card>
            )}

            {data.total > 0 && (
              <nav className="flex flex-wrap items-center justify-between gap-3" aria-label={t("arbitration.pager_label")}>
                <button type="button" className={plainButtonClass} onClick={() => go(page - 1)} disabled={page <= 1 || isFetching}>
                  {t("arbitration.prev")}
                </button>
                <p className="text-sm text-[var(--color-fg-muted)]" role="status" aria-live="polite">
                  {current ? t("arbitration.page_of", { page: current.page, pages }) : t("arbitration.loading")}
                </p>
                <button type="button" className={plainButtonClass} onClick={() => go(page + 1)} disabled={page >= pages || isFetching}>
                  {t("arbitration.next")}
                </button>
              </nav>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

/** Una decisión del registro y, si se pide, el texto exacto de sus datos con su huella. */
function DecisionRow({ decision: d, shown, onToggle }: { decision: PublicDecision; shown: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const dataId = `arbitration-data-${d.number}`;
  const publisher = d.publisher == null ? "—" : PUBLISHER_DID.includes(d.publisher) ? t(`arbitration.publisher.${d.publisher}`) : d.publisher;
  const decision =
    d.decision === "rejected" && d.summary
      ? t("arbitration.decision.rejected_summary")
      : DECISIONS.includes(d.decision)
        ? t(`arbitration.decision.${d.decision}`)
        : d.decision;
  return (
    <Fragment>
      <Tr>
        <Td label={t("arbitration.col.number")} className={`${cell} tabular-nums`}>
          {d.number}
        </Td>
        <Td label={t("arbitration.col.service")} className={cell}>
          <span title={d.service}>{serviceToName(d.service)}</span>
        </Td>
        <Td label={t("arbitration.col.filed")} className={`${cell} whitespace-nowrap tabular-nums`}>
          {d.filed}
        </Td>
        <Td label={t("arbitration.col.decided")} className={`${cell} whitespace-nowrap tabular-nums`}>
          {d.decided}
        </Td>
        <Td label={t("arbitration.col.category")} className={cell}>
          {categoryText(t, d.category)}
        </Td>
        <Td label={t("arbitration.col.publisher")} className={cell}>
          {publisher}
        </Td>
        <Td label={t("arbitration.col.decision")} className={cell}>
          {decision}
        </Td>
        <Td label={t("arbitration.col.claimed")} className={`${cell} text-right tabular-nums`}>
          {trimUsdcText(d.claimed)}
        </Td>
        <Td label={t("arbitration.col.refunded")} className={`${cell} text-right tabular-nums`}>
          {trimUsdcText(d.refunded)}
        </Td>
        <Td label={t("arbitration.col.rules")} className={cell}>
          {d.rules ?? "—"}
        </Td>
        <Td label={t("arbitration.col.tx")} className={cell}>
          <DecisionTxStatus tx={d.decisionTx} />
        </Td>
        <Td label={t("arbitration.col.escrow")} className={cell}>
          <EscrowState escrow={d.escrow} />
        </Td>
        <Td label={t("arbitration.col.data")} className={cell}>
          {d.record ? (
            <button
              type="button"
              className="whitespace-nowrap text-[var(--color-primary)] underline"
              aria-expanded={shown}
              aria-controls={dataId}
              aria-label={t(shown ? "arbitration.data_hide_named" : "arbitration.data_show_named", { number: d.number })}
              onClick={onToggle}
            >
              {t(shown ? "arbitration.data_hide" : "arbitration.data_show")}
            </button>
          ) : (
            <span className="text-[var(--color-fg-muted)]">{t("arbitration.data_none")}</span>
          )}
        </Td>
      </Tr>
      {shown && d.record && (
        <tr id={dataId}>
          <td colSpan={COLUMNS} className="px-3 py-3">
            {/* A la izquierda también cuando la tabla se apila, que alinea sus celdas a la derecha. */}
            <div className="w-full min-w-0 space-y-3 text-left">
              <div className="space-y-1">
                <p className={labelClass} id={`${dataId}-record`}>
                  {t("arbitration.record_label", { number: d.number })}
                </p>
                {/* Texto plano, tal como lo guarda el registro: de aquí sale la huella. */}
                <pre
                  className="overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--color-border)] bg-[color-mix(in_srgb,var(--color-fg)_3%,white)] p-3 font-mono text-xs"
                  tabIndex={0}
                  aria-labelledby={`${dataId}-record`}
                >
                  {d.record}
                </pre>
              </div>
              <div className="space-y-1">
                <p className={labelClass}>{t("arbitration.hash_label")}</p>
                <p className="break-all font-mono text-xs">{d.recordHash ?? "—"}</p>
              </div>
              <p className="text-xs text-[var(--color-fg-muted)]">{t("arbitration.verify_how")}</p>
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/** El estado del escrow donde estuvo la ganancia de la llamada, con el enlace a su contrato. */
function EscrowState({ escrow }: { escrow: EscrowLink }) {
  const { t } = useTranslation();
  const label = ESCROW_STATES.includes(escrow.status) ? t(`arbitration.escrow.${escrow.status}`) : escrow.status;
  const url = httpsUrl(escrow.url);
  return (
    <span className="inline-flex flex-col items-start gap-0.5 max-[720px]:items-end">
      <span>
        {label}
        {escrow.day ? ` · ${escrow.day}` : ""}
      </span>
      {url && (
        <a href={url} target="_blank" rel="noopener noreferrer" className={`${linkClass} whitespace-nowrap`}>
          {t("arbitration.escrow_contract")} <ExternalLink size={11} aria-hidden="true" />
        </a>
      )}
    </span>
  );
}
