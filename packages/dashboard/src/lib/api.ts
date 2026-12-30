import type { ClaimCategory, ClaimStage } from "./claim-stage";

export type { ClaimCategory, ClaimStage };

const BASE = "/api";

/**
 * Error del gateway. Sigue siendo un `Error` con su mensaje; además trae el estado HTTP y, cuando
 * el gateway lo manda, un código estable (`code`) para mostrar el texto en el idioma del panel.
 */
export class ApiError extends Error {
  status: number;
  code?: string;
  /** Desde cuándo se puede reintentar (segundos Unix), si el gateway lo dice. */
  retryAt?: number;
  /** El cuerpo de la respuesta, cuando trae algo más que el mensaje y el código. */
  body?: unknown;
  constructor(message: string, status: number, code?: string, retryAt?: number, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAt = retryAt;
    this.body = body;
  }
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  base = BASE,
): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
    ...init,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let code: string | undefined;
    let retryAt: number | undefined;
    let body: unknown;
    try {
      const j = await res.json();
      body = j;
      if (j.error) msg = j.error;
      if (typeof j.code === "string") code = j.code;
      if (typeof j.retryAt === "number") retryAt = j.retryAt;
    } catch {}
    throw new ApiError(msg, res.status, code, retryAt, body);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

/**
 * Tope de espera de una acción de límites (detener, reanudar, guardar). Con la red «conectada»
 * pero sin respuesta, la petición fallaría recién cuando se rinda el proxy, minutos después, y
 * mientras tanto el botón diría «Deteniendo…». Así falla a los 20 segundos y se puede reintentar.
 */
const LIMIT_ACTION_TIMEOUT_MS = 20_000;
const limitActionSignal = (): AbortSignal | undefined =>
  typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(LIMIT_ACTION_TIMEOUT_MS)
    : undefined;
/** El mismo tope para presentar, responder o decidir un reclamo: que el botón no se quede «Enviando…». */
const claimActionSignal = limitActionSignal;

