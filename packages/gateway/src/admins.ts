/**
 * Quién es administrador de Kiba.
 *
 * Los administradores se nombran por correo en ADMIN_EMAILS (separados por coma). Una cuenta es
 * administradora si su correo está en esa lista y, de las cuentas que tienen ese mismo correo, es
 * la más antigua. El registro no deja crear una cuenta con un correo de la lista ni repetir uno que
 * ya existe (auth.ts), así que lo normal es que haya una sola.
 *
 * El permiso se decide siempre por la cuenta guardada (su id), nunca por el correo que traiga una
 * sesión o un token.
 */
import { db } from './db';
import { EMAIL_KEY_SQL, normalizeEmail } from './emails';

/** Los correos de ADMIN_EMAILS, normalizados y sin repetir. */
export function adminEmails(): string[] {
  const out = new Set<string>();
  for (const part of (process.env.ADMIN_EMAILS ?? '').split(',')) {
    const key = normalizeEmail(part);
    if (key) out.add(key);
  }
  return [...out];
}

/** ¿Este correo está en la lista de administradores? Solo dice eso: no da ningún permiso. */
export function isAdminListEmail(email: unknown): boolean {
  const key = normalizeEmail(email);
  return !!key && adminEmails().includes(key);
}

/** ¿Esta cuenta es administradora? Ante cualquier duda, no. */
export async function isAdminUser(userId: unknown): Promise<boolean> {
  // El id llega como número; se acepta también escrito solo con dígitos. Cualquier otra cosa, no.
  const id = typeof userId === 'string' && /^\d{1,15}$/.test(userId) ? Number(userId) : userId;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return false;
  const list = adminEmails();
  if (list.length === 0) return false;
  const user = (await db.prepare('SELECT id, email FROM users WHERE id = ?').get(id)) as { id: number; email: string } | undefined;
  if (!user) return false;
  const key = normalizeEmail(user.email);
  if (!key || !list.includes(key)) return false;
  // De las cuentas con ese correo, la más antigua. Si la clave que calcula la base para esta cuenta
  // no es la misma que `key`, la consulta no la devuelve y la cuenta no es administradora.
  const first = (await db.prepare(`SELECT id FROM users WHERE ${EMAIL_KEY_SQL} = ? ORDER BY id ASC LIMIT 1`).get(key)) as
    | { id: number }
    | undefined;
  return first !== undefined && Number(first.id) === Number(user.id);
}

export interface AdminAccount {
  id: string;
  email: string;
  createdAt: number;
}

export interface AdminAccounts {
  /** Las cuentas administradoras. */
  admins: AdminAccount[];
  /** Cuentas con el mismo correo que una administradora. No lo son. */
  duplicates: AdminAccount[];
  /** Correos de la lista que todavía no tienen cuenta. */
  withoutAccount: string[];
}

/**
 * Las cuentas administradoras que hay, con la fecha en que se creó cada una, para que quien
 * administra pueda ver si hay alguna que no reconoce.
 */
export async function listAdminAccounts(): Promise<AdminAccounts> {
  const list = adminEmails();
  const out: AdminAccounts = { admins: [], duplicates: [], withoutAccount: [] };
  if (list.length === 0) return out;
  const rows = (await db
    .prepare(`SELECT id, email, created_at, ${EMAIL_KEY_SQL} AS email_key FROM users WHERE ${EMAIL_KEY_SQL} = ANY(?) ORDER BY id ASC`)
    .all(list)) as Array<{ id: number; email: string; created_at: number; email_key: string }>;
  const seen = new Set<string>();
  for (const r of rows) {
    const account = { id: String(r.id), email: r.email, createdAt: Number(r.created_at) };
    if (seen.has(r.email_key)) out.duplicates.push(account);
    else {
      seen.add(r.email_key);
      out.admins.push(account);
    }
  }
  out.withoutAccount = list.filter((e) => !seen.has(e));
  return out;
}

/**
 * Lo que conviene revisar de la lista de administradores, para el registro de arranque. Da solo
 * cantidades: los correos no se escriben en el registro.
 */
export async function adminAccountsWarnings(): Promise<string[]> {
  const { duplicates, withoutAccount } = await listAdminAccounts();
  const out: string[] = [];
  if (duplicates.length > 0) {
    out.push(
      `${duplicates.length} cuenta(s) tienen el mismo correo que una cuenta administradora y no son administradoras; se ven en el panel, en la página del administrador`,
    );
  }
  if (withoutAccount.length > 0) {
    out.push(
      `${withoutAccount.length} correo(s) de ADMIN_EMAILS no tienen cuenta; el registro no deja crear una cuenta con un correo de esa lista`,
    );
  }
  return out;
}
