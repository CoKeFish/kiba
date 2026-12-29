// Correo saliente (mail.ts): configuración, idioma, contenido del correo de recuperación y la
// petición al proveedor. No usa la base de datos ni sale a la red: el `fetch` es de mentira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailConfigured, mailLang, passwordResetMail, sendMail } from '../src/mail';

const ENV = { RESEND_API_KEY: 're_prueba', MAIL_FROM: 'Kiba <no-reply@kiba.test>' };
const MAIL = { to: 'ana@kiba.test', subject: 'Asunto', text: 'texto', html: '<p>html</p>' };

// ─── mailConfigured ────────────────────────────────────────────

test('mailConfigured pide la clave y el remitente', () => {
  assert.equal(mailConfigured(ENV), true);
  assert.equal(mailConfigured({ RESEND_API_KEY: 're_prueba' }), false);
  assert.equal(mailConfigured({ MAIL_FROM: 'Kiba <no-reply@kiba.test>' }), false);
  assert.equal(mailConfigured({ RESEND_API_KEY: '  ', MAIL_FROM: 'Kiba <no-reply@kiba.test>' }), false);
  assert.equal(mailConfigured({}), false);
});

// ─── mailLang ──────────────────────────────────────────────────

test('mailLang reconoce los idiomas del panel y cae en inglés', () => {
  assert.equal(mailLang('es'), 'es');
  assert.equal(mailLang('es-CO'), 'es');
  assert.equal(mailLang('PT-br'), 'pt');
  assert.equal(mailLang('en-US'), 'en');
  assert.equal(mailLang('fr'), 'en');
  assert.equal(mailLang(undefined), 'en');
  assert.equal(mailLang(42), 'en');
});

// ─── passwordResetMail ─────────────────────────────────────────

test('el correo de recuperación trae el enlace en texto y en HTML', () => {
  const link = 'https://app.kiba.test/reset-password#abc_DEF-123';
  const mail = passwordResetMail({ to: 'ana@kiba.test', link, lang: 'es', ttlMinutes: 60 });
  assert.equal(mail.to, 'ana@kiba.test');
  assert.match(mail.subject, /contraseña/);
  assert.ok(mail.text.includes(link));
  assert.ok(mail.html.includes(`href="${link}"`));
  assert.match(mail.text, /60 minutos/);
  assert.match(mail.html, /60 minutos/);
});

test('el correo de recuperación sale en los tres idiomas', () => {
  const link = 'https://app.kiba.test/reset-password#abc';
  const subjects = (['es', 'en', 'pt'] as const).map(
    (lang) => passwordResetMail({ to: 'a@b.test', link, lang, ttlMinutes: 60 }).subject,
  );
  assert.equal(new Set(subjects).size, 3);
  assert.match(subjects[1], /password/);
  assert.match(subjects[2], /senha/);
});

test('el enlace se escapa al ir dentro del HTML', () => {
  const mail = passwordResetMail({
    to: 'a@b.test',
    link: 'https://app.kiba.test/reset-password#a"><script>x</script>',
    lang: 'en',
    ttlMinutes: 60,
  });
  assert.ok(!mail.html.includes('<script>'));
  assert.ok(mail.html.includes('&lt;script&gt;'));
});

// ─── sendMail ──────────────────────────────────────────────────

test('sendMail hace un POST a Resend con la clave, el remitente y el correo', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200 });
  }) as typeof fetch;

  await sendMail(MAIL, { env: ENV, fetch: fakeFetch });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.method, 'POST');
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer re_prueba');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    from: 'Kiba <no-reply@kiba.test>',
    to: ['ana@kiba.test'],
    subject: 'Asunto',
    text: 'texto',
    html: '<p>html</p>',
  });
});

test('sendMail lanza si el proveedor rechaza, sin repetir su respuesta', async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ message: 'ana@kiba.test no permitido' }), { status: 403 })) as typeof fetch;
  await assert.rejects(
    () => sendMail(MAIL, { env: ENV, fetch: fakeFetch }),
    (err: Error) => /403/.test(err.message) && !err.message.includes('ana@kiba.test'),
  );
});

test('sendMail no llama al proveedor si el correo no está configurado', async () => {
  let called = false;
  const fakeFetch = (async () => {
    called = true;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  await assert.rejects(() => sendMail(MAIL, { env: {}, fetch: fakeFetch }), /sin configurar/);
  assert.equal(called, false);
});
