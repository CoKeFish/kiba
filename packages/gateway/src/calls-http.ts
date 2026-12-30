/**
 * Las llamadas de pago por HTTP: `POST /v1/call` (un servicio del catálogo) y `POST /v1/x402/call`
 * (una API externa por su URL).
 *
 * Cada llamada dice por qué conexión entró (`req.connectionId`, lo pone `requireAuth`): la API key
 * o el asistente que la hace, o ninguna si es la persona desde el panel. Esa conexión viaja hasta
 * el punto de cobro y queda anotada en el cupo que la llamada aparta del día (limits.ts).
 *
 * Vive aparte de index.ts para poder probarlo con peticiones reales (index.ts arranca el servidor
 * y sus temporizadores al importarse).
 */
import type { Express, Request } from 'express';
import { callExternal, isExternalService } from './external';
import { requireAuth } from './http-auth';
import { sendLimitError } from './limits-http';
import { ratingPrompt } from './ratings';
import { callAndStore, resolveParentCall } from './results';
import { callX402Url } from './x402';

/** ¿Pide la pregunta de calificar? La cabecera la manda el conector kiba-mcp, no el panel ni el SDK. */
export const asksRating = (req: Request) => req.get('x-kiba-ask-rating') === '1' && !req.get('x-kiba-parent-call');

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountCallRoutes(app: Express): void {
  app.post('/v1/call', requireAuth, async (req, res) => {
    const { service, payload } = req.body ?? {};
    if (!service) return res.status(400).json({ error: 'service required' });
    // Validación de schema: rechaza campos desconocidos (p.ej. `input` en vez de `payload`) ANTES
    // de cobrar. Sin esto, un campo mal escrito pasaba con payload vacío y cobraba igual.
    const unknownFields = Object.keys(req.body ?? {}).filter((k) => k !== 'service' && k !== 'payload' && k !== 'waitMs');
    if (unknownFields.length > 0) {
      return res.status(400).json({
        error: `campo(s) no reconocido(s): ${unknownFields.join(', ')}. Los datos del servicio van en 'payload'.`,
      });
    }
    const connectionId = req.connectionId ?? null;

    // Servicio externo del catálogo (`ext:<slug>`): Kiba le paga a su API al momento.
    if (isExternalService(service)) {
      try {
        const out = await callExternal({
          userId: req.bearerUser!.id,
          connectionId,
          service,
          payload: payload ?? {},
          parentId: await resolveParentCall(req.get('x-kiba-parent-call')),
        });
        return res.json(out);
      } catch (err) {
        if (sendLimitError(err, res)) return;
        return res.status(502).json({ error: err instanceof Error ? err.message : 'unknown error' });
      }
    }

    try {
      // REST espera la llamada completa salvo que el cliente pida `waitMs` (p.ej. el adaptador
      // stdio, sujeto al timeout del cliente MCP). Con o sin espera, el resultado queda guardado.
      const waitMs = Number(req.body?.waitMs);
      const result = await callAndStore({
        userId: req.bearerUser!.id,
        connectionId,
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
      // La cuenta llegó a su límite diario: no se cobró nada. 429 con los números del límite.
      if (sendLimitError(err, res)) return;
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
        connectionId: req.connectionId ?? null,
        url: body.url,
        method: typeof body.method === 'string' ? body.method : undefined,
        body: body.body,
        headers: body.headers && typeof body.headers === 'object' ? (body.headers as Record<string, string>) : undefined,
        maxUsd: typeof body.maxUsd === 'number' ? body.maxUsd : undefined,
        parentId: await resolveParentCall(req.get('x-kiba-parent-call')),
      });
      res.json(out);
    } catch (err) {
      if (sendLimitError(err, res)) return;
      const msg = err instanceof Error ? err.message : 'unknown error';
      res.status(502).json({ error: msg });
    }
  });
}
