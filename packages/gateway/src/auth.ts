/**
 * Auth helpers: signup, login, session JWT.
 */
import bcrypt from 'bcryptjs';
import { Keypair } from '@solana/web3.js';
import { createHmac, randomBytes } from 'node:crypto';
import { db, type UserRow } from './db';
import { usdToLamports } from './billing';
import { isAdminListEmail } from './admins';
import { EMAIL_KEY_SQL, isRegistrableEmail, normalizeEmail } from './emails';

/** Bono de bienvenida en USD, convertido a unidades base de la cadena activa. 0 = sin bono. */
const SIGNUP_BONUS_USD = Number(process.env.SIGNUP_BONUS_USD ?? 5);

const DEFAULT_JWT_SECRET = 'dev-secret-change-in-prod';
// Seguridad independiente de NODE_ENV: NUNCA firmar con el default público ni con un
// secreto débil. Si falta/es inseguro: en producción se aborta; fuera de producción se
// genera uno ALEATORIO efímero (las sesiones no sobreviven a un reinicio — aceptable en
// dev/testnet) de modo que las cookies jamás se firman con un secreto conocido/forjable.
const envSecret = process.env.JWT_SECRET;
let JWT_SECRET: string;
if (!envSecret || envSecret === DEFAULT_JWT_SECRET || envSecret.length < 32) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[auth] JWT_SECRET ausente o inseguro en producción. Define uno fuerte: openssl rand -base64 48',
    );
  }
  JWT_SECRET = randomBytes(48).toString('base64url');
  console.warn(
    '[auth] JWT_SECRET ausente o inseguro — usando un secreto ALEATORIO efímero ' +
      '(las sesiones no sobreviven a reinicios). Define JWT_SECRET para persistirlas.',
  );
} else {
  JWT_SECRET = envSecret;
}

// ─── JWT helpers (HMAC-SHA256, sin librería) ───────────────────

function base64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromBase64url(s: string): Buffer {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signJwt(payload: object, ttlSeconds = 60 * 60 * 24 * 30): string {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = { ...payload, iat: now, exp: now + ttlSeconds };
  const h = base64url(JSON.stringify(header));
  const p = base64url(JSON.stringify(fullPayload));
  const sig = base64url(createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest());
  return `${h}.${p}.${sig}`;
}

export function verifyJwt<T = unknown>(token: string): T | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  const expected = base64url(createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest());
  if (sig !== expected) return null;
  try {
    const payload = JSON.parse(fromBase64url(p).toString('utf8'));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload as T;
  } catch {
    return null;
  }
}

// ─── User CRUD ─────────────────────────────────────────────────

const EMAIL_TAKEN = 'Email ya registrado';

// Contra esto se compara la contraseña cuando el correo no tiene cuenta, para que la respuesta
// tarde lo mismo que con una cuenta que existe: así no se sabe qué correos no tienen cuenta.
const NO_ACCOUNT_HASH = bcrypt.hashSync('no-hay-cuenta-con-este-correo', 10);

/**
 * Crea una cuenta. El correo se guarda en minúsculas y sin espacios alrededor, y no puede ser el de
 * otra cuenta aunque cambien las mayúsculas o los espacios.
 */
