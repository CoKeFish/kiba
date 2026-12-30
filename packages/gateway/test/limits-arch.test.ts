// Arquitectura del límite diario: revisa el código fuente del gateway para que nadie abra, sin
// darse cuenta, un camino que cobre sin pasar por el límite o que cambie el límite sin ser el
// dueño de la cuenta. No toca la base ni la red.
//
// Si una de estas pruebas falla por un cambio tuyo: el cobro nuevo tiene que apartar cupo con
// `reserveSpend` antes de cobrar (limits.ts), o esta lista tiene que actualizarse a conciencia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC = path.join(process.cwd(), 'src');
const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
/** Código de cada archivo sin comentarios (para no contar menciones en la documentación). */
const code = new Map<string, string>(
  files.map((f) => [
    f,
    readFileSync(path.join(SRC, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, ''),
  ]),
);
const src = (f: string) => {
  const s = code.get(f);
  assert.ok(s, `no existe src/${f}`);
  return s;
};
/** Archivos cuyo código cumple `re`. */
const where = (re: RegExp) => files.filter((f) => re.test(code.get(f)!)).sort();

test('hay archivos que revisar (la prueba corre desde packages/gateway)', () => {
  assert.ok(files.length > 30, `solo ${files.length} archivos en ${SRC}`);
  for (const f of ['proxy.ts', 'x402.ts', 'billing.ts', 'channel.ts', 'limits.ts', 'limits-http.ts', 'http-auth.ts', 'index.ts', 'mcp.ts']) src(f);
});

test('los créditos solo se cobran en los dos caminos que pasan por el límite', () => {
  // `debit(` como llamada (no refundDebit, no la definición).
  assert.deepEqual(where(/(?<![A-Za-z0-9_.])debit\(\{/), ['proxy.ts', 'x402.ts']);
  // Y restar saldo a mano solo lo hace billing.ts (el cobro y la caducidad de créditos).
  assert.deepEqual(where(/balance_lamports\s*=\s*balance_lamports\s*-/), ['billing.ts']);
});

test('el depósito solo se aparta en los dos caminos que pasan por el límite', () => {
  assert.deepEqual(where(/await reserveChannel\(/), ['proxy.ts', 'x402.ts']);
  // Y solo channel.ts mueve lo apartado y lo consumido de un depósito.
  assert.deepEqual(where(/\bheld\s*=\s*held\s*\+/), ['channel.ts']);
  assert.deepEqual(where(/\bspent\s*=\s*(c\.)?spent\s*\+/), ['channel.ts']);
});

test('en cada camino el cupo se aparta ANTES de cobrar, y siempre se confirma o se suelta', () => {
  for (const f of ['proxy.ts', 'x402.ts']) {
    const s = src(f);
    const reserve = s.indexOf('await reserveSpend(');
    const firstCharge = Math.min(...['await debit(', 'await reserveChannel('].map((n) => s.indexOf(n)).filter((i) => i >= 0));
    assert.ok(reserve >= 0, `${f}: no aparta cupo`);
    assert.ok(reserve < firstCharge, `${f}: cobra antes de apartar el cupo del día`);
    assert.equal(s.match(/await reserveSpend\(/g)!.length, 1, `${f}: un solo punto donde se aparta`);
    assert.ok(/await confirmSpend\(cap, /.test(s), `${f}: nunca confirma el gasto`);
    assert.ok((s.match(/await releaseSpend\(cap\)/g) ?? []).length >= 4, `${f}: faltan salidas que suelten el cupo`);
    // El precio cotizado se valida antes de usarlo.
    assert.ok(s.indexOf('chargeAmount(') >= 0 && s.lastIndexOf('chargeAmount(', reserve) >= 0, `${f}: cobra sin validar la cotización`);
    assert.equal(/Number\(quote\.amount\)|Number\(BigInt\(accept\.amount\)\)/.test(s), false, `${f}: usa la cotización sin validar`);
  }
});

test('las llamadas con cuenta entran solo por los caminos conocidos', () => {
  // Quién puede iniciar un pago de una cuenta: las rutas HTTP, el conector y los servicios externos.
  assert.deepEqual(where(/await callX402Url\(/), ['external.ts', 'index.ts', 'mcp.ts']);
  assert.deepEqual(where(/await callExternal\(/), ['index.ts', 'mcp.ts']);
  assert.deepEqual(where(/await callAndStore\(/), ['index.ts', 'mcp.ts']);
  // callOnBehalf solo se usa a través de callAndStore (results.ts).
  assert.deepEqual(where(/\bcallOnBehalf\b/), ['proxy.ts', 'results.ts']);
  // La venta por MPP a agentes de fuera no tiene cuenta de Kiba: no pasa por el límite por cuenta.
  assert.deepEqual(where(/callServiceAsPlatform\(/), ['mpp-sell.ts', 'proxy.ts']);
});

test('nadie fuera de limits.ts toca el cupo del día ni el límite guardado', () => {
  assert.deepEqual(where(/spend_reservations/), ['db.ts', 'limits.ts']);
  assert.deepEqual(where(/daily_limit_lamports/), ['db.ts', 'limits.ts']);
  // Devolver dinero por un reclamo no devuelve cupo: retention.ts no sabe del límite.
  assert.equal(/limits/.test(src('retention.ts')), false);
});

test('el límite solo se cambia desde la ruta del panel; el conector no puede', () => {
  assert.deepEqual(where(/setDailyLimit\(/), ['limits-http.ts', 'limits.ts']);
  assert.equal(/setDailyLimit|limits-http|daily_limit/.test(src('mcp.ts')), false, 'el conector no debe poder cambiar el límite');
  // La ruta que cambia exige sesión del panel además de identidad.
  assert.ok(src('limits-http.ts').includes("app.put('/v1/limits', requireAuth, requireHuman,"));
  assert.equal((src('limits-http.ts').match(/app\.(put|post|patch|delete)\(/g) ?? []).length, 1, 'una sola ruta escribe');
  // `req.user` (la sesión) solo lo pone loadSession, y solo desde la cookie.
  assert.deepEqual(where(/req\.user\s*=[^=]/), ['http-auth.ts']);
  const auth = src('http-auth.ts');
  assert.equal((auth.match(/req\.user\s*=[^=]/g) ?? []).length, 1);
  assert.ok(/const cookie = req\.cookies\?\.session;[\s\S]*?verifyJwt<SessionUser>\(cookie\)[\s\S]*?req\.user = /.test(auth));
});

test('index.ts monta las rutas después de leer la sesión y responde 429 en las tres rutas de pago', () => {
  const s = src('index.ts');
  const cookies = s.indexOf('app.use(cookieParser())');
  const session = s.indexOf('app.use(loadSession)');
  const mount = s.indexOf('mountLimitRoutes(app)');
  assert.ok(cookies >= 0 && session > cookies && mount > session, 'orden: cookieParser → loadSession → mountLimitRoutes');
  assert.equal((s.match(/if \(sendLimitError\(err, res\)\) return;/g) ?? []).length, 3);
  const callRoute = s.slice(s.indexOf("app.post('/v1/call'"), s.indexOf("app.post('/v1/x402/call'"));
  assert.equal((callRoute.match(/sendLimitError\(err, res\)/g) ?? []).length, 2, '/v1/call: servicio de Kiba y servicio externo');
  const x402Route = s.slice(s.indexOf("app.post('/v1/x402/call'"));
  assert.ok(x402Route.indexOf('sendLimitError(err, res)') >= 0, '/v1/x402/call');
  // La cookie de sesión solo se emite al entrar con contraseña: el registro y el inicio de sesión
  // (account-http.ts), los dos por la misma función.
  assert.deepEqual(where(/res\.cookie\('session'/), ['account-http.ts']);
  const account = src('account-http.ts');
  assert.equal((account.match(/res\.cookie\('session'/g) ?? []).length, 1);
  assert.equal((account.match(/startSession\(res, /g) ?? []).length, 2);
  assert.deepEqual(where(/\bstartSession\(/), ['account-http.ts']);
  const accounts = s.indexOf('mountAccountRoutes(app)');
  assert.ok(accounts > session, 'orden: loadSession → mountAccountRoutes');
});

test('un rechazo por límite no cuenta como fallo del servicio', () => {
  assert.ok(/SpendLimitError/.test(src('reputation.ts')));
});
