import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Check, CheckCircle2, Copy, Download, ExternalLink } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { CopyCode, Details, Panel, Tabs } from "@kiba/shared/ui/kit";
import "./connect.css";

/**
 * URL pública del conector MCP remoto del gateway. Se sobreescribe en build con
 * VITE_MCP_URL (build arg) cuando exista un dominio bonito; el fallback apunta al
 * gateway de producción vivo.
 */
const MCP_URL =
  (import.meta.env.VITE_MCP_URL as string | undefined) ??
  "https://api.kiba.tools/mcp";

/** Base del gateway (sin /mcp) para el adaptador stdio `kiba-mcp` (KIBA_URL). */
const GATEWAY_BASE = MCP_URL.replace(/\/mcp\/?$/, "");

/** Instalador de un clic (Windows) publicado en los releases del repo. */
const INSTALLER_URL =
  "https://github.com/CoKeFish/kiba/releases/latest/download/Kiba-Installer-x64-setup.exe";

const INSTALL_CONFIG = JSON.stringify(
  {
    mcpServers: {
      kiba: {
        command: "npx",
        args: ["-y", "kiba-mcp"],
        env: { KIBA_URL: GATEWAY_BASE },
      },
    },
  },
  null,
  2,
);

function CopyConfigButton() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="k-btn k-btn--secondary k-btn--sm connect-config-copy"
      onClick={() =>
        navigator.clipboard.writeText(INSTALL_CONFIG).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        })
      }
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
      {copied ? t("common.copied") : t("common.copy")}
    </button>
  );
}

type Assistant = "claude" | "chatgpt" | "editor";

const STEPS: Record<"claude" | "chatgpt", string[]> = {
  claude: ["connect_page.claude_1", "connect_page.claude_2", "connect_page.claude_3"],
  chatgpt: ["connect_page.chatgpt_1", "connect_page.chatgpt_2", "connect_page.chatgpt_3"],
};

const OPEN_URL: Record<"claude" | "chatgpt", string> = {
  claude: "https://claude.ai",
  chatgpt: "https://chatgpt.com",
};

/** Asistentes que el usuario ya autorizó (se gestionan en Ajustes). */
export function ConnectedAssistants() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const { data: connections = [] } = useQuery({
    queryKey: ["oauth-connections"],
    queryFn: api.oauthConnections,
  });
  if (connections.length === 0) {
    return (
      <Panel tinted title={t("connect2.none_title")}>
        <p className="k-hint connect-rail-text">{t("connect2.none_text")}</p>
      </Panel>
    );
  }
  return (
    <Panel
      tinted
      title={t("connect_page.connected_title")}
      action={
        <Link to="/app/settings" className="k-link">
          {t("connect_page.manage")}
        </Link>
      }
      flush
    >
      <ul className="k-list">
        {connections.map((c) => (
          <li key={c.id} className="k-row">
            <CheckCircle2 size={20} style={{ color: "var(--color-success)", flexShrink: 0 }} />
            <div className="k-row__main">
              <p className="k-row__title">{c.client_name}</p>
              <p className="k-row__meta">
                {t("connect_page.connected_since", {
                  when: formatDistanceToNow(new Date(c.created_at * 1000), { addSuffix: true, locale }),
                })}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/**
 * Conectar el asistente: una pestaña por asistente con el camino más fácil
 * primero. La configuración manual queda plegada para quien la necesite.
 */
export function ConnectPanel() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Assistant>("claude");

  return (
    <Panel sticker>
        <div className="connect-body">
          <Tabs
            label={t("connect_page.choose_label")}
            value={tab}
            onChange={setTab}
            options={[
              { value: "claude", label: "Claude" },
              { value: "chatgpt", label: "ChatGPT" },
              { value: "editor", label: t("connect_page.tab_editor") },
            ]}
          />

          {tab !== "editor" ? (
            <div className="connect-tab" role="tabpanel">
              <div>
                <h2 className="connect-tab__title">
                  {t(`connect_page.${tab}_title`)}
                  {tab === "chatgpt" && <span className="k-badge k-badge--warn">{t("connect_page.beta")}</span>}
                </h2>
                <p className="connect-tab__lead">{t("connect_page.web_lead")}</p>
              </div>

              <div className="k-field">
                <span className="k-label">{t("connect_page.url_label")}</span>
                <CopyCode value={MCP_URL} />
              </div>

              <ol className="k-steps">
                {STEPS[tab].map((s) => (
                  <li key={s}>
                    <span className="connect-step-text">{t(s)}</span>
                  </li>
                ))}
              </ol>

              <div>
                <a href={OPEN_URL[tab]} target="_blank" rel="noopener noreferrer" className="k-btn k-btn--primary">
                  {t("connect_page.open", { name: tab === "claude" ? "Claude" : "ChatGPT" })}
                  <ExternalLink size={15} />
                </a>
              </div>
            </div>
          ) : (
            <div className="connect-tab" role="tabpanel">
              <div>
                <h2 className="connect-tab__title">{t("connect_page.editor_title")}</h2>
                <p className="connect-tab__lead">{t("connect_page.editor_lead")}</p>
              </div>
              <div>
                <a href={INSTALLER_URL} target="_blank" rel="noopener noreferrer" className="k-btn k-btn--primary k-btn--lg">
                  <Download size={17} />
                  {t("connect_page.download")}
                </a>
                <p className="k-hint" style={{ marginTop: 8 }}>
                  {t("connect_page.download_note")}
                </p>
              </div>
            </div>
          )}
        </div>

    </Panel>
  );
}

/** Ejemplos de lo que se le puede pedir al asistente una vez conectado. */
export function AskExamples() {
  const { t } = useTranslation();
  return (
    <Panel title={t("connect2.examples_title")} description={t("connect2.examples_desc")}>
      <ul className="connect-examples">
        {["connect2.example_1", "connect2.example_2", "connect2.example_3"].map((k) => (
          <li key={k}>{t(k)}</li>
        ))}
      </ul>
    </Panel>
  );
}

/** Configuración manual (macOS/Linux o editores sin instalador), plegada. */
export function ManualSetup() {
  const { t } = useTranslation();
  return (
    <section className="k-panel connect-manual-panel">
      <Details summary={t("connect_page.manual_summary")}>
        <div className="connect-manual">
          <p className="k-hint">{t("connect_page.manual_text")}</p>
          <div className="connect-config-wrap">
            <pre className="connect-config">{INSTALL_CONFIG}</pre>
            <CopyConfigButton />
          </div>
          <p className="k-hint">{t("connect_page.manual_keys")}</p>
        </div>
      </Details>
    </section>
  );
}
