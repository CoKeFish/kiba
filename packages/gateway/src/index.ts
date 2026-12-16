/**
 * Kiba Gateway — UX layer encima del SDK + smart contract.
 *
 *  - Sign-up + login (email + password)
 *  - Custodial wallet por usuario (transparente)
 *  - Saldo en USD (rate fijo demo, en prod oracle)
 *  - OAuth 2.0 PKCE para MCP clients
 *  - /v1/call que descuenta saldo y llama al SDK por debajo
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { initDb } from './db';
import {
  callAndStore,
  failOrphanedResults,
  getResult,
  licenseDtoForCall,
  listResults,
  ratingPromptField,
  relatedResults,
  resolveParentCall,
  resultDto,
  subCallsField,
} from './results';
import { fileDto, filesForResult, initFilesDir, sendResultFile } from './files';
import {
  authenticate,
  createUser,
  getUser,
  getUserByToken,
  setAutoSettle,
  setPublisher,
  signJwt,
  verifyJwt,
} from './auth';
import {
  authorizeSession,
  createOAuthSession,
  exchangeCodeForToken,
  getOAuthClient,
  getOAuthSession,
  refreshAccessToken,
  registerOAuthClient,
  revokeToken,
} from './oauth';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {
  authServerMetadata,
  mcpTokenVerifier,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
} from './mcp-oauth';
import { handleMcpRequest } from './mcp';
import { callX402Url, x402PayerAddress, X402_NETWORK } from './x402';
import { handleMppSell, listMppServices, mppRefund, mppSellEnabled } from './mpp-sell';
import { runTreasuryPayments } from './treasury-pay';
import { mppSessionsEnabled, prepareSessionOpen, registerSession, runMppSessionJob, sessionInfo } from './mpp-session';
import {
  callExternal,
  isExternalService,
  listExternal,
  listMyExternal,
  registerExternal,
  removeExternal,
} from './external';
import { assertTopupAllowed, creditStatus, expireCredits, getBalance, getTransactions, lamportsToUsd, topup } from './billing';
import {
  getPaymentProvider,
  getProvider,
  listProviders,
  getCharge as getChargeById,
  verifyCharge as verifyChargeRouted,
  COP_USD_RATE,
  copToUsd,
} from './payments';
import { listAgents, masterWalletPubkey, platformPublicKey } from './proxy';
import { getLicense, licenseDto, listLicenses, verifyLicense } from './licenses';
import { searchMedia } from './media';
import { settleAgent, settleAllDue, MIN_PAYOUT, recordEarning } from './settlement';
import { runUsageJob, usageEnabled, usageReporterAddress } from './usage';
import { identityEnabled, registrationDocument, runIdentityJob } from './identity';
import {
  RatingError,
  createRating,
  feedbackDocument,
  getRating,
  prepareRating,
  ratingPrompt,
  ratingState,
  ratingsEnabled,
  runRatingsJob,
} from './ratings';
import { runScoreJob, scoreEnabled } from './profile';
import { directEnabled, runDirectJob } from './direct';
import { SCORE_DOCS_URL, reputationIndex, reputationReport } from './report';
import { FORMULA_VERSION, PARAMS } from './score';
import { ATTEST_TAG2, attestEnabled, attestationDocument, runAttestJob } from './attest';
import { catalog, isSearchMode, probeNow, runEntryProbes, withListing } from './catalog';
import { probeMode } from './listing';
import { listUserSettlements, getDailySeries } from './publisher';
import { enqueueChainTask } from './treasury-queue';
import { kibaPayEnabled, payForCall, reconcileKibaPays } from './kiba-pay';
import {
  getSpendStatus,
  prepareActivation,
  prepareWithdraw,
  submitPrepared,
} from './spend';
import {
  claimInfoForTransactions,
  createClaim,
  isAdminEmail,
  listClaimsForAdmin,
  listClaimsOfUser,
  listHoldsOfPublisher,
  resolveClaim,
  retentionEnabled,
  runRetentionJob,
  setPublisherTrustByEmail,
  RETENTION_DAYS,
  type Trust,
} from './retention';
import {
  channelsEnabled,
  getChannelStatus,
  liquidateChannel,
  runChannelJob,
  prepareChannelCloseStart,
  prepareChannelOpen,
  prepareChannelRefund,
  prepareChannelTopUp,
} from './channel';
import {
  addressOnChainBalance,
  getMasterWallet,
  getOnChainBalance,
  getUserBalances,
} from './wallets';
import { ASSET, ASSET_USD_RATE, BASE_UNITS_PER_TOKEN, explorerTxUrl } from './chain';
import { BASE_UNIT_NAME } from './wallets';
import { PLATFORM_FEE_BPS, BPS_DENOMINATOR } from 'kiba-sdk';
import {
  deregisterAgent,
  listMyAgents,
  registerAgent,
  updateAgent,
  validateRegisterInput,
  validateUpdateInput,
  needsSignature,
} from './agents';
import {
  createApiKey,
  getUserByApiKey,
  listApiKeys,
  listOAuthConnections,
  revokeApiKey,
  revokeOAuthByPrefix,
} from './api-keys';
import {
  authorizeView,
  authorizedView,
  dashboardView,
  landingView,
  loginView,
  signupView,
} from './views';

const PORT = Number(process.env.PORT) || 8000;

const app = express();
// Detrás de un reverse proxy con TLS terminado (Traefik en Coolify, proxy de Railway):
// confiar en X-Forwarded-* del primer hop para que req.protocol/req.secure sean correctos.
app.set('trust proxy', 1);
// CORS con credentials habilitado para los frontends locales (dashboard SPA + landing).
// Express acepta también un origin function que refleja el origin del request si está en allowlist.
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS ?? 'http://localhost:3020,http://localhost:3010,http://localhost:5173,http://localhost:4321,http://localhost:8000')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Self-origin: cuando el gateway sirve HTML (consent page, login page) el form
// hace POST al propio gateway. El browser manda Origin = el propio dominio,
// pero no es cross-origin de verdad — los browsers nativamente lo permiten.
// Express cors() no distingue, así que añadimos PUBLIC_URL a la allowlist si
// está seteada para que no se rechace.
const PUBLIC_URL = process.env.PUBLIC_URL;
if (PUBLIC_URL && !ALLOWED_ORIGINS.includes(PUBLIC_URL)) {
  ALLOWED_ORIGINS.push(PUBLIC_URL);
}
// Base URL pública del gateway: issuer en la metadata OAuth y resource del /mcp.
const MCP_ISSUER = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

// CORS: allowlist con credentials para los frontends propios. Pero los endpoints
// públicos del connector remoto (discovery OAuth, DCR, token, /mcp) los consumen
// Claude/ChatGPT desde orígenes arbitrarios → CORS permisivo (refleja el origin).
const allowlistCors = cors({
  origin: (origin, cb) => {
    // Sin origin (curl, server-to-server) → permitido
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} no permitido`));
  },
  credentials: true,
});
const mcpPublicCors = cors({
  origin: true, // refleja cualquier origin
  exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID'],
  methods: ['GET', 'POST', 'OPTIONS', 'DELETE'],
});
const MCP_PUBLIC_PATHS = [
  /^\/\.well-known\//,
  /^\/register$/,
  /^\/authorize$/,
  /^\/token$/,
  /^\/revoke$/,
  /^\/mcp(?:\/|$)/,
];
app.use((req, res, next) =>
  MCP_PUBLIC_PATHS.some((re) => re.test(req.path))
    ? mcpPublicCors(req, res, next)
    : allowlistCors(req, res, next),
);

app.use(express.static(path.join(__dirname, '../public')));
// Guarda el cuerpo crudo (req.rawBody) además de parsear JSON: Stripe firma el webhook
// sobre el body EXACTO, así que necesitamos los bytes originales para verificar.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  }),
);
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ─── Session middleware ───────────────────────────────────────
interface SessionUser {
  id: number;
  email: string;
}
declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
      bearerUser?: { id: number; email: string };
    }
  }
}

function loadSession(req: Request, _res: Response, next: NextFunction) {
  const cookie = req.cookies?.session;
  if (!cookie) return next();
  const payload = verifyJwt<SessionUser>(cookie);
  if (payload) req.user = { id: payload.id, email: payload.email };
  next();
}

function requireSession(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    const next_url = req.originalUrl;
    return res.redirect(`/login?next=${encodeURIComponent(next_url)}`);
  }
  next();
}

/**
 * Auth middleware that accepts EITHER:
 *   - Session cookie (set on /login, used by the dashboard)
 *   - Bearer token (OAuth-issued or API key, used by MCP/SDK clients)
 *
 * Populates req.bearerUser so downstream handlers don't care which path was used.
 */
async function requireAuth(req: Request, res: Response, next: NextFunction) {
  // 1. Session cookie (loadSession ran first via app.use)
  if (req.user) {
    req.bearerUser = { id: req.user.id, email: req.user.email };
    return next();
  }
  // 2. Bearer token
  try {
    const auth = req.header('Authorization');
    if (auth?.startsWith('Bearer ')) {
      const token = auth.slice(7);
      // Try OAuth-issued tokens first
      let user = await getUserByToken(token);
      // Then try API keys (sk_live_*)
      if (!user) {
        const apiUser = await getUserByApiKey(token);
        if (apiUser) user = await getUser(apiUser.id);
      }
      if (user) {
        req.bearerUser = { id: user.id, email: user.email };
        return next();
      }
    }
    res.status(401).json({ error: 'authentication required' });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
}

function wantsJson(req: Request): boolean {
  return req.is('application/json') !== false || req.accepts(['html', 'json']) === 'json';
}

app.use(loadSession);

// ═══════════════════════════════════════════════════════════════
//   Public pages
// ═══════════════════════════════════════════════════════════════

app.get('/', (req, res) => {
  res.send(landingView(!!req.user));
});

/**
 * Commit del que salió esta imagen. GIT_COMMIT queda grabado en la imagen al construirla; si no
 * está, vale el que Coolify le pasa al contenedor (SOURCE_COMMIT).
 */
const COMMIT = (process.env.GIT_COMMIT || process.env.SOURCE_COMMIT || '').trim() || 'unknown';
const STARTED_AT = new Date().toISOString();

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'kiba-gateway', commit: COMMIT, startedAt: STARTED_AT });
});

// ─── Signup ────────────────────────────────────────────────────

app.get('/signup', (req, res) => {
  res.send(signupView(undefined, req.query.next as string | undefined));
});

