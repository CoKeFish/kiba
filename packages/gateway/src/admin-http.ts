/**
 * Administración por HTTP: la cola de reclamos y la confianza en los publicadores.
 *
 * Todas las rutas `/v1/admin/` viven aquí. Vive aparte de index.ts para poder probarlo con
 * peticiones reales (index.ts arranca el servidor y sus temporizadores al importarse).
 */
import type { Express, NextFunction, Request, Response } from 'express';
import { usdcBody } from './chain';
import { requireAuth } from './http-auth';
import {
  RETENTION_DAYS,
  isAdminEmail,
  listClaimsForAdmin,
  resolveClaim,
  setPublisherTrustByEmail,
  type Trust,
} from './retention';

/** Solo cuentas cuyo correo está en ADMIN_EMAILS. */
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdminEmail(req.bearerUser?.email)) return res.status(403).json({ error: 'solo administradores' });
  next();
}

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountAdminRoutes(app: Express): void {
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
}