export async function createUser(
  email: unknown,
  password: string,
): Promise<UserRow | { error: string }> {
  const key = normalizeEmail(email);
  if (!key || !isRegistrableEmail(key)) return { error: 'Email inválido' };
  if (typeof password !== 'string' || password.length === 0) return { error: 'Contraseña inválida' };
  // Un correo de la lista de administradores no se registra desde aquí. La respuesta es la misma
  // que la de un correo repetido.
  if (isAdminListEmail(key)) {
    console.warn('[auth] registro rechazado: el correo está en la lista de administradores');
    return { error: EMAIL_TAKEN };
  }
  const exists = await db.prepare(`SELECT id FROM users WHERE ${EMAIL_KEY_SQL} = ? OR email = ? LIMIT 1`).get(key, key);
  if (exists) return { error: EMAIL_TAKEN };

  const password_hash = bcrypt.hashSync(password, 10);
  // Kiba no crea ni guarda claves: quien quiere pagar o publicar desde una wallet vincula la
  // suya y firma él (ver spend.ts).
  // Bono inicial en USD → unidades base del activo activo (chain-aware).
  const bonusLamports = usdToLamports(SIGNUP_BONUS_USD);

  let userId: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO users (email, password_hash, balance_lamports, created_at)
         VALUES (?, ?, ?, ?) RETURNING id`,
      )
      .run(key, password_hash, bonusLamports, Math.floor(Date.now() / 1000));
    userId = result.lastInsertRowid as number;
  } catch (err) {
    // Dos registros a la vez con el mismo correo: la base deja pasar uno solo.
    if ((err as { code?: string }).code === '23505') return { error: EMAIL_TAKEN };
    throw err;
  }

  // Registrar bono (si lo hay)
  if (bonusLamports > 0) {
    await db
      .prepare(
        `INSERT INTO transactions (user_id, type, amount_lamports, service, created_at)
       VALUES (?, 'topup', ?, 'signup-bonus', ?)`,
      )
      .run(userId, bonusLamports, Math.floor(Date.now() / 1000));
  }

  return (await db.prepare('SELECT * FROM users WHERE id = ?').get(userId)) as UserRow;
}

/**
 * La cuenta que corresponde al correo que alguien escribe para entrar. Primero la que lo tiene
 * guardado exactamente así; si no hay, la única cuenta con ese correo sin contar mayúsculas ni
 * espacios. Si hay varias con ese correo y ninguna coincide exactamente, ninguna.
 */
async function findUserForLogin(email: string): Promise<UserRow | null> {
  for (const typed of new Set([email, email.trim()])) {
    const exact = (await db.prepare('SELECT * FROM users WHERE email = ?').get(typed)) as UserRow | undefined;
    if (exact) return exact;
  }
  const key = normalizeEmail(email);
  if (!key) return null;
  const rows = (await db.prepare(`SELECT * FROM users WHERE ${EMAIL_KEY_SQL} = ? ORDER BY id ASC LIMIT 2`).all(key)) as UserRow[];
  return rows.length === 1 ? rows[0] : null;
}

export async function authenticate(email: unknown, password: unknown): Promise<UserRow | null> {
  if (typeof email !== 'string' || typeof password !== 'string') return null;
  const user = await findUserForLogin(email);
  if (!user) {
    bcrypt.compareSync(password, NO_ACCOUNT_HASH);
    return null;
  }
  if (!bcrypt.compareSync(password, user.password_hash)) return null;
  return user;
}

export async function getUser(id: number): Promise<UserRow | null> {
  return (
    ((await db.prepare('SELECT * FROM users WHERE id = ?').get(id)) as UserRow | undefined) ?? null
  );
}

/**
 * Activa el modo publisher para un user (idempotente). Mismo login/cuenta — solo
 * habilita las superficies de publisher en el dashboard. Se llama explícitamente
 * (POST /v1/publisher/activate) o automáticamente al registrar el primer agente.
 */
export async function setPublisher(userId: number, name?: string): Promise<UserRow | null> {
  if (name && name.trim().length > 0) {
    await db
      .prepare('UPDATE users SET is_publisher = 1, publisher_name = ? WHERE id = ?')
      .run(name.trim().slice(0, 80), userId);
  } else {
    await db.prepare('UPDATE users SET is_publisher = 1 WHERE id = ?').run(userId);
  }
  return getUser(userId);
}

/** Opt-in/out del publisher a la liquidación automática por lotes (cron). Idempotente. */
export async function setAutoSettle(userId: number, enabled: boolean): Promise<UserRow | null> {
  await db.prepare('UPDATE users SET auto_settle = ? WHERE id = ?').run(enabled ? 1 : 0, userId);
  return getUser(userId);
}

export async function getUserByToken(token: string): Promise<UserRow | null> {
  const row = (await db
    .prepare('SELECT * FROM oauth_tokens WHERE token = ? AND revoked = 0')
    .get(token)) as { user_id: number; expires_at: number } | undefined;
  if (!row) return null;
  if (row.expires_at < Math.floor(Date.now() / 1000)) return null;
  return getUser(row.user_id);
}

// ─── Random tokens ─────────────────────────────────────────────

export function newRandomId(prefix: string, bytes = 24): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}