app.post('/signup', async (req, res) => {
  const json = wantsJson(req);
  const { email, password } = req.body;
  const next_url = (req.query.next as string) || '/dashboard';
  const fail = (status: number, msg: string) => {
    if (json) return res.status(status).json({ error: msg });
    return res.status(status).send(signupView(msg, req.query.next as string | undefined));
  };

  if (!email || !password) return fail(400, 'Email y contraseña requeridos');
  if (password.length < 6) return fail(400, 'Mínimo 6 caracteres');

  const result = await createUser(email, password);
  if ('error' in result) return fail(400, result.error);

  const token = signJwt({ id: result.id, email: result.email });
  res.cookie('session', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });

  if (json) {
    return res.json({
      user: {
        id: String(result.id),
        email: result.email,
        balance_lamports: result.balance_lamports,
        is_publisher: !!result.is_publisher,
        publisher_name: result.publisher_name ?? null,
        created_at: result.created_at,
      },
    });
  }
  res.redirect(next_url);
});

// ─── Login ─────────────────────────────────────────────────────

app.get('/login', (req, res) => {
  res.send(loginView(undefined, req.query.next as string | undefined));
});

app.post('/login', async (req, res) => {
  const json = wantsJson(req);
  const { email, password } = req.body;
  const next_url = (req.query.next as string) || '/dashboard';
  const user = await authenticate(email, password);
  if (!user) {
    if (json) return res.status(401).json({ error: 'Email o contraseña incorrectos' });
    return res.status(401).send(loginView('Email o contraseña incorrectos', next_url));
  }
  const token = signJwt({ id: user.id, email: user.email });
  res.cookie('session', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });

  if (json) {
    return res.json({
      user: {
        id: String(user.id),
        email: user.email,
        balance_lamports: user.balance_lamports,
        is_publisher: !!user.is_publisher,
        publisher_name: user.publisher_name ?? null,
        created_at: user.created_at,
      },
    });
  }
  res.redirect(next_url);
});

app.get('/logout', (_req, res) => {
  res.clearCookie('session');
  res.redirect('/');
});

app.post('/logout', (_req, res) => {
  res.clearCookie('session');
  res.json({ ok: true });
});

// ─── Dashboard ─────────────────────────────────────────────────

app.get('/dashboard', requireSession, async (req, res) => {
  const user = await getUser(req.user!.id);
  if (!user) return res.redirect('/logout');

  const balances = await getUserBalances(user.id);

  res.send(
    dashboardView({
      email: user.email,
      creditUsd: balances.creditUsd,
      walletLamports: balances.walletLamports,
      walletSol: balances.walletSol,
      walletUsd: balances.walletUsd,
      totalUsd: balances.totalUsd,
      totalSol: balances.totalSol,
      walletPubkey: '',
      transactions: await getTransactions(user.id),
    }),
  );
});

async function handleTopup(req: Request, res: Response) {
  const json = wantsJson(req);
  const amount = Number(req.body.amount ?? req.body.amount_usd);
  const userId = req.bearerUser!.id;

  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    if (json) return res.status(400).json({ error: 'invalid amount (must be 0 < n <= 1000)' });
    return res.status(400).send('invalid amount');
  }
  // Tope de créditos por cuenta: son un prepago, no un lugar donde guardar dinero.
  try {
    await assertTopupAllowed(userId, amount);
  } catch (err) {
    const capMsg = (err as Error).message;
    if (json) return res.status(400).json({ error: capMsg });
    return res.status(400).send(capMsg);
  }
  await topup(userId, amount);
  const balance = await getBalance(userId);

  if (json) {
    return res.json({
      ok: true,
      new_balance_lamports: balance,
      balance_usd: lamportsToUsd(balance),
    });
  }
  res.redirect('/dashboard');
}

app.post('/topup', requireAuth, handleTopup);
app.post('/v1/topup', requireAuth, handleTopup);

// ─── Pagos fiat (Bre-B / PSP) → créditos ──────────────────────────
// Recargas para usuarios locales (Colombia) sin wallet ni web3. El provider
// abstrae la pasarela; hoy corre el sandbox de Bre-B (ver payments.ts).

function chargeToJson(c: import('./payments').Charge) {
  return {
    id: c.id,
    method: c.method,
    reference: c.reference,
    amount_cop: c.amountCop,
    amount_usd: c.amountUsd,
    kibix: c.kibix,
    status: c.status,
    detail: c.detail,
    created_at: c.createdAt,
    paid_at: c.paidAt,
  };
}

app.get('/v1/payments/config', requireAuth, (_req, res) => {
  res.json({
    cop_usd_rate: COP_USD_RATE,
    kibix_per_usd: 10_000,
    // Todos los métodos activos a la vez; el usuario elige en la UI.
    methods: listProviders().map((p) => ({
      provider: p.id,
      label: p.label,
      country: p.country ?? null,
      mode: p.mode, // 'qr' (in-app) | 'redirect' (checkout del PSP)
      sandbox: p.sandbox,
    })),
  });
});

app.post('/v1/payments/breb/charge', requireAuth, async (req, res) => {
  const amountCop = Math.floor(Number(req.body?.amountCop));
  if (!Number.isFinite(amountCop) || amountCop < 1000) {
    return res.status(400).json({ error: 'amountCop must be at least 1000 COP' });
  }
  if (amountCop > 4_000_000) {
    return res.status(400).json({ error: 'amountCop capped at 4,000,000 COP in demo mode' });
  }
  // El tope se revisa antes de cobrar: no se le cobra a nadie una recarga que no cabe.
  try {
    await assertTopupAllowed(req.bearerUser!.id, copToUsd(amountCop));
  } catch (err) {
    return res.status(400).json({ error: (err as Error).message });
  }
  const redirectUrl =
    typeof req.body?.redirectUrl === 'string' ? req.body.redirectUrl : undefined;
  // El cliente elige el método; si no manda, usa el default disponible.
  const providerId =
    typeof req.body?.provider === 'string' && req.body.provider ? req.body.provider : undefined;
  try {
    const provider = providerId ? getProvider(providerId) : getPaymentProvider();
    const charge = await provider.createCharge({ userId: req.bearerUser!.id, amountCop, redirectUrl });
    res.status(201).json(chargeToJson(charge));
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    res.status(msg.includes('not available') ? 400 : 500).json({ error: msg });
  }
});

app.get('/v1/payments/charge/:id', requireAuth, async (req, res) => {
  const charge = await getChargeById(String(req.params.id), req.bearerUser!.id);
  if (!charge) return res.status(404).json({ error: 'charge not found' });
  res.json(chargeToJson(charge));
});

/**
 * Sandbox: simula que el usuario pagó por su app bancaria (representa el webhook
 * del PSP). En producción esto lo dispararía el webhook firmado del PSP, no el cliente.
 */
