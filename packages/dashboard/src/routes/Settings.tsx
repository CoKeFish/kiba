import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import { Check, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { chain } from "@kiba/shared/lib/chain";
import { useDateLocale } from "@kiba/shared/lib/dateLocale";
import { DEVELOPER_URL } from "@kiba/shared/lib/sites";
import { EmptyState, Page, PageHeader, Panel, Split, Switch } from "@kiba/shared/ui/kit";
import { useAdvanced } from "@/lib/advanced";
import "./settings.css";

function CopyButton({ value }: { value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="k-btn k-btn--ghost k-btn--sm"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      aria-label={t("settings.copy_aria")}
    >
      {copied ? <Check size={14} style={{ color: "var(--color-success)" }} /> : <Copy size={14} />}
    </button>
  );
}

/** Fila etiqueta / valor de una lista de datos. */
function Field({
  label,
  value,
  hint,
  copy,
  link,
  mono,
}: {
  label: string;
  value: string;
  hint?: string;
  copy?: boolean;
  link?: string;
  mono?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="set-field">
      <div className="set-field__main">
        <p className="set-field__label">{label}</p>
        <p className={`set-field__value${mono ? " k-mono" : ""}`}>{value}</p>
        {hint && <p className="k-hint">{hint}</p>}
      </div>
      <div className="set-field__actions">
        {link && (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="k-btn k-btn--ghost k-btn--sm"
            aria-label={t("settings.open_explorer_aria")}
          >
            <ExternalLink size={14} />
          </a>
        )}
        {copy && <CopyButton value={value} />}
      </div>
    </div>
  );
}

/** Asistentes autorizados con la cuenta (Claude, ChatGPT…), con opción de desconectarlos. */
function ConnectedAssistants() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const qc = useQueryClient();
  const { data: conns = [], isLoading } = useQuery({
    queryKey: ["oauth-connections"],
    queryFn: api.oauthConnections,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeOAuth(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["oauth-connections"] }),
  });

  return (
    <Panel
      className="set-assistants"
      title={t("settings_page.assistants_title")}
      description={t("settings_page.assistants_desc")}
      flush
    >
      {isLoading ? (
        <p className="k-hint" style={{ padding: "0 24px 16px" }}>
          {t("common.loading")}
        </p>
      ) : conns.length === 0 ? (
        <EmptyState
          title={t("settings_page.assistants_empty")}
          action={
            <Link to="/app/connect" className="k-btn k-btn--secondary">
              {t("home.connect_cta")}
            </Link>
          }
        />
      ) : (
        <ul className="k-list">
          {conns.map((c) => (
            <li key={c.id} className="k-row">
              <div className="k-row__main">
                <p className="k-row__title">{c.client_name}</p>
                <p className="k-row__meta">
                  {c.last_used_at
                    ? t("settings_page.last_used", {
                        when: formatDistanceToNow(new Date(c.last_used_at * 1000), { addSuffix: true, locale }),
                      })
                    : t("settings_page.connected_on", {
                        date: format(new Date(c.created_at * 1000), "PP", { locale }),
                      })}
                </p>
              </div>
              <button
                type="button"
                className="k-btn k-btn--danger k-btn--sm"
                onClick={() => revoke.mutate(c.id)}
                disabled={revoke.isPending && revoke.variables === c.id}
              >
                {t("settings_page.disconnect")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export default function Settings() {
  const { t } = useTranslation();
  const locale = useDateLocale();
  const { advanced, setAdvanced } = useAdvanced();
  const { data: me } = useQuery({ queryKey: ["me"], queryFn: api.me });
  const {
    data: wallet,
    isFetching,
    refetch: refetchWallet,
  } = useQuery({
    queryKey: ["wallet"],
    queryFn: api.wallet,
    refetchInterval: 30_000,
    enabled: advanced,
  });

  return (
    <Page tone="yellow">
      <PageHeader title={t("settings.title")} description={t("settings_page.subtitle")} mascot="/agents/triangulo.png" />

      <Split
        main={
          <>

      <Panel title={t("settings_page.account_title")}>
        {me ? (
          <div className="set-fields">
            <Field label={t("settings.email_label")} value={me.email} copy />
            <Field label={t("settings.account_created_label")} value={format(new Date(me.created_at * 1000), "PP", { locale })} />
            {advanced && <Field label={t("settings.user_id_label")} value={String(me.id)} copy mono />}
          </div>
        ) : (
          <p className="k-hint">{t("settings.loading_profile")}</p>
        )}
      </Panel>

      <ConnectedAssistants />

      {advanced && (
        <Panel
          title={t("settings.custodial_wallet_title")}
          description={t("settings_page.wallet_desc")}
          action={
            <button
              type="button"
              className="k-btn k-btn--ghost k-btn--sm"
              onClick={() => refetchWallet()}
              disabled={isFetching}
              aria-label={t("settings.refresh_wallet_aria")}
            >
              <RefreshCw size={15} className={isFetching ? "set-spin" : ""} />
            </button>
          }
        >
          {wallet ? (
            <div className="set-fields">
              <Field
                label={t("settings.public_key_label", { network: chain.networkLabel })}
                value={wallet.pubkey}
                copy
                mono
                link={chain.explorerAddr(wallet.pubkey)}
              />
              <Field
                label={t("settings.onchain_balance_label")}
                value={`${wallet.asset_amount.toFixed(6)} ${wallet.asset}`}
                hint={t("settings.balance_hint", {
                  units: wallet.base_units.toLocaleString(),
                  unit_name: wallet.base_unit_name,
                })}
              />
              <Field label={t("settings.network_label")} value={chain.networkLabel} />
              <Field
                label={t("settings.treasury_wallet_label")}
                value={wallet.master_wallet}
                hint={t("settings.treasury_hint", { asset: wallet.asset })}
                copy
                mono
                link={chain.explorerAddr(wallet.master_wallet)}
              />
            </div>
          ) : (
            <p className="k-hint">{t("settings.loading_wallet")}</p>
          )}
        </Panel>
      )}

          </>
        }
        rail={
          <>
      <Panel sticker tinted>
        <label className="k-toggle-row" htmlFor="advanced-switch" style={{ cursor: "pointer" }}>
          <div>
            <p className="k-toggle-row__title">{t("nav.advanced_toggle")}</p>
            <p className="k-toggle-row__desc">{t("settings_page.advanced_desc")}</p>
          </div>
          <Switch id="advanced-switch" checked={advanced} onChange={setAdvanced} />
        </label>
        <ul className="set-reveals">
          <li>{t("settings_page.reveal_playground")}</li>
          <li>{t("settings_page.reveal_usage")}</li>
          <li>{t("settings_page.reveal_keys")}</li>
          <li>{t("settings_page.reveal_wallet")}</li>
        </ul>
      </Panel>

      <Panel title={t("settings_page.dev_title")} description={t("settings_page.dev_desc")}>
        <a href={DEVELOPER_URL} className="k-btn k-btn--secondary">
          {t("nav.for_developers")}
          <ExternalLink size={16} />
        </a>
      </Panel>
          </>
        }
      />
    </Page>
  );
}
