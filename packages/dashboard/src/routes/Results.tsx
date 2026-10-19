import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { format } from "date-fns";
import { api, type CallResult } from "@kiba/shared/lib/api";
import { serviceToName } from "@kiba/shared/lib/agents";
import { mascotFor } from "@kiba/shared/lib/agentMascots";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { baseUnitsToKibix, formatKibixLabel } from "@kiba/shared/lib/format";
import { EmptyState, Page, PageHeader, Panel } from "@kiba/shared/ui/kit";
import "./results.css";

/** Clase k-badge según el estado de la llamada. */
export function statusBadge(status: CallResult["status"]) {
  return status === "done"
    ? "k-badge k-badge--ok"
    : status === "error"
      ? "k-badge k-badge--err"
      : "k-badge k-badge--warn";
}

export default function Results() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const { data: results = [], isLoading } = useQuery({
    queryKey: ["results"],
    queryFn: () => api.results(100),
    // Mientras haya llamadas en curso, refresca para que pasen a "listo" solas.
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === "pending") ? 5000 : false),
  });

  return (
    <Page>
      <PageHeader title={t("results.title")} description={t("results.subtitle")} />

      <Panel flush>
        {isLoading ? (
          <p className="k-hint" style={{ padding: "16px 20px" }}>
            {t("results.loading")}
          </p>
        ) : results.length === 0 ? (
          <EmptyState
            mascot="/agents/cuadrado.png"
            title={t("home.results_empty_title")}
            text={t("home.results_empty_text")}
            action={
              <Link to="/app/connect" className="k-btn k-btn--secondary">
                {t("home.connect_cta")}
              </Link>
            }
          />
        ) : (
          <ul className="k-list">
            {results.map((r) => (
              <li key={r.resultId}>
                <Link to={`/app/results/${r.resultId}`} className="k-row">
                  <img
                    src={mascotFor(r.service)}
                    alt=""
                    aria-hidden
                    width={32}
                    height={32}
                    style={{ objectFit: "contain" }}
                  />
                  <div className="k-row__main">
                    <p className="k-row__title">{serviceToName(r.service)}</p>
                    <p className="k-row__meta">
                      {format(new Date(r.createdAt * 1000), "PPp", { locale })}
                      {r.costBaseUnits != null &&
                        ` · ${formatKibixLabel(baseUnitsToKibix(r.costBaseUnits))}`}
                    </p>
                  </div>
                  <span className={statusBadge(r.status)}>{t(`results.status.${r.status}`)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </Page>
  );
}
