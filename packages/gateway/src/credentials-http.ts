/**
 * Credenciales de una cuenta por HTTP: sus API keys y los asistentes que tiene conectados. Las
 * reglas de cada cosa están en api-keys.ts y oauth.ts.
 */
import type { Express } from 'express';
import { createApiKey, findOAuthTokenByPublicId, listApiKeys, listOAuthConnections, revokeApiKey, revokeOAuthByPrefix } from './api-keys';
import { apiKeyConnection, tokenConnection } from './connections';
import { SESSION_REQUIRED, requireAuth, requireHuman } from './http-auth';

/** Caracteres de control: no van en el nombre de una API key. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountCredentialRoutes(app: Express): void {
  // ─── API keys (credenciales de larga duración para llamar a la API desde un programa) ───

  app.get('/v1/api-keys', requireAuth, async (req, res) => {
    res.json(await listApiKeys(req.bearerUser!.id));
  });

  /**
   * Crea una API key. Solo con la sesión del panel (`requireHuman`): una API key nueva es una
   * conexión nueva, sin límite propio, así que un asistente o una API key no pueden crearla. Con
   * su token responden 403 y no se crea nada.
   */
  app.post('/v1/api-keys', requireAuth, requireHuman, async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    if (name.length > 64) return res.status(400).json({ error: 'name too long (max 64)' });
    if (CONTROL_CHARS.test(name)) return res.status(400).json({ error: 'name has characters that are not allowed' });
    // Siempre para la cuenta de la sesión (req.user).
    const key = await createApiKey(req.user!.id, name);
    res.json(key);
  });

  /**
   * Revoca una API key. La persona, con la sesión del panel, revoca cualquiera de las suyas. Una
   * conexión (una API key o un asistente) solo puede revocarse a sí misma: no puede desconectar
   * a las demás conexiones de la cuenta.
   */
  app.delete('/v1/api-keys/:id', requireAuth, async (req, res) => {
    if (!req.user && req.connectionId !== apiKeyConnection(req.params.id)) return res.status(403).json(SESSION_REQUIRED);
    const ok = await revokeApiKey(req.bearerUser!.id, req.params.id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  // ─── Asistentes conectados (apps que la persona autorizó por OAuth) ───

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

  /** Desconecta un asistente. Igual que arriba: la persona, cualquiera; una conexión, solo a sí misma. */
  app.delete('/v1/oauth/connections/:id', requireAuth, async (req, res) => {
    if (!req.user) {
      const token = await findOAuthTokenByPublicId(req.bearerUser!.id, req.params.id);
      if (!token || (await tokenConnection(token)) !== req.connectionId) return res.status(403).json(SESSION_REQUIRED);
    }
    const ok = await revokeOAuthByPrefix(req.bearerUser!.id, req.params.id);
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });
}
