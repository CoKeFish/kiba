// Correos, cuentas y administradores sobre los módulos: cómo se compara un correo, qué cuentas se
// pueden crear, quién entra con qué correo y qué cuenta es administradora.
//
// Las mismas reglas por HTTP están en admin-http.test.ts.
//
// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los módulos del gateway.
// Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { db, ensureEmailIndex, initDb, pool } from '../src/db';
import { authenticate, createUser } from '../src/auth';
import { EMAIL_KEY_SQL, isRegistrableEmail, normalizeEmail } from '../src/emails';
import { adminAccountsWarnings, adminEmails, isAdminListEmail, isAdminUser, listAdminAccounts } from '../src/admins';
import { setPublisherTrustByEmail } from '../src/retention';

const nowS = () => Math.floor(Date.now() / 1000);
const CLAVE = 'clave-segura-1';
const HASH = bcrypt.hashSync(CLAVE, 4);

before(async () => {
  await initDb();
});

after(async () => {
  await db.exec(TRUNCATE_SQL);
  await ensureEmailIndex();
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  await ensureEmailIndex();
  process.env.ADMIN_EMAILS = 'andrea@kiba.test';
});

/** Una cuenta que ya existía antes de este cambio: el correo quedó guardado tal como llegó. */
async function oldAccount(email: string): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at) VALUES (?, ?, 0, ?) RETURNING id`)
    .run(email, HASH, nowS() - 86_400);
  return Number(r.lastInsertRowid);
}
/** En una base antigua puede haber dos cuentas con el mismo correo: ahí el índice único no existe. */
const allowOldDuplicates = () => db.exec('DROP INDEX IF EXISTS uq_users_email_key');
const emails = async () => ((await db.prepare('SELECT email FROM users ORDER BY id').all()) as Array<{ email: string }>).map((r) => r.email);
const trustOf = async (id: number) =>
  ((await db.prepare('SELECT publisher_trust FROM users WHERE id = ?').get(id)) as { publisher_trust: string }).publisher_trust;

/** Junta lo que se escribe con console.warn mientras corre `fn`. */
async function warnings<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    console.warn = original;
  }
}

// ─── Cómo se compara un correo ───────────────────────────────────────────────────────────────

test('un correo se compara sin espacios alrededor y en minúsculas', () => {
  assert.equal(normalizeEmail('  Ana.Perez@Ejemplo.COM \n'), 'ana.perez@ejemplo.com');
  assert.equal(normalizeEmail('ana@ejemplo.com'), 'ana@ejemplo.com');
  assert.equal(normalizeEmail(''), '');
  for (const notText of [undefined, null, 5, true, {}, ['a@b.com']]) assert.equal(normalizeEmail(notText), null);
});

test('qué correos sirven para crear una cuenta', () => {
  for (const ok of ['a@b.co', 'ana.perez+kiba@ejemplo.com.co', 'josé@ejemplo.com', `${'a'.repeat(244)}@ejemplo.c`]) {
    assert.equal(isRegistrableEmail(ok), true, ok);
  }
  for (const bad of [
    '',
    'a@',
    '@b',
    'sin-arroba',
    'dos@arrobas@ejemplo.com',
    'con espacio@ejemplo.com',
    'tab\t@ejemplo.com',
    'salto\n@ejemplo.com',
    'no-separable\u00a0@ejemplo.com',
    'ancho-cero\u200b@ejemplo.com',
    'al-reves\u202e@ejemplo.com',
    'nulo\u0000@ejemplo.com',
    `${'a'.repeat(250)}@x.com`,
  ]) {
    assert.equal(isRegistrableEmail(bad), false, JSON.stringify(bad));
  }
});

test('la base y el código comparan igual los correos escritos con mayúsculas o con espacios de teclado', async () => {
  await allowOldDuplicates();
  const same = ['ana@ejemplo.com', 'ANA@EJEMPLO.COM', '  Ana@Ejemplo.com  ', 'ana@ejemplo.com\n', '\tAna@ejemplo.COM\r\n', 'Raro+Etiqueta_1.x@Sub.Ejemplo.Co'];
  for (const e of same) await oldAccount(e);
  const rows = (await db.prepare(`SELECT email, ${EMAIL_KEY_SQL} AS email_key FROM users`).all()) as Array<{ email: string; email_key: string }>;
  assert.equal(rows.length, same.length);
  for (const r of rows) assert.equal(r.email_key, normalizeEmail(r.email), JSON.stringify(r.email));
});

test('donde no comparan igual, la base trata el correo como distinto (el lado seguro)', async () => {
  // Una mayúscula con tilde y un espacio que no es de teclado: el código los normaliza, la base no.
  for (const e of ['JOSÉ@ejemplo.com', 'ana@ejemplo.com\u00a0']) await oldAccount(e);
  const rows = (await db.prepare(`SELECT email, ${EMAIL_KEY_SQL} AS email_key FROM users`).all()) as Array<{ email: string; email_key: string }>;
  for (const r of rows) assert.notEqual(r.email_key, normalizeEmail(r.email), JSON.stringify(r.email));
});

// ─── La lista de administradores ─────────────────────────────────────────────────────────────

test('la lista de administradores: mayúsculas, espacios, entradas vacías y repetidas', () => {
  const read = (v: string | undefined) => {
    if (v === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = v;
    return adminEmails();
  };
  assert.deepEqual(read(undefined), []);
  assert.deepEqual(read(''), []);
  assert.deepEqual(read(' , ,,'), []);
  assert.deepEqual(read('ana@kiba.tools, Luis@Kiba.tools'), ['ana@kiba.tools', 'luis@kiba.tools']);
  assert.deepEqual(read('  ANA@kiba.tools ,ana@kiba.tools,, Ana@Kiba.Tools\n'), ['ana@kiba.tools']);
  process.env.ADMIN_EMAILS = 'ana@kiba.tools, Luis@Kiba.tools';
  assert.equal(isAdminListEmail('LUIS@kiba.tools '), true);
  assert.equal(isAdminListEmail('otro@kiba.tools'), false);
  for (const notText of [undefined, null, '', 7, {}]) assert.equal(isAdminListEmail(notText), false);
});

// ─── Crear una cuenta ────────────────────────────────────────────────────────────────────────

test('createUser guarda el correo normalizado y no acepta uno de la lista de administradores', async () => {
  const ok = await createUser('  Nueva@Ejemplo.COM ', CLAVE);
  assert.ok(!('error' in ok));
  assert.equal((ok as { email: string }).email, 'nueva@ejemplo.com');

  const { result, lines } = await warnings(() => createUser('Andrea@Kiba.Test', CLAVE));
  assert.deepEqual(result, { error: 'Email ya registrado' });
  // El aviso del registro no escribe el correo.
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /@/);

  for (const bad of [undefined, null, 42, {}, [], '', '   ', 'sin-arroba', 'con espacio@ejemplo.com']) {
    assert.deepEqual(await createUser(bad, CLAVE), { error: 'Email inválido' }, JSON.stringify(bad));
  }
  for (const bad of [undefined, null, 123456, {}, ''] as unknown[]) {
    assert.deepEqual(await createUser('otra@ejemplo.com', bad as string), { error: 'Contraseña inválida' }, JSON.stringify(bad));
  }
  assert.deepEqual(await emails(), ['nueva@ejemplo.com']);
});

test('ocho registros a la vez con el mismo correo en distintas mayúsculas: queda una sola cuenta', async () => {
  const typed = ['carrera@ejemplo.com', 'Carrera@Ejemplo.com', 'CARRERA@EJEMPLO.COM', ' carrera@ejemplo.com ', 'cArReRa@ejemplo.com', 'carrera@EJEMPLO.com', 'Carrera@ejemplo.com', 'carrera@ejemplo.COM'];
  const results = await Promise.all(typed.map((e) => createUser(e, CLAVE)));
  const created = results.filter((r) => !('error' in r));
  const refused = results.filter((r) => 'error' in r);
  assert.equal(created.length, 1);
  assert.equal(refused.length, 7);
  for (const r of refused) assert.deepEqual(r, { error: 'Email ya registrado' });
  assert.deepEqual(await emails(), ['carrera@ejemplo.com']);
  // Un solo bono de bienvenida.
  const bonus = (await db.prepare(`SELECT COUNT(*)::int AS n FROM transactions WHERE service = 'signup-bonus'`).get()) as { n: number };
  assert.equal(bonus.n, 1);
});

test('aunque algo se salte la comprobación del registro, la base no guarda dos veces el mismo correo', async () => {
  await oldAccount('Directo@Ejemplo.com');
  await assert.rejects(() => oldAccount('directo@ejemplo.com'), (err: { code?: string }) => err.code === '23505');
  await assert.rejects(() => oldAccount(' DIRECTO@EJEMPLO.COM '), (err: { code?: string }) => err.code === '23505');
  assert.deepEqual(await emails(), ['Directo@Ejemplo.com']);
});

// ─── Entrar ──────────────────────────────────────────────────────────────────────────────────

test('una cuenta antigua guardada con espacios alrededor sigue entrando, con o sin los espacios', async () => {
  const id = await oldAccount(' Pedro@ejemplo.com ');
  for (const typed of [' Pedro@ejemplo.com ', 'Pedro@ejemplo.com', 'pedro@ejemplo.com', '  PEDRO@EJEMPLO.COM']) {
    assert.equal((await authenticate(typed, CLAVE))?.id, id, JSON.stringify(typed));
  }
  assert.equal(await authenticate('pedro@ejemplo.com', 'otra-clave'), null);
});

test('entrar con datos que no son texto no entra ni falla', async () => {
  await oldAccount('ana@ejemplo.com');
  for (const [e, p] of [
    [undefined, CLAVE],
    [null, CLAVE],
    [{ toString: () => 'ana@ejemplo.com' }, CLAVE],
    [['ana@ejemplo.com'], CLAVE],
    ['ana@ejemplo.com', undefined],
    ['ana@ejemplo.com', { length: 14 }],
    ['ana@ejemplo.com', 0],
  ] as Array<[unknown, unknown]>) {
    assert.equal(await authenticate(e, p), null);
  }
  assert.ok(await authenticate('ana@ejemplo.com', CLAVE));
});

// ─── Quién es administrador ──────────────────────────────────────────────────────────────────

test('una cuenta es administradora si su correo está en la lista, aunque se haya guardado con mayúsculas', async () => {
  const andrea = await oldAccount('  Andrea@Kiba.Test');
  const otra = await oldAccount('otra@kiba.test');
  assert.equal(await isAdminUser(andrea), true);
  assert.equal(await isAdminUser(otra), false);
  // El id también vale escrito con dígitos; nada más.
  assert.equal(await isAdminUser(String(andrea)), true);
  for (const notAnId of [undefined, null, 0, -andrea, andrea + 0.5, NaN, Infinity, `${andrea} `, `${andrea};`, '0x1', true, [andrea], { id: andrea }, 'andrea@kiba.test', 99_999]) {
    assert.equal(await isAdminUser(notAnId), false, JSON.stringify(notAnId));
  }
  // Sale de la lista: deja de serlo en la siguiente comprobación.
  process.env.ADMIN_EMAILS = 'otra@kiba.test';
  assert.equal(await isAdminUser(andrea), false);
  assert.equal(await isAdminUser(otra), true);
  delete process.env.ADMIN_EMAILS;
  assert.equal(await isAdminUser(otra), false);
});

test('una cuenta antigua con una mayúscula con tilde o un espacio que no es de teclado no es administradora', async () => {
  // Hoy el código sí las reconocería por su correo; la base las ve como otro correo. Ante la duda, no.
  process.env.ADMIN_EMAILS = 'josé@kiba.test, andrea@kiba.test';
  const jose = await oldAccount('JOSÉ@kiba.test');
  const pegado = await oldAccount('andrea@kiba.test\u00a0');
  assert.equal(await isAdminUser(jose), false);
  assert.equal(await isAdminUser(pegado), false);
  // La cuenta con el correo bien escrito sí lo es, sea más nueva o no.
  const andrea = await oldAccount('andrea@kiba.test');
  assert.equal(await isAdminUser(andrea), true);
  assert.equal(await isAdminUser(pegado), false);
  const list = await listAdminAccounts();
  assert.deepEqual(list.admins.map((a) => a.id), [String(andrea)]);
  assert.deepEqual(list.withoutAccount, ['josé@kiba.test']);
});

test('la lista de cuentas administradoras y lo que dice isAdminUser coinciden', async () => {
  await allowOldDuplicates();
  process.env.ADMIN_EMAILS = 'andrea@kiba.test, rosa@kiba.test, nadie@kiba.test';
  const ids = [
    await oldAccount('Andrea@Kiba.test'),
    await oldAccount('rosa@kiba.test'),
    await oldAccount('andrea@kiba.test'),
    await oldAccount(' ROSA@KIBA.TEST '),
    await oldAccount('normal@ejemplo.com'),
  ];
  const list = await listAdminAccounts();
  assert.deepEqual(list.admins.map((a) => Number(a.id)), [ids[0], ids[1]]);
  assert.deepEqual(list.duplicates.map((a) => Number(a.id)), [ids[2], ids[3]]);
  assert.deepEqual(list.withoutAccount, ['nadie@kiba.test']);
  for (const id of ids) {
    assert.equal(await isAdminUser(id), list.admins.some((a) => Number(a.id) === id), `cuenta ${id}`);
  }
  // Sin lista, nada.
  delete process.env.ADMIN_EMAILS;
  assert.deepEqual(await listAdminAccounts(), { admins: [], duplicates: [], withoutAccount: [] });
});

test('aviso de arranque: cuántas cuentas comparten correo con una administradora y cuántos correos no tienen cuenta', async () => {
  process.env.ADMIN_EMAILS = 'andrea@kiba.test';
  await oldAccount('andrea@kiba.test');
  assert.deepEqual(await adminAccountsWarnings(), []);

  await allowOldDuplicates();
  process.env.ADMIN_EMAILS = 'andrea@kiba.test, ops@kiba.test, soporte@kiba.test';
  await oldAccount('ANDREA@kiba.test');
  const lines = await adminAccountsWarnings();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^1 cuenta\(s\) tienen el mismo correo/);
  assert.match(lines[1], /^2 correo\(s\) de ADMIN_EMAILS no tienen cuenta/);
  // Solo cantidades: ningún correo va al registro.
  for (const l of lines) assert.doesNotMatch(l, /@/);
});

// ─── Confianza de un publicador, por correo ──────────────────────────────────────────────────

test('cambiar la confianza por correo: con otras mayúsculas, y sin escoger cuando hay dos cuentas', async () => {
  const pub = await oldAccount(' Publicador@Ejemplo.com ');
  await setPublisherTrustByEmail('publicador@ejemplo.com', 'verified');
  assert.equal(await trustOf(pub), 'verified');
  await assert.rejects(() => setPublisherTrustByEmail('nadie@ejemplo.com', 'trusted'), /no encontrado/);
  await assert.rejects(() => setPublisherTrustByEmail('publicador@ejemplo.com', 'máxima' as never), /inválido/);
  assert.equal(await trustOf(pub), 'verified');

  await allowOldDuplicates();
  const second = await oldAccount('publicador@ejemplo.com');
  await assert.rejects(() => setPublisherTrustByEmail('PUBLICADOR@ejemplo.com', 'trusted'), /más de una cuenta/);
  assert.deepEqual([await trustOf(pub), await trustOf(second)], ['verified', 'new']);
  // Escrito exactamente como está guardado (con sus espacios), es esa cuenta.
  await setPublisherTrustByEmail(' Publicador@Ejemplo.com ', 'trusted');
  assert.deepEqual([await trustOf(pub), await trustOf(second)], ['trusted', 'new']);
  await setPublisherTrustByEmail('publicador@ejemplo.com', 'verified');
  assert.deepEqual([await trustOf(pub), await trustOf(second)], ['trusted', 'verified']);
});

// ─── El índice único al arrancar ─────────────────────────────────────────────────────────────

test('arranque sobre una base que ya tiene correos repetidos: avisa, sigue, y el registro los sigue rechazando', async () => {
  await allowOldDuplicates();
  await oldAccount('Repetido@Ejemplo.com');
  await oldAccount('repetido@ejemplo.com');
  await oldAccount('Otro.Repetido@Ejemplo.com');
  await oldAccount(' otro.repetido@ejemplo.com');
  await oldAccount('unico@ejemplo.com');
  await oldAccount('Solo.Mayusculas@Ejemplo.com');
  await oldAccount('  con.espacios@ejemplo.com ');

  const { result, lines } = await warnings(() => ensureEmailIndex());
  assert.deepEqual(result, { unique: false, repeated: 2 });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2 correo\(s\) tienen más de una cuenta/);
  assert.doesNotMatch(lines[0], /@/);

  // Sin el índice, la comprobación del registro sigue activa: aquí es lo único que impide un
  // repetido, también contra una cuenta guardada con mayúsculas o con espacios.
  for (const typed of [
    'REPETIDO@ejemplo.com',
    'repetido@ejemplo.com',
    'Unico@Ejemplo.com',
    'solo.mayusculas@ejemplo.com',
    'SOLO.MAYUSCULAS@EJEMPLO.COM',
    'con.espacios@ejemplo.com',
    ' Con.Espacios@Ejemplo.com',
  ]) {
    assert.deepEqual(await createUser(typed, CLAVE), { error: 'Email ya registrado' }, typed);
  }
  assert.ok(!('error' in (await createUser('nueva@ejemplo.com', CLAVE))));
  assert.equal((await emails()).length, 8);

  // Cuando los repetidos dejan de existir, el siguiente arranque crea el índice.
  await db.exec(`DELETE FROM transactions; DELETE FROM users WHERE email IN ('repetido@ejemplo.com', ' otro.repetido@ejemplo.com')`);
  assert.deepEqual(await ensureEmailIndex(), { unique: true, repeated: 0 });
});

test('arrancar dos veces sobre una base con datos no falla ni cambia ningún correo', async () => {
  const stored = ['Con.Mayusculas@Ejemplo.com', '  con-espacios@ejemplo.com ', 'normal@ejemplo.com'];
  for (const e of stored) await oldAccount(e);
  assert.deepEqual(await ensureEmailIndex(), { unique: true, repeated: 0 });
  assert.deepEqual(await ensureEmailIndex(), { unique: true, repeated: 0 });
  await initDb();
  assert.deepEqual(await emails(), stored);
});

// ─── Dónde viven los permisos de administrador ───────────────────────────────────────────────

test('arquitectura: las rutas de administrador y la lista de administradores viven en un solo sitio', () => {
  const dir = path.join(__dirname, '../src');
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  const src = new Map(files.map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
  const filesWith = (re: RegExp) => files.filter((f) => re.test(src.get(f)!)).sort();

  // Nadie más lee la lista ni decide con ella.
  assert.deepEqual(filesWith(/process\.env\.ADMIN_EMAILS/), ['admins.ts']);
  assert.deepEqual(filesWith(/\bisAdminEmail\b/), []);
  // Estar en la lista no es un permiso: fuera de admins.ts solo lo usa el registro, para rechazar.
  assert.deepEqual(filesWith(/\bisAdminListEmail\b/), ['admins.ts', 'auth.ts']);
  // El permiso se pregunta por la cuenta, y solo desde las rutas.
  assert.deepEqual(filesWith(/\bisAdminUser\b/), ['account-http.ts', 'admin-http.ts', 'admins.ts']);

  // Todas las rutas /v1/admin/ están en admin-http.ts y todas piden lo mismo.
  assert.deepEqual(filesWith(/['"`]\/v1\/admin\//), ['admin-http.ts']);
  const admin = src.get('admin-http.ts')!;
  assert.match(admin, /const adminOnly = \[requireAuth, requireHuman, requireAdmin\];/);
  const routes = admin.split('\n').filter((l) => /^\s*app\.\w+\(/.test(l));
  assert.equal(routes.length, 4);
  for (const l of routes) assert.match(l, /^\s*app\.(get|post)\('\/v1\/admin\/[^']+', \.\.\.adminOnly, async /, l.trim());

  // index.ts las monta después de leer la sesión.
  const index = src.get('index.ts')!;
  const session = index.indexOf('app.use(loadSession);');
  assert.ok(session > 0);
  assert.ok(index.indexOf('mountAccountRoutes(app);') > session);
  assert.ok(index.indexOf('mountAdminRoutes(app);') > session);
});
