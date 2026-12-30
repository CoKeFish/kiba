/**
 * Cotizaciones y límite de confirmación por HTTP. Las reglas están en quotes.ts.
 */
import type { Express, Request, Response } from 'express';
import { quoteExternal, isExternalService } from './external';
import { requireAuth, requireHuman } from './http-auth';
import { quoteService } from './proxy';
import {
  ConfirmLimitInputError,
  ConfirmationRequiredError,
  QuoteError,
  confirmLimitsDto,
  confirmationBody,
  createQuote,
  listQuotes,
  parseConfirmLimitUsd,
  quoteDto,
  setConfirmLimit,
  setServiceConfirmLimit,
  type Quote,
  type QuoteErrorCode,
  type QuoteRequest,
} from './quotes';

const STATUS: Record<QuoteErrorCode, number> = {
  quote_not_found: 404,
  quote_expired: 410,
  quote_used: 409,
  quote_declined: 409,
  quote_mismatch: 409,
  quote_price_changed: 409,
  invalid_confirmation: 400,
};

/** Si `err` es un rechazo por la cotización o por falta de confirmación, responde y devuelve true. No se cobró nada. */
export function sendQuoteError(err: unknown, res: Response): boolean {
  if (err instanceof ConfirmationRequiredError) {
    res.status(409).json({ error: err.message, ...confirmationBody(err) });
    return true;
  }
  if (!(err instanceof QuoteError)) return false;
  res.status(STATUS[err.code]).json({ error: err.message, code: err.code });
  return true;
}

/** Pregunta el precio de un pedido a un servicio del catálogo (de Kiba o externo) y lo guarda. */
export async function quoteCatalogService(req: QuoteRequest): Promise<Quote> {
  if (isExternalService(req.service)) return quoteExternal(req);
  const { lamports, quote } = await quoteService(req.service, req.payload);
  return createQuote({ ...req, lamports, payTo: quote.payTo });
}

/** El cuerpo de las rutas que ponen un límite: `confirm_limit_usd` y nada más. */
function limitField(req: Request): unknown {
  const body: unknown = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ConfirmLimitInputError('se espera un objeto JSON con confirm_limit_usd');
  const unknownFields = Object.keys(body).filter((k) => k !== 'confirm_limit_usd');
  if (unknownFields.length > 0) throw new ConfirmLimitInputError(`campo(s) no reconocido(s): ${unknownFields.join(', ')}`);
  if (!('confirm_limit_usd' in body)) throw new ConfirmLimitInputError('confirm_limit_usd requerido (un número en USD, o null)');
  return (body as { confirm_limit_usd: unknown }).confirm_limit_usd;
}

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountQuoteRoutes(app: Express): void {
  /** El precio de un pedido, sin pagarlo. Mismo cuerpo que /v1/call. */
  app.post('/v1/quotes', requireAuth, async (req, res) => {
    const { service, payload } = (req.body ?? {}) as { service?: unknown; payload?: unknown };
    if (typeof service !== 'string' || !service) return res.status(400).json({ error: 'service required' });
    const unknownFields = Object.keys(req.body as object).filter((k) => k !== 'service' && k !== 'payload');
    if (unknownFields.length > 0) {
      return res.status(400).json({ error: `campo(s) no reconocido(s): ${unknownFields.join(', ')}. Los datos del servicio van en 'payload'.` });
    }
    const who = { userId: req.bearerUser!.id, connectionId: req.connectionId ?? null };
    try {
      res.json(await quoteDto(who, await quoteCatalogService({ ...who, service, payload: payload ?? {} })));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'unknown error' });
    }
  });

  /** Las cotizaciones usadas y las rechazadas: lo cotizado y lo cobrado en cada una. */
  app.get('/v1/quotes', requireAuth, async (req, res) => {
    try {
      res.json(await listQuotes(req.bearerUser!.id, Number(req.query.limit) || 50));
    } catch (err) {
      console.error('[cotización]', (err as Error).message);
      res.status(500).json({ error: 'no se pudieron leer las cotizaciones' });
    }
  });

  /** El límite de confirmación general y los de cada servicio. Lo puede leer también un asistente. */
  app.get('/v1/confirm-limits', requireAuth, async (req, res) => {
    try {
      res.json(await confirmLimitsDto(req.bearerUser!.id));
    } catch (err) {
      console.error('[cotización]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo leer el límite de confirmación' });
    }
  });

  // Cambiarlo es solo de la persona, con la sesión del panel: un asistente que pudiera subir el
  // límite se ahorraría la pregunta.
  const save = (set: (userId: number, lamports: number | null, req: Request) => Promise<void>) => async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      await set(userId, parseConfirmLimitUsd(limitField(req)), req);
      res.json(await confirmLimitsDto(userId));
    } catch (err) {
      if (err instanceof ConfirmLimitInputError) return res.status(400).json({ error: err.message, code: err.code });
      console.error('[cotización]', (err as Error).message);
      res.status(500).json({ error: 'no se pudo guardar el límite de confirmación' });
    }
  };
  app.put('/v1/confirm-limits', requireAuth, requireHuman, save((userId, lamports) => setConfirmLimit(userId, lamports)));
  app.put(
    '/v1/confirm-limits/services/:service',
    requireAuth,
    requireHuman,
    save((userId, lamports, req) => setServiceConfirmLimit(userId, req.params.service, lamports)),
  );
}
