import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Agent, type X402Trace } from "@kiba/shared/lib/api";
import { formatKibix, formatUsd, usdToKibix, KIBIX_LABEL } from "@kiba/shared/lib/format";
import { chain } from "@kiba/shared/lib/chain";
import { serviceToName, solToUsd } from "@kiba/shared/lib/agents";
import { DEMO_AGENTS } from "@/lib/demoAgents";
import { mascotFor } from "@kiba/shared/lib/agentMascots";
import { Bot, Check, Play } from "lucide-react";
import { Notice, Page, PageHeader, Panel } from "@kiba/shared/ui/kit";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "./playground.css";

const SAMPLE_PAYLOADS: Record<string, string> = {
  "yield-hunter": `{
  "token": "USDC",
  "riskTolerance": "medium"
}`,
  "risk-auditor": `{
  "protocols": ["Blend", "YieldBlox"]
}`,
  "translator-pro": `{
  "text": "The quarterly report shows a 12% increase in revenue across all regions.",
  "to": "es"
}`,
  "price-oracle": `{
  "symbols": ["XLM", "BTC", "ETH"],
  "vs": "USD"
}`,
  "code-reviewer": `{
  "code": "const x: any = eval('1+1');\\nconsole.log(x);",
  "language": "typescript"
}`,
};

const QUICK_PROMPTS: { labelKey: string; payload: string }[] = [
  {
    labelKey: "playground.quick_prompts.summarize",
    payload: `{
  "text": "The quarterly report shows a 12% increase in revenue across all regions.",
  "to": "es"
}`,
  },
  {
    labelKey: "playground.quick_prompts.list_risks",
    payload: `{
  "protocols": ["Blend", "YieldBlox", "Aquarius"]
}`,
  },
  {
    labelKey: "playground.quick_prompts.explain",
    payload: `{
  "text": "Explain blockchain escrow in simple terms for a non-technical user.",
  "to": "en"
}`,
  },
];

interface CallEntry {
  id: number;
  service: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  cost?: { usd: number };
  trace?: X402Trace;
  durationMs: number;
}

type FlowStep = { title: string; detail: string; done: boolean; active: boolean };

function buildFlowSteps(
  t: TFunction,
  trace: X402Trace | undefined,
  service: string,
  costUsd?: number,
): FlowStep[] {
  const quote = trace?.steps.find((s) => s.type === "402_received");
  const escrow = trace?.steps.find((s) => s.type === "escrow_opened");
  const responded = trace?.steps.find((s) => s.type === "service_responded");

  const steps: Omit<FlowStep, "active">[] = [
    {
      title: t("playground.flow.quote_title"),
      detail: quote
        ? `${service} · ${(Number(quote.quote.amount) / chain.baseUnitsPerToken).toFixed(4)} ${chain.asset}`
        : t("playground.flow.quote_waiting"),
      done: !!quote,
    },
    {
      title: t("playground.flow.payment_title"),
      detail: escrow
        ? escrow.signature && escrow.signature !== "NO_ONCHAIN_PROGRAM_ID"
          ? t("playground.flow.escrow_onchain")
          : t("playground.flow.balance_debited_demo")
        : t("playground.flow.authorize"),
      done: !!escrow,
    },
    {
      title: t("playground.flow.executed_title"),
      detail: responded
        ? t("playground.flow.executed_detail", { status: responded.status })
        : t("playground.flow.executed_waiting"),
      done: !!responded,
    },
    {
      title: t("playground.flow.result_title"),
      detail:
        responded && responded.status >= 200 && responded.status < 300
          ? t("playground.flow.result_ready")
          : costUsd != null
            ? t("playground.flow.debited", { amount: formatUsd(costUsd, 4) })
            : t("playground.flow.result_awaiting"),
      done: !!(responded && responded.status >= 200 && responded.status < 300),
    },
  ];

  const firstPending = steps.findIndex((s) => !s.done);
  return steps.map((s, i) => ({
    ...s,
    active: firstPending === -1 ? false : i === firstPending,
  }));
}

function estimateTokens(result: unknown): string {
  if (result == null) return "—";
  const text = JSON.stringify(result);
  return String(Math.max(1, Math.round(text.length / 4)));
}

