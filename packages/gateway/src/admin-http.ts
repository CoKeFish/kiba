/**
 * Administración por HTTP: la cola de reclamos, la confianza en los publicadores y la lista de
 * cuentas administradoras.
 *
 * Todas las rutas `/v1/admin/` viven aquí y todas piden lo mismo (`adminOnly`): la sesión del panel
 * de una cuenta administradora. Un asistente conectado o una API key no entran, aunque sean de una
 * cuenta administradora. Quién es administrador lo decide admins.ts.
 *
 * Vive aparte de index.ts para poder probarlo con peticiones reales (index.ts arranca el servidor
 * y sus temporizadores al importarse).
 */
import type { Express, NextFunction, Request, Response } from 'express';
import { isAdminUser, listAdminAccounts } from './admins';
import { decideClaim, listClaimsForAdmin } from './arbitration';
import { amountBody, sendClaimError } from './arbitration-http';
import { requireAuth, requireHuman } from './http-auth';
import { AmbiguousEmailError, RETENTION_DAYS, setPublisherTrustByEmail, setPublisherTrustOf, type Trust } from './retention';

/** Solo una cuenta administradora, con la sesión del panel. Va después de `requireHuman`. */
async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    // La cuenta sale de la sesión y se vuelve a leer de la base: no vale el correo que traiga la sesión.
    if (!req.user || !(await isAdminUser(req.user.id))) return res.status(403).json({ error: 'solo administradores' });
    next();
  } catch (err) {
    console.error('[admin]', (err as Error).message);
    res.status(500).json({ error: 'no se pudo comprobar el permiso' });
  }
}

const adminOnly = [requireAuth, requireHuman, requireAdmin];

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountAdminRoutes(app: Express): void {
  /** Cola de reclamos para quien los decide, con los plazos, la respuesta del publicador y la llamada. */
  app.get('/v1/admin/claims', ...adminOnly, async (req, res) => {
    try {
      res.json(await listClaimsForAdmin(req.user!.id));
    } catch (err) {
      console.error('[admin] cola de reclamos:', (err as Error).message);
      res.status(500).json({ error: 'no se pudo leer la cola de reclamos' });
    }
  });

  /**
   * Decidir un reclamo: `decision` es `reject` o `refund`. La devolución es total, o una parte
   * dada con `amount` (en USDC) o con `percent`. `note` es la explicación, obligatoria. Con
   * `summary: true` un rechazo no espera la respuesta del publicador (sección 8 de las reglas).
   */
  app.post('/v1/admin/claims/:id/resolve', ...adminOnly, async (req, res) => {
    const { decision, amount, percent, note, summary } = req.body ?? {};
    try {
      const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : NaN;
      res.json(await decideClaim(req.user!.id, id, { decision, amount: amountBody(amount), percent, note, summary }));
    } catch (err) {
      sendClaimError(err, res, 'decidir un reclamo');
    }
  });

  /**
   * Cambia la confianza en un publicador, que decide cuántos días espera su ganancia. El publicador
   * se dice por su correo (`email`) o por el id de su cuenta (`userId`). Si el correo es de más de
   * una cuenta no cambia nada y responde 409 con esas cuentas: se repite diciendo cuál, con `userId`.
   */
  app.post('/v1/admin/publishers/trust', ...adminOnly, async (req, res) => {
    const { email, userId, trust } = req.body ?? {};
    const byId = userId !== undefined && userId !== null;
    if (byId && email !== undefined && email !== null) {
      return res.status(400).json({ error: 'indica el correo o el id de la cuenta, no los dos' });
    }
    try {
      let account: { id: number; email: string };
      if (byId) {
        const id = typeof userId === 'string' && /^\d{1,10}$/.test(userId) ? Number(userId) : userId;
        if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
          return res.status(400).json({ error: 'id de cuenta inválido' });
        }
        account = await setPublisherTrustOf(id, trust as Trust);
      } else {
        if (typeof email !== 'string') return res.status(400).json({ error: 'email requerido' });
        account = await setPublisherTrustByEmail(email, trust as Trust);
      }
      res.json({ ok: true, userId: String(account.id), email: account.email, trust, retentionDays: RETENTION_DAYS[trust as Trust] });
    } catch (err) {
      if (err instanceof AmbiguousEmailError) {
        return res.status(409).json({ error: err.message, code: 'ambiguous_email', accounts: err.accounts });
      }
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /**
   * Las cuentas administradoras que hay, con la fecha en que se creó cada una; las cuentas que
   * comparten correo con una de ellas (no son administradoras); y los correos de la lista que
   * todavía no tienen cuenta.
   */
  app.get('/v1/admin/accounts', ...adminOnly, async (_req, res) => {
    try {
      res.json(await listAdminAccounts());
    } catch (err) {
      console.error('[admin] cuentas administradoras:', (err as Error).message);
      res.status(500).json({ error: 'no se pudo leer la lista de cuentas administradoras' });
    }
  });
}
