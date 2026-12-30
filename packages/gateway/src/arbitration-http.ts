/**
 * Arbitraje por HTTP: presentar un reclamo, la bandeja y la respuesta del publicador, y el
 * registro público de decisiones. Las reglas están en arbitration.ts; decidir es una ruta de
 * administración y vive en admin-http.ts.
 *
 * Vive aparte de index.ts para poder probarlo con peticiones reales (index.ts arranca el servidor
 * y sus temporizadores al importarse).
 */
import type { Express, Response } from 'express';
import { usdcBody } from './chain';
import { requireAuth, requireHuman } from './http-auth';
import { ClaimError } from './retention';
import {
  CLAIM_CATEGORIES,
  CLAIM_TEXT_MAX,
  CLAIM_TEXT_MIN,
  KIBA_DECISION_HOURS,
  PUBLISHER_RESPONSE_HOURS,
  RULES_VERSION,
  claimInfo,
  fileClaim,
  listClaimsForPublisher,
  listClaimsOfUser,
  publicDecisions,
  respondToClaim,
} from './arbitration';

/** Responde un error del arbitraje con su estado y su código. Lo demás es un fallo del gateway. */
export function sendClaimError(err: unknown, res: Response, what: string): void {
  if (err instanceof ClaimError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  console.error(`[arbitraje] ${what}:`, (err as Error).message);
  res.status(500).json({ error: 'no se pudo completar; vuelve a intentar' });
}

/** Un monto en USDC del cuerpo de la petición, en unidades base. Lo que no es un monto es un 400. */
export function amountBody(v: unknown): number | undefined {
  if (v !== undefined && v !== null && typeof v !== 'number' && typeof v !== 'string') {
    throw new ClaimError(400, 'invalid_amount', 'monto inválido');
  }
  // Escrito, solo con cifras y punto decimal: nada de exponentes ni de otras bases. Un campo
  // vacío no es «todo»: quien quiere devolver todo no manda monto.
  if (typeof v === 'string' && !/^\d{1,12}(\.\d{1,7})?$/.test(v.trim())) {
    throw new ClaimError(400, 'invalid_amount', 'monto inválido');
  }
  // Como número, lo mismo: hasta siete decimales. Lo que tiene más no se redondea, se rechaza:
  // escrito con siete decimales tiene que volver a ser exactamente el mismo número.
  if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0 && Number(v.toFixed(7)) === v)) {
    throw new ClaimError(400, 'invalid_amount', 'monto inválido');
  }
  try {
    return usdcBody(v);
  } catch {
    throw new ClaimError(400, 'invalid_amount', 'monto inválido');
  }
}

const pageParam = (v: unknown): number | undefined => (typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : undefined);

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountArbitrationRoutes(app: Express): void {
  /** Los reclamos de la cuenta. */
  app.get('/v1/claims', requireAuth, async (req, res) => {
    try {
      res.json(await listClaimsOfUser(req.bearerUser!.id));
    } catch (err) {
      sendClaimError(err, res, 'reclamos de la cuenta');
    }
  });

  /** ¿Qué llamadas de estas se pueden reclamar todavía, y cuáles ya tienen reclamo? */
  app.post('/v1/claims/info', requireAuth, async (req, res) => {
    const ids = Array.isArray(req.body?.transactionIds)
      ? (req.body.transactionIds as unknown[])
          .filter((v) => typeof v === 'number' || (typeof v === 'string' && /^\d{1,15}$/.test(v)))
          .map(Number)
          .filter((v) => Number.isSafeInteger(v) && v > 0)
          .slice(0, 200)
      : [];
    try {
      res.json(await claimInfo(req.bearerUser!.id, ids));
    } catch (err) {
      sendClaimError(err, res, 'estado de reclamo de las llamadas');
    }
  });

  /**
   * La persona reclama una llamada de su historial: `category` (uno de los cuatro motivos) y
   * `reason` (qué pasó). Solo con la sesión del panel: reclamar es una decisión de la persona.
   */
  app.post('/v1/claims', requireAuth, requireHuman, async (req, res) => {
    const { transactionId, category, reason } = req.body ?? {};
    try {
      res.json(await fileClaim(req.user!.id, { transactionId, category, reason }));
    } catch (err) {
      sendClaimError(err, res, 'presentar un reclamo');
    }
  });

  /** Bandeja del publicador: los reclamos de sus servicios, sin nada que diga quién reclama. */
  app.get('/v1/publisher/claims', requireAuth, requireHuman, async (req, res) => {
    try {
      res.json(await listClaimsForPublisher(req.user!.id));
    } catch (err) {
      sendClaimError(err, res, 'bandeja del publicador');
    }
  });

  /**
   * El publicador responde un reclamo: `response` es `accept` (devolución total), `partial` (con
   * `amount` en USDC y `note`) o `reject` (con `note`). Una sola vez, dentro de su plazo.
   */
  app.post('/v1/publisher/claims/:id/respond', requireAuth, requireHuman, async (req, res) => {
    const { response, amount, note } = req.body ?? {};
    try {
      const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : NaN;
      res.json(await respondToClaim(req.user!.id, id, { response, amount: response === 'partial' ? amountBody(amount) : undefined, note }));
    } catch (err) {
      sendClaimError(err, res, 'respuesta del publicador');
    }
  });

  /** Lo que fijan las reglas, para quien arma una pantalla: motivos, plazos y versión. Sin sesión. */
  app.get('/v1/arbitration/rules', (_req, res) => {
    res.json({
      version: RULES_VERSION,
      categories: CLAIM_CATEGORIES,
      publisherResponseHours: PUBLISHER_RESPONSE_HOURS,
      kibaDecisionHours: KIBA_DECISION_HOURS,
      textMin: CLAIM_TEXT_MIN,
      textMax: CLAIM_TEXT_MAX,
    });
  });

  /** Registro público de decisiones. Sin sesión: cualquiera puede leerlo. `?page=` y `?pageSize=`. */
  app.get('/v1/arbitration/decisions', async (req, res) => {
    try {
      res.json(await publicDecisions({ page: pageParam(req.query.page), pageSize: pageParam(req.query.pageSize) }));
    } catch (err) {
      sendClaimError(err, res, 'registro público');
    }
  });
}
