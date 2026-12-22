/**
 * Límite diario de gasto por HTTP: las rutas /v1/limits y la respuesta que recibe una llamada
 * cuando la cuenta ya llegó a su límite. Las reglas están en limits.ts.
 */
import type { Express, Response } from 'express';
import { requireAuth, requireHuman } from './http-auth';
import {
  LimitInputError,
  SpendLimitError,
  limitErrorBody,
  limitStatus,
  limitStatusDto,
  parseLimitUsd,
  setDailyLimit,
} from './limits';

/**
 * Si `err` es un rechazo por límite diario, responde 429 con los números del límite y devuelve
 * true. No se cobró nada. Es 429 (y no 402): el cliente no arregla nada pagando; tiene que dejar
 * de llamar hasta que el día se renueve o el dueño de la cuenta cambie el límite.
 */
export function sendLimitError(err: unknown, res: Response): boolean {
  if (!(err instanceof SpendLimitError)) return false;
  res.status(429).json(limitErrorBody(err));
  return true;
}

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountLimitRoutes(app: Express): void {
  /** El límite diario de la cuenta, lo gastado hoy y cuándo se renueva. Lo puede leer también un asistente. */
  app.get('/v1/limits', requireAuth, async (req, res) => {
    try {
      res.json(limitStatusDto(await limitStatus(req.bearerUser!.id)));
    } catch (err) {
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo leer el límite diario' });
    }
  });

  /**
   * Cambia el límite diario: `{ daily_limit_usd: <número> }`, o `null` para volver al valor por
   * defecto. Solo con la sesión del panel (`requireHuman`): con el token de un asistente o con
   * una API key responde 403 y no cambia nada.
   */
  app.put('/v1/limits', requireAuth, requireHuman, async (req, res) => {
    const body: unknown = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'se espera un objeto JSON con daily_limit_usd', code: 'invalid_limit' });
    }
    const fields = body as Record<string, unknown>;
    const unknownFields = Object.keys(fields).filter((k) => k !== 'daily_limit_usd');
    if (unknownFields.length > 0) {
      return res.status(400).json({ error: `campo(s) no reconocido(s): ${unknownFields.join(', ')}`, code: 'invalid_limit' });
    }
    if (!Object.prototype.hasOwnProperty.call(fields, 'daily_limit_usd')) {
      return res
        .status(400)
        .json({ error: 'daily_limit_usd requerido (un número en USD, o null para el valor por defecto)', code: 'invalid_limit' });
    }
    try {
      // Siempre la cuenta de la sesión (req.user): no hay forma de nombrar otra cuenta.
      const userId = req.user!.id;
      const before = await limitStatus(userId);
      const after = await setDailyLimit(userId, parseLimitUsd(fields.daily_limit_usd));
      console.log(
        `[límite] usuario ${userId}: límite diario ${before.limitLamports}${before.isDefault ? ' (por defecto)' : ''} → ${after.limitLamports}${after.isDefault ? ' (por defecto)' : ''}`,
      );
      res.json(limitStatusDto(after));
    } catch (err) {
      if (err instanceof LimitInputError) return res.status(400).json({ error: err.message, code: err.code });
      console.error('[límite]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo guardar el límite diario' });
    }
  });
}
