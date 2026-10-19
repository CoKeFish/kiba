import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { format } from "date-fns";
import { api, type CallResult } from "@kiba/shared/lib/api";
import { serviceToName } from "@kiba/shared/lib/agents";
import { serviceLook } from "@/lib/mascotTone";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { baseUnitsToKibix, formatKibixLabel } from "@kiba/shared/lib/format";
import { EmptyState, Page, PageHeader, Panel, Tabs } from "@kiba/shared/ui/kit";
import "./results.css";

/** Clase k-badge según el estado de la llamada. */
export function statusBadge(status: CallResult["status"]) {
  return status === "done"
    ? "k-badge k-badge--ok"
    : status === "error"
      ? "k-badge k-badge--err"
      : "k-badge k-badge--warn";
}

type Filter = "all" | CallResult["status"];

export default function Results() {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<Filter>("all");
  const locale = useDateLocale();
  const { data: results = [], isLoading } = useQuery({
    queryKey: ["results"],
    queryFn: () => api.results(100),
    // Mientras haya llamadas en curso, refresca para que pasen a "listo" solas.
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === "pending") ? 5000 : false),
  });

  const count = (f: Filter) => (f === "all" ? results.length : results.filter((r) => r.status === f).length);
  const shown = filter === "all" ? results : results.filter((r) => r.status === filter);

  return (
    <Page tone="red">
      <PageHeader title={t("results.title")} description={t("results.subtitle")} mascot="/agents/cuadrado-peek.png" />

      {isLoading ? (
        <p className="k-hint">{t("results.loading")}</p>
      ) : results.length === 0 ? (
        <Panel sticker>
          <EmptyState
            mascot="/agents/cuadrado.png"
            title={t("home.results_empty_title")}
            text={t("home.results_empty_text")}
            action={
              <Link to="/app/connect" className="k-btn k-btn--primary">
                {t("home.connect_cta")}
              </Link>
            }
          />
        </Panel>
      ) : (
        <>
          <Tabs
            label={t("results2.filter_label")}
            value={filter}
            onChange={setFilter}
            options={(["all", "done", "pending", "error"] as Filter[]).map((f) => ({
              value: f,
              label: `${f === "all" ? t("results2.all") : t(`results.status.${f}`)} · ${count(f)}`,
            }))}
          />
          {shown.length === 0 ? (
            <Panel>
              <EmptyState title={t("results2.none_in_filter")} />
            </Panel>
          ) : (
            <ul className="result-grid">
              {shown.map((r) => {
                const { mascot, tone } = serviceLook(r.service);
                return (
                  <li key={r.resultId}>
                    <Link to={`/app/results/${r.resultId}`} className={`k-panel result-card k-tone-${tone}`}>
                      <span className="result-card__mascot">
                        <img src={mascot} alt="" aria-hidden />
                      </span>
                      <span className="result-card__body">
                        <span className="result-card__title">{serviceToName(r.service)}</span>
                        <span className="result-card__meta">{format(new Date(r.createdAt * 1000), "PPp", { locale })}</span>
                        <span className="result-card__foot">
                          <span className={statusBadge(r.status)}>{t(`results.status.${r.status}`)}</span>
                          {r.costBaseUnits != null && (
                            <span className="result-card__cost">{formatKibixLabel(baseUnitsToKibix(r.costBaseUnits))}</span>
                          )}
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </Page>
  );
}
