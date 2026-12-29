/**
 * Recuperación de contraseña: códigos de un solo uso que llegan por correo.
 *
 * - El código son 32 bytes aleatorios. En la base solo queda su huella SHA-256 (como las API
 *   keys): quien lea la tabla no puede usar un enlace pendiente.
 * - Vence a la hora y sirve una vez. Pedir otro enlace deja sin efecto los anteriores.
 * - Como mucho MAX_RESETS_PER_HOUR enlaces por cuenta y hora, para que nadie use el formulario
 *   para llenarle el buzón a otra persona.
 *
 * Qué NO hace: cerrar las sesiones abiertas. La sesión del panel es un JWT sin estado
 * (auth.ts), así que una sesión iniciada antes del cambio sigue valiendo hasta que vence; los
 * tokens de asistentes y las API keys tampoco se revocan aquí.
 *
 * Las rutas HTTP están en password-http.ts.
 */
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { db, withTransaction, type UserRow } from './db';

export const RESET_TTL_SECONDS = 60 * 60;
export const MAX_RESETS_PER_HOUR = 3;
/** El mismo mínimo que pide el panel al crear la cuenta. */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

/** Los códigos vencidos se borran pasado un día. */
const PRUNE_AFTER_SECONDS = 24 * 60 * 60;

const DASHBOARD_URL = (process.env.PUBLIC_DASHBOARD_URL || 'http://localhost:3020').replace(/\/+$/, '');

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Enlace del correo. El código va después de «#»: no llega a los registros del servidor que
 * sirve el panel ni sale del navegador en la cabecera Referer.
 */
export function resetLink(token: string): string {
  return `${DASHBOARD_URL}/reset-password#${token}`;
}

/**
 * La cuenta de ese correo. Primero tal cual se registró; si no aparece, sin distinguir
 * mayúsculas, y solo cuando hay una única cuenta que coincide.
 */
export async function findUserByEmail(email: string): Promise<UserRow | null> {
  const exact = (await db.prepare('SELECT * FROM users WHERE email = ?').get(email)) as
    | UserRow
    | undefined;
  if (exact) return exact;
  const loose = (await db
    .prepare('SELECT * FROM users WHERE lower(email) = lower(?) LIMIT 2')
    .all(email)) as UserRow[];
  return loose.length === 1 ? loose[0] : null;
}

/**
 * Crea un código para la cuenta de ese correo y lo devuelve en claro (solo aquí existe así).
 * Devuelve null, sin escribir nada, si no hay cuenta o si ya pidió demasiados en la última hora.
 */
export async function createPasswordReset(
  email: string,
  now = nowSeconds(),
): Promise<{ token: string; user: UserRow } | null> {
  const user = await findUserByEmail(email);
  if (!user) return null;

  await db.prepare('DELETE FROM password_resets WHERE expires_at < ?').run(now - PRUNE_AFTER_SECONDS);

  const recent = (await db
    .prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at > ?')
    .get(user.id, now - 3600)) as { n: number } | undefined;
  if (Number(recent?.n ?? 0) >= MAX_RESETS_PER_HOUR) return null;

  const token = randomBytes(32).toString('base64url');
  await withTransaction(async (tx) => {
    // Los enlaces anteriores dejan de servir: solo vale el del correo más reciente.
    await tx
      .prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL')
      .run(now, user.id);
    await tx
      .prepare(
        `INSERT INTO password_resets (token_hash, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(hashResetToken(token), user.id, now + RESET_TTL_SECONDS, now);
  });
  return { token, user };
}

/**
 * Cambia la contraseña con el código del correo. Devuelve false, sin cambiar nada, si el código
 * no existe, venció o ya se usó. El código se gasta en la misma transacción que cambia la
 * contraseña: dos peticiones a la vez con el mismo código no pueden pasar las dos.
 */
export async function resetPassword(
  token: string,
  password: string,
  now = nowSeconds(),
): Promise<boolean> {
  return withTransaction(async (tx) => {
    const claimed = (await tx
      .prepare(
        `UPDATE password_resets SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
         RETURNING user_id`,
      )
      .get(now, hashResetToken(token), now)) as { user_id: number } | undefined;
    if (!claimed) return false;

    await tx
      .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(bcrypt.hashSync(password, 10), claimed.user_id);
    return true;
  });
}
