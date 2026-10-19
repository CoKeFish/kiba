import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Agent, type AgentSearchHit } from "@kiba/shared/lib/api";
import { formatKibixLabel, formatUsd, usdToKibix } from "@kiba/shared/lib/format";
import { chain } from "@kiba/shared/lib/chain";
import { serviceToName, solToUsd } from "@kiba/shared/lib/agents";
import { ArrowRight, Search } from "lucide-react";
import { DEMO_AGENTS, DEMO_AGENT_TAGS } from "@/lib/demoAgents";
import { serviceLook } from "@/lib/mascotTone";
import { useTranslation } from "react-i18next";
import { EmptyState, Page, PageHeader, Panel, Tabs } from "@kiba/shared/ui/kit";
import { useAdvanced } from "@/lib/advanced";
import "./agents.css";

const SUGGESTIONS = ["services2.suggest_1", "services2.suggest_2", "services2.suggest_3", "services2.suggest_4"];

const shortAddr = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

type Mode = "keyword" | "semantic" | "hybrid";

function matchTag(agent: Agent | AgentSearchHit, mode: Mode): Mode {
  if ("matchType" in agent && agent.matchType) return agent.matchType;
  if (DEMO_AGENT_TAGS[agent.service]) return DEMO_AGENT_TAGS[agent.service];
  return mode;
}

export default function Agents() {
  const { t } = useTranslation();
  const { advanced } = useAdvanced();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<Mode>("hybrid");
  const debounceRef = useRef<number | undefined>(undefined);
  const [debouncedQuery, setDebouncedQuery] = useState("");

  useEffect(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [query]);

  const hasQuery = debouncedQuery.length > 0;

  const { data, isFetching } = useQuery({
    queryKey: ["agents-list", debouncedQuery, mode],
    queryFn: async () =>
      hasQuery ? (await api.searchAgents(debouncedQuery, mode, 50)).results : await api.agents(),
  });

  const { data: myAgentsData } = useQuery({
    queryKey: ["my-agents"],
    queryFn: () => api.myAgents(),
  });

  useEffect(() => {
    const url =
      import.meta.env.VITE_WS_URL ||
      `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`;
    const ws = new WebSocket(url);
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "snapshot" || msg.type === "program_event") {
          qc.invalidateQueries({ queryKey: ["agents-list"] });
        }
      } catch {
        // ignore
      }
    };
    return () => {
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.onopen = () => ws.close();
      } else {
        ws.close();
      }
    };
  }, [qc]);

  const agents = useMemo(() => {
    const live = (data ?? []) as (Agent | AgentSearchHit)[];
    if (live.length > 0 || hasQuery) return live;
    return DEMO_AGENTS;
  }, [data, hasQuery]);
  const myServices = useMemo(
    () => new Set((myAgentsData ?? []).map((a) => a.service)),
    [myAgentsData],
  );

  return (
    <Page tone="pink">
      <PageHeader title={t("services.title")} description={t("services.subtitle")} mascot="/agents/heart-peek.png" />

      <div className="svc-search k-panel k-panel--sticker k-panel--tone">
        <label className="svc-search__field">
          <Search size={18} aria-hidden />
          <span className="k-sr-only">{t("services.search_label")}</span>
          <input
            type="search"
            className="k-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("services.search_placeholder")}
          />
        </label>
        <div className="svc-suggest">
          <span>{t("services2.try")}</span>
          {SUGGESTIONS.map((k) => (
            <button key={k} type="button" className="svc-suggest__chip" onClick={() => setQuery(t(k))}>
              {t(k)}
            </button>
          ))}
        </div>
        {advanced && (
          <Tabs
            label={t("agents.search_mode_label")}
            value={mode}
            onChange={setMode}
            options={(["keyword", "semantic", "hybrid"] as Mode[]).map((m) => ({
              value: m,
              label: t(`agents.mode.${m}`),
            }))}
          />
        )}
      </div>

      {agents.length === 0 ? (
        <Panel>
          <EmptyState
            mascot="/agents/triangulo.png"
            title={
              isFetching
                ? t("agents.loading")
                : hasQuery
                  ? t("services.no_match_title")
                  : t("services.none_title")
            }
            text={hasQuery && !isFetching ? t("services.no_match_text", { query: debouncedQuery }) : undefined}
          />
        </Panel>
      ) : (
        <div className="svc-grid">
          {agents.map((a) => {
            const tag = matchTag(a, mode);
            const priceUsd = solToUsd(a.pricePerCall);
            const isMine = myServices.has(a.service);
            const { mascot, tone } = serviceLook(a.service);

            return (
              <article key={a.service} className={`k-panel svc-card k-tone-${tone}`}>
                <div className="svc-card__top">
                  <span className="svc-card__mascot">
                    <img src={mascot} alt="" aria-hidden />
                  </span>
                  <div className="svc-card__heading">
                    <h2 className="svc-card__title">{serviceToName(a.service)}</h2>
                    {isMine && <span className="k-badge k-badge--brand">{t("services.yours")}</span>}
                  </div>
                </div>
                <p className="svc-card__desc" title={a.description}>{a.description}</p>
                <p className="svc-card__price">
                  <strong>{t("services.price", { price: formatKibixLabel(usdToKibix(priceUsd)) })}</strong>
                  <span>≈ {formatUsd(priceUsd, 4)}</span>
                </p>

                {advanced && (
                  <dl className="svc-card__tech">
                    <div>
                      <dt>{t("services.tech_id")}</dt>
                      <dd className="k-mono">{a.service}</dd>
                    </div>
                    <div>
                      <dt>{t("services.tech_endpoint")}</dt>
                      <dd className="k-mono">{a.endpoint}</dd>
                    </div>
                    <div>
                      <dt>{t("services.tech_owner")}</dt>
                      <dd className="k-mono">
                        <a href={chain.explorerAddr(a.ownerWallet)} target="_blank" rel="noopener noreferrer" className="k-link">
                          {shortAddr(a.ownerWallet)}
                        </a>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("services.tech_calls")}</dt>
                      <dd>{a.totalCalls.toLocaleString()} · {t(`agents.mode.${tag}`, { defaultValue: tag })}</dd>
                    </div>
                  </dl>
                )}

                <div className="svc-card__foot">
                  {advanced ? (
                    <button
                      type="button"
                      className="k-btn k-btn--secondary k-btn--sm"
                      onClick={() => navigate(`/app/playground?service=${encodeURIComponent(a.service)}`)}
                    >
                      {t("services.try_playground")}
                      <ArrowRight size={14} />
                    </button>
                  ) : (
                    <p className="k-hint">{t("services.how_to_use")}</p>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </Page>
  );
}
