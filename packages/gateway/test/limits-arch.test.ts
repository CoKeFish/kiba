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
  assert.deepEqual(where(/await callX402Url\(/), ['calls-http.ts', 'external.ts', 'mcp.ts']);
  assert.deepEqual(where(/await callExternal\(/), ['calls-http.ts', 'mcp.ts']);
  assert.deepEqual(where(/await callAndStore\(/), ['calls-http.ts', 'mcp.ts']);
  // callOnBehalf solo se usa a través de callAndStore (results.ts).
  assert.deepEqual(where(/\bcallOnBehalf\b/), ['proxy.ts', 'results.ts']);
  // La venta por MPP a agentes de fuera no tiene cuenta de Kiba: no pasa por el límite por cuenta.
  assert.deepEqual(where(/callServiceAsPlatform\(/), ['mpp-sell.ts', 'proxy.ts']);
});

test('nadie fuera de limits.ts toca el cupo del día ni el límite guardado', () => {
  assert.deepEqual(where(/spend_reservations/), ['db.ts', 'limits.ts']);
  assert.deepEqual(where(/daily_limit_lamports/), ['db.ts', 'limits.ts']);
  // Lo mismo el límite propio de cada conexión y la marca de cuenta detenida.
  assert.deepEqual(where(/connection_limits/), ['db.ts', 'limits.ts']);
  assert.deepEqual(where(/spending_stopped_at/), ['db.ts', 'limits.ts']);
  // Devolver dinero por un reclamo no devuelve cupo: retention.ts no sabe del límite.
  assert.equal(/limits/.test(src('retention.ts')), false);
});

test('el límite solo se cambia desde la ruta del panel; el conector no puede', () => {
  assert.deepEqual(where(/setDailyLimit\(/), ['limits-http.ts', 'limits.ts']);
  assert.equal(/setDailyLimit|limits-http|daily_limit/.test(src('mcp.ts')), false, 'el conector no debe poder cambiar el límite');
  // Lo mismo el límite propio de una conexión y el botón de detener y reanudar.
  for (const fn of ['setConnectionLimit', 'stopSpending', 'resumeSpending']) {
    assert.deepEqual(where(new RegExp(`\\b${fn}\\(`)), ['limits-http.ts', 'limits.ts'], fn);
  }
  assert.equal(/setConnectionLimit|stopSpending|resumeSpending|connection_limits|spending_stopped/.test(src('mcp.ts')), false, 'el conector no debe poder cambiar límites, detener ni reanudar');
  // Las rutas que escriben son cuatro, y las cuatro exigen sesión del panel además de identidad.
  const writes = src('limits-http.ts').match(/app\.(put|post|patch|delete)\('[^']+', [^(]*\(/g) ?? [];
  assert.deepEqual(writes, [
    "app.put('/v1/limits', requireAuth, requireHuman, async (",
    "app.put('/v1/limits/connections/:id', requireAuth, requireHuman, async (",
    "app.post('/v1/limits/stop', requireAuth, requireHuman, async (",
    "app.post('/v1/limits/resume', requireAuth, requireHuman, async (",
  ]);
  assert.equal((src('limits-http.ts').match(/app\.(put|post|patch|delete)\(/g) ?? []).length, 4, 'ninguna otra ruta escribe');
  // En esas rutas la cuenta es siempre la de la sesión, nunca una que nombre quien llama.
  assert.equal((src('limits-http.ts').match(/const userId = req\.user!\.id;/g) ?? []).length, 4);
  // Crear una API key (una conexión nueva, sin límite propio) también exige la sesión.
  assert.deepEqual(where(/(?<![A-Za-z0-9_.])createApiKey\(/), ['api-keys.ts', 'credentials-http.ts']);
  assert.ok(src('credentials-http.ts').includes("app.post('/v1/api-keys', requireAuth, requireHuman,"));
  assert.ok(src('credentials-http.ts').includes('await createApiKey(req.user!.id, name)'));
  assert.deepEqual(where(/app\.(post|put|patch)\('\/v1\/api-keys/), ['credentials-http.ts']);
  // `req.user` (la sesión) solo lo pone loadSession, y solo desde la cookie.
  assert.deepEqual(where(/req\.user\s*=[^=]/), ['http-auth.ts']);
  const auth = src('http-auth.ts');
  assert.equal((auth.match(/req\.user\s*=[^=]/g) ?? []).length, 1);
  assert.ok(/const cookie = req\.cookies\?\.session;[\s\S]*?verifyJwt<SessionUser>\(cookie\)[\s\S]*?req\.user = /.test(auth));
});

test('en cada camino se mira la confirmación ANTES de apartar cupo y de cobrar', () => {
  for (const f of ['proxy.ts', 'x402.ts']) {
    const s = src(f);
    const ask = s.indexOf('await requireConfirmation(');
    assert.ok(ask >= 0, `${f}: cobra sin mirar el límite de confirmación`);
    assert.equal(s.match(/await requireConfirmation\(/g)!.length, 1, f);
    assert.ok(ask < s.indexOf('await reserveSpend('), `${f}: aparta cupo antes de mirar la confirmación`);
  }
  // Una cotización se gasta en un solo sitio por camino, y nadie más toca su tabla ni la de límites.
  assert.deepEqual(where(/await claimQuote\(/), ['results.ts', 'x402.ts']);
  assert.deepEqual(where(/call_quotes|confirm_limits\b/), ['db.ts', 'quotes.ts']);
  assert.deepEqual(where(/confirm_limit_lamports/), ['db.ts', 'quotes.ts']);
});

test('el límite de confirmación solo se cambia con la sesión del panel; el conector no puede', () => {
  assert.deepEqual(where(/\bset(Service)?ConfirmLimit\(/), ['quotes-http.ts', 'quotes.ts']);
  assert.equal(/ConfirmLimit\(/.test(src('mcp.ts')), false);
  const s = src('quotes-http.ts');
  const writes = s.match(/app\.put\(\s*'[^']+',\s*requireAuth,\s*requireHuman,/g) ?? [];
  assert.equal(writes.length, 2);
  assert.equal((s.match(/app\.(put|patch|delete)\(/g) ?? []).length, 2, 'ninguna otra ruta lo cambia');
});

test('index.ts monta las rutas después de leer la sesión y responde 429 en las tres rutas de pago', () => {
  const s = src('index.ts');
  const cookies = s.indexOf('app.use(cookieParser())');
  const session = s.indexOf('app.use(loadSession)');
  const mount = s.indexOf('mountLimitRoutes(app)');
  assert.ok(cookies >= 0 && session > cookies && mount > session, 'orden: cookieParser → loadSession → mountLimitRoutes');
  assert.ok(s.indexOf('mountCredentialRoutes(app)') > session, 'orden: loadSession → mountCredentialRoutes');
  // Las rutas de pago viven en calls-http.ts, las dos con `requireAuth`, y se montan después de la sesión.
  const calls = s.indexOf('mountCallRoutes(app)');
  assert.ok(calls > session, 'orden: loadSession → mountCallRoutes');
  assert.equal((s.match(/mountCallRoutes\(app\)/g) ?? []).length, 1);
  assert.deepEqual(where(/app\.(post|all|use|get)\('\/v1\/(x402\/)?call'/), ['calls-http.ts']);
  const c = src('calls-http.ts');
  assert.deepEqual(c.match(/app\.\w+\('[^']+', \w+/g), ["app.post('/v1/call', requireAuth", "app.post('/v1/x402/call', requireAuth"]);
  assert.equal((c.match(/if \(sendLimitError\(err, res\)\) return;/g) ?? []).length, 3);
  const callRoute = c.slice(c.indexOf("app.post('/v1/call'"), c.indexOf("app.post('/v1/x402/call'"));
  assert.equal((callRoute.match(/sendLimitError\(err, res\)/g) ?? []).length, 2, '/v1/call: servicio de Kiba y servicio externo');
  const x402Route = c.slice(c.indexOf("app.post('/v1/x402/call'"));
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

/** Los argumentos (el objeto entre llaves) de cada llamada `nombre({ … })` en un archivo. */
function callArgs(file: string, name: string): string[] {
  const s = src(file);
  const out: string[] = [];
  const re = new RegExp(`(?<![A-Za-z0-9_.])${name}\\(\\{`, 'g');
  for (let m = re.exec(s); m; m = re.exec(s)) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i;
    for (; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) break;
    }
    out.push(s.slice(start, i + 1));
  }
  return out;
}

test('cada sitio que cobra dice la conexión: del que entra hasta el que aparta el cupo', () => {
  // Quien aparta cupo: los dos puntos de cobro. Los dos dicen la conexión de la llamada.
  assert.deepEqual(where(/(?<![A-Za-z0-9_.])reserveSpend\(\{/), ['proxy.ts', 'x402.ts']);
  for (const f of ['proxy.ts', 'x402.ts']) {
    const calls = callArgs(f, 'reserveSpend');
    assert.equal(calls.length, 1, f);
    assert.match(calls[0], /\bconnectionId: args\.connectionId \?\? null,/, `${f}: aparta cupo sin decir la conexión`);
  }
  // Cada eslabón de la cadena la entrega al siguiente.
  const links: Array<[file: string, call: string, times: number]> = [
    ['calls-http.ts', 'callAndStore', 1],
    ['calls-http.ts', 'callExternal', 1],
    ['calls-http.ts', 'callX402Url', 1],
    ['mcp.ts', 'callAndStore', 1],
    ['mcp.ts', 'callExternal', 1],
    ['mcp.ts', 'callX402Url', 1],
    ['external.ts', 'callX402Url', 1],
    ['results.ts', 'call', 1],
  ];
  for (const [file, call, times] of links) {
    const calls = callArgs(file, call);
    assert.equal(calls.length, times, `${file}: ${call}(…) aparece ${calls.length} vez/veces`);
    for (const args of calls) assert.match(args, /\bconnectionId\b/, `${file}: ${call}(…) no entrega la conexión`);
  }
  // Y nadie más llama a esos eslabones (si aparece uno nuevo, tiene que estar en la lista de arriba).
  const all = new Map<string, string[]>();
  for (const [file, call] of links) all.set(call, [...(all.get(call) ?? []), file]);
  for (const [call, expected] of all) {
    if (call === 'call') continue;
    assert.deepEqual(where(new RegExp(`(?<![A-Za-z0-9_.])${call}\\(\\{`)), [...new Set(expected)].sort(), call);
  }
  // En los tipos es obligatoria: quien llame sin decirla no compila.
  assert.deepEqual(where(/connectionId\?:\s*ConnectionId/), ['http-auth.ts'], 'solo la petición puede no tenerla todavía');
  for (const f of ['limits.ts', 'proxy.ts', 'x402.ts', 'external.ts', 'results.ts']) {
    assert.match(src(f), /\n\s+connectionId: ConnectionId;/, `${f}: la conexión tiene que ser obligatoria en el tipo`);
  }
  assert.match(src('mcp.ts'), /export function buildMcpServer\(userId: number, connectionId: ConnectionId\): Server/);
});

test('la conexión la pone la autenticación, no quien llama: una sola fuente por cada entrada', () => {
  // Por la API: solo `requireAuth` la escribe en la petición, una vez por cada forma de entrar.
  assert.deepEqual(where(/req\.connectionId\s*=[^=]/), ['http-auth.ts']);
  const auth = src('http-auth.ts');
  assert.deepEqual(auth.match(/req\.connectionId\s*=[^=;]+;/g), ['req.connectionId = null;', 'req.connectionId = connectionId;']);
  // Con la sesión del panel no hay conexión, y eso se decide antes de mirar la cabecera Authorization.
  assert.ok(/if \(req\.user\) \{\s*req\.bearerUser = \{[^}]*\};\s*req\.connectionId = null;\s*return next\(\);\s*\}/.test(auth));
  const header = auth.indexOf("req.header('Authorization')");
  assert.ok(header >= 0 && auth.indexOf('req.connectionId = null;') < header, 'la sesión manda sobre la cabecera');
  // Con token o API key nunca se entra sin conexión.
  assert.ok(/if \(user && connectionId\) \{\s*req\.bearerUser = \{[^}]*\};\s*req\.connectionId = connectionId;/.test(auth));
  // Nadie la lee de lo que manda el cliente (cuerpo, consulta o cabeceras).
  assert.deepEqual(where(/(body|query|headers|params)\??\.\[?['"]?(connectionId|connection_id|x-kiba-connection)/i), []);
  assert.deepEqual(where(/req\.get\(['"][^'"]*connection/i), []);
  // Por el conector: el verificador de /mcp la deja en las dos formas de entrar, y el conector no
  // atiende sin ella.
  const verifier = src('mcp-oauth.ts');
  const extras = verifier.match(/extra: \{[^}]*\}/g) ?? [];
  assert.equal(extras.length, 2);
  assert.ok(extras[0].includes('connectionId: await tokenConnection(token)'), 'token de asistente');
  assert.ok(extras[1].includes('connectionId: apiKeyConnection(apiUser.keyId)'), 'API key');
  const mcp = src('mcp.ts');
  assert.ok(/typeof connectionId !== 'string' \|\| !isConnectionId\(connectionId\)\) \{\s*res\.status\(401\)/.test(mcp), '/mcp sin conexión conocida: 401');
  assert.deepEqual(where(/(?<![A-Za-z0-9_.])buildMcpServer\(/), ['mcp.ts']);
  assert.ok(mcp.includes('const server = buildMcpServer(userId, connectionId);'));
  const index = src('index.ts');
  assert.ok(/const mcpBearer = requireBearerAuth\(\{\s*verifier: mcpTokenVerifier,/.test(index));
  assert.ok(/app\.all\('\/mcp', mcpBearer, \(req, res\) => \{\s*void handleMcpRequest\(req, res\);/.test(index));
  // Los identificadores solo se construyen en connections.ts, y quien aparta cupo comprueba su forma.
  assert.deepEqual(where(/[`'"](key|oauth):/), ['connections.ts']);
  assert.deepEqual(where(/\b(apiKeyConnection|tokenConnection)\(/), ['connections.ts', 'credentials-http.ts', 'http-auth.ts', 'mcp-oauth.ts']);
  // credentials-http.ts no le pone conexión a nadie: solo compara la de quien pide con la que se
  // quiere revocar (una conexión solo puede revocarse a sí misma).
  const uses = src('credentials-http.ts')
    .split('\n')
    .filter((line) => /\b(apiKeyConnection|tokenConnection)\(/.test(line));
  assert.equal(uses.length, 2);
  for (const line of uses) assert.ok(/!==/.test(line) && line.includes('req.connectionId') && /status\(403\)/.test(line), line.trim());
  const limits = src('limits.ts');
  const check = limits.indexOf('if (!isConnectionId(connectionId)) throw');
  assert.ok(check >= 0 && check < limits.indexOf('INSERT INTO spend_reservations'), 'la forma se comprueba antes de escribir');
  assert.ok(/INSERT INTO spend_reservations \([^)]*connection_id[^)]*\)/.test(limits));
});

test('un rechazo por límite o por cuenta detenida no cuenta como fallo del servicio', () => {
  const r = src('reputation.ts');
  assert.ok(/if \(isSpendRefusal\(err\) \|\| isSpendRefusalText\(err\.message\)\) return false;/.test(r));
  const limits = src('limits.ts');
  assert.ok(/return err instanceof SpendLimitError \|\| err instanceof SpendingStoppedError;/.test(limits));
  assert.ok(/return text\.startsWith\(LIMIT_MESSAGE_PREFIX\) \|\| text\.startsWith\(STOPPED_MESSAGE_PREFIX\);/.test(limits));
});

test('un pago que salió hacia una API externa y se devolvió sigue contando; uno que no llegó a firmarse, no', () => {
  assert.deepEqual(where(/\bkeepReturnedSpend\(/), ['limits.ts', 'x402.ts']);
  const s = src('x402.ts');
  // «Salió» se marca en un solo sitio: después de firmar y justo antes de enviar la llamada pagada.
  assert.equal((s.match(/paymentSent = true;/g) ?? []).length, 1);
  assert.ok(/paymentSent = true;\s*try \{\s*return await send\(u, method, \{ \.\.\.headers, \.\.\.payHeaders \}, bodyText\);/.test(s));
  assert.ok(s.indexOf('no se pudo firmar el pago') >= 0 && s.indexOf('no se pudo firmar el pago') < s.indexOf('paymentSent = true;'));
  assert.ok(s.includes('let paymentSent = false;'));
  // Al devolver el dinero: el cupo vuelve solo si el pago no salió.
  assert.ok(/if \(paymentSent\) await keepReturnedSpend\(cap\);\s*else await releaseSpend\(cap\);/.test(s));
  // Lo devuelto sigue contando porque lo gastado suma todo lo que no se soltó.
  const limits = src('limits.ts');
  assert.ok(/SET status = 'returned', settled_at = \? WHERE id = \? AND status = 'held'/.test(limits));
  assert.equal((limits.match(/status <> 'released'/g) ?? []).length, 2, 'lo gastado por la cuenta y por cada conexión');
});

test('al apartar cupo se mira, con la fila de la cuenta tomada y en este orden: detenida, cuenta, conexión', () => {
  const limits = src('limits.ts');
  const fn = limits.slice(limits.indexOf('export async function reserveSpend('), limits.indexOf('export async function confirmSpend('));
  const lock = fn.indexOf('FOR NO KEY UPDATE');
  const stopped = fn.indexOf('throw new SpendingStoppedError(');
  const account = fn.indexOf('if (spent + lamports > limit)');
  const connection = fn.indexOf('if (ownSpent + lamports > ownLimit)');
  const insert = fn.indexOf('INSERT INTO spend_reservations');
  assert.ok(lock >= 0 && lock < stopped && stopped < account && account < connection && connection < insert, 'orden de las comprobaciones');
  // El apagado de emergencia y las llamadas gratis salen antes de mirar nada.
  assert.ok(fn.indexOf("if (mode === 'off') return null;") < lock && fn.indexOf('if (lamports === 0) return null;') < lock);
  // Detenida frena también en modo observe: no depende del modo.
  assert.equal(/mode === 'enforce'[^\n]*SpendingStoppedError|SpendingStoppedError[^\n]*mode ===/.test(fn), false);
  // La conexión solo se mira si la cuenta dejó pasar: si frenan las dos, se dice la cuenta.
  assert.ok(fn.includes('if (!refusal && connectionId !== null) {'));
  // Dentro de la transacción todo se lee con ella (pedir otra conexión a la base la dejaría esperando).
  const inTx = fn.slice(fn.indexOf('return withTransaction(async (tx) => {'));
  assert.equal(/\bdb\.prepare\(|\(db,/.test(inTx), false, 'reserveSpend usa `db` dentro de la transacción');
  // La respuesta HTTP distingue las dos cosas.
  const http = src('limits-http.ts');
  assert.ok(/if \(err instanceof SpendingStoppedError\) \{\s*res\.status\(403\)/.test(http));
  assert.ok(/res\.status\(429\)\.json\(limitErrorBody\(err\)\)/.test(http));
});
