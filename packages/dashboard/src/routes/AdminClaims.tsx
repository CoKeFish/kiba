/**
 * Cola de reclamos, solo para administradores de Kiba.
 *
 * Cada reclamo se rechaza o se devuelve, todo o una parte. Lo devuelto vuelve al usuario por
 * donde pagó y se descuenta de la ganancia retenida del publicador.
 *
 * Debajo va la lista de las cuentas administradoras, con la fecha en que se creó cada una, para
 * que quien administra pueda ver si hay alguna que no reconoce.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { useNavigate } from "react-router-dom";
import { Loader2, Lock } from "lucide-react";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, NetworkError, type AdminAccount, type Claim } from "@/lib/api";
import { describeError } from "@/lib/errors";
import { serviceToName } from "@/lib/serviceNames";
import { useAuth } from "@/lib/auth";
import { StateScreen } from "@/components/states/StateScreen";
import { ErrorState } from "@/components/states/ErrorState";
import { formatUsd, lamportsToUsd } from "@/lib/format";

// Lista vacía fija, para no confundir «todavía no hay datos» con «no hay reclamos».
const NO_CLAIMS: Claim[] = [];

const inputClass =
  "rounded-md border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-2 py-1.5 text-sm focus:outline-none focus:border-[var(--color-primary)]";

export default function AdminClaims() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { data, isError, error, refetch, isFetching, fetchStatus } = useQuery({
    queryKey: ["admin-claims"],
    queryFn: api.adminClaims,
    enabled: Boolean(user?.is_admin),
    refetchInterval: 30_000,
  });
  const claims = data ?? NO_CLAIMS;
  // Sin datos: o está cargando, o la carga falló, o no hay red y la consulta quedó en pausa.
  // Ninguno es «no hay reclamos». Con datos en caché se siguen viendo aunque el refresco falle.
  const loaded = data !== undefined;
  const offline = !loaded && fetchStatus === "paused";
  const failed = !loaded && (isError || offline);

  // Sin permiso: se explica y se ofrece una salida, en vez de devolver al Resumen sin decir nada.
  if (user && !user.is_admin)
    return (
      <StateScreen
        icon={<Lock size={26} />}
        title={t("states.no_access.title")}
        actions={
          <Button size="lg" onClick={() => navigate("/app")}>
            {t("states.no_access.back")}
          </Button>
        }
      >
        {t("states.no_access.admin_body")}
      </StateScreen>
    );

  const open = claims.filter((c) => c.status === "open");
  const closed = claims.filter((c) => c.status !== "open");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("admin_claims.title")}</h1>
        <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.subtitle")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("admin_claims.open_title")}</CardTitle>
          {/* El conteo solo con datos: «0 reclamos abiertos» sería falso si la carga falló. */}
          {loaded && <CardDescription>{t("admin_claims.open_count", { count: open.length })}</CardDescription>}
        </CardHeader>
        <CardBody className="space-y-4">
          {failed ? (
            <ErrorState
              compact
              error={offline ? new NetworkError(true) : error}
              onRetry={offline ? undefined : () => refetch()}
              retrying={isFetching}
            />
          ) : !loaded ? (
            <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.loading")}</p>
          ) : (
            open.length === 0 && <p className="text-sm text-[var(--color-fg-muted)]">{t("admin_claims.empty")}</p>
          )}
          {open.map((c) => (
            <OpenClaim key={c.id} claim={c} />
          ))}
        </CardBody>
      </Card>

      {closed.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t("admin_claims.closed_title")}</CardTitle>
          </CardHeader>
          <CardBody>
            <ul className="divide-y divide-[var(--color-border)] text-sm">
              {closed.map((c) => (
                <li key={c.id} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Badge tone={c.status === "refunded" ? "success" : "neutral"}>{t(`claims.status.${c.status}`)}</Badge>
                  <span title={c.service}>{serviceToName(c.service)}</span>
                  <span className="text-[var(--color-fg-muted)]">{c.userEmail}</span>
                  <span className="tabular-nums ml-auto">
                    {c.status === "refunded"
                      ? t("claims.refunded_amount", { usd: formatUsd(lamportsToUsd(c.refundedBaseUnits)) })
                      : formatUsd(lamportsToUsd(c.amountBaseUnits))}
                  </span>
                  {c.resolvedAt && (
                    <span className="text-xs text-[var(--color-fg-muted)]">{format(new Date(c.resolvedAt * 1000), "MMM d, HH:mm")}</span>
                  )}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      <AdminAccountsCard />
    </div>
  );
}

/** Las cuentas administradoras que hay y desde cuándo existe cada una. */
function AdminAccountsCard() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["admin-accounts"],
    queryFn: api.adminAccounts,
    enabled: Boolean(user?.is_admin),
  });
  const row = (a: AdminAccount) => (
    <li key={a.id} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="break-all">{a.email}</span>
      <span className="text-xs text-[var(--color-fg-muted)] ml-auto">
        {t("admin_claims.accounts.created", { date: format(new Date(a.createdAt * 1000), "yyyy-MM-dd") })}
      </span>
    </li>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("admin_claims.accounts.title")}</CardTitle>
        <CardDescription>{t("admin_claims.accounts.desc")}</CardDescription>
      </CardHeader>
      <CardBody className="space-y-4 text-sm">
        {isLoading && <p className="text-[var(--color-fg-muted)]">{t("admin_claims.loading")}</p>}
        {isError && <p className="text-[var(--color-danger)]">{t("admin_claims.accounts.error")}</p>}
        {data && <ul className="divide-y divide-[var(--color-border)]">{data.admins.map(row)}</ul>}
        {data && data.duplicates.length > 0 && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="warning">{t("admin_claims.accounts.duplicates_badge")}</Badge>
              <span>{t("admin_claims.accounts.duplicates_desc")}</span>
            </div>
            <ul className="divide-y divide-[var(--color-border)]">{data.duplicates.map(row)}</ul>
          </div>
        )}
        {data && data.withoutAccount.length > 0 && (
          <div className="space-y-1">
            <p>{t("admin_claims.accounts.without_account")}</p>
            <ul className="text-[var(--color-fg-muted)]">
              {data.withoutAccount.map((email) => (
                <li key={email} className="break-all">
                  {email}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function OpenClaim({ claim }: { claim: Claim }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const full = claim.amountBaseUnits / 1e7;
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const resolve = useMutation({
    mutationFn: (decision: "reject" | "refund") =>
      api.adminResolveClaim(claim.id, {
        decision,
        amount: decision === "refund" && amount.trim() !== "" ? Number(amount) : undefined,
        note: note.trim() || undefined,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-claims"] }),
  });
  const partial = amount.trim() !== "";
  const invalid = partial && !(Number(amount) > 0 && Number(amount) <= full);

  return (
    <article className="rounded-md border border-[var(--color-border)] p-4 space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <span className="font-semibold" title={claim.service}>{serviceToName(claim.service)}</span>
        <span className="tabular-nums">{formatUsd(lamportsToUsd(claim.amountBaseUnits))}</span>
        <span className="text-[var(--color-fg-muted)]">{claim.userEmail}</span>
        <span className="text-xs text-[var(--color-fg-muted)] ml-auto">
          {format(new Date(claim.createdAt * 1000), "MMM d, HH:mm")} · {t("admin_claims.call_id", { id: claim.transactionId })}
        </span>
      </div>
      <p className="text-sm whitespace-pre-wrap">{claim.reason}</p>
      <textarea
        id={`claim-note-${claim.id}`}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={2}
        placeholder={t("admin_claims.note_placeholder")}
        aria-label={t("admin_claims.note_label")}
        className={`${inputClass} w-full`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={`claim-amount-${claim.id}`}
          type="number"
          min={0}
          max={full}
          step="0.0001"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder={t("admin_claims.amount_all", { amount: full })}
          aria-label={t("admin_claims.amount_label")}
          className={`${inputClass} w-44`}
        />
        <span className="text-xs text-[var(--color-fg-muted)]">USDC</span>
        <Button size="sm" onClick={() => resolve.mutate("refund")} disabled={resolve.isPending || invalid} data-kb-event="reclamos: devolver al usuario">
          {resolve.isPending && <Loader2 size={14} className="animate-spin" />}
          {partial ? t("admin_claims.refund_partial") : t("admin_claims.refund_all")}
        </Button>
        <Button size="sm" variant="subtle" onClick={() => resolve.mutate("reject")} disabled={resolve.isPending} data-kb-event="reclamos: rechazar reclamo">
          {t("admin_claims.reject")}
        </Button>
      </div>
      {invalid && <p className="text-xs text-[var(--color-danger)]">{t("admin_claims.amount_invalid", { amount: full })}</p>}
      {resolve.isError && (
        <p className="text-xs text-[var(--color-danger)]" role="alert">
          {describeError(resolve.error, t, t("admin_claims.err_resolve"))}
        </p>
      )}
    </article>
  );
}
