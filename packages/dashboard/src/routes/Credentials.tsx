import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { BookOpen, Trash2 } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { DOCS_URL } from "@kiba/shared/lib/sites";
import { CopyCode, EmptyState, Notice, Page, PageHeader, Panel, Split } from "@kiba/shared/ui/kit";
import "./credentials.css";

export default function Credentials() {
  const { t } = useTranslation();
  return (
    <Page tone="red">
      <PageHeader
        title={t("credentials.title")}
        description={t("money.credentials.subtitle")}
        actions={
          <a href={DOCS_URL} target="_blank" rel="noreferrer" className="k-btn k-btn--secondary">
            <BookOpen size={15} />
            {t("credentials.view_docs")}
          </a>
        }
      />
      <Split main={<ApiKeysSection />} rail={<OAuthSection />} />
    </Page>
  );
}

function ApiKeysSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: keys = [], isLoading } = useQuery({
    queryKey: ["api-keys"],
    queryFn: api.apiKeys,
  });
  const [name, setName] = useState("");
  const [newSecret, setNewSecret] = useState<string | null>(null);

  const createMut = useMutation({
    mutationFn: (n: string) => api.createApiKey(n),
    onSuccess: (data) => {
      setNewSecret(data.secret);
      setName("");
      qc.invalidateQueries({ queryKey: ["api-keys"] });
    },
  });
  const revokeMut = useMutation({
    mutationFn: (id: string) => api.revokeApiKey(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    createMut.mutate(name.trim());
  };

  return (
    <Panel
      sticker
      title={t("credentials.api_keys_title")}
      description={
        <>
          {t("credentials.api_keys_desc")} <code className="k-mono">Authorization: Bearer …</code>.
        </>
      }
    >
      <div className="cred-stack">
        <form onSubmit={onCreate} className="cred-form">
          <input
            className="k-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("credentials.key_name_placeholder")}
            aria-label={t("credentials.th_name")}
          />
          <button type="submit" className="k-btn k-btn--primary" disabled={createMut.isPending || !name.trim()}>
            {createMut.isPending ? t("credentials.creating") : t("credentials.create_key")}
          </button>
        </form>

        {newSecret && (
          <Notice tone="warn">
            <p style={{ margin: "0 0 8px" }}>{t("credentials.secret_hint")}</p>
            <CopyCode value={newSecret} />
          </Notice>
        )}
        {createMut.isError && <Notice tone="err">{(createMut.error as Error).message}</Notice>}
      </div>

      {isLoading ? (
        <p className="k-hint">{t("credentials.loading")}</p>
      ) : keys.length === 0 ? (
        <EmptyState mascot="/agents/estrella.png" title={t("money.credentials.no_keys_title")} text={t("credentials.no_keys")} />
      ) : (
        <div className="k-table-wrap cred-table">
          <table className="k-table">
            <thead>
              <tr>
                <th>{t("credentials.th_name")}</th>
                <th>{t("credentials.th_prefix")}</th>
                <th>{t("credentials.th_created")}</th>
                <th>{t("credentials.th_last_used")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td style={{ fontWeight: 600 }}>{k.name}</td>
                  <td className="k-mono">{k.prefix}…</td>
                  <td className="k-num">{format(new Date(k.created_at * 1000), "MMM d, yyyy")}</td>
                  <td className="k-num">
                    {k.last_used_at ? format(new Date(k.last_used_at * 1000), "MMM d, HH:mm") : t("credentials.never")}
                  </td>
                  <td style={{ textAlign: "right" }}>
                    <button
                      type="button"
                      className="k-btn k-btn--ghost k-btn--sm"
                      onClick={() => revokeMut.mutate(k.id)}
                      disabled={revokeMut.isPending}
                      aria-label={t("credentials.revoke_named_aria", { name: k.name })}
                      title={t("credentials.revoke")}
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function OAuthSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: conns = [], isLoading } = useQuery({
    queryKey: ["oauth-connections"],
    queryFn: api.oauthConnections,
  });
  const revokeMut = useMutation({
    mutationFn: (id: string) => api.revokeOAuth(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["oauth-connections"] }),
  });

  return (
    <Panel title={t("credentials.connected_apps_title")} description={t("credentials.connected_apps_desc")} flush>
      {isLoading ? (
        <p className="k-hint" style={{ padding: "8px 20px" }}>{t("credentials.loading")}</p>
      ) : conns.length === 0 ? (
        <EmptyState mascot="/agents/morado-sentado.png" title={t("money.credentials.no_apps_title")} text={t("credentials.no_connected_apps")} />
      ) : (
        <div className="k-table-wrap">
          <table className="k-table">
            <thead>
              <tr>
                <th>{t("credentials.th_app")}</th>
                <th>{t("credentials.th_scope")}</th>
                <th>{t("credentials.th_connected")}</th>
                <th>{t("credentials.th_last_used")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {conns.map((c) => (
                <tr key={c.id}>
                  <td style={{ fontWeight: 600 }}>{c.client_name}</td>
                  <td>
                    <span className="k-badge k-mono">{c.scope}</span>
                  </td>
                  <td className="k-num">{format(new Date(c.created_at * 1000), "MMM d, yyyy")}</td>
                  <td className="k-num">
                    {c.last_used_at ? format(new Date(c.last_used_at * 1000), "MMM d, HH:mm") : t("credentials.never")}
                  </td>
                  <td style={{ textAlign: "right" }}>
                    <button
                      type="button"
                      className="k-btn k-btn--danger k-btn--sm"
                      onClick={() => revokeMut.mutate(c.id)}
                      disabled={revokeMut.isPending}
                    >
                      {t("credentials.revoke")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