export const api = {
  // Auth
  signup: (email: string, password: string) =>
    request<{ user: User }>("/signup", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    request<{ user: User }>("/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<void>("/logout", { method: "POST" }),
  me: () => request<User>("/v1/me"),

  // Balance & billing
  balance: () => request<BalanceResponse>("/v1/balance"),
  wallet: () => request<WalletResponse>("/v1/wallet"),
  topup: (amount_usd: number) =>
    request<TopupResponse>("/v1/topup", {
      method: "POST",
      body: JSON.stringify({ amount_usd }),
    }),
  // Límite diario de gasto. Solo se cambia con la sesión del panel; `null` vuelve al valor por defecto.
  limits: () => request<LimitsResponse>("/v1/limits"),
  setDailyLimit: (daily_limit_usd: number | null) =>
    request<LimitsResponse>("/v1/limits", {
      method: "PUT",
      body: JSON.stringify({ daily_limit_usd }),
      signal: limitActionSignal(),
    }),
  /** Límite propio de una conexión (un asistente o una API key); `null` la deja sin límite propio. */
  setConnectionLimit: (connectionId: string, daily_limit_usd: number | null) =>
    request<LimitsResponse>(`/v1/limits/connections/${encodeURIComponent(connectionId)}`, {
      method: "PUT",
      body: JSON.stringify({ daily_limit_usd }),
      signal: limitActionSignal(),
    }),
  /** Detiene todo el gasto de la cuenta hasta que la persona lo reanude. */
  stopSpending: () => request<LimitsResponse>("/v1/limits/stop", { method: "POST", signal: limitActionSignal() }),
  resumeSpending: () => request<LimitsResponse>("/v1/limits/resume", { method: "POST", signal: limitActionSignal() }),

  // Wallet propia del usuario
  spend: () => request<SpendStatus>("/v1/spend"),
  /** Crea la cuenta si hace falta y devuelve la trustline a firmar (o `ready`). */
  spendActivate: (address: string, kind: "privy" | "external") =>
    request<{ ready: boolean; tx?: PreparedTx }>("/v1/spend/activate", {
      method: "POST",
      body: JSON.stringify({ address, kind }),
    }),
  /** Envía USDC de la wallet a otra dirección. Sin `amount` = todo. */
  spendWithdraw: (to: string, amount?: number) =>
    request<PreparedTx & { amountBaseUnits: number }>("/v1/spend/withdraw", {
      method: "POST",
      body: JSON.stringify({ to, amount }),
    }),
  /** `{ hash, signature }` (Privy) o `{ xdr }` firmado (wallet externa). */
  spendSubmit: (body: { hash: string; signature: string } | { xdr: string }) =>
    request<{ kind: string; hash: string; explorerUrl: string }>("/v1/spend/submit", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  // Servicios externos: APIs que ya cobran con x402 o MPP, listadas con su URL.
  myExternal: () => request<ExternalService[]>("/v1/publisher/external"),
  createExternal: (body: {
    slug: string;
    name: string;
    description: string;
    url: string;
    method: string;
    params: ExternalParam[];
  }) => request<ExternalService>("/v1/publisher/external", { method: "POST", body: JSON.stringify(body) }),
  deleteExternal: (slug: string) =>
    request<{ ok: true }>(`/v1/publisher/external/${encodeURIComponent(slug)}`, { method: "DELETE" }),

  // Reclamos y retención de ganancias
  /** Qué llamadas de estas se pueden reclamar todavía y cuáles ya tienen reclamo. */
  claimsInfo: (transactionIds: number[]) =>
    request<Record<string, ClaimInfo>>("/v1/claims/info", {
      method: "POST",
      body: JSON.stringify({ transactionIds }),
    }),
  /** Presenta un reclamo: un motivo de los cuatro de las reglas y qué pasó (10 a 2.000 caracteres). */
  createClaim: (transactionId: number, category: ClaimCategory, reason: string) =>
    request<Claim>("/v1/claims", {
      method: "POST",
      body: JSON.stringify({ transactionId, category, reason }),
      signal: claimActionSignal(),
    }),
  /** Los reclamos de la cuenta, con su etapa y la transacción de su decisión. */
  myClaims: () => request<UserClaim[]>("/v1/claims"),
  /** Bandeja del publicador: los reclamos de sus servicios, sin nada que diga quién reclama. */
  publisherClaims: () => request<PublisherClaim[]>("/v1/publisher/claims"),
  /**
   * El publicador responde un reclamo, una sola vez y dentro de su plazo. `accept` decide la
   * devolución total en el momento. `amount` (USDC) va solo con `partial`; `note` es obligatoria
   * con `partial` y con `reject`.
   */
  respondToClaim: (id: number, body: ClaimResponseBody) =>
    request<PublisherClaim>(`/v1/publisher/claims/${id}/respond`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: claimActionSignal(),
    }),
  adminClaims: () => request<AdminClaim[]>("/v1/admin/claims"),
  /**
   * Decide un reclamo. `note` es la explicación, obligatoria. La devolución es total, o una parte
   * dada con `amount` (USDC) o con `percent` (no los dos). `summary` solo con `reject`: rechaza
   * sin esperar la respuesta del publicador.
   */
  adminResolveClaim: (id: number, body: ClaimDecisionBody) =>
    request<Claim>(`/v1/admin/claims/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: claimActionSignal(),
    }),
  /**
   * Cambia la confianza en un publicador, que decide cuántos días espera su ganancia. Por correo
   * o, si ese correo es de más de una cuenta, por el id de la cuenta.
   */
  adminSetPublisherTrust: (who: { email: string } | { userId: string }, trust: PublisherTrust) =>
    request<PublisherTrustResult>("/v1/admin/publishers/trust", {
      method: "POST",
      body: JSON.stringify({ ...who, trust }),
      signal: claimActionSignal(),
    }),
  /** Registro público de decisiones. No necesita sesión. */
  publicDecisions: (page = 1, pageSize = 20) =>
    request<PublicDecisions>(`/v1/arbitration/decisions?page=${page}&pageSize=${pageSize}`),
  /** Lo que fijan las reglas de arbitraje: motivos, plazos y versión. No necesita sesión. */
  arbitrationRules: () => request<ArbitrationRules>("/v1/arbitration/rules"),
  /** Las cuentas administradoras que hay, con la fecha en que se creó cada una. */
  adminAccounts: () => request<AdminAccounts>("/v1/admin/accounts"),
  publisherHolds: () => request<{ enabled: boolean; holds: Hold[] }>("/v1/publisher/holds"),

  // Calificaciones: pulgar arriba o abajo a un servicio, firmado con la wallet del usuario
  /** Si esta cuenta puede calificar el servicio, y lo que ya calificó. */
  ratingState: (service: string) => request<RatingState>(`/v1/ratings?service=${encodeURIComponent(service)}`),
  /** Guarda la calificación; queda pendiente hasta que el usuario la firme. */
  createRating: (service: string, thumb: Thumb, reason: string) =>
    request<Rating & { hasWallet: boolean; counts: boolean }>("/v1/ratings", {
      method: "POST",
      body: JSON.stringify({ service, thumb, reason }),
    }),
  rating: (id: string) => request<Rating>(`/v1/ratings/${encodeURIComponent(id)}`),
  /** Arma la transacción por firmar. `fresh`: no reutilizar una ya armada (tras un envío fallido). */
  prepareRating: (id: string, fresh = false) =>
    request<{ rating: Rating; tx?: PreparedTx; wallet?: { address: string; kind: "privy" | "external" } }>(
      `/v1/ratings/${encodeURIComponent(id)}/prepare`,
      { method: "POST", body: JSON.stringify(fresh ? { fresh: true } : {}) },
    ),

  // Depósito retirable: canal de pago del usuario. Lo que firma el usuario se envía con spendSubmit.
  channel: () => request<ChannelStatus>("/v1/channel"),
  channelOpen: (args: { address: string; amount: number; kind: "privy" | "external" }) =>
    request<PreparedTx & { amountBaseUnits: number }>("/v1/channel/open", {
      method: "POST",
      body: JSON.stringify(args),
    }),
  channelTopUp: (amount: number) =>
    request<PreparedTx & { amountBaseUnits: number }>("/v1/channel/topup", {
      method: "POST",
      body: JSON.stringify({ amount }),
    }),
  /** Kiba cobra lo consumido y el resto vuelve a la wallet, en una transacción. */
  channelLiquidate: () =>
    request<{ hash: string; paidBaseUnits: number; refundedBaseUnits: number; pendingBaseUnits: number; explorerUrl: string }>(
      "/v1/channel/liquidate",
      { method: "POST" },
    ),
  channelCloseStart: () => request<PreparedTx>("/v1/channel/close-start", { method: "POST" }),
  channelRefund: () => request<PreparedTx & { amountBaseUnits: number }>("/v1/channel/refund", { method: "POST" }),
  // Transactions
  transactions: (limit = 50) => request<Transaction[]>(`/v1/transactions?limit=${limit}`),

  // Resultados guardados de call_agent (almacén por cuenta)
  results: (limit = 50) => request<CallResult[]>(`/v1/results?limit=${limit}`),
  result: (id: string) => request<CallResult>(`/v1/results/${encodeURIComponent(id)}`),

  // Licencias (documento del archivo comprado + pago en Stellar que lo prueba)
  licenses: (limit = 50) => request<LicenseSummary[]>(`/v1/licenses?limit=${limit}`),
  /** Búsqueda federada en los catálogos de medios con licencia (gratis). `q` vacío = sin filtro. */
  mediaSearch: (opts: { q?: string; type?: MediaType; maxPriceUsd?: number; limit?: number } = {}) => {
    const qs = new URLSearchParams({ q: opts.q ?? "" });
    if (opts.type) qs.set("type", opts.type);
    if (opts.maxPriceUsd !== undefined) qs.set("maxPriceUsd", String(opts.maxPriceUsd));
    qs.set("limit", String(opts.limit ?? 50));
    return request<MediaSearchResponse>(`/v1/media/search?${qs.toString()}`);
  },
  /** Pública: no necesita sesión. */
  verifyLicense: (id: string) => request<LicenseVerification>(`/v1/licenses/${encodeURIComponent(id)}/verify`),

  // Catálogo, por el gateway: llega ordenado por relevancia y reputación, solo con los servicios
  // que pasaron la prueba de entrada, y cada uno con su perfil de confianza (`reputation`).
  agents: () => request<Agent[]>("/v1/agents"),
  searchAgents: (q: string, mode: "keyword" | "semantic" | "hybrid" = "hybrid", limit = 20) =>
    request<{ query: string; mode: string; count: number; results: AgentSearchHit[] }>(
      `/v1/agents?q=${encodeURIComponent(q)}&mode=${mode}&limit=${limit}`,
    ),

  // Direct call (proxied through gateway, debits balance, opens escrow on-chain, claims)
  call: (service: string, payload: unknown) =>
    request<{
      result: unknown;
      cost: { lamports: number; usd: number };
      newBalance: { lamports: number; usd: number };
      refill?: { signature: string; lamports: number };
      trace: X402Trace;
      /** Resultado guardado (ver en /app/results/:id). */
      resultId?: string;
      /** Licencia emitida si el servicio entregó un archivo con licencia. */
      license?: LicenseSummary;
    }>("/v1/call", {
      method: "POST",
      body: JSON.stringify({ service, payload }),
    }),

  // Servicios publicados. Con wallet propia el gateway devuelve la transacción por firmar
  // (`prepared`): se firma con esa wallet y se envía. Ver lib/wallet-sign.ts.
  myAgents: () => request<MyAgent[]>("/v1/agents/mine"),
  /** «Probar ahora»: repite la prueba de entrada al catálogo de un servicio propio. */
  probeAgent: (service: string) =>
    request<MyAgent>(`/v1/agents/${encodeURIComponent(service)}/probe`, { method: "POST" }),
  registerAgent: (params: {
    service: string;
    pricePerCallLamports: number;
    endpoint: string;
    description: string;
  }) =>
    request<{ signature: string; pda: string; owner: string } | NeedsSignature>("/v1/agents", {
      method: "POST",
      body: JSON.stringify(params),
    }).then(async (r) => {
      if (!("prepared" in r)) return r;
      const sent = await signAndSubmit(r);
      return { signature: sent.hash, pda: `stellar:${params.service}`, owner: r.wallet.address };
    }),
  updateAgent: (
    service: string,
    params: {
      pricePerCallLamports?: number;
      endpoint?: string;
      description?: string;
    },
  ) =>
    request<{ signature: string; pda: string } | NeedsSignature>(`/v1/agents/${encodeURIComponent(service)}`, {
      method: "PUT",
      body: JSON.stringify(params),
    }).then(async (r) => {
      if (!("prepared" in r)) return r;
      const sent = await signAndSubmit(r);
      return { signature: sent.hash, pda: `stellar:${service}` };
    }),
  deregisterAgent: (service: string) =>
    request<{ signature: string; service: string; rentRecovered: number } | NeedsSignature>(
      `/v1/agents/${encodeURIComponent(service)}`,
      { method: "DELETE" },
    ).then(async (r) => {
      if (!("prepared" in r)) return r;
      const sent = await signAndSubmit(r);
      return { signature: sent.hash, service, rentRecovered: 0 };
    }),

  // OAuth connections (apps the user has authorized)
  oauthConnections: () => request<OAuthConnection[]>("/v1/oauth/connections"),
  revokeOAuth: (token_id: string) =>
    request<void>(`/v1/oauth/connections/${token_id}`, { method: "DELETE" }),

  // API keys (separate from OAuth)
  apiKeys: () => request<ApiKey[]>("/v1/api-keys"),
  createApiKey: (name: string) =>
    request<{ id: string; secret: string; prefix: string }>("/v1/api-keys", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  revokeApiKey: (id: string) => request<void>(`/v1/api-keys/${id}`, { method: "DELETE" }),

  // Platform stats — treasury balance + marketplace metrics + revenue
  platformStats: () => request<PlatformStats>("/v1/platform/stats"),

  // Publisher mode — misma cuenta; habilita gestión de agentes + ingresos
  activatePublisher: (name?: string) =>
    request<{ is_publisher: boolean; publisher_name: string | null }>("/v1/publisher/activate", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  publisherOverview: () => request<PublisherOverview>("/v1/publisher/overview"),
  publisherSettlements: (limit = 50) =>
    request<PublisherSettlements>(`/v1/publisher/settlements?limit=${limit}`),
  publisherAnalytics: (days = 30) =>
    request<PublisherAnalytics>(`/v1/publisher/analytics?days=${days}`),
  // Liquidación bajo demanda: paga on-chain (vía TW) el acumulado de todos los agentes del caller.
  publisherSettle: () =>
    request<{ settlements: SettleResult[] }>("/v1/publisher/settle", { method: "POST" }),
  // Opt-in/out del publisher a la liquidación automática por lotes (cron).
  setAutoSettle: (enabled: boolean) =>
    request<{ auto_settle: boolean }>("/v1/publisher/auto-settle", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  // SOLO DEMO (gateway con DEMO_TOOLS=1): acredita 1 USDC y fondea el escrow del ciclo.
  demoFund: (service: string) =>
    request<DemoFundResult>("/v1/publisher/demo/fund", {
      method: "POST",
      body: JSON.stringify({ service }),
    }),

  // Pagos fiat (Bre-B / Stripe / Wompi) → créditos. Varios métodos a la vez.
  paymentsConfig: () => request<PaymentsConfig>("/v1/payments/config"),
  createCharge: (provider: string, amountCop: number, redirectUrl?: string) =>
    request<PaymentCharge>("/v1/payments/breb/charge", {
      method: "POST",
      body: JSON.stringify({ provider, amountCop, redirectUrl }),
    }),
  getCharge: (id: string) => request<PaymentCharge>(`/v1/payments/charge/${encodeURIComponent(id)}`),
  simulateBreb: (chargeId: string) =>
    request<{ charge: PaymentCharge; new_balance_usd: number; new_balance_kibix: number }>(
      "/v1/payments/breb/simulate",
      { method: "POST", body: JSON.stringify({ chargeId }) },
    ),
  // Redirect providers (Wompi/Stripe): tras volver del checkout, confirma y acredita.
  // transactionId = tx id (Wompi) o session id (Stripe).
  verifyPayment: (chargeId: string, transactionId: string) =>
    request<{
      charge: PaymentCharge;
      status: string;
      new_balance_usd: number;
      new_balance_kibix: number;
    }>("/v1/payments/verify", {
      method: "POST",
      body: JSON.stringify({ chargeId, transactionId }),
    }),
};

export type User = {
  id: string;
  email: string;
  /** Modo publisher activo (misma cuenta). Habilita la gestión de agentes + ingresos. */
  is_publisher?: boolean;
  publisher_name?: string | null;
  /** Puede resolver reclamos (su correo está en la lista de administradores del gateway). */
  is_admin?: boolean;
  /** Símbolo del activo de liquidación de la cadena activa. */
  asset: "SOL" | "XLM";
  /** Nombre de la unidad base (lamports/stroops). */
  base_unit_name: "lamports" | "stroops";
  /** Crédito USD del user, en unidades base del activo (chain-agnostic). */
  balance_base_units: number;
  balance_usd: number;
  created_at: number;
  /** @deprecated use balance_base_units (mismo valor numérico) */
  balance_lamports: number;
};

/** Respuesta de `/v1/balance` — chain-agnostic, con aliases legacy. */
export type BalanceResponse = {
  /** Los créditos son un prepago: con tope por cuenta y con vencimiento. */
  credit?: {
    cap_usd: number;
    room_usd: number;
    expiry_days: number;
    next_expiry: { base_units: number; usd: number; at: number } | null;
  };
  asset: "SOL" | "XLM";
  base_unit_name: "lamports" | "stroops";
  balance_base_units: number;
  balance_usd: number;
  wallet_base_units: number;
  wallet_asset_amount: number;
  wallet_usd: number;
  total_base_units: number;
  total_asset_amount: number;
  total_usd: number;
  /** @deprecated use balance_base_units */
  balance_lamports: number;
  /** @deprecated use wallet_base_units */
  wallet_lamports: number;
  /** @deprecated use wallet_asset_amount */
  wallet_sol: number;
  /** @deprecated use total_base_units */
  total_lamports: number;
  /** @deprecated use total_asset_amount */
  total_sol: number;
};

/** Respuesta de `/v1/wallet` — chain-agnostic, con aliases legacy. */
export type WalletResponse = {
  pubkey: string;
  asset: "SOL" | "XLM";
  base_unit_name: "lamports" | "stroops";
  base_units: number;
  asset_amount: number;
  master_wallet: string;
  /** @deprecated use base_units */
  lamports: number;
  /** @deprecated use asset_amount */
  sol: number;
};

export type TopupResponse = {
  ok: boolean;
  new_balance_base_units?: number;
  /** @deprecated use new_balance_base_units */
  new_balance_lamports: number;
};

/** Respuesta de `/v1/limits`: el tope de gasto por día (día calendario UTC) y lo gastado hoy. */
export type LimitsResponse = {
  /** Solo con `enforce` el límite se aplica a los cobros en este entorno. */
  mode: "enforce" | "observe" | "off";
  daily: {
    limit_usd: number;
    limit_base_units: number;
    /** true si la cuenta no fijó un límite propio y usa `default_usd`. */
    is_default: boolean;
    default_usd: number;
    /** Lo máximo que se puede fijar como límite. */
    max_usd: number;
    spent_usd: number;
    spent_base_units: number;
    /** De lo gastado hoy, lo que se pagó a una API externa y se devolvió: cuenta, pero no costó nada. */
    returned_usd?: number;
    remaining_usd: number;
    remaining_base_units: number;
    /** Cuándo se renueva (segundos Unix): las próximas 00:00 UTC. */
    resets_at: number;
  };
  // Lo que sigue es opcional: un gateway anterior a la vista «Límites» no lo manda.
  /** Si la persona detuvo el gasto de la cuenta, y desde cuándo (segundos Unix). */
  spending?: { stopped: boolean; stopped_at: number | null };
  /** Los asistentes conectados y las API keys de la cuenta, con su límite propio y lo gastado hoy. */
  connections?: LimitConnection[];
  /** Lo gastado hoy desde el propio panel (Playground), que no es una conexión. */
  panel?: { spent_usd: number; spent_base_units: number };
};

/** Una conexión de la cuenta en `/v1/limits`: un asistente conectado o una API key. */
export type LimitConnection = {
  id: string;
  kind: "assistant" | "api_key";
  /** Vacío si la conexión gastó hoy y ya no queda rastro de ella. */
  name: string;
  connected_at: number | null;
  last_used_at: number | null;
  /** false si ya no puede entrar (revocada, desconectada o vencida); sigue saliendo si gastó hoy. */
  active: boolean;
  /** null = sin límite propio: solo la frena el de la cuenta. */
  limit_usd: number | null;
  spent_usd: number;
  remaining_usd: number | null;
  /** Su límite quedó por encima del de la cuenta: manda el de la cuenta. */
  above_account_limit: boolean;
};

export type Transaction = {
  id: string;
  user_id: string;
  type: "topup" | "call" | "refund" | "expire";
  amount_lamports: number;
  service?: string;
  channel?: "sdk" | "rest" | "mcp";
  tx_signature?: string;
  status: "success" | "failed" | "pending";
  created_at: number;
};

/** Transacción armada por el gateway para que el usuario la firme. */
export type PreparedTx = {
  kind: "trustline" | "withdraw" | "channel_open" | "channel_topup" | "channel_close_start" | "channel_refund" | "rating";
  /** Hash (hex) a firmar con Privy `signRawHash`. */
  hash: string;
  /** XDR sin firmar, para wallets externas (Stellar Wallets Kit). */
  xdr: string;
  networkPassphrase: string;
};

/** Parámetro de un servicio externo: viaja en la URL (`query`) o en el cuerpo JSON (`body`). */
export type ExternalParam = {
  name: string;
  in: "query" | "body";
  description: string;
  required: boolean;
  example?: string;
};

/** Servicio externo listado en Kiba (gateway external.ts). */
export type ExternalService = {
  /** Identificador con el que lo llama un asistente: `ext:<slug>`. */
  service: string;
  slug: string;
  name: string;
  description: string;
  url: string;
  method: string;
  params: ExternalParam[];
  protocol: "x402" | "mpp";
  /** false = listado, pero Kiba todavía no puede pagarlo (MPP). */
  payable: boolean;
  /** Lo que paga el usuario por llamada, con la comisión de Kiba. */
  priceUsd: number | null;
  feeBps: number;
  calls: number;
  createdAt: number;
};

export type Thumb = "up" | "down";

/** Calificación de un servicio (gateway ratings.ts). Vive en Stellar cuando el usuario la firma. */
export type Rating = {
  ratingId: string;
  service: string;
  thumb: Thumb;
  /** Código del motivo (`accurate`, `slow`…); el texto sale de los archivos de idioma. */
  reason: string;
  /** `needs_signature`: falta la firma del usuario. `confirmed`: ya está en la red. */
  status: "needs_signature" | "confirmed" | "expired";
  txHash: string | null;
  explorerUrl: string | null;
  /** Lo último que salió mal al enviarla, si algo salió mal. */
  error: string | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
};

/** Lo que la tarjeta «¿Te sirvió?» necesita saber de un servicio para esta cuenta. */
export type RatingState = {
  service: string;
  canRate: boolean;
  /** Por qué no puede calificar ahora, si no puede. */
  blocked: { code: string; message: string; retryAt?: number } | null;
  hasWallet: boolean;
  /** Falso si su calificación aún no contará para el puntaje del servicio. */
  counts: boolean;
  pending: Rating | null;
  last: Rating | null;
  reasons: Record<Thumb, { code: string; label: string }[]>;
};

/** Una cuenta de la lista que ve el administrador (gateway admins.ts). */
export type AdminAccount = { id: string; email: string; createdAt: number };

export type AdminAccounts = {
  /** Las cuentas administradoras. */
  admins: AdminAccount[];
  /** Cuentas con el mismo correo que una administradora. No lo son. */
  duplicates: AdminAccount[];
  /** Correos de la lista de administradores que todavía no tienen cuenta. */
  withoutAccount: string[];
};

/** Qué hizo el publicador con un reclamo. `none`: no respondió a tiempo, o el servicio no tiene publicador. */
export type PublisherResponse = "accepted" | "partial" | "rejected" | "none";
/**
 * Lo mismo, como lo lee cualquiera. `not_asked`: no hubo etapa del publicador, porque ninguna
 * cuenta responde por esa llamada o porque quien reclama es quien publica el servicio. Un gateway
 * anterior manda ahí `none` o nada, con el plazo del publicador vacío (lib/claim-stage.ts).
 */
export type PublisherOutcome = PublisherResponse | "not_asked";

/**
 * La transacción propia de una decisión. `anchored`: ya está en la red. `pending`: en camino.
 * `none`: esa decisión no lleva transacción propia.
 */
export type DecisionTx = { status: "anchored" | "pending" | "none"; hash?: string; url?: string };

/** Lo que Kiba guardó de una llamada reclamada. Cada texto llega hasta un tope de caracteres. */
export type CallEvidence = {
  /** Cuándo se hizo la llamada (unix s). */
  at: number;
  /** Cómo terminó, según lo que Kiba guardó. */
  status: string;
  /** Lo que se le envió al servicio. */
  request: string;
  /** Lo que respondió el servicio, o el error. */
  response: string | null;
  error: string | null;
  /** Alguno de los textos llegó recortado. */
  truncated: boolean;
};

/** Reclamo de una llamada (gateway retention.ts). Montos en unidades base (1 USDC = 1e7). */
export type Claim = {
  id: number;
  transactionId: number;
  service: string;
  amountBaseUnits: number;
  reason: string;
  status: "open" | "rejected" | "refunded";
  refundedBaseUnits: number;
  /** La explicación de la decisión. */
  note: string | null;
  createdAt: number;
  resolvedAt: number | null;
  /** Solo en la cola de administración, y ahí no llega cuando la cuenta que mira es parte del caso. */
  userEmail?: string;
  // Arbitraje. Opcionales: un gateway anterior a ese cambio no los manda.
  /** Motivo, por categoría (sección 2 de las reglas). null en un reclamo anterior al arbitraje. */
  category?: string | null;
  rulesVersion?: string | null;
  /**
   * Hasta cuándo puede responder el publicador (unix s). null si no se le pregunta a nadie: ninguna
   * cuenta responde por esa llamada, o quien reclama es quien publica el servicio.
   */
  publisherDueAt?: number | null;
  /** null mientras corre el plazo del publicador. */
  publisherResponse?: PublisherOutcome | null;
  publisherAmountBaseUnits?: number | null;
  publisherNote?: string | null;
  publisherRespondedAt?: number | null;
  /** Hasta cuándo debería decidir Kiba (unix s). null mientras corre el plazo del publicador. */
  kibaDueAt?: number | null;
  /** Rechazado sin más trámite (sección 8 de las reglas). */
  summaryRejection?: boolean;
  /** Quién lo decidió: `kiba`, o `publisher` si el publicador aceptó la devolución total. */
  decidedBy?: string | null;
};

export type ClaimInfo = {
  /** true si la llamada todavía se puede reclamar. */
  claimable: boolean;
  /** Hasta cuándo (unix s); null si aún no tiene fecha. */
  until: number | null;
  /** El reclamo que ya tiene. Aquí no trae la etapa: se saca de sus campos (lib/claim-stage.ts). */
  claim: Claim | null;
  /** Por qué no se puede reclamar, cuando no es por el plazo: `license_purchase`. */
  why?: string;
};

/** Un reclamo en la lista de quien lo presentó (`GET /v1/claims`). */
export type UserClaim = Claim & { stage: ClaimStage; decisionTx: DecisionTx };

/** Un reclamo como lo ve el publicador: sin nada que diga quién reclama. */
export type PublisherClaim = {
  id: number;
  service: string;
  amountBaseUnits: number;
  category: string | null;
  /** Lo que escribió quien reclama. */
  reason: string;
  status: Claim["status"];
  stage: ClaimStage;
  createdAt: number;
  publisherDueAt: number | null;
  /** `not_asked` en el reclamo que esta misma cuenta presentó sobre un servicio suyo. */
  publisherResponse: PublisherOutcome | null;
  publisherAmountBaseUnits: number | null;
  publisherNote: string | null;
  publisherRespondedAt: number | null;
  kibaDueAt: number | null;
  /** ¿Todavía puede responder? */
  canRespond: boolean;
  refundedBaseUnits: number;
  /** La explicación de la decisión. */
  note: string | null;
  resolvedAt: number | null;
  decidedBy: string | null;
  summaryRejection: boolean;
  decisionTx: DecisionTx;
  call: CallEvidence | null;
};

/** `amount` en USDC, como texto con punto decimal: solo con `partial`. */
export type ClaimResponseBody =
  | { response: "accept" }
  | { response: "partial"; amount: string; note: string }
  | { response: "reject"; note: string };

/** Un reclamo como lo ve quien decide. */
export type AdminClaim = Claim & {
  stage: ClaimStage;
  /** Quien reclama es también quien publica el servicio. */
  selfClaim: boolean;
  /** La cuenta que mira es parte del caso: no puede decidirlo. */
  youAreParty: boolean;
  /** Se puede decidir ya. Mientras corre el plazo del publicador solo cabe el rechazo sin más trámite. */
  canDecide: boolean;
  /** Kiba se pasó de su plazo. El reclamo sigue abierto y la ganancia retenida. */
  kibaOverdue: boolean;
  /** null si ninguna cuenta responde por esa llamada, y también cuando la cuenta que mira es parte del caso. */
  publisherEmail: string | null;
  decisionTx: DecisionTx;
  /** La transacción de la decisión lleva varios intentos sin entrar: hay que mirarla a mano. */
  decisionTxStuck: boolean;
  /** Solo en los reclamos abiertos. */
  call: CallEvidence | null;
};

/**
 * Una decisión. Sin `amount` ni `percent`, la devolución es total. `amount` va en USDC, como
 * texto con punto decimal. `summary` solo con `reject`.
 */
export type ClaimDecisionBody =
  | { decision: "reject"; note: string; summary?: boolean }
  | { decision: "refund"; note: string; amount?: string; percent?: number };

export type PublisherTrust = "new" | "verified" | "trusted";

export type PublisherTrustResult = { ok: true; userId: string; email: string; trust: PublisherTrust; retentionDays: number };

/** Una cuenta entre las que hay que escoger cuando un correo es de más de una (409 `ambiguous_email`). */
export type TrustAccount = { id: string; email: string; createdAt: number; isPublisher: boolean; publisherName: string | null };

/** El estado del escrow donde estuvo la ganancia de una llamada reclamada. */
export type EscrowLink = {
  /**
   * `held`: la ganancia sigue retenida. `released`: se liberó al publicador. `split`: se repartió
   * entre el publicador y lo devuelto. `void`: todo se devolvió antes de fondear, no hubo escrow.
   * `pending`: todavía no entra a un escrow. `none`: esa ganancia no pasó por una retención.
   */
  status: "held" | "released" | "split" | "void" | "pending" | "none";
  contract?: string;
  url?: string;
  /** Día en que se liberó o se repartió (UTC). */
  day?: string;
};

/** Una fila del registro público de decisiones. No trae nada que identifique a nadie. */
export type PublicDecision = {
  number: number;
  service: string;
  /** Día en que se presentó y día en que se decidió (UTC), `AAAA-MM-DD`. */
  filed: string;
  decided: string;
  category: string | null;
  /** null en una decisión anterior al arbitraje: no hubo etapa del publicador. */
  publisher: PublisherOutcome | null;
  decision: "rejected" | "refund_full" | "refund_partial";
  /** Fue un rechazo sin más trámite, sin esperar al publicador. Un gateway anterior no lo manda. */
  summary?: boolean;
  /** Lo reclamado y lo devuelto, en USDC, con sus 7 decimales. */
  claimed: string;
  refunded: string;
  asset: "USDC";
  rules: string | null;
  /** El texto exacto del que sale la huella; null en una decisión anterior a este registro. */
  record: string | null;
  recordHash: string | null;
  decisionTx: DecisionTx;
  escrow: EscrowLink;
};

export type PublicDecisions = {
  rulesVersion: string;
  page: number;
  pageSize: number;
  total: number;
  decisions: PublicDecision[];
};

/** Lo que fijan las reglas de arbitraje (`GET /v1/arbitration/rules`). */
export type ArbitrationRules = {
  version: string;
  categories: string[];
  publisherResponseHours: number;
  kibaDecisionHours: number;
  textMin: number;
  textMax: number;
};

/** Ganancia de un servicio en un período, retenida en un escrow hasta que vence su plazo. */
export type Hold = {
  id: number;
  service: string;
  status: "funding" | "held" | "releasing" | "released" | "resolved" | "void";
  amountBaseUnits: number;
  /** Devuelto a usuarios por reclamos aceptados. */
  refundedBaseUnits: number;
  trust: "new" | "verified" | "trusted" | null;
  retentionDays: number | null;
  escrowId: string | null;
  periodEnd: number;
  releaseAt: number | null;
  releasedAt: number | null;
};

/** Depósito retirable del usuario (gateway channel.ts). Montos en unidades base (1 USDC = 1e7). */
export type ChannelStatus = {
  /** false si este gateway no tiene depósitos. */
  enabled: boolean;
  minDepositBaseUnits: number;
  /** Espera del retiro sin Kiba para depósitos nuevos, en ledgers (~5 s). */
  waitLedgers: number;
  latestLedger: number | null;
  /** El depósito vivo o, si no hay, el último cerrado. */
  channel: null | {
    address: string;
    kind: "privy" | "external";
    channel: string;
    state: "open" | "closing" | "liquidating" | "closed";
    depositedBaseUnits: number;
    spentBaseUnits: number;
    settledBaseUnits: number;
    availableBaseUnits: number;
    waitLedgers: number;
    closeEffectiveLedger: number | null;
    /** Cuándo se puede retirar tras pedir el retiro (unix s, estimado). */
    refundAt: number | null;
    /** Cuándo se devolverá a la wallet si nadie lo usa (unix s). */
    idleReturnAt: number | null;
    /** 'idle' si Kiba lo devolvió por inactividad. */
    closedReason: "idle" | null;
  };
  /** Días de antelación con que se avisa de la devolución por inactividad. */
  idleNoticeDays: number;
  moves: { kind: "open" | "top_up" | "settle" | "close" | "close_start" | "refund" | "claim_refund"; amount: number; txHash: string | null; createdAt: number }[];
};

/** El gateway armó la transacción y la tiene que firmar la wallet del usuario. */
export type NeedsSignature = { prepared: PreparedTx; wallet: { address: string; kind: "privy" | "external" } };

/** Firma con la wallet del usuario lo que el gateway armó y lo envía. */
async function signAndSubmit(r: NeedsSignature): Promise<{ kind: string; hash: string; explorerUrl: string }> {
  const { signPrepared } = await import("@/lib/wallet-sign");
  return api.spendSubmit(await signPrepared(r.prepared, r.wallet));
}

export type SpendStatus = {
  /** Wallet vinculada (G...), o null si el usuario aún no firmó nada con una. */
  address: string | null;
  kind: "privy" | "external" | null;
  /** USDC que tiene la wallet, fuera del depósito (unidades base). */
  balanceBaseUnits: number;
  /** App ID público de Privy (null si el gateway no tiene Privy configurado). */
  privyAppId: string | null;
};

/** Un archivo de la respuesta copiado a la cuenta (gateway files.ts); `result` ya enlaza a él. */
export type ResultFile = {
  id: string;
  name: string;
  url: string;
  contentType: string;
  bytes: number;
  sha256?: string;
  keyPath?: string;
  sourceUrl?: string;
};

export type CallResult = {
  resultId: string;
  service: string;
  status: "pending" | "done" | "error";
  resultUrl: string;
  /** Solo en el detalle (/v1/results/:id). */
  payload?: unknown;
  result?: unknown;
  error?: string;
  costBaseUnits?: number;
  explorerUrl?: string;
  createdAt: number;
  completedAt?: number;
  /** Solo en el detalle: las demás llamadas del mismo pedido (mismo taskId), en orden. */
  related?: CallResult[];
  /** Solo en el detalle: la licencia emitida por el archivo entregado, si la hay. */
  license?: LicenseSummary;
  /** Solo en el detalle: los archivos de la respuesta guardados en la cuenta. */
  files?: ResultFile[];
  /** Solo en el detalle: lo que el servicio pagó a otros servicios o APIs mientras servía esta llamada. */
  subCalls?: SubCall[];
};

/** Un pago que un servicio hizo a otro (o a una API x402) mientras servía una llamada del usuario. */
export type SubCall = {
  resultId: string;
  service: string;
  status: "pending" | "done" | "error";
  costBaseUnits?: number;
  costUsd?: number;
  explorerUrl?: string;
  createdAt: number;
  completedAt?: number;
};

export type MediaType = "image" | "audio" | "video" | "model" | "document" | "font" | "other";

/** Un ítem de un catálogo de medios, tal como lo devuelve la búsqueda federada (gateway media.ts). */
export type MediaHit = {
  service: string;
  assetId: string;
  title: string;
  type: MediaType | string;
  description?: string;
  tags?: string[];
  mimeType?: string;
  bytes?: number;
  priceUsd: number;
  previewUrl?: string;
  sha256?: string;
  license?: { name?: string; attribution?: boolean; exclusive?: boolean; user?: string[]; notes?: string };
};

export type MediaSearchResponse = {
  query: string;
  catalogsQueried: number;
  count: number;
  items: MediaHit[];
  hint: string;
};

/** Términos de una licencia (ver packages/sdk/src/license.ts). */
export type LicenseTerms = {
  name?: string;
  usage?: string[];
  user?: string[];
  geo?: string[];
  attribution?: boolean;
  exclusive?: boolean;
  transferable?: boolean;
  duration?: string;
  termsUrl?: string;
  notes?: string;
};

/** Resumen de una licencia: el documento del archivo comprado y el pago en Stellar que lo prueba. */
export type LicenseSummary = {
  id: string;
  status: "valid" | "revoked";
  service: string;
  payTo?: string;
  publisher?: string;
  assetId?: string;
  assetSha256: string;
  title?: string;
  terms: LicenseTerms;
  /** El documento en JSON canónico; su SHA-256 es documentSha256. */
  documentUrl: string;
  documentSha256: string;
  /** Los primeros 8 bytes de documentSha256 como entero: lo que lleva el pago. */
  reference: string;
  txHash?: string;
  explorerUrl?: string;
  verifyUrl: string;
  dashboardUrl: string;
  issuedAt: number;
  revokedAt?: number;
};

export type LicenseVerification = {
  id: string;
  verified: boolean;
  /** Todavía sin transacción de pago (llega segundos después de la compra). */
  pending: boolean;
  checks: { document: boolean; paymentFound: boolean; paymentCommits: boolean; notRevoked: boolean };
  status: "valid" | "revoked";
  error?: string;
  summary: LicenseSummary;
};

export type Agent = {
  service: string;
  description: string;
  endpoint: string;
  pricePerCall: number; // en unidades del token de la cadena (SOL/XLM)
  ownerWallet: string;
  acceptedToken: "SOL" | "XLM" | "USDC";
  totalCalls: number;
  totalEarned: number;
  createdAt: number;
  source: "chain" | "fallback";
  /** Perfil de confianza que agrega el gateway. Ausente en los servicios de ejemplo. */
  reputation?: Reputation;
};

/** Perfil de confianza de un servicio (lo calcula el gateway con lo que está en la cadena). */
export type Reputation = {
  /** unrated = sin puntaje todavía; new = muy pocas llamadas pagadas para juzgarlo. */
  state: "unrated" | "new" | "established";
  formulaVersion: string;
  /** Probabilidad, calculada con cautela, de que una llamada pagada salga bien (0 a 1). */
  score: number | null;
  /** Más de la mitad de sus llamadas recientes fallaron o se reembolsaron. */
  lowQuality?: boolean;
  publisher: { level: string | null; verified?: boolean };
};

/** Cómo va la entrada de un servicio propio al catálogo. */
export type AgentListing = {
  listed: boolean;
  probe: "passed" | "failed" | "pending" | "off";
  reason?: "unreachable" | "manifest_mismatch" | "no_platform_key" | "wrong_platform_key" | "unexpected";
  checkedAt?: number;
  nextAt?: number;
};

/** Lo que hace falta para el badge «Publicador verificado». */
export type PublisherChecklist = {
  probe: boolean;
  identity: boolean;
  wallet: boolean;
  level: string | null;
  verified: boolean;
};

export type AgentSearchHit = Agent & {
  score: number;
  matchType: "keyword" | "semantic" | "hybrid";
};

export type OAuthConnection = {
  id: string;
  client_name: string;
  scope: string;
  created_at: number;
  last_used_at?: number;
};

export type ApiKey = {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at?: number;
};

export type MyAgent = {
  pda: string;
  owner: string;
  service: string;
  pricePerCallLamports: number;
  pricePerCallSol: number;
  endpoint: string;
  description: string;
  totalCalls: number;
  totalEarnedLamports: number;
  totalEarnedSol: number;
  // Netos del ledger (opcionales: toleran gateway viejo durante el deploy).
  pendingLamports?: number;
  pendingSol?: number;
  settledLamports?: number;
  settledSol?: number;
  createdAt: number;
  // Entrada al catálogo, checklist del badge y perfil (opcionales: toleran gateway viejo).
  listing?: AgentListing;
  checklist?: PublisherChecklist;
  reputation?: Reputation;
};

/** Respuesta de POST /v1/publisher/demo/fund (solo demo, gateway con DEMO_TOOLS=1). */
export type DemoFundResult = {
  ok: boolean;
  service: string;
  amount_base_units: number;
  earning_id: number;
  /** true si el fondeo TW confirmó on-chain; false = earning acreditado off-chain (legacy). */
  funded: boolean;
  escrow_id: string | null;
  tx_hash: string | null;
  explorer_url: string | null;
};

export type PaymentMethod = {
  provider: string;
  label: string;
  country: string | null;
  mode: "qr" | "redirect" | "deposit";
  sandbox: boolean;
};

export type PaymentsConfig = {
  cop_usd_rate: number;
  kibix_per_usd: number;
  methods: PaymentMethod[];
};

export type PaymentCharge = {
  id: string;
  method: string;
  reference: string;
  amount_cop: number;
  amount_usd: number;
  kibix: number;
  status: "pending" | "paid" | "expired";
  detail: {
    llave?: string;
    qrPayload?: string;
    instructions?: string;
    checkoutUrl?: string;
    // Depósito cripto (Stellar USDC)
    depositAddress?: string;
    memo?: string;
    network?: string;
    asset?: string;
    amountUsdc?: number;
  };
  created_at: number;
  paid_at: number | null;
};

export type PayoutWallet = {
  address: string;
  base_units: number;
  asset_amount: number;
  usd: number;
};

export type SettleResult = {
  service: string;
  status: "settled" | "skipped" | "failed";
  amountLamports: number;
  escrowId?: string;
  reason?: string;
};

export type PublisherOverview = {
  asset: "SOL" | "XLM";
  base_unit_name: "lamports" | "stroops";
  is_publisher: boolean;
  publisher_name: string | null;
  auto_settle?: boolean;
  min_payout?: { base_units: number; asset_amount: number; usd: number };
  fee: { bps: number; pct: number };
  totals: {
    agents: number;
    calls: number;
    earned_asset: number;
    earned_usd: number;
    // Desglose neto (opcionales: toleran gateway viejo durante el deploy).
    pending_asset?: number;
    pending_usd?: number;
    settled_asset?: number;
    settled_usd?: number;
  };
  wallet: {
    pubkey: string;
    base_units: number;
    asset_amount: number;
    usd: number;
  };
  // Wallets OWNER de los agentes: donde aterriza el dinero liquidado.
  payout?: {
    wallets: PayoutWallet[];
    total_base_units: number;
    total_asset_amount: number;
    total_usd: number;
  };
  agents: MyAgent[];
};

export type SettlementRef = { ref: string; kind: "tx" | "contract" | "opaque" };

export type PublisherSettlement = {
  id: number;
  service: string;
  pay_to: string;
  amount_base_units: number;
  amount_asset: number;
  net_base_units: number;
  net_asset: number;
  net_usd: number;
  status: "pending" | "settled" | "failed";
  created_at: number;
  settled_at: number | null;
  refs: SettlementRef[];
};

export type PublisherSettlements = {
  asset: string;
  base_unit_name: string;
  fee: { bps: number; pct: number };
  settlements: PublisherSettlement[];
};

export type PublisherAnalytics = {
  asset: string;
  base_unit_name: string;
  days: number;
  series: Array<{
    day: string;
    calls: number;
    earned_base_units: number;
    earned_asset: number;
    earned_usd: number;
  }>;
};

export type X402Step =
  | {
      type: "discover";
      service: string;
      endpoint: string;
      pricePerCall: number;
      durationMs: number;
      timestamp: number;
    }
  | {
      type: "402_received";
      quote: { amount: string; payTo: string; asset: string; nonce: string; expiresAt: number };
      durationMs: number;
      timestamp: number;
    }
  | {
      type: "escrow_opened";
      signature: string;
      amount: string;
      nonce: string;
      durationMs: number;
      timestamp: number;
    }
  | {
      type: "service_responded";
      status: number;
      claimSignature?: string;
      claimedAmount?: string;
      durationMs: number;
      timestamp: number;
    };

export type X402Trace = {
  service: string;
  endpoint: string;
  totalDurationMs: number;
  steps: X402Step[];
};

export type PlatformStats = {
  asset: "SOL" | "XLM";
  base_unit_name: "lamports" | "stroops";
  treasury: {
    pubkey: string;
    base_units: number;
    asset_amount: number;
    usd: number;
    /** @deprecated use base_units */
    lamports: number;
    /** @deprecated use asset_amount */
    sol: number;
  };
  fee: { bps: number; pct: number };
  marketplace: {
    total_agents: number;
    total_agents_on_chain: number;
    total_calls: number;
  };
  lifetime: {
    total_volume_asset: number;
    total_volume_usd: number;
    owner_earnings_asset: number;
    owner_earnings_usd: number;
    estimated_fees_asset: number;
    estimated_fees_usd: number;
    /** @deprecated use total_volume_asset */
    total_volume_sol: number;
    /** @deprecated use owner_earnings_asset */
    owner_earnings_sol: number;
    /** @deprecated use estimated_fees_asset */
    estimated_fees_sol: number;
  };
};
