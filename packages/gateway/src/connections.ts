/**
 * Conexiones: por dónde entra una llamada a una cuenta.
 *
 * Una cuenta recibe llamadas por tres lados: la persona desde el panel (su sesión), un asistente
 * conectado (su token de OAuth) y un programa con una API key. Los dos últimos son conexiones.
 * Cada llamada de pago anota la suya en el cupo que aparta del día (limits.ts), para saber cuánto
 * gastó cada una.
 *
 *   - API key                   → `key:<id de la API key>`
 *   - asistente (OAuth)         → `oauth:<familia>`. La familia no cambia cuando el asistente
 *                                 renueva su token; cambia cuando se desconecta y vuelve a conectarse.
 *   - token antiguo sin familia → `oauth:tok:<huella del token>`. Ese token solo es la conexión.
 *   - sesión del panel          → null. No es una conexión: cuenta solo en la cuenta.
 */
import { createHash } from 'node:crypto';
import { db, type Tx } from './db';

/** El identificador de una conexión, o null si la llamada no viene de una (la sesión del panel). */
export type ConnectionId = string | null;

const CONNECTION_ID = /^(key|oauth):[A-Za-z0-9_:-]{1,128}$/;

/**
 * ¿Es esto lo que se anota como conexión (un identificador de los de arriba, o null)? Lo comprueba
 * quien aparta cupo, para que nunca quede guardado ahí un token ni un texto cualquiera.
 */
export function isConnectionId(value: unknown): value is ConnectionId {
  return value === null || (typeof value === 'string' && CONNECTION_ID.test(value));
}

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * `<clase>:<id>`. Los ids los genera Kiba y siempre caben; si alguno guardado no tuviera esa forma,
 * se anota su huella en vez de romper la llamada.
 */
function connectionOf(kind: 'key' | 'oauth', id: string): string {
  const plain = `${kind}:${id}`;
  return CONNECTION_ID.test(plain) && !/^oauth:(tok|id):/.test(plain) && !plain.startsWith('key:id:') ? plain : `${kind}:id:${fingerprint(id)}`;
}

/** La conexión de una API key. */
export function apiKeyConnection(keyId: string): string {
  return connectionOf('key', keyId);
}

/**
 * La conexión de un asistente, a partir de su token de acceso (que ya se comprobó que vale).
 * Nunca falla por no encontrar la familia: un token emitido antes de que existieran se trata como
 * una conexión propia. Se anota su huella, no el token.
 */
export async function tokenConnection(token: string): Promise<string> {
  // De paso anota que el asistente se usó (para «último uso» en el panel). Como mucho una vez por
  // minuto, y sin fallar la petición si no se puede escribir.
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE token = ? AND (last_used_at IS NULL OR last_used_at < ?)')
    .run(now, token, now - LAST_USED_EVERY_S)
    .catch(() => undefined);
  const row = (await db.prepare('SELECT family_id FROM oauth_refresh_tokens WHERE access_token = ? LIMIT 1').get(token)) as
    | { family_id: string | null }
    | undefined;
  if (row?.family_id) return connectionOf('oauth', row.family_id);
  return oldTokenConnection(token);
}

const LAST_USED_EVERY_S = 60;
const oldTokenConnection = (token: string) => `oauth:tok:${fingerprint(token)}`;

// ─── Las conexiones de una cuenta ───────────────────────────────────────────

export type ConnectionKind = 'api_key' | 'assistant';

export interface ConnectionInfo {
  id: string;
  kind: ConnectionKind;
  /** El nombre que la persona le puso a la API key, o el nombre con que se presentó el asistente. */
  name: string;
  /** Cuándo se creó la API key o se conectó el asistente (segundos Unix). */
  connectedAt: number | null;
  lastUsedAt: number | null;
  /** false si ya no puede entrar: se revocó, se desconectó o venció. */
  active: boolean;
}

