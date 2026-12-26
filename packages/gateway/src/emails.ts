/**
 * Cómo compara Kiba un correo: sin espacios alrededor y en minúsculas.
 *
 * El registro guarda el correo ya en esa forma. Las cuentas creadas antes de eso lo tienen guardado
 * tal como llegó (con mayúsculas o espacios): `EMAIL_KEY_SQL` las encuentra igual.
 */

/** La forma en que se compara un correo. Devuelve null si no es un texto. */
export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  return email.trim().toLowerCase();
}

/**
 * La misma forma, calculada por Postgres sobre la columna `users.email`. Quita los espacios de
 * teclado de los extremos y, con la colación "C", pasa a minúsculas solo las letras A-Z: da lo
 * mismo en cualquier servidor, sea cual sea su configuración regional.
 *
 * JavaScript hace un poco más que eso (pasa a minúscula una letra con tilde y quita espacios que
 * no son de teclado). Una cuenta antigua con uno de esos caracteres queda aquí como un correo
 * distinto; quien decide permisos con esta clave tiene que compararla contra `normalizeEmail` y,
 * si no coinciden, negar (ver admins.ts).
 */
export const EMAIL_KEY_SQL = `lower(btrim(email, E' \\t\\n\\r\\f\\x0B') COLLATE "C")`;

// Espacios, caracteres de control y caracteres invisibles (de ancho cero o de dirección del texto).
const NOT_IN_AN_EMAIL = /[\s\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064]/;

/**
 * ¿Sirve este correo, ya normalizado, para crear una cuenta? Una arroba con algo a cada lado, sin
 * espacios ni caracteres invisibles, y de un tamaño razonable.
 */
export function isRegistrableEmail(key: string): boolean {
  if (key.length < 3 || key.length > 254) return false;
  if (NOT_IN_AN_EMAIL.test(key)) return false;
  const at = key.indexOf('@');
  return at > 0 && at === key.lastIndexOf('@') && at < key.length - 1;
}
