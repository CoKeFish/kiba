import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ErrorState } from "@/components/states/ErrorState";
import { format } from "date-fns";
import { BookOpen, Check, Copy, Trash2 } from "lucide-react";
import "./credentials.css";

const MASCOTS = {
  cuadradoPeek: "/agents/cuadrado-peek.png",
  estrella: "/agents/estrella.png",
  moradoSentado: "/agents/morado-sentado.png",
} as const;

const HELP_MASCOTS = [
  "/agents/triangulo.png",
  "/agents/circulo.png",
  "/agents/corazon.png",
] as const;

const DOCS_URL = "https://docs.kiba.tools/";

export default function Credentials() {
  const { t } = useTranslation();
  return (
    <div className="credentials-page">
      <header className="credentials-head">
        <h1 className="credentials-title">{t("credentials.title")}</h1>
        <p className="credentials-subtitle">{t("credentials.subtitle")}</p>
      </header>
      {/* Cuánto puede gastar cada clave y cada app conectada se pone en «Límites». Va fuera del
          encabezado: dentro de Configuración el encabezado de la página no se muestra. */}
      <Link to="/app/settings/limits" className="credentials-limits-link" data-kb-event="credenciales: ir a límites">
        {t("credentials.limits_link")}
      </Link>

      <ApiKeysSection />
      <OAuthSection />

      <section className="cred-cta">
        <div>
          <p className="cred-cta__text">{t("credentials.cta_text")}</p>
          <a href={DOCS_URL} target="_blank" rel="noreferrer" className="cred-cta-btn" data-kb-event="credenciales: abrir documentación">
            <BookOpen size={16} />
            {t("credentials.view_docs")}
          </a>
        </div>
        <div className="cred-cta__mascots" aria-hidden="true">
          {HELP_MASCOTS.map((src) => (
            <img key={src} src={src} alt="" className="cred-cta__mascot" />
          ))}
        </div>
      </section>
    </div>
  );
}

function ApiKeysSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["api-keys"],
    queryFn: api.apiKeys,
  });
  // Sin datos: cargando o no se pudo cargar (no es «no hay claves»).
  const keys = data ?? [];
  const [name, setName] = useState("");
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const createMut = useMutation({
    mutationFn: (n: string) => api.createApiKey(n),
    onSuccess: (data) => {
      setNewSecret(data.secret);
      setCopyFailed(false);
      setName("");
      qc.invalidateQueries({ queryKey: ["api-keys"] });
      // Una API key nueva es una conexión nueva en Límites.
      qc.invalidateQueries({ queryKey: ["limits"] });
    },
    // Si la respuesta se perdió, la clave pudo crearse igual: la lista lo dirá.
    onError: () => qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });
  const revokeMut = useMutation({
    mutationFn: (id: string) => api.revokeApiKey(id),
    // También si falla se vuelve a pedir la lista: es la que dice qué claves siguen activas.
    // Los límites se piden otra vez porque una clave revocada deja de contar en ellos.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["api-keys"] });
      qc.invalidateQueries({ queryKey: ["limits"] });
    },
  });
  // La clave que no se pudo revocar, para nombrarla en el aviso. Si ya no está en la lista, la
  // revocación sí llegó y no hay nada que avisar.
  const revokeFailed = revokeMut.isError ? keys.find((k) => k.id === revokeMut.variables) : undefined;

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    createMut.mutate(name.trim());
  };

  const copy = async () => {
    if (!newSecret) return;
    // La clave se muestra una sola vez: solo se marca «copiada» si de verdad se copió.
    try {
      await navigator.clipboard.writeText(newSecret);
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <section className="cred-card">
      <div className="cred-card__head">
        <h2 className="cred-card__title">{t("credentials.api_keys_title")}</h2>
        <p className="cred-card__desc">
          {t("credentials.api_keys_desc")}{" "}
          <code>Authorization: Bearer …</code>.
        </p>
      </div>
      <div className="cred-card__body">
        <form onSubmit={onCreate} className="cred-form">
          <input
            className="cred-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("credentials.key_name_placeholder")}
          />
          <div className="cred-create-wrap">
            <img
              src={MASCOTS.cuadradoPeek}
              alt=""
              aria-hidden
              className="cred-create-wrap__mascot"
            />
            <button type="submit" className="cred-create-btn" disabled={createMut.isPending} data-kb-event="credenciales: crear clave">
              {createMut.isPending ? t("credentials.creating") : t("credentials.create_key")}
            </button>
          </div>
        </form>

        {createMut.isError && (
          <ErrorState
            compact
            className="cred-alert"
            error={createMut.error}
            title={t("credentials.err_create")}
          />
        )}

        {newSecret && (
          <div className="cred-secret">
            <p className="cred-secret__hint">{t("credentials.secret_hint")}</p>
            <div className="cred-secret__row">
              <code className="cred-secret__code">{newSecret}</code>
              <button
                type="button"
                className="cred-copy-btn"
                onClick={copy}
                aria-label={t("credentials.copy_key_aria")}
                data-kb-event="credenciales: copiar clave"
              >
                {copied ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
            {copyFailed && (
              <p className="cred-secret__error" role="alert">
                {t("credentials.err_copy")}
              </p>
            )}
          </div>
        )}

        {revokeFailed && (
          <ErrorState
            compact
            className="cred-alert"
            error={revokeMut.error}
            title={t("credentials.err_revoke_key", { name: revokeFailed.name })}
          />
        )}

        {!data && isError ? (
          <ErrorState compact error={error} onRetry={() => refetch()} retrying={isFetching} />
        ) : !data ? (
          <p className="cred-empty__text" role="status">{t("credentials.loading")}</p>
        ) : keys.length === 0 ? (
          <div className="cred-empty">
            <img src={MASCOTS.estrella} alt="" aria-hidden className="cred-empty__mascot" />
            <p className="cred-empty__text">{t("credentials.no_keys")}</p>
          </div>
        ) : (
          <div className="cred-table-wrap">
            <table className="cred-table">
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
                    <td data-label={t("credentials.th_name")}>{k.name}</td>
                    <td className="cred-table__mono cred-table__muted" data-label={t("credentials.th_prefix")}>
                      {k.prefix}…
                    </td>
                    <td className="cred-table__muted" data-label={t("credentials.th_created")}>
                      {format(new Date(k.created_at * 1000), "MMM d, yyyy")}
                    </td>
                    <td className="cred-table__muted" data-label={t("credentials.th_last_used")}>
                      {k.last_used_at
                        ? format(new Date(k.last_used_at * 1000), "MMM d, HH:mm")
                        : t("credentials.never")}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <button
                        type="button"
                        className="cred-icon-btn"
                        onClick={() => revokeMut.mutate(k.id)}
                        disabled={revokeMut.isPending}
                        aria-label={t("credentials.revoke_named_aria", { name: k.name })}
                        data-kb-event="credenciales: revocar clave"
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
      </div>
    </section>
  );
}

function OAuthSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["oauth-connections"],
    queryFn: api.oauthConnections,
  });
  // Sin datos: cargando o no se pudo cargar (no es «no hay apps conectadas»).
  const conns = data ?? [];
  const revokeMut = useMutation({
    mutationFn: (id: string) => api.revokeOAuth(id),
    // También si falla se vuelve a pedir la lista: es la que dice qué apps siguen conectadas.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["oauth-connections"] });
      qc.invalidateQueries({ queryKey: ["limits"] });
    },
  });
  // La app que no se pudo revocar, para nombrarla en el aviso. Si ya no está en la lista, la
  // revocación sí llegó y no hay nada que avisar.
  const revokeFailed = revokeMut.isError ? conns.find((c) => c.id === revokeMut.variables) : undefined;

  return (
    <section className="cred-card">
      <div className="cred-card__head">
        <h2 className="cred-card__title">{t("credentials.connected_apps_title")}</h2>
        <p className="cred-card__desc">{t("credentials.connected_apps_desc")}</p>
      </div>
      <div className="cred-card__body">
        {revokeFailed && (
          <ErrorState
            compact
            className="cred-alert"
            error={revokeMut.error}
            title={t("credentials.err_revoke_app", { name: revokeFailed.client_name })}
          />
        )}

        {!data && isError ? (
          <ErrorState compact error={error} onRetry={() => refetch()} retrying={isFetching} />
        ) : !data ? (
          <p className="cred-empty__text" role="status">{t("credentials.loading")}</p>
        ) : conns.length === 0 ? (
          <div className="cred-empty">
            <img
              src={MASCOTS.moradoSentado}
              alt=""
              aria-hidden
              className="cred-empty__mascot cred-empty__mascot--sitting"
            />
            <p className="cred-empty__text">{t("credentials.no_connected_apps")}</p>
          </div>
        ) : (
          <div className="cred-table-wrap">
            <table className="cred-table">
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
                    <td data-label={t("credentials.th_app")}>{c.client_name}</td>
                    <td data-label={t("credentials.th_scope")}>
                      <span className="cred-badge">{c.scope}</span>
                    </td>
                    <td className="cred-table__muted" data-label={t("credentials.th_connected")}>
                      {format(new Date(c.created_at * 1000), "MMM d, yyyy")}
                    </td>
                    <td className="cred-table__muted" data-label={t("credentials.th_last_used")}>
                      {c.last_used_at
                        ? format(new Date(c.last_used_at * 1000), "MMM d, HH:mm")
                        : t("credentials.never")}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <button
                        type="button"
                        className="cred-revoke-btn"
                        onClick={() => revokeMut.mutate(c.id)}
                        disabled={revokeMut.isPending}
                        data-kb-event="credenciales: revocar app conectada"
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
      </div>
    </section>
  );
}
