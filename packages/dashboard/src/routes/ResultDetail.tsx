import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router-dom";
import { format } from "date-fns";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { serviceToName } from "@kiba/shared/lib/agents";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { baseUnitsToKibix, formatKibixLabel } from "@kiba/shared/lib/format";
import { Details, Notice, Page, Panel, Split } from "@kiba/shared/ui/kit";
import { serviceLook } from "@/lib/mascotTone";
import { ResultPreview, latestState } from "@/components/results/ResultPreview";
import { field } from "@/components/results/content";
import { statusBadge } from "@/routes/Results";
import "./results.css";

export default function ResultDetail() {
  const { id = "" } = useParams();
  const { t } = useTranslation();
  const locale = useDateLocale();
  const { data: r, isLoading, error } = useQuery({
    queryKey: ["result", id],
    queryFn: () => api.result(id),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 5000 : false),
  });

  const latest = r ? latestState(r) : undefined;
  const history = r?.related?.length
    ? [r, ...r.related].sort((a, b) => a.createdAt - b.createdAt)
    : [];

  return (
    <Page tone={r ? serviceLook(r.service).tone : "red"}>
      <Link to="/app/results" className="k-link" style={{ alignSelf: "flex-start" }}>
        <ArrowLeft size={16} /> {t("results.back")}
      </Link>

      {isLoading ? (
        <p className="k-hint">{t("results.loading")}</p>
      ) : error || !r || !latest ? (
        <Notice tone="err">{t("results.not_found")}</Notice>
      ) : (
        <>
          <header className="k-page-head">
            <div className="result-head">
              <span className="result-card__mascot result-head__mascot">
                <img src={serviceLook(r.service).mascot} alt="" aria-hidden />
              </span>
              <div>
              <div className="result-title">
                <h1 className="k-page-head__title">{serviceToName(r.service)}</h1>
                <span className={statusBadge(r.status)}>{t(`results.status.${r.status}`)}</span>
              </div>
              <p className="k-page-head__desc">
                {format(new Date(r.createdAt * 1000), "PPpp", { locale })}
                {r.costBaseUnits != null &&
                  ` · ${formatKibixLabel(baseUnitsToKibix(r.costBaseUnits))}`}
              </p>
              </div>
            </div>
          </header>

          <Split
            main={
              <>

          {latest.status === "pending" ? (
            <Notice>{t("results.pending_hint")}</Notice>
          ) : latest.status === "error" ? (
            <Notice tone="err">{latest.error}</Notice>
          ) : (
            <Panel title={t("results.content")} sticker>
              <ResultPreview call={latest} />
            </Panel>
          )}

              </>
            }
            rail={
              <>
          {history.length > 0 && (
            <Panel title={t("results.history")} flush>
              <ol className="k-list">
                {history.map((h) => (
                  <li key={h.resultId} className="k-row">
                    <span className="k-row__meta k-num" style={{ margin: 0 }}>
                      {format(new Date(h.createdAt * 1000), "HH:mm:ss")}
                    </span>
                    <span className={statusBadge(h.status)}>{t(`results.status.${h.status}`)}</span>
                    <span className="k-row__main k-hint">{String(field(h.result, "status") ?? "")}</span>
                    {h.resultId !== r.resultId && (
                      <Link to={`/app/results/${h.resultId}`} className="k-link">
                        {t("results.open")}
                      </Link>
                    )}
                  </li>
                ))}
              </ol>
            </Panel>
          )}

          {/* Lo técnico (respuesta y solicitud en bruto, comprobante de pago) queda plegado. */}
          <section className="k-panel result-tech">
            {latest.result != null && (
              <Details summary={t("results.output")}>
                <pre className="result-json">{JSON.stringify(latest.result, null, 2)}</pre>
              </Details>
            )}
            <Details summary={t("results.input")}>
              <pre className="result-json">{JSON.stringify(r.payload, null, 2)}</pre>
            </Details>
            {r.explorerUrl && (
              <div className="result-tech__link">
                <a href={r.explorerUrl} target="_blank" rel="noopener noreferrer" className="k-link">
                  {t("results_page.receipt")} <ExternalLink size={13} />
                </a>
              </div>
            )}
          </section>
              </>
            }
          />
        </>
      )}
    </Page>
  );
}