/** La clase de una conexión por su identificador, para una de la que ya no queda nada más. */
export function connectionKind(id: string): ConnectionKind {
  return id.startsWith('key:') ? 'api_key' : 'assistant';
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));

/**
 * Todas las conexiones de una cuenta, las que siguen activas y las que no: sus API keys y sus
 * asistentes. Un asistente es una familia de tokens (la misma conexión aunque renueve el token);
 * un token antiguo sin familia es una conexión él solo.
 */
export async function listConnections(
  q: Pick<Tx, 'prepare'>,
  userId: number,
  now = Math.floor(Date.now() / 1000),
): Promise<ConnectionInfo[]> {
  const keys = (await q
    .prepare('SELECT id, name, created_at, last_used_at, revoked, expires_at FROM api_keys WHERE user_id = ? ORDER BY created_at, id')
    .all(userId)) as Array<{
    id: string;
    name: string;
    created_at: number;
    last_used_at: number | null;
    revoked: number;
    expires_at: number | null;
  }>;
  const families = (await q
    .prepare(
      `SELECT r.family_id,
              MAX(r.client_name) AS client_name,
              MIN(r.created_at) AS connected_at,
              MAX(t.last_used_at) AS last_used_at,
              BOOL_OR(t.token IS NOT NULL AND t.revoked = 0 AND t.expires_at > ?) AS access_alive,
              BOOL_OR(r.revoked = 0 AND r.replaced_by IS NULL AND r.expires_at > ?) AS refresh_alive
         FROM oauth_refresh_tokens r
         LEFT JOIN oauth_tokens t ON t.token = r.access_token
        WHERE r.user_id = ?
        GROUP BY r.family_id
        ORDER BY MIN(r.created_at), r.family_id`,
    )
    .all(now, now, userId)) as Array<{
    family_id: string;
    client_name: string;
    connected_at: number;
    last_used_at: number | null;
    access_alive: boolean;
    refresh_alive: boolean;
  }>;
  const oldTokens = (await q
    .prepare(
      `SELECT t.token, t.client_name, t.created_at, t.last_used_at, t.revoked, t.expires_at
         FROM oauth_tokens t
        WHERE t.user_id = ?
          AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.access_token = t.token)
        ORDER BY t.created_at, t.token`,
    )
    .all(userId)) as Array<{
    token: string;
    client_name: string;
    created_at: number;
    last_used_at: number | null;
    revoked: number;
    expires_at: number;
  }>;

  return [
    ...keys.map((k) => ({
      id: apiKeyConnection(k.id),
      kind: 'api_key' as const,
      name: k.name,
      connectedAt: num(k.created_at),
      lastUsedAt: num(k.last_used_at),
      active: Number(k.revoked) === 0 && (k.expires_at == null || Number(k.expires_at) >= now),
    })),
    ...families.map((f) => ({
      id: connectionOf('oauth', f.family_id),
      kind: 'assistant' as const,
      name: f.client_name,
      connectedAt: num(f.connected_at),
      lastUsedAt: num(f.last_used_at),
      active: Boolean(f.access_alive) || Boolean(f.refresh_alive),
    })),
    ...oldTokens.map((t) => ({
      id: oldTokenConnection(t.token),
      kind: 'assistant' as const,
      name: t.client_name,
      connectedAt: num(t.created_at),
      lastUsedAt: num(t.last_used_at),
      active: Number(t.revoked) === 0 && Number(t.expires_at) > now,
    })),
  ];
}

/** Una conexión de la cuenta por su identificador, o null si no es de esa cuenta o no existe. */
export async function findConnection(q: Pick<Tx, 'prepare'>, userId: number, connectionId: string): Promise<ConnectionInfo | null> {
  if (typeof connectionId !== 'string' || !CONNECTION_ID.test(connectionId)) return null;
  return (await listConnections(q, userId)).find((c) => c.id === connectionId) ?? null;
}
