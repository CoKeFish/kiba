/**
 * Quién hace la petición HTTP: la persona en el panel (cookie de sesión) o un cliente con token
 * (un asistente conectado por OAuth, o una API key).
 *
 * Vive aparte de index.ts para poder probarlo con peticiones reales (index.ts arranca el servidor
 * y sus temporizadores al importarse).
 */
import type { NextFunction, Request, Response } from 'express';
import { getUser, getUserByToken, verifyJwt } from './auth';
import { getUserByApiKey } from './api-keys';
import { apiKeyConnection, tokenConnection, type ConnectionId } from './connections';

interface SessionUser {
  id: number;
  email: string;
}
declare global {
  namespace Express {
    interface Request {
      /** Solo con la cookie de sesión del panel. Un token de asistente o una API key no lo ponen. */
      user?: SessionUser;
      /** Cualquiera de las tres formas de entrar (cookie, token de asistente o API key). */
      bearerUser?: { id: number; email: string };
      /**
       * La conexión por la que entra la petición (connections.ts): la API key o el asistente.
       * null con la sesión del panel, que no es una conexión. Lo pone `requireAuth`.
       */
      connectionId?: ConnectionId;
    }
  }
}

/** ¿El cliente espera JSON (el panel, un script) y no una página (los formularios del gateway)? */
export function wantsJson(req: Request): boolean {
  return req.is('application/json') !== false || req.accepts(['html', 'json']) === 'json';
}

export function loadSession(req: Request, _res: Response, next: NextFunction) {
  const cookie = req.cookies?.session;
  // cookie-parser convierte un valor `j:{…}` en un objeto: eso no es una sesión.
  if (typeof cookie !== 'string' || !cookie) return next();
  const payload = verifyJwt<SessionUser>(cookie);
  if (payload) req.user = { id: payload.id, email: payload.email };
  next();
}

/**
 * Auth middleware that accepts EITHER:
 *   - Session cookie (set on /login, used by the dashboard)
 *   - Bearer token (OAuth-issued or API key, used by MCP/SDK clients)
 *
 * Populates req.bearerUser so downstream handlers don't care which path was used, and
 * req.connectionId with the connection the request came through (null for the session).
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  // 1. Session cookie (loadSession ran first via app.use)
  if (req.user) {
    req.bearerUser = { id: req.user.id, email: req.user.email };
    req.connectionId = null;
    return next();
  }
  // 2. Bearer token
  try {
    const auth = req.header('Authorization');
    if (auth?.startsWith('Bearer ')) {
      const token = auth.slice(7);
      // Try OAuth-issued tokens first
      let user = await getUserByToken(token);
      let connectionId: ConnectionId = user ? await tokenConnection(token) : null;
      // Then try API keys (sk_live_*)
      if (!user) {
        const apiUser = await getUserByApiKey(token);
        if (apiUser) {
          user = await getUser(apiUser.id);
          connectionId = apiKeyConnection(apiUser.keyId);
        }
      }
      // Con token o API key siempre hay conexión: sin ella no se entra (null es solo la sesión).
      if (user && connectionId) {
        req.bearerUser = { id: user.id, email: user.email };
        req.connectionId = connectionId;
        return next();
      }
    }
    res.status(401).json({ error: 'authentication required' });
  } catch (e) {
    // El detalle queda en el registro, no en la respuesta.
    console.error('[auth] no se pudo comprobar quién llama:', (e as Error).message);
    res.status(500).json({ error: 'no se pudo comprobar la autenticación' });
  }
}

/** Lo que recibe una conexión (un asistente o una API key) cuando pide algo que es solo de la persona. */
export const SESSION_REQUIRED = {
  error: 'esto solo lo puede cambiar el dueño de la cuenta, desde el panel de Kiba; un asistente o una API key no pueden',
  code: 'session_required',
} as const;

/**
 * Solo la persona dueña de la cuenta, desde el panel: exige la sesión del panel (la cookie que
 * deja /login). Va después de `requireAuth`. Un asistente conectado o una API key pasan
 * `requireAuth` con su token, pero no tienen esa cookie: aquí se quedan. Es lo que impide que un
 * asistente se cambie su propio límite de gasto.
 */
export function requireHuman(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(403).json(SESSION_REQUIRED);
  next();
}
