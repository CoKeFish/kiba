import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, NetworkError, type Agent, type LicenseSummary, type X402Trace } from "@/lib/api";
import { describeError } from "@/lib/errors";
import { ResponseSummary } from "@/components/results/ResponseSummary";
import { ErrorState } from "@/components/states/ErrorState";
import { LoadingState } from "@/components/states/LoadingState";
import { formatKibix, formatUsd, usdToKibix, KIBIX_LABEL } from "@/lib/format";
import { chain } from "@/lib/chain";
import { solToUsd } from "@/components/AgentManager";
import { serviceToName } from "@/lib/serviceNames";
import { DEMO_AGENTS } from "@/lib/demoAgents";
import { mascotFor } from "@/lib/agentMascots";
import { Bot, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "./playground.css";

const SAMPLE_PAYLOADS: Record<string, string> = {
  // Catálogos de medios: se compra un ítem por su assetId (los ids salen de la búsqueda federada).
  "media-catalog": `{
  "assetId": "lofi-estudio"
}`,
  "andes-stock": `{
  "assetId": "AS-0006"
}`,
  "tipos-del-sur": `{
  "assetId": "cafe-redonda"
}`,
  "yield-hunter": `{
  "token": "USDC",
  "riskTolerance": "medium"
}`,
  "risk-auditor": `{
  "protocols": ["Blend", "YieldBlox"]
}`,
  // El traductor de la demo conoce frases cortas ("good morning", "thank you"…); otro texto
  // vuelve marcado como "[ES] …", así que el ejemplo usa una que sí traduce.
  "translator-pro": `{
  "text": "good morning",
  "to": "es"
}`,
  "price-oracle": `{
  "symbols": ["XLM", "BTC", "ETH"]
}`,
  "code-reviewer": `{
  "code": "const x: any = eval('1+1');\\nconsole.log(x);",
  "language": "typescript"
}`,
  "world-clock": `{
  "zones": ["Bogotá", "Lisbon", "Tokyo"],
  "meeting": ["Bogotá", "Lisbon"]
}`,
  randomizer: `{
  "type": "pick",
  "choices": ["pizza", "sushi", "tacos"]
}`,
  "web-scraper": `{
  "url": "https://kiba.tools",
  "prompt": "extrae el título y la descripción de la página"
}`,
  // Meshy es asíncrono: esto crea la tarea; el progreso se consulta luego con { "taskId": "…" }.
  "3d-generator": `{
  "prompt": "a small wooden treasure chest, low poly",
  "quality": "standard"
}`,
  "music-generator": `{
  "prompt": "upbeat cumbia with accordion for a short video intro",
  "format": "clip",
  "instrumental": true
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
  resultId?: string;
  license?: LicenseSummary;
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
        ? `${serviceToName(service)} · ${(Number(quote.quote.amount) / chain.baseUnitsPerToken).toFixed(4)} ${chain.asset}`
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

  const agentsQuery = useQuery({
    queryKey: ["agents-list-pg"],
    queryFn: api.agents,
  });
  const liveAgents = agentsQuery.data;
  // Sin respuesta todavía (cargando o falló) no hay servicios que ofrecer. Los de ejemplo son
  // solo para cuando el catálogo responde vacío (entorno local sin servicios indexados).
  const agents = useMemo(
    () => (!liveAgents ? [] : liveAgents.length > 0 ? liveAgents : DEMO_AGENTS),
    [liveAgents],
  );

  const [service, setService] = useState(initialService);
  // `?payload=` llega desde el catálogo de medios (p.ej. { "assetId": "…" }) ya rellenado.
  const initialPayload = params.get("payload");
  const [payloadText, setPayloadText] = useState(
    initialPayload || SAMPLE_PAYLOADS[initialService] || QUICK_PROMPTS[0].payload,
  );
  const [running, setRunning] = useState(false);
  const [latest, setLatest] = useState<CallEntry | null>(null);
  // El payload no es JSON válido: se avisa junto al campo y se quita al corregirlo.
  const [payloadError, setPayloadError] = useState<string | null>(null);
  const counterRef = useRef(1);

  useEffect(() => setPayloadError(null), [payloadText]);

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

  // Con un catálogo el precio depende del ítem: si el payload trae { assetId }, se busca su precio
  // real en la búsqueda federada (gratis). Si no, el precio base del servicio.
  const assetId = useMemo(() => {
    try {
      const p = JSON.parse(payloadText) as { assetId?: unknown };
      return typeof p?.assetId === "string" ? p.assetId : undefined;
    } catch {
      return undefined;
    }
  }, [payloadText]);
  const assetQuery = useQuery({
    queryKey: ["playground-asset-price", service, assetId],
    enabled: !!service && !!assetId,
    staleTime: 60_000,
    queryFn: async () =>
      (await api.mediaSearch({ q: assetId, limit: 50 })).items.find(
        (i) => i.service === service && i.assetId === assetId,
      ) ?? null,
  });
  const assetHit = assetQuery.data;
  // Compra de un ítem de catálogo: los prompts de ejemplo (resumir, riesgos…) no aplican y el
  // precio es el del ítem, no escala con el payload.
  const isPurchase = !!assetId;
  // El precio del ítem todavía no se sabe: se está consultando o no se pudo consultar.
  const assetPriceUnknown = isPurchase && !!service && assetHit === undefined;
  // null = no hay precio que mostrar todavía (mejor un guion que un $0 que no es verdad).
  const estUsd = assetHit
    ? assetHit.priceUsd
    : selected && !assetPriceUnknown
      ? solToUsd(selected.pricePerCall)
      : null;
  const agentMascot = service ? mascotFor(service) : "/agents/circulo.png";
  const flowSteps = buildFlowSteps(t, latest?.trace, latest?.service ?? service, latest?.cost?.usd);

  async function runCall() {
    if (!service) return;
    let payload: unknown;
    try {
      payload = JSON.parse(payloadText);
    } catch (err) {
      setPayloadError(t("playground.invalid_json", { message: (err as Error).message }));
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
        resultId: data.resultId,
        license: data.license,
        durationMs: performance.now() - t0,
      });
      qc.invalidateQueries({ queryKey: ["balance"] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
    } catch (err) {
      // El motivo, en el idioma del panel (límite diario, sin permiso, fallo de Kiba…).
      let message = describeError(err, t, t("playground.err_call"));
      // La petición salió pero no volvió respuesta: la llamada pudo hacerse igual. Se avisa antes
      // de que la persona la repita.
      if (err instanceof NetworkError && !err.offline) {
        message += `\n\n${t("playground.err_call_unconfirmed")}`;
      }
      setLatest({
        id: counterRef.current,
        service,
        ok: false,
        error: message,
        durationMs: performance.now() - t0,
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="playground-page">
      <header className="playground-head">
        <h1 className="playground-title">{t("playground.title")}</h1>
        <p className="playground-subtitle">{t("playground.subtitle")}</p>
      </header>

      <div className="playground-grid">
        {/* ── Send request ── */}
        <section className="playground-card">
          <div className="playground-card__head">
            <h2 className="playground-card__title">{t("playground.send_title")}</h2>
            <p className="playground-card__desc">{t("playground.send_desc")}</p>
          </div>
          <div className="playground-card__body">
            <label className="playground-label" htmlFor="pg-agent">
              {t("playground.agent_label")}
            </label>
            <select
              id="pg-agent"
              className="playground-select"
              value={service}
              onChange={(e) => selectService(e.target.value)}
            >
              <option value="" disabled>
                {t("playground.select_agent")}
              </option>
              {/* El servicio elegido sigue a la vista aunque el catálogo no haya llegado. */}
              {service && !selected && <option value={service}>{serviceToName(service)}</option>}
              {agents.map((a: Agent) => (
                <option key={a.service} value={a.service}>
                  {serviceToName(a.service)}
                </option>
              ))}
            </select>
            {!liveAgents &&
              (agentsQuery.isError ? (
                <ErrorState
                  compact
                  error={agentsQuery.error}
                  onRetry={() => agentsQuery.refetch()}
                  retrying={agentsQuery.isFetching}
                  title={t("playground.err_catalog")}
                />
              ) : (
                <LoadingState compact />
              ))}

            <div className="playground-tip">
              <p>
                <strong>{t("playground.tip_label")}</strong>{" "}
                {isPurchase ? t("playground.tip_purchase") : t("playground.tip_text")}
              </p>
              <img
                key={service}
                src={agentMascot}
                alt=""
                aria-hidden
                className="playground-tip__mascot"
              />
            </div>

            {!isPurchase && (
            <div className="playground-prompts">
              {QUICK_PROMPTS.map((p) => (
                <button
                  key={p.labelKey}
                  type="button"
                  className="playground-prompt"
                  onClick={() => setPayloadText(p.payload)}
                  data-kb-event="playground: ejemplo rápido"
                  data-kb-ejemplo={p.labelKey}
                >
                  {t(p.labelKey)}
                </button>
              ))}
            </div>
            )}

            <label className="playground-label" htmlFor="pg-payload">
              {t("playground.payload_label")}
            </label>
            <textarea
              id="pg-payload"
              className="playground-textarea"
              value={payloadText}
              onChange={(e) => setPayloadText(e.target.value)}
              spellCheck={false}
              aria-invalid={payloadError ? true : undefined}
              aria-describedby={payloadError ? "pg-payload-error" : undefined}
            />
            {payloadError && (
              <p id="pg-payload-error" className="playground-field-error" role="alert">
                {payloadError}
              </p>
            )}

            <div className="playground-cost">
              {t("playground.estimated_cost")} <strong>{estUsd != null ? formatUsd(estUsd, 4) : "—"}</strong>
              <span style={{ color: "var(--color-fg-muted)" }}>
                {" · "}
                {assetPriceUnknown
                  ? assetQuery.isError
                    ? t("playground.price_unavailable")
                    : t("common.loading")
                  : isPurchase && assetHit
                    ? t("playground.amount_fixed")
                    : t("playground.amount_scales")}
              </span>
            </div>

            <div className="playground-run-row">
              <img
                key={`run-${service}`}
                src={agentMascot}
                alt=""
                aria-hidden
                className="playground-run-row__mascot"
              />
              <button
                type="button"
                className="playground-run-btn"
                onClick={runCall}
                disabled={!service || running}
                data-kb-event="playground: ejecutar llamada"
                data-kb-servicio={selected?.service}
              >
                <Play size={16} fill="currentColor" />
                {running ? t("playground.running") : t("playground.run_request")}
              </button>
            </div>
          </div>
        </section>

        {/* ── Right column ── */}
        <div className="playground-right">
          <section className="playground-card">
            <div className="playground-card__head">
              <div className="playground-response-head">
                <h2 className="playground-card__title" style={{ margin: 0 }}>
                  {t("playground.live_response")}
                </h2>
                <span
                  className={`playground-status ${
                    latest?.ok
                      ? "playground-status--ok"
                      : latest && !latest.ok
                        ? "playground-status--err"
                        : "playground-status--idle"
                  }`}
                >
                  {latest?.ok
                    ? "200 OK"
                    : latest && !latest.ok
                      ? t("playground.status_error")
                      : t("playground.status_idle")}
                </span>
              </div>
            </div>
            <div className="playground-card__body">
              {latest?.ok ? (
                <ResponseSummary result={latest.result} license={latest.license} resultId={latest.resultId} />
              ) : latest?.error ? (
                <pre className="playground-json" style={{ color: "var(--color-danger)" }} role="alert">
                  {latest.error}
                </pre>
              ) : (
                <p className="playground-json playground-json--placeholder">
                  {t("playground.response_placeholder")}
                </p>
              )}

              <dl className="playground-meta">
                <div>
                  <dt>{t("playground.processing_time")}</dt>
                  <dd>{latest ? `${Math.round(latest.durationMs)}ms` : "—"}</dd>
                </div>
                <div>
                  <dt>{t("playground.balance_debited")}</dt>
                  <dd>
                    {latest?.cost
                      ? `${formatKibix(usdToKibix(latest.cost.usd))} ${KIBIX_LABEL}`
                      : "—"}
                  </dd>
                </div>
                <div>
                  <dt>{t("playground.tokens_used")}</dt>
                  <dd>{latest?.ok ? estimateTokens(latest.result) : "—"}</dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="playground-card playground-flow" style={{ marginTop: 16 }}>
            <div className="playground-card__head">
              <h2 className="playground-card__title">{t("playground.payment_flow")}</h2>
              <p className="playground-card__desc">{t("playground.flow_desc")}</p>
            </div>
            <div className="playground-card__body">
              {flowSteps.map((step) => (
                <div
                  key={step.title}
                  className={`playground-flow-step${step.done ? " is-done" : ""}${step.active ? " is-active" : ""}`}
                >
                  <div className="playground-flow-dot">{step.done ? "✓" : "·"}</div>
                  <div>
                    <p className="playground-flow-title">{step.title}</p>
                    <p className="playground-flow-detail">{step.detail}</p>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <section className="playground-cta">
        <div>
          <p className="playground-cta__text">{t("playground.cta_text")}</p>
          <Link to="/app/agents" className="playground-cta-btn" data-kb-event="playground: explorar servicios">
            <Bot size={16} />
            {t("playground.explore_agents")}
          </Link>
        </div>
        <img
          key={`cta-${service}`}
          src={agentMascot}
          alt=""
          aria-hidden
          className="playground-cta__mascot"
        />
      </section>
    </div>
  );
}
