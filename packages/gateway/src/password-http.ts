/**
 * Recuperación de contraseña por HTTP. Las reglas están en password-reset.ts y el envío en mail.ts.
 *
 *   POST /password/forgot  { email, lang? }      → 200 { ok: true }
 *   POST /password/reset   { token, password }   → 200 { ok: true }
 *
 * /password/forgot responde lo mismo, y al instante, exista o no la cuenta: buscarla y enviar el
 * correo ocurre después de responder, así ni el cuerpo ni el tiempo de respuesta dicen si ese
 * correo está registrado.
 *
 * Errores, todos con un `code` estable que el panel traduce:
 *   503 recovery_unavailable  el gateway no tiene correo configurado
 *   400 invalid_email         falta el correo o no tiene forma de correo
 *   400 weak_password         contraseña de menos de 8 caracteres (o desmedida)
 *   400 invalid_token         el código no existe, venció o ya se usó
 *   429 rate_limited          demasiadas peticiones desde la misma dirección
 */
import type { Express, Request } from 'express';
import { mailConfigured, mailLang, passwordResetMail, sendMail, type Mail } from './mail';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  RESET_TTL_SECONDS,
  createPasswordReset,
  resetLink,
  resetPassword,
} from './password-reset';

const WINDOW_MS = 15 * 60 * 1000;

/** Contador por clave en una ventana fija, en memoria: se reinicia con el proceso. */
function makeLimiter(max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, { n: number; resetAt: number }>();
  return (key) => {
    const now = Date.now();
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    const hit = hits.get(key);
    if (!hit || hit.resetAt <= now) {
      hits.set(key, { n: 1, resetAt: now + windowMs });
      return true;
    }
    hit.n += 1;
    return hit.n <= max;
  };
}

const clientKey = (req: Request) => req.ip || 'desconocida';

export interface PasswordRouteOptions {
  /** Envío del correo; las pruebas pasan uno propio para leer el enlace. */
  sendMail?: (mail: Mail) => Promise<void>;
  mailConfigured?: () => boolean;
  /** Peticiones por dirección IP cada 15 minutos. */
  forgotPerIp?: number;
  resetPerIp?: number;
}

/**
 * Monta las dos rutas. Tienen que ir después de `express.json()`.
 * Devuelve `settled()`, que espera a los envíos en curso (lo usan las pruebas).
 */
export function mountPasswordRoutes(
  app: Express,
  opts: PasswordRouteOptions = {},
): { settled: () => Promise<void> } {
  const send = opts.sendMail ?? ((mail: Mail) => sendMail(mail));
  const configured = opts.mailConfigured ?? (() => mailConfigured());
  const allowForgot = makeLimiter(opts.forgotPerIp ?? 10, WINDOW_MS);
  const allowReset = makeLimiter(opts.resetPerIp ?? 20, WINDOW_MS);
  const inFlight = new Set<Promise<void>>();

  /** Busca la cuenta, crea el código y envía el correo. Nunca lanza. */
  async function deliver(email: string, lang: unknown): Promise<void> {
    try {
      const created = await createPasswordReset(email);
      if (!created) return;
      await send(
        passwordResetMail({
          // Se escribe a la dirección registrada, no a la que llegó en la petición.
          to: created.user.email,
          link: resetLink(created.token),
          lang: mailLang(lang),
          ttlMinutes: Math.round(RESET_TTL_SECONDS / 60),
        }),
      );
    } catch (err) {
      // Sin la dirección ni el código en los registros.
      console.error('[recuperación] no se pudo enviar el correo:', (err as Error).message);
    }
  }

  app.post('/password/forgot', (req, res) => {
    if (!configured()) {
      return res.status(503).json({
        error: 'La recuperación de contraseña no está disponible',
        code: 'recovery_unavailable',
      });
    }
    const raw = (req.body as { email?: unknown } | undefined)?.email;
    const email = typeof raw === 'string' ? raw.trim() : '';
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Email requerido', code: 'invalid_email' });
    }
    if (!allowForgot(clientKey(req))) {
      return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.', code: 'rate_limited' });
    }

    const lang = (req.body as { lang?: unknown }).lang;
    const work = deliver(email, lang);
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
    res.json({ ok: true });
  });

  app.post('/password/reset', async (req, res) => {
    const body = (req.body ?? {}) as { token?: unknown; password?: unknown };
    const invalidToken = () =>
      res.status(400).json({ error: 'El enlace venció o ya se usó', code: 'invalid_token' });

    if (!allowReset(clientKey(req))) {
      return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.', code: 'rate_limited' });
    }
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (token.length < 20 || token.length > 200) return invalidToken();
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      // El código no se gasta: la persona puede corregir la contraseña y volver a enviar.
      return res
        .status(400)
        .json({ error: `Mínimo ${MIN_PASSWORD_LENGTH} caracteres`, code: 'weak_password' });
    }

    try {
      if (!(await resetPassword(token, password))) return invalidToken();
      res.json({ ok: true });
    } catch (err) {
      console.error('[recuperación] no se pudo cambiar la contraseña:', (err as Error).message);
      res.status(500).json({ error: 'No se pudo cambiar la contraseña' });
    }
  });

  return {
    settled: async () => {
      await Promise.all([...inFlight]);
    },
  };
}