export default function Playground() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const initialService = params.get("service") || "";

  const { data: liveAgents = [] } = useQuery({
    queryKey: ["agents-list-pg"],
    queryFn: api.agents,
  });
  const agents = liveAgents.length > 0 ? liveAgents : DEMO_AGENTS;

  const [service, setService] = useState(initialService);
  const [payloadText, setPayloadText] = useState(
    SAMPLE_PAYLOADS[initialService] || QUICK_PROMPTS[0].payload,
  );
  const [running, setRunning] = useState(false);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [latest, setLatest] = useState<CallEntry | null>(null);
  const counterRef = useRef(1);

  useEffect(() => {
    if (!service && agents.length > 0) {
      const first = agents[0].service;
      setService(first);
      setPayloadText(SAMPLE_PAYLOADS[first] || QUICK_PROMPTS[0].payload);
    }
  }, [agents, service]);

  function selectService(svc: string) {
    setService(svc);
    setPayloadText(SAMPLE_PAYLOADS[svc] || QUICK_PROMPTS[0].payload);
    setParams({ service: svc });
  }

  const selected = useMemo(
    () => agents.find((a: Agent) => a.service === service),
    [agents, service],
  );

  const estUsd = selected ? solToUsd(selected.pricePerCall) : 0;
  const agentMascot = service ? mascotFor(service) : "/agents/circulo.png";
  const flowSteps = buildFlowSteps(t, latest?.trace, latest?.service ?? service, latest?.cost?.usd);

  async function runCall() {
    if (!service) return;
    let payload: unknown;
    try {
      payload = JSON.parse(payloadText);
    } catch (err) {
      setJsonError(t("playground.invalid_json", { message: (err as Error).message }));
      return;
    }

    counterRef.current += 1;
    setRunning(true);
    const t0 = performance.now();
    try {
      const data = await api.call(service, payload);
      setLatest({
        id: counterRef.current,
        service,
        ok: true,
        result: data.result,
        cost: { usd: data.cost.usd },
        trace: data.trace,
        durationMs: performance.now() - t0,
      });
      qc.invalidateQueries({ queryKey: ["balance"] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
    } catch (err) {
      setLatest({
        id: counterRef.current,
        service,
        ok: false,
        error: (err as Error).message,
        durationMs: performance.now() - t0,
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <Page tone="blue">
      <PageHeader
        title={t("playground.title")}
        description={t("money.playground.subtitle")}
        actions={
          <Link to="/app/agents" className="k-btn k-btn--secondary">
            <Bot size={15} />
            {t("playground.explore_agents")}
          </Link>
        }
      />

      <div className="pg-grid">
        {/* ── Petición ── */}
        <Panel title={t("playground.send_title")} description={t("playground.send_desc")} sticker>
          <div className="pg-form">
            <div className="k-field">
              <label className="k-label" htmlFor="pg-agent">
                {t("playground.agent_label")}
              </label>
              <div className="pg-agent">
                <img key={service} src={agentMascot} alt="" aria-hidden className="pg-agent__mascot" />
                <select id="pg-agent" className="k-select" value={service} onChange={(e) => selectService(e.target.value)}>
                  <option value="" disabled>
                    {t("playground.select_agent")}
                  </option>
                  {agents.map((a: Agent) => (
                    <option key={a.service} value={a.service}>
                      {serviceToName(a.service)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <p className="k-hint">
              <strong>{t("playground.tip_label")}</strong> {t("playground.tip_text")}
            </p>

            <div className="k-choices">
              {QUICK_PROMPTS.map((p) => (
                <button
                  key={p.labelKey}
                  type="button"
                  className="k-choice pg-prompt"
                  aria-pressed={payloadText === p.payload}
                  onClick={() => {
                    setPayloadText(p.payload);
                    setJsonError(null);
                  }}
                >
                  {t(p.labelKey)}
                </button>
              ))}
            </div>

            <div className="k-field">
              <label className="k-label" htmlFor="pg-payload">
                {t("playground.payload_label")}
              </label>
              <textarea
                id="pg-payload"
                className="k-textarea k-textarea--mono pg-payload"
                value={payloadText}
                onChange={(e) => {
                  setPayloadText(e.target.value);
                  setJsonError(null);
                }}
                spellCheck={false}
              />
            </div>
            {jsonError && <Notice tone="err">{jsonError}</Notice>}

            <div className="pg-run">
              <p className="k-hint">
                {t("playground.estimated_cost")} <strong className="k-num">{formatUsd(estUsd, 4)}</strong> ·{" "}
                {t("playground.amount_scales")}
              </p>
              <button type="button" className="k-btn k-btn--primary k-btn--lg" onClick={runCall} disabled={!service || running}>
                <Play size={16} fill="currentColor" />
                {running ? t("playground.running") : t("playground.run_request")}
              </button>
            </div>
          </div>
        </Panel>

        {/* ── Respuesta + flujo de pago ── */}
        <div className="pg-right">
          <Panel
            title={t("playground.live_response")}
            action={
              <span className={`k-badge ${latest?.ok ? "k-badge--ok" : latest ? "k-badge--err" : ""}`}>
                {latest?.ok ? "200 OK" : latest ? t("playground.status_error") : t("playground.status_idle")}
              </span>
            }
          >
            {latest?.ok ? (
              <pre className="pg-json">{JSON.stringify(latest.result, null, 2)}</pre>
            ) : latest?.error ? (
              <pre className="pg-json pg-json--err">{latest.error}</pre>
            ) : (
              <p className="pg-json pg-json--placeholder">{t("playground.response_placeholder")}</p>
            )}

            <dl className="pg-meta">
              <div>
                <dt>{t("playground.processing_time")}</dt>
                <dd>{latest ? `${Math.round(latest.durationMs)}ms` : "—"}</dd>
              </div>
              <div>
                <dt>{t("playground.balance_debited")}</dt>
                <dd>{latest?.cost ? `${formatKibix(usdToKibix(latest.cost.usd))} ${KIBIX_LABEL}` : "—"}</dd>
              </div>
              <div>
                <dt>{t("playground.tokens_used")}</dt>
                <dd>{latest?.ok ? estimateTokens(latest.result) : "—"}</dd>
              </div>
            </dl>
          </Panel>

          <Panel title={t("playground.payment_flow")} description={t("playground.flow_desc")}>
            <ol className="pg-flow">
              {flowSteps.map((step) => (
                <li
                  key={step.title}
                  className={`pg-flow__step${step.done ? " is-done" : ""}${step.active ? " is-active" : ""}`}
                  aria-current={step.active ? "step" : undefined}
                >
                  <span className="pg-flow__dot" aria-hidden>
                    {step.done ? <Check size={14} /> : null}
                  </span>
                  <div>
                    <p className="pg-flow__title">{step.title}</p>
                    <p className="pg-flow__detail">{step.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Panel>
        </div>
      </div>
    </Page>
  );
}