app.post('/v1/payments/breb/simulate', requireAuth, async (req, res) => {
  const chargeId = String(req.body?.chargeId ?? '');
  if (!chargeId) return res.status(400).json({ error: 'chargeId required' });
  // Enruta al provider del PROPIO cobro y exige que sea sandbox: así NO se puede
  // "simular" (auto-acreditar) un cobro real de Stripe/Wompi sin pagar.
  const existing = await getChargeById(chargeId, req.bearerUser!.id);
  if (!existing) return res.status(404).json({ error: 'charge not found' });
  const p = getProvider(existing.provider);
  if (!p.sandbox || !p.confirmCharge) {
    return res.status(400).json({ error: 'simulate only available for sandbox charges' });
  }
  try {
    const { charge, newBalanceUsd } = await p.confirmCharge(chargeId, req.bearerUser!.id);
    res.json({
      charge: chargeToJson(charge),
      new_balance_usd: newBalanceUsd,
      new_balance_kibix: Math.round(newBalanceUsd * 10_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
  }
});

/**
 * Redirect providers (Wompi/Stripe): tras volver del checkout con el id de la
 * transacción/sesión, el front llama aquí para confirmar contra la API del PSP y
 * acreditar si está aprobada. `transactionId` = tx id (Wompi) o session id (Stripe).
 */
app.post(['/v1/payments/verify', '/v1/payments/wompi/verify'], requireAuth, async (req, res) => {
  const chargeId = String(req.body?.chargeId ?? '');
  // providerTxId: tx/session/order id de los redirect providers; vacío para depósitos
  // cripto (Stellar), que se identifican por memo on-chain.
  const providerTxId = String(req.body?.transactionId ?? req.body?.id ?? '');
  if (!chargeId) {
    return res.status(400).json({ error: 'chargeId required' });
  }
  try {
    // Enruta al provider guardado en el cobro (Wompi tx id / Stripe session id / Stellar memo).
    const { charge, newBalanceUsd, status } = await verifyChargeRouted({
      chargeId,
      userId: req.bearerUser!.id,
      providerTxId,
    });
    res.json({
      charge: chargeToJson(charge),
      status,
      new_balance_usd: newBalanceUsd,
      new_balance_kibix: Math.round(newBalanceUsd * 10_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
  }
});

/**
 * Webhook firmado del PSP (Wompi `transaction.updated` / Stripe `checkout.session.completed`).
 * Público (sin auth de usuario): la autenticidad la da la firma del PSP (checksum/HMAC sobre
 * el body con el secret). Fuente de verdad para producción; en local el verify por redirect lo cubre.
 */
app.post(
  ['/v1/payments/webhook', '/v1/payments/webhook/wompi', '/v1/payments/webhook/stripe'],
  async (req, res) => {
    // El provider se elige por la ruta (/webhook/stripe → stripe, etc.); el genérico
    // usa el default. Si ese provider no está configurado, 404.
    const fromPath = req.path.endsWith('/stripe')
      ? 'stripe'
      : req.path.endsWith('/wompi')
        ? 'wompi'
        : null;
    let p: import('./payments').PaymentProvider;
    try {
      p = fromPath ? getProvider(fromPath) : getPaymentProvider();
    } catch {
      return res.status(404).json({ error: 'provider not configured' });
    }
    if (!p.handleWebhook) return res.status(404).json({ error: 'no webhook handler' });
    try {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      }
      const out = await p.handleWebhook({
        body: req.body,
        rawBody: (req as unknown as { rawBody?: string }).rawBody,
        headers,
      });
      res.status(out.ok ? 200 : 401).json(out);
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'unknown error' });
    }
  },
);

// ═══════════════════════════════════════════════════════════════
//   OAuth 2.0 PKCE
// ═══════════════════════════════════════════════════════════════

/**
 * GET /auth/connect?code_challenge=X&redirect_uri=Y&client_name=Z
 *
 * MCP cliente abre esto en el browser del usuario.
 * Crea una session, si el usuario está logueado muestra "Authorize?",
 * si no, redirige a login con next.
 */
app.get('/auth/connect', async (req, res) => {
  // Normaliza a string: req.query.X puede ser string | string[] | ParsedQs según query parser
  const toStr = (v: unknown, fallback = ''): string => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
    return fallback;
  };
  const codeChallenge = toStr(req.query.code_challenge);
  const redirectUri = toStr(req.query.redirect_uri);
  const clientName = toStr(req.query.client_name, 'unknown-client');

  if (!codeChallenge || !redirectUri) {
    return res.status(400).send('Missing code_challenge or redirect_uri');
  }

  // Validación estricta de redirect_uri (anti open-redirect / robo del authorization code).
  // Parseo con WHATWG URL: sin userinfo, esquema http(s), y hostname EXACTO en allowlist
  // (loopback por defecto). 'startsWith' era evadible (http://localhost.evil.com, user@host).
  const allowedRedirectHosts = (process.env.ALLOWED_REDIRECT_ORIGINS ?? 'localhost,127.0.0.1,[::1]')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let redirectOk = false;
  try {
    const u = new URL(redirectUri);
    redirectOk =
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username &&
      !u.password &&
      allowedRedirectHosts.includes(u.hostname);
  } catch {
    redirectOk = false;
  }
  if (!redirectOk) {
    return res.status(400).send('redirect_uri no permitido');
  }

  const sessionId = await createOAuthSession({ codeChallenge, redirectUri, clientName });

  if (!req.user) {
    return res.redirect(`/login?next=/auth/consent?session=${sessionId}`);
  }
  res.redirect(`/auth/consent?session=${sessionId}`);
});

app.get('/auth/consent', requireSession, async (req, res) => {
  const sessionId = req.query.session as string;
  const session = await getOAuthSession(sessionId);
  if (!session) return res.status(400).send('Invalid or expired session');

  const user = (await getUser(req.user!.id))!;
  res.send(
    authorizeView({
      clientName: session.client_name,
      email: user.email,
      balanceUsd: lamportsToUsd(user.balance_lamports),
      sessionId,
    }),
  );
});

app.post('/auth/authorize', requireSession, async (req, res) => {
  const sessionId = req.body.session_id;
  const session = await getOAuthSession(sessionId);
  if (!session) return res.status(400).send('Invalid session');

  const code = await authorizeSession(sessionId, req.user!.id);
  if (!code) return res.status(500).send('Failed to authorize');

  // Redirige al redirect_uri del cliente con el code
  const url = new URL(session.redirect_uri);
  url.searchParams.set('code', code);
  // Flujo OAuth estándar (connectors remotos): devolver el `state` recibido.
  if (session.state) url.searchParams.set('state', session.state);

  // Connectors remotos (ChatGPT/Claude): el flujo estándar (GET /authorize) setea
  // client_id en la sesión. OAuth 2.1 exige un redirect HTTP real al callback del
  // cliente, no una página intermedia (un <meta refresh> es frágil y no es lo que
  // espera ChatGPT). El flujo stdio (GET /auth/connect) deja client_id NULL y
  // conserva la página que su server local en loopback intercepta.
  if (session.client_id) {
    return res.redirect(302, url.toString());
  }

  url.searchParams.set('session', sessionId);
  res.send(`<!DOCTYPE html><html><head>
    <title>Autorizado · Kiba</title>
    <meta http-equiv="refresh" content="0;url=${url.toString()}">
    <style>body{background:#0a0a0a;color:#f5f5f5;font-family:system-ui;text-align:center;padding:80px 20px}h1{color:#14F195}</style>
  </head><body>
    <h1>✓ Autorizado</h1>
    <p>Redirigiendo a tu cliente local...</p>
    <p><a href="${url.toString()}" style="color:#14F195">Click si no redirige automáticamente</a></p>
    <p style="color:#888;margin-top:40px">Puedes cerrar esta pestaña una vez tu cliente confirme.</p>
  </body></html>`);
});

/**
 * POST /oauth/token
 * Body: { code, code_verifier, grant_type: "authorization_code" }
 */
app.post('/oauth/token', async (req, res) => {
  const { code, code_verifier, grant_type } = req.body;
  if (grant_type !== 'authorization_code') {
    return res.status(400).json({ error: 'unsupported_grant_type' });
  }
  if (!code || !code_verifier) {
    return res.status(400).json({ error: 'invalid_request' });
  }

  const result = await exchangeCodeForToken(code, code_verifier);
  if ('error' in result) {
    return res.status(400).json({ error: result.error });
  }
  res.json(result);
});

app.post('/oauth/revoke', async (req, res) => {
  const token = req.body.token;
  if (token) await revokeToken(token);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════
//   OAuth estándar + MCP remoto (connectors Claude / ChatGPT)
//   Aditivo: discovery RFC 8414/9728, DCR RFC 7591 y un endpoint
//   Streamable HTTP /mcp. Reutiliza el mismo store de sesiones/tokens,
//   y la pantalla de consentimiento existente (/auth/consent).
// ═══════════════════════════════════════════════════════════════

// Authorization Server Metadata (RFC 8414)
app.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.json(authServerMetadata(MCP_ISSUER));
});

// Protected Resource Metadata (RFC 9728) — describe el recurso /mcp.
const serveProtectedResourceMetadata = (_req: Request, res: Response) => {
  res.json(protectedResourceMetadata(MCP_ISSUER));
};
app.get('/.well-known/oauth-protected-resource', serveProtectedResourceMetadata);
app.get('/.well-known/oauth-protected-resource/mcp', serveProtectedResourceMetadata);

// Dynamic Client Registration (RFC 7591) — Claude/ChatGPT se auto-registran.
app.post('/register', async (req, res) => {
  const body = req.body ?? {};
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (redirectUris.length === 0) {
    return res
      .status(400)
      .json({ error: 'invalid_client_metadata', error_description: 'redirect_uris required' });
  }
  const client = await registerOAuthClient({
    client_name: body.client_name,
    redirect_uris: redirectUris,
    grant_types: body.grant_types,
    response_types: body.response_types,
    scope: body.scope,
    token_endpoint_auth_method: body.token_endpoint_auth_method,
  });
  res.status(201).json({
    client_id: client.client_id,
    client_id_issued_at: client.created_at,
    client_name: client.client_name ?? undefined,
    redirect_uris: JSON.parse(client.redirect_uris),
    grant_types: JSON.parse(client.grant_types ?? '["authorization_code"]'),
    response_types: JSON.parse(client.response_types ?? '["code"]'),
    token_endpoint_auth_method: client.token_endpoint_auth_method ?? 'none',
    scope: client.scope ?? undefined,
  });
});

// Authorization endpoint estándar (response_type=code + PKCE S256).
// Reutiliza la pantalla de consentimiento existente (/auth/consent → /auth/authorize).
app.get('/authorize', async (req, res) => {
  const toStr = (v: unknown): string =>
    typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : '';
  const responseType = toStr(req.query.response_type);
  const clientId = toStr(req.query.client_id);
  const redirectUri = toStr(req.query.redirect_uri);
  const codeChallenge = toStr(req.query.code_challenge);
  const codeChallengeMethod = toStr(req.query.code_challenge_method) || 'S256';
  const state = toStr(req.query.state);
  const resource = toStr(req.query.resource);

  if (responseType !== 'code') {
    return res.status(400).send('unsupported response_type (expected "code")');
  }
  if (!clientId || !redirectUri || !codeChallenge) {
    return res.status(400).send('missing client_id, redirect_uri or code_challenge');
  }
  if (codeChallengeMethod !== 'S256') {
    return res.status(400).send('unsupported code_challenge_method (expected "S256")');
  }

  const client = await getOAuthClient(clientId);
  if (!client) return res.status(400).send('unknown client_id');
  const registered: string[] = JSON.parse(client.redirect_uris || '[]');
  if (registered.length > 0 && !registered.includes(redirectUri)) {
    return res.status(400).send('redirect_uri not registered for this client');
  }

  const sessionId = await createOAuthSession({
    codeChallenge,
    redirectUri,
    clientName: client.client_name ?? clientId,
    state: state || undefined,
    clientId,
    resource: resource || undefined,
  });

  if (!req.user) {
    return res.redirect(`/login?next=/auth/consent?session=${sessionId}`);
  }
  res.redirect(`/auth/consent?session=${sessionId}`);
});

// Token endpoint estándar (authorization_code + PKCE). Reutiliza exchangeCodeForToken.
app.post('/token', async (req, res) => {
  const { grant_type, code, code_verifier, refresh_token } = req.body ?? {};

  if (grant_type === 'authorization_code') {
    if (!code || !code_verifier) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const result = await exchangeCodeForToken(code, code_verifier);
    if ('error' in result) {
      return res.status(400).json({ error: 'invalid_grant', error_description: result.error });
    }
    return res.json(result);
  }

  // OAuth 2.1: renovación con rotación de refresh token (connectors remotos como
  // Claude renuevan aquí cuando el access expira, sin re-abrir el navegador).
  if (grant_type === 'refresh_token') {
    if (!refresh_token) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const result = await refreshAccessToken(refresh_token);
    if ('error' in result) {
      return res.status(400).json(result); // { error: 'invalid_grant' }
    }
    return res.json(result);
  }

  return res.status(400).json({ error: 'unsupported_grant_type' });
});

// Token revocation estándar (RFC 7009).
app.post('/revoke', async (req, res) => {
  const token = req.body?.token;
  if (token) await revokeToken(token);
  res.status(200).json({});
});

// Endpoint MCP remoto (Streamable HTTP). Bearer obligatorio; el 401 incluye
// WWW-Authenticate con resource_metadata para que el cliente descubra el OAuth.
const mcpBearer = requireBearerAuth({
  verifier: mcpTokenVerifier,
  resourceMetadataUrl: protectedResourceMetadataUrl(MCP_ISSUER),
});
app.all('/mcp', mcpBearer, (req, res) => {
  void handleMcpRequest(req, res);
});

// ═══════════════════════════════════════════════════════════════
//   API endpoints (Bearer auth)
// ═══════════════════════════════════════════════════════════════

app.get('/v1/me', requireAuth, async (req, res) => {
  const user = await getUser(req.bearerUser!.id);
  if (!user) return res.status(404).json({ error: 'user not found' });
  const balances = await getUserBalances(user.id);
  res.json({
    id: String(user.id),
    email: user.email,
    is_publisher: !!user.is_publisher,
    publisher_name: user.publisher_name ?? null,
    is_admin: isAdminEmail(user.email),
    // Chain context (preferido para integraciones nuevas).
    asset: balances.asset,
    base_unit_name: balances.baseUnitName,
    balance_base_units: balances.creditBaseUnits,
    balance_usd: balances.creditUsd,
    wallet_base_units: balances.walletBaseUnits,
    wallet_asset_amount: balances.walletAssetAmount,
    wallet_usd: balances.walletUsd,
    total_base_units: balances.totalBaseUnits,
    total_asset_amount: balances.totalAssetAmount,
    total_usd: balances.totalUsd,
    // Legacy (deprecated): mismos valores que los *_base_units / *_asset_amount.
    balance_lamports: balances.creditLamports,
    wallet_lamports: balances.walletLamports,
    wallet_sol: balances.walletSol,
    total_lamports: balances.totalLamports,
    total_sol: balances.totalSol,
    created_at: user.created_at,
  });
});

app.get('/v1/balance', requireAuth, async (req, res) => {
  // Primero los créditos: al consultarlos se vence lo que ya caducó.
  const credit = await creditStatus(req.bearerUser!.id);
  const balances = await getUserBalances(req.bearerUser!.id);
  res.json({
    // Los créditos son un prepago: con tope por cuenta, con vencimiento, sin retiro ni transferencia.
    credit: {
      cap_usd: credit.capUsd,
      room_usd: credit.roomUsd,
      expiry_days: credit.expiryDays,
      next_expiry: credit.nextExpiry ? { base_units: credit.nextExpiry.lamports, usd: credit.nextExpiry.usd, at: credit.nextExpiry.at } : null,
    },
    asset: balances.asset,
    base_unit_name: balances.baseUnitName,
    balance_base_units: balances.creditBaseUnits,
    balance_usd: balances.creditUsd,
    wallet_base_units: balances.walletBaseUnits,
    wallet_asset_amount: balances.walletAssetAmount,
    wallet_usd: balances.walletUsd,
    total_base_units: balances.totalBaseUnits,
    total_asset_amount: balances.totalAssetAmount,
    total_usd: balances.totalUsd,
    // Legacy (deprecated).
    balance_lamports: balances.creditLamports,
    wallet_lamports: balances.walletLamports,
    wallet_sol: balances.walletSol,
    total_lamports: balances.totalLamports,
    total_sol: balances.totalSol,
  });
});

/** Estado en la red de la wallet que el usuario vinculó a su cuenta (vacía si no vinculó ninguna). */
app.get('/v1/wallet', requireAuth, async (req, res) => {
  try {
    const st = await getSpendStatus(req.bearerUser!.id);
    const baseUnits = st.balanceBaseUnits;
    res.json({
      pubkey: st.address ?? '',
      kind: st.kind,
      asset: ASSET,
      base_unit_name: BASE_UNIT_NAME,
      base_units: baseUnits,
      asset_amount: baseUnits / BASE_UNITS_PER_TOKEN,
      master_wallet: masterWalletPubkey(),
      // Nombres anteriores, con los mismos valores.
      lamports: baseUnits,
      sol: baseUnits / BASE_UNITS_PER_TOKEN,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/v1/agents', requireAuth, async (req, res) => {
  try {
    const raw = req.query.q;
    const q =
      typeof raw === 'string' && raw.trim().length > 0
        ? raw.trim()
        : Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim().length > 0
        ? String(raw[0]).trim()
        : undefined;
    const mode = typeof req.query.mode === 'string' ? req.query.mode : undefined;
    if (q && mode !== undefined && !isSearchMode(mode)) {
      return res.status(400).json({ error: 'mode must be keyword|semantic|hybrid' });
    }
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    // El catálogo ya ordenado por relevancia y reputación, solo con los servicios que pasaron la
    // prueba de entrada, y cada uno con su perfil (catalog.ts). La forma es la del backend: una
    // lista sin búsqueda, y `{ query, mode, count, results }` en una búsqueda.
    const found = await catalog({ q, mode: isSearchMode(mode) ? mode : undefined, limit });
    if (found.query) return res.json({ query: found.query, mode: found.mode, count: found.agents.length, results: found.agents });
    res.json(found.agents);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Stats agregadas del marketplace + revenue de la plataforma.
 * El balance on-chain de la treasury es la fuente de verdad del revenue;
 * el "estimated_fees_lifetime" se calcula de los agents (sum total_earned * fee/(1-fee))
 * y sirve como sanity check.
 */
app.get('/v1/platform/stats', requireAuth, async (_req, res) => {
  try {
    const [treasuryLamports, agents] = await Promise.all([
      getOnChainBalance(getMasterWallet()),
      listAgents() as Promise<Array<{
        service: string;
        ownerWallet: string;
        pricePerCall: number;
        totalCalls: number;
        totalEarned: number;
        source: 'chain' | 'fallback';
      }>>,
    ]);

    const onChainAgents = agents.filter((a) => a.source === 'chain');
    const totalCalls = onChainAgents.reduce((sum, a) => sum + (a.totalCalls || 0), 0);
    // total_earned ya viene del backend en unidades del activo (SOL o XLM),
    // decoded desde unidades base.
    const totalOwnerEarnedAsset = onChainAgents.reduce((sum, a) => sum + (a.totalEarned || 0), 0);
    // Si owner_amount = amount * (1 - fee_bps/10000), entonces fee = owner_amount * fee_bps / (10000 - fee_bps)
    const estimatedFeesAsset =
      totalOwnerEarnedAsset * (PLATFORM_FEE_BPS / (BPS_DENOMINATOR - PLATFORM_FEE_BPS));
    const totalVolumeAsset = totalOwnerEarnedAsset + estimatedFeesAsset;

    res.json({
      asset: ASSET,
      base_unit_name: BASE_UNIT_NAME,
      treasury: {
        pubkey: masterWalletPubkey(),
        base_units: treasuryLamports,
        asset_amount: treasuryLamports / BASE_UNITS_PER_TOKEN,
        usd: lamportsToUsd(treasuryLamports),
        // Legacy (deprecated): mismos valores que base_units / asset_amount.
        lamports: treasuryLamports,
        sol: treasuryLamports / BASE_UNITS_PER_TOKEN,
      },
      fee: {
        bps: PLATFORM_FEE_BPS,
        pct: PLATFORM_FEE_BPS / 100,
      },
      marketplace: {
        total_agents: agents.length,
        total_agents_on_chain: onChainAgents.length,
        total_calls: totalCalls,
      },
      lifetime: {
        // USD conversion usa ASSET_USD_RATE chain-aware (XLM_USD_RATE o SOL_USD_RATE).
        total_volume_asset: totalVolumeAsset,
        total_volume_usd: totalVolumeAsset * ASSET_USD_RATE,
        owner_earnings_asset: totalOwnerEarnedAsset,
        owner_earnings_usd: totalOwnerEarnedAsset * ASSET_USD_RATE,
        estimated_fees_asset: estimatedFeesAsset,
        estimated_fees_usd: estimatedFeesAsset * ASSET_USD_RATE,
        // Legacy (deprecated): mismos valores que *_asset.
        total_volume_sol: totalVolumeAsset,
        owner_earnings_sol: totalOwnerEarnedAsset,
        estimated_fees_sol: estimatedFeesAsset,
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Publisher mode ───────────────────────────────────────────────
// Misma cuenta/login que el consumidor; "publisher" solo habilita las
// superficies de gestión de agentes + ingresos en el dashboard.

app.post('/v1/publisher/activate', requireAuth, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
  const user = await setPublisher(req.bearerUser!.id, name);
  if (!user) return res.status(404).json({ error: 'user not found' });
  res.json({ is_publisher: true, publisher_name: user.publisher_name ?? null });
});

/**
 * Resumen del publisher: ingresos agregados, # de calls, agentes con sus stats
 * on-chain, y el saldo de la wallet del publicador.
 */
app.get('/v1/publisher/overview', requireAuth, async (req, res) => {
  try {
    const userId = req.bearerUser!.id;
    const user = await getUser(userId);
    if (!user) return res.status(404).json({ error: 'user not found' });
    const agents = await listMyAgents(userId);
    // La wallet del publicador es la que vinculó a su cuenta.
    const linked = (await getSpendStatus(userId).catch(() => null))?.address ?? '';
    const walletBaseUnits = linked ? await addressOnChainBalance(linked) : 0;

    // Balance real donde aterrizan los payouts: la(s) wallet(s) OWNER de los agentes (no la
    // vinculada). Un owner puede tener varios servicios → deduplicamos direcciones.
    const owners = [...new Set(agents.map((a) => a.owner))];
    const payoutWallets = await Promise.all(
      owners.map(async (address) => {
        const base = await addressOnChainBalance(address); // ya hace catch→0
        return {
          address,
          base_units: base,
          asset_amount: base / BASE_UNITS_PER_TOKEN,
          usd: lamportsToUsd(base),
        };
      }),
    );
    const payoutTotalBase = payoutWallets.reduce((s, w) => s + w.base_units, 0);

    // Sumar en unidades base y convertir UNA vez (evita drift de floats). Todo NETO.
    const totalCalls = agents.reduce((s, a) => s + (a.totalCalls || 0), 0);
    const earnedBase = agents.reduce((s, a) => s + (a.totalEarnedLamports || 0), 0);
    const pendingBase = agents.reduce((s, a) => s + (a.pendingLamports || 0), 0);
    const settledBase = agents.reduce((s, a) => s + (a.settledLamports || 0), 0);
    res.json({
      asset: ASSET,
      base_unit_name: BASE_UNIT_NAME,
      is_publisher: !!user.is_publisher,
      publisher_name: user.publisher_name ?? null,
      auto_settle: !!user.auto_settle,
      fee: { bps: PLATFORM_FEE_BPS, pct: PLATFORM_FEE_BPS / 100 },
      // Umbral mínimo de acumulado para poder liquidar (bajo demanda o por el cron).
      min_payout: {
        base_units: MIN_PAYOUT,
        asset_amount: MIN_PAYOUT / BASE_UNITS_PER_TOKEN,
        usd: lamportsToUsd(MIN_PAYOUT),
      },
      totals: {
        agents: agents.length,
        calls: totalCalls,
        earned_asset: earnedBase / BASE_UNITS_PER_TOKEN,
        earned_usd: lamportsToUsd(earnedBase),
        pending_asset: pendingBase / BASE_UNITS_PER_TOKEN,
        pending_usd: lamportsToUsd(pendingBase),
        settled_asset: settledBase / BASE_UNITS_PER_TOKEN,
        settled_usd: lamportsToUsd(settledBase),
      },
      // La wallet vinculada a la cuenta.
      wallet: {
        pubkey: linked,
        base_units: walletBaseUnits,
        asset_amount: walletBaseUnits / BASE_UNITS_PER_TOKEN,
        usd: lamportsToUsd(walletBaseUnits),
      },
      // Wallets OWNER de los agentes: aquí aterriza el dinero liquidado.
      payout: {
        wallets: payoutWallets,
        total_base_units: payoutTotalBase,
        total_asset_amount: payoutTotalBase / BASE_UNITS_PER_TOKEN,
        total_usd: lamportsToUsd(payoutTotalBase),
      },
      agents,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Liquidación BAJO DEMANDA: paga on-chain (vía TW, por lotes) el acumulado de los agentes del
// caller. Respeta SETTLEMENT_MIN_PAYOUT (los que no llegan al mínimo se omiten).
app.post('/v1/publisher/settle', requireAuth, async (req, res) => {
  try {
    const userId = req.bearerUser!.id;
    const agents = await listMyAgents(userId);
    const settlements = [];
    for (const a of agents) {
      settlements.push(await settleAgent(a.service));
    }
    res.json({ settlements });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// SOLO DEMO (DEMO_TOOLS=1; 404 si está apagado): anota 1 USDC de ganancia al servicio de quien
// llama, igual que una llamada real, y la paga al momento si el pago por llamada está activo.
app.post('/v1/publisher/demo/fund', requireAuth, async (req, res) => {
  if (process.env.DEMO_TOOLS !== '1') return res.status(404).json({ error: 'not found' });
  try {
    const service = typeof req.body?.service === 'string' ? req.body.service.trim() : '';
    if (!service) return res.status(400).json({ error: 'service required' });

    const agents = await listMyAgents(req.bearerUser!.id);
    const agent = agents.find((a) => a.service === service);
    if (!agent) return res.status(403).json({ error: 'service is not yours' });

    // Monto FIJO server-side (1 USDC gross); se ignora cualquier monto del cliente.
    const lamports = BASE_UNITS_PER_TOKEN;
    const earningId = await recordEarning({ service, payTo: agent.owner, lamports });
    const onchain = await payForCall({ service, payTo: agent.owner, lamports, earningId });

    res.json({
      ok: true,
      service,
      amount_base_units: lamports,
      earning_id: earningId,
      funded: !!onchain.txHash,
      tx_hash: onchain.txHash ?? null,
      explorer_url: onchain.txHash ? explorerTxUrl(onchain.txHash) : null,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Opt-in/out del publisher a la liquidación AUTOMÁTICA por lotes (cron). Sin opt-in, el caller
// solo cobra bajo demanda (POST /v1/publisher/settle). No afecta pagos ya acumulados.
app.post('/v1/publisher/auto-settle', requireAuth, async (req, res) => {
  const enabled = req.body?.enabled === true || req.body?.enabled === 'true';
  const user = await setAutoSettle(req.bearerUser!.id, enabled);
  if (!user) return res.status(404).json({ error: 'user not found' });
  res.json({ auto_settle: !!user.auto_settle });
});

/**
 * Historial de liquidaciones del publisher (para Payouts): filas reales de `settlements` de
 * los servicios del caller, con las refs on-chain tipadas (tx / contract / opaque) para armar
 * los links a stellar.expert. Solo-DB → no requiere cadena.
 */
app.get('/v1/publisher/settlements', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const settlements = await listUserSettlements(req.bearerUser!.id, limit);
    res.json({
      asset: ASSET,
      base_unit_name: BASE_UNIT_NAME,
      fee: { bps: PLATFORM_FEE_BPS, pct: PLATFORM_FEE_BPS / 100 },
      settlements,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Serie temporal por día (últimos `days` días UTC) de calls + ingreso neto del publisher,
 * desde `agent_earnings`. Alimenta el chart "Calls over time" del dashboard. Solo-DB.
 */
app.get('/v1/publisher/analytics', requireAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const series = await getDailySeries(req.bearerUser!.id, days);
    res.json({
      asset: ASSET,
      base_unit_name: BASE_UNIT_NAME,
      days,
      series: series.map((p) => ({
        day: p.day,
        calls: p.calls,
        earned_base_units: p.earnedBaseUnits,
        earned_asset: p.earnedBaseUnits / BASE_UNITS_PER_TOKEN,
        earned_usd: lamportsToUsd(p.earnedBaseUnits),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Agent management (registry CRUD) ─────────────────────────────
// El usuario firma con su wallet → en el registro queda como dueño.

app.get('/v1/agents/mine', requireAuth, async (req, res) => {
  try {
    // Cada servicio propio sale con su entrada al catálogo, su checklist del badge y su perfil.
    const agents = await withListing(await listMyAgents(req.bearerUser!.id));
    res.json(agents);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// «Probar ahora»: repite la prueba de entrada al catálogo de un servicio propio (catalog.ts).
app.post('/v1/agents/:service/probe', requireAuth, async (req, res) => {
  try {
    const service = String(req.params.service).trim();
    const mine = (await listMyAgents(req.bearerUser!.id)).find((a) => a.service === service);
    if (!mine) return res.status(404).json({ error: 'ese servicio no existe o no es tuyo' });
    res.json(await probeNow(mine));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/v1/agents', requireAuth, async (req, res) => {
  const input = {
    service: String(req.body?.service ?? '').trim(),
    pricePerCallLamports: Number(req.body?.pricePerCallLamports),
    endpoint: String(req.body?.endpoint ?? '').trim(),
    description: String(req.body?.description ?? '').trim(),
  };
  const err = validateRegisterInput(input);
  if (err) return res.status(400).json({ error: err });

  try {
    const result = await registerAgent(req.bearerUser!.id, input);
    // Publicar un agente convierte al user en publisher (idempotente).
    await setPublisher(req.bearerUser!.id);
    // El registro lo firma el usuario: 202 con la transacción por firmar.
    res.status(202).json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    const status = msg.includes('already registered') ? 409 : 500;
    res.status(status).json({ error: msg });
  }
});

app.put('/v1/agents/:service', requireAuth, async (req, res) => {
  const service = String(req.params.service).trim();
  const input = {
    pricePerCallLamports:
      req.body?.pricePerCallLamports !== undefined
        ? Number(req.body.pricePerCallLamports)
        : undefined,
    endpoint: req.body?.endpoint !== undefined ? String(req.body.endpoint).trim() : undefined,
    description:
      req.body?.description !== undefined ? String(req.body.description).trim() : undefined,
  };
  if (
    input.pricePerCallLamports === undefined &&
    input.endpoint === undefined &&
    input.description === undefined
  ) {
    return res.status(400).json({ error: 'at least one field required' });
  }
  const err = validateUpdateInput(input);
  if (err) return res.status(400).json({ error: err });

  try {
    const result = await updateAgent(req.bearerUser!.id, service, input);
    return res.status(202).json(result);
    res.json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    const status =
      msg.includes('not found') ? 404 : msg.includes('not the owner') ? 403 : 500;
    res.status(status).json({ error: msg });
  }
});

app.delete('/v1/agents/:service', requireAuth, async (req, res) => {
  const service = String(req.params.service).trim();
  try {
    const result = await deregisterAgent(req.bearerUser!.id, service);
    res.status(202).json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    const status =
      msg.includes('not found') ? 404 : msg.includes('not the owner') ? 403 : 500;
    res.status(status).json({ error: msg });
  }
});

/** ¿Pide la pregunta de calificar? La cabecera la manda el conector kiba-mcp, no el panel ni el SDK. */
const asksRating = (req: Request) => req.get('x-kiba-ask-rating') === '1' && !req.get('x-kiba-parent-call');

app.post('/v1/call', requireAuth, async (req, res) => {
  const { service, payload } = req.body ?? {};
  if (!service) return res.status(400).json({ error: 'service required' });
  // Validación de schema: rechaza campos desconocidos (p.ej. `input` en vez de `payload`) ANTES
  // de cobrar. Sin esto, un campo mal escrito pasaba con payload vacío y cobraba igual.
  const unknownFields = Object.keys(req.body ?? {}).filter(
    (k) => k !== 'service' && k !== 'payload' && k !== 'waitMs',
  );
  if (unknownFields.length > 0) {
    return res.status(400).json({
      error: `campo(s) no reconocido(s): ${unknownFields.join(', ')}. Los datos del servicio van en 'payload'.`,
    });
  }

  // Servicio externo del catálogo (`ext:<slug>`): Kiba le paga a su API al momento.
  if (isExternalService(service)) {
    try {
      const out = await callExternal({
        userId: req.bearerUser!.id,
        service,
        payload: payload ?? {},
        parentId: await resolveParentCall(req.get('x-kiba-parent-call')),
      });
      return res.json(out);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'unknown error' });
    }
  }

  try {
    // REST espera la llamada completa salvo que el cliente pida `waitMs` (p.ej. el adaptador
    // stdio, sujeto al timeout del cliente MCP). Con o sin espera, el resultado queda guardado.
    const waitMs = Number(req.body?.waitMs);
    const result = await callAndStore({
      userId: req.bearerUser!.id,
      service,
      payload: payload ?? {},
      waitMs: waitMs > 0 ? waitMs : 600_000,
      // Un servicio que paga a otro mientras sirve una llamada (ctx.kiba del SDK) la señala aquí.
      parentId: await resolveParentCall(req.get('x-kiba-parent-call')),
    });
    // La pregunta «¿te sirvió?» solo va a los asistentes que saben hacerla (kiba-mcp).
    const prompt =
      asksRating(req) && result.status === 'done' ? await ratingPrompt(req.bearerUser!.id, service, result.result) : null;
    res.json({ ...result, ...(prompt ? { ratingPrompt: prompt } : {}) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    res.status(500).json({ error: msg });
  }
});

/**
 * x402 estándar hacia fuera: paga una API externa que cobra con x402 en Stellar (x402.ts).
 * Mismo cuerpo que la tool `call_url` del MCP.
 */
app.post('/v1/x402/call', requireAuth, async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const allowed = new Set(['url', 'method', 'body', 'headers', 'maxUsd']);
  const unknownFields = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknownFields.length > 0) {
    return res.status(400).json({ error: `campo(s) no reconocido(s): ${unknownFields.join(', ')}` });
  }
  if (typeof body.url !== 'string' || !body.url) return res.status(400).json({ error: 'url required' });
  try {
    const out = await callX402Url({
      userId: req.bearerUser!.id,
      url: body.url,
      method: typeof body.method === 'string' ? body.method : undefined,
      body: body.body,
      headers: body.headers && typeof body.headers === 'object' ? (body.headers as Record<string, string>) : undefined,
      maxUsd: typeof body.maxUsd === 'number' ? body.maxUsd : undefined,
      parentId: await resolveParentCall(req.get('x-kiba-parent-call')),
    });
    res.json(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    res.status(502).json({ error: msg });
  }
});

// ─── MPP como vendedor (mpp-sell.ts): rutas públicas, sin cuenta de Kiba ─────

/** Lo que un agente externo puede comprar por MPP, con la URL de cada servicio. */
app.get('/mpp', async (req, res) => {
  if (!mppSellEnabled()) return res.status(404).json({ error: 'not found' });
  try {
    res.json(await listMppServices(`${req.protocol}://${req.get('host')}`));
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

// Pago por sesión: el agente abre un canal hacia Kiba y después cada llamada es solo una firma.

/** Lo que hace falta para abrir un canal hacia Kiba. */
app.get('/mpp/sessions/info', (_req, res) => {
  if (!mppSellEnabled() || !mppSessionsEnabled()) return res.status(404).json({ error: 'not found' });
  res.json(sessionInfo());
});

/** Arma la transacción que abre el canal; el agente la firma y la envía a la red. */
app.post('/mpp/sessions/prepare', async (req, res) => {
  if (!mppSellEnabled() || !mppSessionsEnabled()) return res.status(404).json({ error: 'not found' });
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    res.json(await prepareSessionOpen({ owner: String(b.owner ?? ''), commitmentKey: String(b.commitmentKey ?? ''), amount: Number(b.amount) }));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Registra un canal ya abierto: por su dirección (`channel`) o por la transacción que lo abrió (`openTx`). */
app.post('/mpp/sessions', async (req, res) => {
  if (!mppSellEnabled() || !mppSessionsEnabled()) return res.status(404).json({ error: 'not found' });
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    res.status(201).json(
      await registerSession({ channel: typeof b.channel === 'string' ? b.channel : undefined, openTx: typeof b.openTx === 'string' ? b.openTx : undefined }),
    );
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Una llamada a un servicio del catálogo, pagada con MPP. */
app.all('/mpp/:service', (req, res) => {
  void handleMppSell(req, res).catch((err) => {
    console.error('[mpp]', (err as Error).message);
    if (!res.headersSent) res.status(500).json({ error: 'error interno' });
  });
});

// ─── Servicios externos (nivel ligero de publicador, external.ts) ───────────

/** Catálogo de servicios externos. `?q=` filtra por nombre y descripción. */
app.get('/v1/external', requireAuth, async (req, res) => {
  try {
    res.json(await listExternal(typeof req.query.q === 'string' ? req.query.q : undefined));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/** Los servicios externos que listó quien llama. */
app.get('/v1/publisher/external', requireAuth, async (req, res) => {
  try {
    res.json(await listMyExternal(req.bearerUser!.id));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/** Lista un servicio externo: la URL debe cobrar con x402 o MPP. */
app.post('/v1/publisher/external', requireAuth, async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const svc = await registerExternal(req.bearerUser!.id, {
      slug: String(b.slug ?? ''),
      name: String(b.name ?? ''),
      description: String(b.description ?? ''),
      url: String(b.url ?? ''),
      method: typeof b.method === 'string' ? b.method : undefined,
      params: b.params,
    });
    // Listar un servicio convierte a la cuenta en publicador (idempotente).
    await setPublisher(req.bearerUser!.id);
    res.status(201).json(svc);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'unknown error' });
  }
});

app.delete('/v1/publisher/external/:slug', requireAuth, async (req, res) => {
  try {
    await removeExternal(req.bearerUser!.id, String(req.params.slug));
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : 'unknown error' });
  }
});

/** Con qué cuenta y en qué red paga Kiba las APIs x402 (para mostrarlo en el dashboard). */
app.get('/v1/x402/info', requireAuth, (_req, res) => {
  res.json({ network: X402_NETWORK, payer: x402PayerAddress(), maxUsdPerCall: Number(process.env.X402_MAX_USD_PER_CALL) || 1 });
});

app.get('/v1/transactions', requireAuth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const txs = await getTransactions(req.bearerUser!.id, limit);
  res.json(
    txs.map((t) => ({
      id: String(t.id),
      user_id: String(t.user_id),
      type: t.type,
      amount_lamports: Math.abs(t.amount_lamports),
      service: t.service ?? undefined,
      tx_signature: t.signature ?? undefined,
      explorer_url: t.signature ? explorerTxUrl(t.signature) : undefined,
      status: 'success' as const,
      created_at: t.created_at,
    })),
  );
});

// ─── Wallet propia del usuario (spend.ts) ──

app.get('/v1/spend', requireAuth, async (req, res) => {
  try {
    const status = await getSpendStatus(req.bearerUser!.id);
    // privyAppId es público (lo usa el SDK de Privy en el navegador): así no se hornea en el build.
    res.json({ ...status, privyAppId: process.env.PRIVY_APP_ID || null });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/** Monto en USDC del body → unidades base; undefined si no viene. */
function usdcBody(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Math.round(Number(v) * BASE_UNITS_PER_TOKEN);
  if (!Number.isFinite(n) || n < 0) throw new Error('monto inválido');
  return n;
}

/** Crea la cuenta (si no existe) y devuelve la trustline de USDC a firmar, o `ready`. */
app.post('/v1/spend/activate', requireAuth, async (req, res) => {
  const { address, kind } = req.body ?? {};
  if (typeof address !== 'string') return res.status(400).json({ error: 'address requerido' });
  try {
    const p = await prepareActivation(req.bearerUser!.id, address, kind === 'privy' ? 'privy' : 'external');
    res.json(p ? { ready: false, tx: p } : { ready: true });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Envía USDC de la wallet del usuario a otra dirección. Sin `amount` = todo. */
app.post('/v1/spend/withdraw', requireAuth, async (req, res) => {
  const { to, amount } = req.body ?? {};
  if (typeof to !== 'string') return res.status(400).json({ error: 'to requerido' });
  try {
    res.json(await prepareWithdraw(req.bearerUser!.id, { to, amount: usdcBody(amount) }));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Envía una transacción preparada: `{ hash, signature }` (Privy) o `{ xdr }` firmado (wallet externa). */
app.post('/v1/spend/submit', requireAuth, async (req, res) => {
  const { hash, signature, xdr } = req.body ?? {};
  try {
    const r = await submitPrepared(req.bearerUser!.id, {
      hash: typeof hash === 'string' ? hash : undefined,
      signature: typeof signature === 'string' ? signature : undefined,
      signedXdr: typeof xdr === 'string' ? xdr : undefined,
    });
    res.json({ ...r, explorerUrl: explorerTxUrl(r.hash) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// ─── Retención de ganancias y reclamos (retention.ts) ──

/** Solo cuentas cuyo correo está en ADMIN_EMAILS. */
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdminEmail(req.bearerUser?.email)) return res.status(403).json({ error: 'solo administradores' });
  next();
}

/** Reclamos del usuario. */
app.get('/v1/claims', requireAuth, async (req, res) => {
  res.json(await listClaimsOfUser(req.bearerUser!.id));
});

/** ¿Qué llamadas de estas se pueden reclamar todavía, y cuáles ya tienen reclamo? */
app.post('/v1/claims/info', requireAuth, async (req, res) => {
  const ids = Array.isArray(req.body?.transactionIds)
    ? (req.body.transactionIds as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200)
    : [];
  res.json(await claimInfoForTransactions(req.bearerUser!.id, ids));
});

/** El usuario reclama una llamada de su historial. */
app.post('/v1/claims', requireAuth, async (req, res) => {
  const { transactionId, reason } = req.body ?? {};
  if (!Number.isInteger(Number(transactionId)) || typeof reason !== 'string') {
    return res.status(400).json({ error: 'transactionId y reason requeridos' });
  }
  try {
    res.json(await createClaim(req.bearerUser!.id, Number(transactionId), reason));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Cola de reclamos para quien los resuelve. */
app.get('/v1/admin/claims', requireAuth, requireAdmin, async (_req, res) => {
  res.json(await listClaimsForAdmin());
});

/** Resolver un reclamo: rechazarlo, o devolver todo o parte (`amount` en USDC). */
app.post('/v1/admin/claims/:id/resolve', requireAuth, requireAdmin, async (req, res) => {
  const { decision, amount, note } = req.body ?? {};
  if (decision !== 'reject' && decision !== 'refund') return res.status(400).json({ error: 'decision inválida' });
  try {
    res.json(
      await resolveClaim(req.bearerUser!.id, Number(req.params.id), {
        decision,
        amount: decision === 'refund' ? usdcBody(amount) : undefined,
        note: typeof note === 'string' ? note : undefined,
      }),
    );
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Cambia la confianza en un publicador, que decide cuántos días espera su ganancia. */
app.post('/v1/admin/publishers/trust', requireAuth, requireAdmin, async (req, res) => {
  const { email, trust } = req.body ?? {};
  if (typeof email !== 'string') return res.status(400).json({ error: 'email requerido' });
  try {
    await setPublisherTrustByEmail(email, trust as Trust);
    res.json({ ok: true, email: email.trim(), trust, retentionDays: RETENTION_DAYS[trust as Trust] });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** Retenciones de los servicios del publicador: cuánto, en qué escrow y cuándo se libera. */
app.get('/v1/publisher/holds', requireAuth, async (req, res) => {
  res.json({ enabled: retentionEnabled(), holds: await listHoldsOfPublisher(req.bearerUser!.id) });
});

// ─── Depósito retirable: canal de pago por usuario (channel.ts) ──
// Las transacciones que firma el usuario se envían con /v1/spend/submit, igual que las demás.

const channelRoute =
  <T>(fn: (userId: number, body: Record<string, unknown>) => Promise<T>, status = 400) =>
  async (req: Request, res: Response) => {
    try {
      res.json(await fn(req.bearerUser!.id, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      res.status(status).json({ error: (err as Error).message });
    }
  };

app.get('/v1/channel', requireAuth, channelRoute((id) => getChannelStatus(id), 500));

/** Abre el canal con el depósito inicial (USDC). La wallet se activa antes con /v1/spend/activate. */
app.post(
  '/v1/channel/open',
  requireAuth,
  channelRoute(async (id, b) => {
    if (typeof b.address !== 'string') throw new Error('address requerido');
    const amount = usdcBody(b.amount);
    if (amount === undefined) throw new Error('amount requerido');
    return prepareChannelOpen(id, { address: b.address, amount, kind: b.kind === 'privy' ? 'privy' : 'external' });
  }),
);

app.post(
  '/v1/channel/topup',
  requireAuth,
  channelRoute(async (id, b) => {
    const amount = usdcBody(b.amount);
    if (amount === undefined) throw new Error('amount requerido');
    return prepareChannelTopUp(id, amount);
  }),
);

/** Liquida: Kiba cobra lo consumido y el resto vuelve a la wallet del usuario, en una transacción. */
app.post(
  '/v1/channel/liquidate',
  requireAuth,
  channelRoute(async (id) => {
    const r = await liquidateChannel(id);
    return { ...r, explorerUrl: explorerTxUrl(r.hash) };
  }),
);

/** Retiro con espera: pedir el cierre y, pasado el plazo, retirar lo que quede. */
app.post('/v1/channel/close-start', requireAuth, channelRoute((id) => prepareChannelCloseStart(id)));
app.post('/v1/channel/refund', requireAuth, channelRoute((id) => prepareChannelRefund(id)));

// ─── Resultados guardados de call_agent (results.ts) ──

app.get('/v1/results', requireAuth, async (req, res) => {
  const rows = await listResults(req.bearerUser!.id, Number(req.query.limit) || 50);
  res.json(rows.map((r) => resultDto(r, false)));
});

app.get('/v1/results/:id', requireAuth, async (req, res) => {
  const row = await getResult(req.bearerUser!.id, req.params.id, Number(req.query.waitMs) || 0);
  if (!row) return res.status(404).json({ error: 'result not found' });
  // `related`: las otras llamadas del mismo pedido (p.ej. las consultas de estado de un modelo 3D).
  const related = await relatedResults(row);
  res.json({
    ...resultDto(row),
    license: await licenseDtoForCall(row.id),
    // `subCalls`: lo que el servicio pagó a otros servicios o APIs mientras servía esta llamada.
    ...(await subCallsField(row.id)),
    // `files`: los archivos de la respuesta copiados a la cuenta (files.ts); `result` ya enlaza a ellos.
    files: (await filesForResult(row.id)).map(fileDto),
    related: await Promise.all(
      related.map(async (r) => ({ ...resultDto(r), files: (await filesForResult(r.id)).map(fileDto) })),
    ),
    ...(asksRating(req) ? await ratingPromptField(row) : {}),
  });
});

// Archivos de resultados (files.ts). Públicos con el id, como los enlaces firmados que sustituyen:
// el asistente los pone en el chat y el usuario los abre sin iniciar sesión.
app.get('/v1/files/:id/:name?', (req, res) =>
  void sendResultFile(req.params.id, res, { download: req.query.download === '1' }),
);

// ─── Licencias de medios (ver licenses.ts) ───────────────────────────
// Las rutas de lectura de una licencia son PÚBLICAS a propósito: cualquiera con el id debe poder
// leer el documento y verificarlo contra la transacción de pago sin cuenta en Kiba.

// Búsqueda federada de medios con licencia (gratis; ver media.ts).
app.get('/v1/media/search', requireAuth, async (req, res) => {
  // `q` vacío lista lo que cada catálogo devuelva sin filtro (la vista del dashboard lo usa
  // para mostrar el catálogo al entrar). El conector MCP sigue exigiendo `query`.
  const q = String(req.query.q ?? req.query.query ?? '').trim();
  res.json(
    await searchMedia({
      query: q,
      type: typeof req.query.type === 'string' ? req.query.type : undefined,
      maxPriceUsd: req.query.maxPriceUsd !== undefined ? Number(req.query.maxPriceUsd) : undefined,
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
    }),
  );
});

// Documento público de la identidad de un servicio en Stellar 8004: es su `agent_uri`.
app.get('/v1/8004/:key.json', async (req, res) => {
  try {
    const doc = await registrationDocument(String(req.params.key));
    if (!doc) return res.status(404).json({ error: 'identity not found' });
    res.set('Cache-Control', 'public, max-age=300').json(doc);
  } catch (err) {
    console.error('[identidad] documento:', (err as Error).message);
    res.status(500).json({ error: 'internal error' });
  }
});

// Documento público del motivo de una calificación: es su `feedback_uri` en Stellar 8004. Se
// sirve tal como se guardó, porque su hash viaja en la calificación.
app.get('/v1/8004/feedback/:key.json', async (req, res) => {
  try {
    const doc = await feedbackDocument(String(req.params.key));
    if (!doc) return res.status(404).json({ error: 'feedback not found' });
    res.set('Cache-Control', 'public, max-age=300').type('application/json').send(doc);
  } catch (err) {
    console.error('[calificaciones] documento:', (err as Error).message);
    res.status(500).json({ error: 'internal error' });
  }
});

// Documento público de una atestación semanal de fiabilidad: es su `feedback_uri` en Stellar 8004.
// Igual que el anterior, se sirve tal como se guardó porque su hash viaja en la atestación.
app.get('/v1/8004/reliability/:key.json', async (req, res) => {
  try {
    const doc = await attestationDocument(String(req.params.key));
    if (!doc) return res.status(404).json({ error: 'attestation not found' });
    res.set('Cache-Control', 'public, max-age=300').type('application/json').send(doc);
  } catch (err) {
    console.error('[atestación] documento:', (err as Error).message);
    res.status(500).json({ error: 'internal error' });
  }
});

// Informe público del puntaje (report.ts, DR-19): el puntaje del catálogo y los datos con los que
// se calculó, para que cualquiera lo recalcule y lo compruebe contra la cadena. Sin iniciar sesión.
app.get('/v1/reputation', async (_req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60').json({ formula: { version: FORMULA_VERSION, params: PARAMS }, docs: SCORE_DOCS_URL, services: await reputationIndex() });
  } catch (err) {
    console.error('[puntaje] índice público:', (err as Error).message);
    res.status(500).json({ error: 'internal error' });
  }
});
app.get('/v1/reputation/:service', async (req, res) => {
  try {
    const report = await reputationReport(String(req.params.service));
    if (!report) return res.status(404).json({ error: 'no_score', message: 'ese servicio no tiene puntaje: no existe, es externo o todavía no tiene su identidad en Stellar 8004' });
    res.set('Cache-Control', 'public, max-age=30').json(report);
  } catch (err) {
    console.error('[puntaje] informe público:', (err as Error).message);
    res.status(500).json({ error: 'internal error' });
  }
});

// ─── Calificaciones de servicios (ratings.ts) ──
// La transacción que firma el usuario se envía con /v1/spend/submit, igual que las demás.

const ratingRoute =
  <T>(fn: (userId: number, req: Request) => Promise<T>) =>
  async (req: Request, res: Response) => {
    try {
      res.json(await fn(req.bearerUser!.id, req));
    } catch (err) {
      if (err instanceof RatingError) {
        const status = err.code === 'not_found' ? 404 : err.code === 'disabled' ? 503 : 400;
        return res.status(status).json({ error: err.message, code: err.code, ...(err.retryAt ? { retryAt: err.retryAt } : {}) });
      }
      console.error('[calificaciones]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo completar la calificación; intenta de nuevo' });
    }
  };

/** ¿Puede esta cuenta calificar ese servicio? Con su calificación pendiente y la última. */
app.get(
  '/v1/ratings',
  requireAuth,
  ratingRoute((id, req) => ratingState(id, String(req.query.service ?? ''))),
);

/** Guarda una calificación pendiente de firma: `{ service, thumb: "up" | "down", reason }`. */
app.post(
  '/v1/ratings',
  requireAuth,
  ratingRoute((id, req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return createRating(id, {
      service: String(b.service ?? ''),
      thumb: b.thumb,
      reason: b.reason,
      source: b.source === 'connector' ? 'connector' : 'dashboard',
    });
  }),
);

app.get(
  '/v1/ratings/:id',
  requireAuth,
  ratingRoute((id, req) => getRating(id, String(req.params.id))),
);

/** Arma la transacción de una calificación pendiente para que el usuario la firme. */
app.post(
  '/v1/ratings/:id/prepare',
  requireAuth,
  ratingRoute((id, req) => prepareRating(id, String(req.params.id), { fresh: req.body?.fresh === true })),
);

app.get('/v1/licenses', requireAuth, async (req, res) => {
  const rows = await listLicenses(req.bearerUser!.id, Number(req.query.limit) || 50);
  res.json(rows.map(licenseDto));
});

app.get('/v1/licenses/:id', async (req, res) => {
  const row = await getLicense(req.params.id);
  if (!row) return res.status(404).json({ error: 'license not found' });
  res.json({ ...licenseDto(row), document: JSON.parse(row.doc) });
});

// El documento en JSON canónico, byte a byte: su SHA-256 es `documentSha256` y sus primeros
// 8 bytes son el `reference` del pago.
app.get('/v1/licenses/:id/document', async (req, res) => {
  const row = await getLicense(req.params.id);
  if (!row) return res.status(404).json({ error: 'license not found' });
  res.type('application/json').send(row.doc);
});

app.get('/v1/licenses/:id/verify', async (req, res) => {
  const row = await getLicense(req.params.id);
  if (!row) return res.status(404).json({ error: 'license not found' });
  res.json({ id: row.id, ...(await verifyLicense(row)), summary: licenseDto(row) });
});

// ─── API Keys (long-lived bearer tokens for direct REST access) ──

app.get('/v1/api-keys', requireAuth, async (req, res) => {
  res.json(await listApiKeys(req.bearerUser!.id));
});

app.post('/v1/api-keys', requireAuth, async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  if (name.length > 64) return res.status(400).json({ error: 'name too long (max 64)' });
  const key = await createApiKey(req.bearerUser!.id, name);
  res.json(key);
});

app.delete('/v1/api-keys/:id', requireAuth, async (req, res) => {
  const ok = await revokeApiKey(req.bearerUser!.id, req.params.id);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// ─── OAuth connections (apps the user has authorized via PKCE) ────

app.get('/v1/oauth/connections', requireAuth, async (req, res) => {
  const conns = await listOAuthConnections(req.bearerUser!.id);
  res.json(
    conns.map((c) => ({
      id: c.token.slice(0, 16),
      client_name: c.client_name,
      scope: 'call_agent',
      created_at: c.created_at,
      last_used_at: undefined,
    })),
  );
});

app.delete('/v1/oauth/connections/:id', requireAuth, async (req, res) => {
  const ok = await revokeOAuthByPrefix(req.bearerUser!.id, req.params.id);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

// ═══════════════════════════════════════════════════════════════

// Guard anti "deploy roto se ve sano": exige config on-chain real en producción.
{
  const onchainId = process.env.STELLAR_CONTRACT_ID;
  if (!onchainId) {
    const warn = '[gateway] Stellar sin STELLAR_CONTRACT_ID — modo degradado: NO se liquida on-chain.';
    if (process.env.NODE_ENV === 'production') throw new Error(`${warn} Requerido en producción.`);
    console.warn(warn);
  } else {
    console.log(`[gateway] on-chain activo: Stellar id=${onchainId.slice(0, 8)}…`);
  }
}

// Railway pipea stdout (sin TTY) → block-buffered → los console.log por-request no se
// vacían. Modo blocking para ver cada log al instante (debug del escrow x402).
try {
  (process.stdout as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })._handle?.setBlocking?.(true);
  (process.stderr as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })._handle?.setBlocking?.(true);
} catch {
  /* noop */
}

// Arranque: crea/asegura el schema Postgres ANTES de escuchar. Si initDb falla
// (DATABASE_URL ausente/incorrecto, Postgres inalcanzable), no arrancamos.
void initDb()
  .then(initFilesDir)
  .then(failOrphanedResults)
  .then(() => {
    // Pagos del contrato de Kiba que quedaron sin confirmación al reiniciar: se resuelven por hash.
    if (kibaPayEnabled()) {
      void enqueueChainTask(reconcileKibaPays).catch((err) =>
        console.warn('[kiba-pay] reconcile:', (err as Error).message),
      );
    }
    // Prueba de entrada al catálogo: la primera pasada va apenas arranca, para que los servicios
    // que ya estaban publicados aparezcan cuanto antes.
    if (probeMode() !== 'off') entryProbeTick();
    app.listen(PORT, '0.0.0.0', () => {
      console.log('╔══════════════════════════════════════════╗');
      console.log('║  Kiba — Gateway                          ║');
      console.log('╚══════════════════════════════════════════╝');
      console.log(`  http://localhost:${PORT}`);
      console.log(`  Master wallet: ${masterWalletPubkey()}`);
      console.log(
        `  Platform auth key (set as KIBA_PLATFORM_PUBLIC_KEY on agents): ${platformPublicKey()}`,
      );
      console.log(`  DB: Postgres`);
      console.log(`  asset=${ASSET}`);
    });
  })
  .catch((err) => {
    console.error('[db] initDb falló — no se puede arrancar el gateway:', err);
    process.exit(1);
  });

// Depósitos retirables: cobra por tandas lo consumido y detecta los retiros pedidos al contrato.
// El intervalo debe ser mucho menor que la espera del retiro (CHANNEL_REFUND_WAIT_LEDGERS).
const CHANNEL_JOB_INTERVAL_MS = Number(process.env.CHANNEL_JOB_INTERVAL_MS) || 60_000;
if (channelsEnabled()) {
  setInterval(() => {
    void runChannelJob().catch((err) => console.error('[channel] job falló:', (err as Error).message));
  }, CHANNEL_JOB_INTERVAL_MS);
}

// Créditos: vence los que caducaron sin usarse.
setInterval(() => {
  void expireCredits().catch((err) => console.error('[créditos] job de caducidad falló:', (err as Error).message));
}, Number(process.env.CREDIT_EXPIRY_JOB_INTERVAL_MS) || 3_600_000);

// Pagos sueltos de la tesorería (devoluciones): resuelve por su hash los que quedaron sin
// respuesta y reintenta los que no entraron.
setInterval(() => {
  void runTreasuryPayments().catch((err) => console.error('[tesorería] job de pagos falló:', (err as Error).message));
}, CHANNEL_JOB_INTERVAL_MS);

// Sesiones de MPP: cobra a los canales de los agentes externos lo que ya firmaron.
if (mppSellEnabled() && mppSessionsEnabled()) {
  setInterval(() => {
    void runMppSessionJob(mppRefund).catch((err) => console.error('[mpp] job de sesiones falló:', (err as Error).message));
  }, CHANNEL_JOB_INTERVAL_MS);
}

// Retención de ganancias: cierra períodos, fondea los escrows nuevos y libera los vencidos.
const RETENTION_JOB_INTERVAL_MS = Number(process.env.RETENTION_JOB_INTERVAL_MS) || 5 * 60_000;
if (retentionEnabled()) {
  setInterval(() => {
    void runRetentionJob().catch((err) => console.error('[retención] job falló:', (err as Error).message));
  }, RETENTION_JOB_INTERVAL_MS);
  console.log(`[retención] activa: ganancias retenidas en escrow (nuevo ${RETENTION_DAYS.new} d, verificado ${RETENTION_DAYS.verified} d, de confianza ${RETENTION_DAYS.trusted} d)`);
}

// Prueba de entrada al catálogo (listing.ts): prueba los servicios recién registrados, los que
// cambiaron de dirección o de dueño y los que fallaron y ya les toca reintento. No depende de la
// reputación ni de la cadena: solo visita la dirección de cada servicio.
function entryProbeTick(): void {
  void runEntryProbes().then((r) => {
    if (r.probed > 0) console.log(`[entrada] ${r.probed} servicios probados: ${r.passed} pasaron y ${r.failed} no`);
  });
}
if (probeMode() !== 'off') {
  setInterval(entryProbeTick, Number(process.env.KIBA_ENTRY_PROBE_INTERVAL_MS) || 60_000);
}
console.log(
  probeMode() === 'enforce'
    ? '[entrada] activa: un servicio aparece en el catálogo cuando pasa la prueba de entrada'
    : probeMode() === 'observe'
      ? '[entrada] en observación: se prueba cada servicio pero todos aparecen en el catálogo'
      : '[entrada] apagada: KIBA_ENTRY_PROBE=off',
);

// Reputación: lleva al contrato de uso las llamadas pagadas y los reembolsos (usage.ts) y le da a
// cada servicio su identidad en Stellar 8004 (identity.ts). Los dos trabajos firman con la misma
// clave, así que corren uno después del otro y nunca dos pasadas a la vez. Después van las
// calificaciones (ratings.ts), la atestación semanal de fiabilidad (attest.ts, que firma con esa
// misma clave) y, con todo eso ya en la cadena, el puntaje (profile.ts).
const USAGE_JOB_INTERVAL_MS = Number(process.env.KIBA_USAGE_JOB_INTERVAL_MS) || 5 * 60_000;
if (usageEnabled()) {
  let reputationTick = false;
  setInterval(() => {
    if (reputationTick) return;
    reputationTick = true;
    void (async () => {
      await runUsageJob().catch((err) => console.error('[uso] job falló:', (err as Error).message));
      await runIdentityJob().catch((err) => console.error('[identidad] job falló:', (err as Error).message));
      await runRatingsJob().catch((err) => console.error('[calificaciones] job falló:', (err as Error).message));
      await runAttestJob()
        .then((r) => {
          if (r.attested || r.rejected || r.failed) {
            console.log(`[atestación] ${r.attested} publicadas en 8004, ${r.pending} en camino, ${r.rejected} que 8004 no acepta y ${r.failed} con error`);
          }
        })
        .catch((err) => console.error('[atestación] job falló:', (err as Error).message));
      // Lo que otros escribieron directo en 8004 (calificaciones y revocaciones): solo lecturas.
      await runDirectJob()
        .then((r) => {
          if (r.added || r.revoked || r.gap) console.log(`[directas] ${r.added} calificaciones nuevas hechas directo en 8004 y ${r.revoked} revocadas`);
        })
        .catch((err) => console.error('[directas] job falló:', (err as Error).message));
      // El puntaje va al final: se calcula con lo que los trabajos anteriores ya dejaron en la cadena.
      await runScoreJob().catch((err) => console.error('[puntaje] job falló:', (err as Error).message));
    })().finally(() => {
      reputationTick = false;
    });
  }, USAGE_JOB_INTERVAL_MS);
  console.log(`[uso] activo: contrato ${process.env.KIBA_USAGE_CONTRACT_ID}, reporter ${usageReporterAddress() ?? 'con clave inválida'}`);
  console.log(
    identityEnabled()
      ? `[identidad] activa: registro de 8004 ${process.env.KIBA_8004_IDENTITY_ID}`
      : '[identidad] inactiva: falta KIBA_8004_IDENTITY_ID',
  );
  console.log(
    ratingsEnabled()
      ? `[calificaciones] activas: registro de reputación de 8004 ${process.env.KIBA_8004_REPUTATION_ID}`
      : '[calificaciones] inactivas: falta KIBA_8004_REPUTATION_ID',
  );
  console.log(
    attestEnabled()
      ? `[atestación] activa: al cerrar cada semana se publica la fiabilidad en 8004 con la etiqueta ${ATTEST_TAG2}`
      : '[atestación] inactiva: falta KIBA_8004_IDENTITY_ID o KIBA_8004_REPUTATION_ID, o KIBA_ATTEST=off',
  );
  console.log(
    directEnabled()
      ? '[directas] activas: se leen los eventos de 8004 para ver calificaciones y revocaciones hechas sin pasar por Kiba'
      : '[directas] inactivas: faltan KIBA_8004_REPUTATION_ID y KIBA_8004_IDENTITY_ID, o KIBA_DIRECT=off',
  );
  console.log(scoreEnabled() ? '[puntaje] activo: fórmula v1, se recalcula en cada pasada' : '[puntaje] inactivo: falta KIBA_8004_IDENTITY_ID');
}

// Liquidación PROGRAMADA (opcional): si SETTLEMENT_INTERVAL_MS está seteado, liquida por lotes
// a todos los agentes con acumulado >= mínimo. Vacío = solo bajo demanda (POST /v1/publisher/settle).
const SETTLEMENT_INTERVAL_MS = Number(process.env.SETTLEMENT_INTERVAL_MS);
if (SETTLEMENT_INTERVAL_MS > 0) {
  setInterval(() => {
    void settleAllDue()
      .then((r) => {
        const paid = r.filter((x) => x.status === 'settled').length;
        if (paid) console.log(`[settlement] lote programado: ${paid} liquidados`);
      })
      .catch((err) => console.error('[settlement] job falló:', (err as Error).message));
  }, SETTLEMENT_INTERVAL_MS);
  console.log(`[settlement] job programado cada ${SETTLEMENT_INTERVAL_MS}ms`);
}

