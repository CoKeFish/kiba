/**
 * Correo saliente del gateway. Hoy solo lo usa la recuperación de contraseña (password-http.ts).
 *
 * Se envía por la API HTTP de Resend, sin dependencias nuevas. Hacen falta dos variables:
 *   RESEND_API_KEY  clave de la cuenta de Resend
 *   MAIL_FROM       remitente con dominio verificado, p. ej. `Kiba <no-reply@kiba.tools>`
 * Si falta alguna, `mailConfigured()` es false y quien llama decide qué responder: no se intenta
 * ningún envío ni se finge haberlo hecho.
 *
 * Este archivo no toca la base de datos: se puede probar sin Postgres (test/mail.test.ts).
 */

const RESEND_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

type Env = Record<string, string | undefined>;

export interface MailDeps {
  /** Variables de entorno; por defecto `process.env`, leídas en cada llamada. */
  env?: Env;
  /** `fetch` a usar; las pruebas pasan uno propio para no salir a la red. */
  fetch?: typeof fetch;
}

/** true si están la clave y el remitente. */
export function mailConfigured(env: Env = process.env): boolean {
  return !!env.RESEND_API_KEY?.trim() && !!env.MAIL_FROM?.trim();
}

/** Envía un correo. Lanza si el correo no está configurado o si el proveedor lo rechaza. */
export async function sendMail(mail: Mail, deps: MailDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  if (!mailConfigured(env)) throw new Error('correo sin configurar (RESEND_API_KEY y MAIL_FROM)');
  const doFetch = deps.fetch ?? fetch;
  const res = await doFetch(RESEND_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.MAIL_FROM!.trim(),
      to: [mail.to],
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) {
    // El cuerpo del error puede repetir la dirección del destinatario: solo se informa el estado.
    throw new Error(`el proveedor de correo respondió ${res.status}`);
  }
}

// ─── Correo de recuperación de contraseña ──────────────────────

export type MailLang = 'es' | 'en' | 'pt';

/** Idioma del correo a partir del idioma del panel (`es`, `es-CO`, `pt-BR`…). Por defecto, inglés. */
export function mailLang(input: unknown): MailLang {
  const s = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (s === 'es' || s.startsWith('es-')) return 'es';
  if (s === 'pt' || s.startsWith('pt-')) return 'pt';
  return 'en';
}

const RESET_TEXTS: Record<MailLang, { subject: string; intro: string; button: string; expires: string; ignore: string }> = {
  es: {
    subject: 'Crea una contraseña nueva para Kiba',
    intro: 'Recibimos una solicitud para cambiar la contraseña de tu cuenta de Kiba.',
    button: 'Crear contraseña nueva',
    expires: 'El enlace vence en {min} minutos y solo sirve una vez.',
    ignore: 'Si no lo pediste, ignora este correo: tu contraseña sigue siendo la misma.',
  },
  en: {
    subject: 'Create a new password for Kiba',
    intro: 'We received a request to change the password of your Kiba account.',
    button: 'Create new password',
    expires: 'The link expires in {min} minutes and works only once.',
    ignore: "If you didn't ask for this, ignore this email: your password stays the same.",
  },
  pt: {
    subject: 'Crie uma senha nova para a Kiba',
    intro: 'Recebemos um pedido para trocar a senha da sua conta Kiba.',
    button: 'Criar senha nova',
    expires: 'O link vence em {min} minutos e só funciona uma vez.',
    ignore: 'Se você não pediu isso, ignore este e-mail: sua senha continua a mesma.',
  },
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!),
  );
}

/** Asunto y cuerpo (texto y HTML) del correo con el enlace para crear una contraseña nueva. */
export function passwordResetMail(opts: {
  to: string;
  link: string;
  lang: MailLang;
  ttlMinutes: number;
}): Mail {
  const t = RESET_TEXTS[opts.lang];
  const expires = t.expires.replace('{min}', String(opts.ttlMinutes));
  const href = escapeHtml(opts.link);
  return {
    to: opts.to,
    subject: t.subject,
    text: `${t.intro}\n\n${t.button}:\n${opts.link}\n\n${expires}\n${t.ignore}\n\nKiba`,
    html: `<!doctype html>
<html lang="${opts.lang}">
<body style="margin:0;padding:24px;background:#111111;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5">
  <div style="max-width:480px;margin:0 auto">
    <p style="margin:0 0 16px;font-size:20px;font-weight:700">Kiba</p>
    <p style="margin:0 0 20px">${escapeHtml(t.intro)}</p>
    <p style="margin:0 0 20px">
      <a href="${href}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#8ec8e0;color:#0b0b12;font-weight:700;text-decoration:none">${escapeHtml(t.button)}</a>
    </p>
    <p style="margin:0 0 8px;color:#c9c9d1;font-size:13px">${escapeHtml(expires)}</p>
    <p style="margin:0 0 16px;color:#c9c9d1;font-size:13px">${escapeHtml(t.ignore)}</p>
    <p style="margin:0;color:#8a8a94;font-size:12px;word-break:break-all">${href}</p>
  </div>
</body>
</html>`,
  };
}
