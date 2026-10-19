/**
 * Componentes reutilizables de gestión de agentes (lado publisher).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type MyAgent } from "@kiba/shared/lib/api";
import { formatUsd } from "@kiba/shared/lib/format";
import { chain } from "@kiba/shared/lib/chain";
import { ChevronDown, ChevronUp, ExternalLink, Pencil, Trash2, X } from "lucide-react";
import { EmptyState, Notice } from "@kiba/shared/ui/kit";

import { serviceToName, solToUsd, usdToLamports } from "@kiba/shared/lib/agents";
import { mascotFor } from "@kiba/shared/lib/agentMascots";

export { serviceToName, solToUsd, usdToLamports };

const explorerWallet = (addr: string) => chain.explorerAddr(addr);
const explorerTx = (sig: string) => chain.explorerTx(sig);

export const PRICING_PRESETS: { labelKey: string; usd: number; hintKey: string }[] = [
  { labelKey: "agent_manager.presets.quick_lookup_label", usd: 0.01, hintKey: "agent_manager.presets.quick_lookup_hint" },
  { labelKey: "agent_manager.presets.standard_label", usd: 0.1, hintKey: "agent_manager.presets.standard_hint" },
  { labelKey: "agent_manager.presets.premium_label", usd: 0.5, hintKey: "agent_manager.presets.premium_hint" },
  { labelKey: "agent_manager.presets.heavy_label", usd: 2.0, hintKey: "agent_manager.presets.heavy_hint" },
];

export function RegisterAgentForm({ onSuccess }: { onSuccess?: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [service, setService] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [description, setDescription] = useState("");
  const [priceUsd, setPriceUsd] = useState<number>(0.1);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState<{ signature: string; pda: string } | null>(null);

  const lamports = usdToLamports(priceUsd);

  const mutation = useMutation({
    mutationFn: () =>
      api.registerAgent({
        service: service.trim().toLowerCase(),
        pricePerCallLamports: lamports,
        endpoint: endpoint.trim(),
        description: description.trim(),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["my-agents"] });
      qc.invalidateQueries({ queryKey: ["agents-list"] });
      qc.invalidateQueries({ queryKey: ["publisher-overview"] });
      setSuccess({ signature: res.signature, pda: res.pda });
      setTimeout(() => onSuccess?.(), 2500);
    },
    onError: (err: Error) => setSubmitError(err.message),
  });

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setSuccess(null);
    mutation.mutate();
  };

  if (success) {
    return (
      <div className="k-panel">
        <div className="k-panel__body">
          <Notice tone="ok">
            <strong>{t("agent_manager.register.success_title")}</strong>
          </Notice>
          <div className="dev-proof">
            <span className="dev-proof__label">PDA</span>
            <a href={explorerWallet(success.pda)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">
              {success.pda.slice(0, 8)}…{success.pda.slice(-8)}
              <ExternalLink size={14} />
            </a>
          </div>
          <div className="dev-proof">
            <span className="dev-proof__label">{t("agent_manager.register.signature_label")}</span>
            <a href={explorerTx(success.signature)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">
              {success.signature.slice(0, 8)}…{success.signature.slice(-8)}
              <ExternalLink size={14} />
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <section className="k-panel k-panel--sticker">
      <div className="k-panel__head">
        <div>
          <h2 className="k-panel__title">{t("agent_manager.register.card_title")}</h2>
          <p className="k-panel__desc">
            {t("agent_manager.register.desc_1")} <code className="dev-inline-code">register_agent</code>
            {t("agent_manager.register.desc_2", { pct: 95 })}
          </p>
        </div>
      </div>
      <div className="k-panel__body">
        <form onSubmit={onSubmit} className="dev-form">
          <div className="k-field">
            <label className="k-label" htmlFor="service">{t("agent_manager.register.service_label")}</label>
            <input
              id="service"
              className="k-input"
              type="text"
              value={service}
              onChange={(e) => setService(e.target.value)}
              placeholder={t("agent_manager.register.service_placeholder")}
              maxLength={32}
              required
            />
            <p className="k-hint">{t("agent_manager.register.service_hint")}</p>
          </div>

          <div className="k-field">
            <label className="k-label" htmlFor="endpoint">{t("agent_manager.register.endpoint_label")}</label>
            <input
              id="endpoint"
              className="k-input"
              type="url"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={t("agent_manager.register.endpoint_placeholder")}
              maxLength={256}
              required
            />
            <p className="k-hint">{t("agent_manager.register.endpoint_hint")}</p>
          </div>

          <div className="k-field">
            <label className="k-label" htmlFor="description">{t("agent_manager.register.description_label")}</label>
            <textarea
              id="description"
              className="k-textarea"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("agent_manager.register.description_placeholder")}
              maxLength={512}
              required
              rows={3}
            />
            <p className="k-hint">{t("agent_manager.register.description_hint", { len: description.length })}</p>
          </div>

          <div className="k-field">
            <span className="k-label">{t("agent_manager.register.floor_price_label")}</span>
            <p className="k-hint" style={{ marginBottom: 6 }}>
              {t("agent_manager.register.floor_price_hint_1")}{" "}
              <code>priceFn</code>{t("agent_manager.register.floor_price_hint_2")}
            </p>
            <div className="dev-presets">
              {PRICING_PRESETS.map((p) => (
                <button
                  key={p.labelKey}
                  type="button"
                  className="dev-preset"
                  aria-pressed={priceUsd === p.usd}
                  onClick={() => setPriceUsd(p.usd)}
                >
                  <p className="dev-preset__title">{t(p.labelKey)}</p>
                  <p className="dev-preset__price">${p.usd.toFixed(2)}</p>
                  <p className="dev-preset__hint">{t(p.hintKey)}</p>
                </button>
              ))}
            </div>
            <div className="dev-price-custom">
              <div className="k-field">
                <label htmlFor="custom-price" className="k-label">
                  {t("agent_manager.register.custom_label")}
                </label>
                <input
                  id="custom-price"
                  className="k-input"
                  type="number"
                  min={0.001}
                  step={0.001}
                  value={priceUsd}
                  onChange={(e) => setPriceUsd(Number(e.target.value) || 0)}
                />
              </div>
              <div className="dev-price-custom__meta">
                = {(lamports / chain.baseUnitsPerToken).toFixed(6)} {chain.asset}
                <br />= {lamports.toLocaleString()} {t("agent_manager.register.base_units")}
              </div>
            </div>
          </div>

          {submitError && <Notice tone="err">{submitError}</Notice>}

          <div className="dev-form__actions">
            <button type="submit" className="k-btn k-btn--primary k-btn--lg" disabled={mutation.isPending}>
              {mutation.isPending ? t("agent_manager.register.registering") : t("agent_manager.register.submit")}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}

export function MyAgentsSection({
  agents,
  collapsible = true,
  layout = "list",
  emptyMascot,
  showTitle = true,
}: {
  agents: MyAgent[];
  /** false cuando la página ya se titula "Mis servicios". */
  showTitle?: boolean;
  collapsible?: boolean;
  layout?: "list" | "grid";
  emptyMascot?: string;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);

  const earned = formatUsd(solToUsd(agents.reduce((sum, a) => sum + a.totalEarnedSol, 0)));

  return (
    <section className="k-panel">
      <div className="k-panel__head">
        <div>
          {showTitle && <h2 className="k-panel__title">{t("agent_manager.my_agents.title")}</h2>}
          <p className="k-panel__desc">
            {t("agent_manager.my_agents.summary", { count: agents.length })}{" "}
            <strong className="k-pos k-num">{earned}</strong>
          </p>
        </div>
        {collapsible && (
          <button
            type="button"
            className="k-btn k-btn--ghost k-btn--sm"
            aria-expanded={expanded}
            aria-label={t("agent_manager.my_agents.title")}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
          </button>
        )}
      </div>
      {(!collapsible || expanded) && (
        <div className="k-panel__body--flush">
          {agents.length === 0 ? (
            <EmptyState mascot={emptyMascot} title={t("agent_manager.my_agents.empty")} />
          ) : (
            <div className={layout === "grid" ? "dev-services dev-services--grid" : "dev-services"}>
              {agents.map((a) => (
                <MyAgentRow key={a.service} agent={a} />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function MyAgentRow({ agent }: { agent: MyAgent }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const deleteMut = useMutation({
    mutationFn: () => api.deregisterAgent(agent.service),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["my-agents"] });
      qc.invalidateQueries({ queryKey: ["agents-list"] });
      qc.invalidateQueries({ queryKey: ["publisher-overview"] });
    },
  });

  if (editing) {
    return (
      <EditAgentRow
        agent={agent}
        onCancel={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          qc.invalidateQueries({ queryKey: ["my-agents"] });
          qc.invalidateQueries({ queryKey: ["agents-list"] });
          qc.invalidateQueries({ queryKey: ["publisher-overview"] });
        }}
      />
    );
  }

  return (
    <div className="dev-service">
      <img src={mascotFor(agent.service)} alt="" aria-hidden className="dev-service__mascot" />
      <div className="dev-service__body">
      <div className="dev-service__top">
        <div className="min-w-0 flex-1">
          <h3 className="dev-service__name">{serviceToName(agent.service)}</h3>
          <span className="dev-slug">{agent.service}</span>
          <p className="dev-service__desc">{agent.description}</p>
          <div className="dev-service__stats">
            <span>
              {t("agent_manager.agent.price_label")} <strong>{formatUsd(solToUsd(agent.pricePerCallSol))}</strong>
            </span>
            <span>
              {t("agent_manager.agent.calls_label")} <strong>{agent.totalCalls.toLocaleString()}</strong>
            </span>
            <span>
              {t("agent_manager.agent.earned_label")} <strong>{formatUsd(solToUsd(agent.totalEarnedSol))}</strong>
            </span>
            <a
              href={explorerWallet(agent.owner)}
              target="_blank"
              rel="noopener noreferrer"
              className="k-link"
            >
              {t("agent_manager.agent.owner_link")} <ExternalLink size={14} />
            </a>
          </div>
        </div>
        <div className="dev-service__actions">
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setEditing(true)}>
            <Pencil size={15} />
            {t("agent_manager.agent.edit")}
          </button>
          {confirmDelete ? (
            <div style={{ display: "flex", gap: 4 }}>
              <button
                type="button"
                className="k-btn k-btn--danger k-btn--sm"
                onClick={() => deleteMut.mutate()}
                disabled={deleteMut.isPending}
              >
                {deleteMut.isPending ? "…" : t("agent_manager.agent.confirm")}
              </button>
              <button
                type="button"
                className="k-btn k-btn--ghost k-btn--sm"
                onClick={() => setConfirmDelete(false)}
                aria-label={t("agent_manager.edit.cancel")}
              >
                <X size={15} />
              </button>
            </div>
          ) : (
            <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setConfirmDelete(true)}>
              <Trash2 size={15} />
              {t("agent_manager.agent.delete")}
            </button>
          )}
        </div>
      </div>
      {deleteMut.isError && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="err">{(deleteMut.error as Error).message}</Notice>
        </div>
      )}
      </div>
    </div>
  );
}

function EditAgentRow({
  agent,
  onCancel,
  onSaved,
}: {
  agent: MyAgent;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [endpoint, setEndpoint] = useState(agent.endpoint);
  const [description, setDescription] = useState(agent.description);
  const [priceUsd, setPriceUsd] = useState(() => solToUsd(agent.pricePerCallSol));

  const mut = useMutation({
    mutationFn: () => {
      const params: { pricePerCallLamports?: number; endpoint?: string; description?: string } = {};
      if (endpoint !== agent.endpoint) params.endpoint = endpoint;
      if (description !== agent.description) params.description = description;
      const newLamports = usdToLamports(priceUsd);
      if (newLamports !== agent.pricePerCallLamports) params.pricePerCallLamports = newLamports;
      return api.updateAgent(agent.service, params);
    },
    onSuccess: onSaved,
  });

  return (
    <div className="dev-service">
      <p className="dev-service__name" style={{ marginBottom: 12 }}>{t("agent_manager.edit.title", { name: agent.service })}</p>
      <div className="dev-form">
        <div className="k-field">
          <label className="k-label" htmlFor={`ep-${agent.service}`}>{t("agent_manager.edit.endpoint_label")}</label>
          <input
            id={`ep-${agent.service}`}
            className="k-input"
            type="url"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
          />
        </div>
        <div className="k-field">
          <label className="k-label" htmlFor={`desc-${agent.service}`}>{t("agent_manager.edit.description_label")}</label>
          <textarea
            id={`desc-${agent.service}`}
            className="k-textarea"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            maxLength={512}
          />
        </div>
        <div className="k-field">
          <label className="k-label" htmlFor={`price-${agent.service}`}>{t("agent_manager.edit.price_label")}</label>
          <input
            id={`price-${agent.service}`}
            className="k-input"
            type="number"
            min={0.001}
            step={0.001}
            value={priceUsd}
            onChange={(e) => setPriceUsd(Number(e.target.value) || 0)}
          />
          <p className="k-hint">
            = {(usdToLamports(priceUsd) / chain.baseUnitsPerToken).toFixed(6)} {chain.asset}
          </p>
        </div>
        {mut.isError && <Notice tone="err">{(mut.error as Error).message}</Notice>}
        <div className="dev-form__actions">
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onCancel}>
            {t("agent_manager.edit.cancel")}
          </button>
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--sm"
            onClick={() => mut.mutate()}
            disabled={mut.isPending}
          >
            {mut.isPending ? t("agent_manager.edit.saving") : t("agent_manager.edit.save")}
          </button>
        </div>
      </div>
    </div>
  );
}
