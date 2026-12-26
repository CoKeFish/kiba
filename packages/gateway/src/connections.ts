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
import { db } from './db';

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
  const row = (await db.prepare('SELECT family_id FROM oauth_refresh_tokens WHERE access_token = ? LIMIT 1').get(token)) as
    | { family_id: string | null }
    | undefined;
  if (row?.family_id) return connectionOf('oauth', row.family_id);
  return `oauth:tok:${fingerprint(token)}`;
}
