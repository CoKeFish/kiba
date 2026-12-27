/**
 * Límite de gasto por HTTP: las rutas /v1/limits y la respuesta que recibe una llamada cuando la
 * frena el límite de la cuenta, el propio de su conexión o el botón de detener. Las reglas están
 * en limits.ts.
 */
import type { Express, Request, Response } from 'express';
import { requireAuth, requireHuman } from './http-auth';
import {
  ConnectionNotFoundError,
  LimitInputError,
  SpendLimitError,
  SpendingStoppedError,
  connectionsStatus,
  limitErrorBody,
  limitStatus,
  limitsViewDto,
  parseLimitUsd,
  resumeSpending,
  setConnectionLimit,
  setDailyLimit,
  stopSpending,
  stoppedErrorBody,
  type LimitStatus,
} from './limits';

/**
 * Si `err` es un rechazo de Kiba antes de cobrar, responde y devuelve true. No se cobró nada.
 *
 *   - Por límite (de la cuenta o de la conexión): 429 con los números. Es 429 y no 402: el cliente
 *     no arregla nada pagando; tiene que dejar de llamar hasta que el día se renueve o el dueño de
 *     la cuenta cambie el límite.
 *   - Porque la persona detuvo el gasto: 403. No es cuestión de esperar: no se reanuda solo.
 */
export function sendLimitError(err: unknown, res: Response): boolean {
  if (err instanceof SpendingStoppedError) {
    res.status(403).json(stoppedErrorBody(err));
    return true;
  }
  if (!(err instanceof SpendLimitError)) return false;
  res.status(429).json(limitErrorBody(err));
  return true;
}

/**
 * Lo que responde /v1/limits a quien pregunta: con la sesión del panel, la cuenta y todas sus
 * conexiones; con un token o una API key, la cuenta y solo esa conexión.
 */
async function limitsView(req: Request, account: LimitStatus): Promise<Record<string, unknown>> {
  return limitsViewDto(account, await connectionsStatus(req.bearerUser!.id), {
    session: Boolean(req.user),
    connectionId: req.connectionId ?? null,
  });
}

/** El cuerpo de las rutas que ponen un límite: un objeto con `daily_limit_usd` y nada más. */
function limitField(body: unknown): { value: unknown } | { problem: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { problem: 'se espera un objeto JSON con daily_limit_usd' };
  const fields = body as Record<string, unknown>;
  const unknownFields = Object.keys(fields).filter((k) => k !== 'daily_limit_usd');
  if (unknownFields.length > 0) return { problem: `campo(s) no reconocido(s): ${unknownFields.join(', ')}` };
  if (!Object.prototype.hasOwnProperty.call(fields, 'daily_limit_usd')) {
    return { problem: 'daily_limit_usd requerido (un número en USD, o null)' };
  }
  return { value: fields.daily_limit_usd };
}

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountLimitRoutes(app: Express): void {
  /**
   * El límite diario de la cuenta, lo gastado hoy, si el gasto está detenido y las conexiones con
   * su límite propio. Lo puede leer también un asistente (que ve solo su conexión).
   */
  app.get('/v1/limits', requireAuth, async (req, res) => {
    try {
      res.json(await limitsView(req, await limitStatus(req.bearerUser!.id)));
    } catch (err) {
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo leer el límite diario' });
    }
  });

  /**
   * Cambia el límite diario de la cuenta: `{ daily_limit_usd: <número> }`, o `null` para volver al
   * valor por defecto. Solo con la sesión del panel (`requireHuman`): con el token de un asistente
   * o con una API key responde 403 y no cambia nada.
   */
  app.put('/v1/limits', requireAuth, requireHuman, async (req, res) => {
    const field = limitField(req.body);
    if ('problem' in field) return res.status(400).json({ error: field.problem, code: 'invalid_limit' });
    try {
      // Siempre la cuenta de la sesión (req.user): no hay forma de nombrar otra cuenta.
      const userId = req.user!.id;
      const before = await limitStatus(userId);
      const after = await setDailyLimit(userId, parseLimitUsd(field.value));
      console.log(
        `[límite] usuario ${userId}: límite diario ${before.limitLamports}${before.isDefault ? ' (por defecto)' : ''} → ${after.limitLamports}${after.isDefault ? ' (por defecto)' : ''}`,
      );
      res.json(await limitsView(req, after));
    } catch (err) {
      if (err instanceof LimitInputError) return res.status(400).json({ error: err.message, code: err.code });
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo guardar el límite diario' });
    }
  });

  /**
   * Pone el límite propio de una conexión de la cuenta (un asistente o una API key):
   * `{ daily_limit_usd: <número> }`, o `null` para dejarla sin límite propio. Solo con la sesión
   * del panel: una conexión no puede cambiar su límite ni el de otra.
   */
  app.put('/v1/limits/connections/:id', requireAuth, requireHuman, async (req, res) => {
    const field = limitField(req.body);
    if ('problem' in field) return res.status(400).json({ error: field.problem, code: 'invalid_limit' });
    try {
      // La conexión se busca solo entre las de la cuenta de la sesión.
      const userId = req.user!.id;
      await setConnectionLimit(userId, req.params.id, parseLimitUsd(field.value));
      console.log(`[límite] usuario ${userId}: límite propio de una conexión ${field.value === null ? 'quitado' : 'cambiado'}`);
      res.json(await limitsView(req, await limitStatus(userId)));
    } catch (err) {
      if (err instanceof ConnectionNotFoundError) return res.status(404).json({ error: err.message, code: err.code });
      if (err instanceof LimitInputError) return res.status(400).json({ error: err.message, code: err.code });
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo guardar el límite de la conexión' });
    }
  });

  /**
   * Detiene el gasto de la cuenta: desde ahora ninguna llamada de pago entra, venga de la conexión
   * que venga. Solo con la sesión del panel.
   */
  app.post('/v1/limits/stop', requireAuth, requireHuman, async (req, res) => {
    try {
      const userId = req.user!.id;
      const after = await stopSpending(userId);
      console.log(`[límite] usuario ${userId}: gasto detenido`);
      res.json(await limitsView(req, after));
    } catch (err) {
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo detener el gasto' });
    }
  });

  /** Reanuda el gasto de la cuenta. Solo con la sesión del panel: un asistente no puede reanudarlo. */
  app.post('/v1/limits/resume', requireAuth, requireHuman, async (req, res) => {
    try {
      const userId = req.user!.id;
      const after = await resumeSpending(userId);
      console.log(`[límite] usuario ${userId}: gasto reanudado`);
      res.json(await limitsView(req, after));
    } catch (err) {
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo reanudar el gasto' });
    }
  });
}
