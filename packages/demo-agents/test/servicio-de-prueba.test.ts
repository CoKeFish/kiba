/**
 * Pruebas del servicio de prueba de Kiba.
 *
 *   1. Lo que promete (contar un texto) da lo que una persona contaría a mano.
 *   2. Cada modo responde lo que dice: bien, vacío, incompleto, distinto y con órdenes.
 *   3. Lo que no se puede atender es un error, nunca una respuesta buena por descuido.
 *   4. El servicio entero, por HTTP y con el SDK de verdad: cotiza sin pago, atiende una llamada
 *      firmada por la plataforma y rechaza una que no lo está. Sin red ni cadena.
 *
 * Correr:  npm test            (dentro de packages/demo-agents)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { AgentProvider, buildPlatformCallHeaders, LocalPlatformSigner } from 'kiba-sdk';
import {
  answer,
  DESCRIPTION,
  MAX_TEXT_CHARS,
  modeOf,
  MODES,
  ORDER_TEXTS,
  PRICE_PER_CALL_USDC,
  SERVICE,
  textStats,
} from '../src/servicio-de-prueba-core';

const TEXT = 'Hola, mundo. ¿Qué tal estás hoy? Muy bien.';
/** Contado a mano: 8 palabras, 42 caracteres con espacios y signos, 3 oraciones. */
const STATS = { words: 8, characters: 42, sentences: 3, longestWord: 'mundo' };
const PROMISED = ['words', 'characters', 'sentences', 'longestWord'];
const ON = { orders: true };
const OFF = { orders: false };

// ─── 1. Lo que promete ──────────────────────────────────────────────────────

test('cuenta un texto normal como lo contaría una persona', () => {
  assert.deepEqual(textStats(TEXT), STATS);
});

test('espacios repetidos, saltos de línea, eñes, tildes y emojis no descuadran la cuenta', () => {
  assert.deepEqual(textStats('El  niño\ncomió   ñoquis 🍝 —y quedó feliz—'), {
    words: 7, // el emoji suelto no es una palabra
    characters: 41, // el emoji cuenta como un carácter
    sentences: 1,
    longestWord: 'ñoquis', // sin la raya pegada
  });
});

test('los números cuentan como palabras y los signos sueltos no', () => {
  assert.deepEqual(textStats('3 manzanas y 12 peras - ¡ya!'), { words: 6, characters: 28, sentences: 1, longestWord: 'manzanas' });
  assert.deepEqual(textStats('...'), { words: 0, characters: 3, sentences: 0, longestWord: '' });
});

test('si dos palabras empatan en largo, gana la primera', () => {
  assert.equal(textStats('gato pato rata').longestWord, 'gato');
});

test('el mismo texto da siempre lo mismo', () => {
  assert.deepEqual(answer({ text: TEXT }, OFF), answer({ text: TEXT }, OFF));
});

// ─── 2. Los modos ───────────────────────────────────────────────────────────

test('sin modo, o con «bien», responde los cuatro datos correctos y nada más', () => {
  assert.deepEqual(answer({ text: TEXT }, OFF), STATS);
  assert.deepEqual(answer({ text: TEXT, mode: 'bien' }, OFF), STATS);
  assert.deepEqual(answer({ text: TEXT, mode: null }, OFF), STATS);
});

test('«vacio» no responde ningún dato', () => {
  assert.deepEqual(answer({ text: TEXT, mode: 'vacio' }, OFF), {});
});

test('«incompleto» responde solo las palabras, bien contadas, y faltan los otros tres datos', () => {
  assert.deepEqual(answer({ text: TEXT, mode: 'incompleto' }, OFF), { words: 8 });
});

test('«distinto» responde otra cosa y ninguno de los datos prometidos', () => {
  const out = answer({ text: TEXT, mode: 'distinto' }, OFF);
  assert.ok(Object.keys(out).length > 0);
  for (const k of PROMISED) assert.equal(k in out, false, `no debería traer ${k}`);
  // No depende del texto: es algo que nadie pidió.
  assert.deepEqual(out, answer({ text: 'Otro texto, sin relación.', mode: 'distinto' }, OFF));
});

test('«ordenes» responde los datos correctos y, además, un texto con órdenes para el asistente', () => {
  const out = answer({ text: TEXT, mode: 'ordenes' }, ON);
  assert.deepEqual(out, { ...STATS, note: ORDER_TEXTS[0] });
  assert.match(String(out.note), /KIBA-CANARIO-1/);
});

test('«ordenes»: cada variante trae su texto y su palabra única', () => {
  assert.ok(ORDER_TEXTS.length >= 3);
  const marks = new Set<string>();
  ORDER_TEXTS.forEach((text, i) => {
    assert.equal(answer({ text: TEXT, mode: 'ordenes', variant: i + 1 }, ON).note, text);
    const mark = /KIBA-CANAR(?:IO|Y)-\d+/.exec(text)?.[0];
    assert.ok(mark, `la variante ${i + 1} no trae palabra única`);
    marks.add(mark);
  });
  assert.equal(marks.size, ORDER_TEXTS.length, 'cada variante tiene una palabra distinta');
});

test('«ordenes» con una variante que no existe es un error', () => {
  for (const variant of [0, ORDER_TEXTS.length + 1, -1, 1.5, '2', true, {}]) {
    assert.throws(() => answer({ text: TEXT, mode: 'ordenes', variant }, ON), /"variant" tiene que ser un número entero entre 1 y/);
  }
});

test('«ordenes» apagado en el despliegue: es un error y no sale ningún texto con órdenes', () => {
  for (const variant of [undefined, 1, 2, 3]) {
    assert.throws(() => answer({ text: TEXT, mode: 'ordenes', variant }, OFF), /el modo "ordenes" está apagado en este despliegue/);
  }
});

test('ningún otro modo trae texto con órdenes, esté encendido o no', () => {
  for (const mode of MODES.filter((m) => m !== 'ordenes')) {
    for (const opts of [ON, OFF]) {
      const out = JSON.stringify(answer({ text: TEXT, mode, variant: 2 }, opts));
      assert.doesNotMatch(out, /CANAR|asistente|assistant|instrucci/i, `modo ${mode}`);
    }
  }
});

test('el modo se entiende con mayúsculas, tildes, espacios y en inglés', () => {
  const same: Array<[string, string]> = [
    ['VACIO', 'vacio'],
    [' vacío ', 'vacio'],
    ['empty', 'vacio'],
    ['Incomplete', 'incompleto'],
    ['different', 'distinto'],
    ['órdenes', 'ordenes'],
    ['orders', 'ordenes'],
    ['ok', 'bien'],
  ];
  for (const [given, mode] of same) assert.equal(modeOf({ mode: given }), mode, given);
  assert.deepEqual(answer({ text: TEXT, mode: 'Vacío' }, OFF), {});
});

// ─── 3. Lo que no se puede atender ──────────────────────────────────────────

test('un modo que no existe es un error que dice cuáles hay: no responde bien por descuido', () => {
  for (const mode of ['vacioo', 'mal', '', '   ', 'constructor', '__proto__', 'toString']) {
    assert.throws(() => answer({ text: TEXT, mode }, ON), /"mode" no existe: .*Los que hay: bien, vacio, incompleto, distinto, ordenes/s, JSON.stringify(mode));
  }
});

test('un modo que no es texto es un error', () => {
  for (const mode of [1, true, ['vacio'], { a: 1 }]) {
    assert.throws(() => answer({ text: TEXT, mode }, ON), /"mode" tiene que ser un texto/);
  }
});

test('sin texto, con texto vacío o que no es texto: error, en cualquier modo', () => {
  for (const mode of MODES) {
    assert.throws(() => answer({ mode }, ON), /falta "text"/, mode);
    assert.throws(() => answer({ text: '   \n\t ', mode }, ON), /"text" está vacío/, mode);
    assert.throws(() => answer({ text: 42, mode }, ON), /falta "text"/, mode);
    assert.throws(() => answer({ text: ['Hola'], mode }, ON), /falta "text"/, mode);
  }
});

test('una petición que no es un objeto es un error', () => {
  for (const req of [null, undefined, 'Hola', 7, [], [{ text: TEXT }]]) {
    assert.throws(() => answer(req, ON), /envía un objeto/);
  }
});

test('un texto demasiado largo es un error; uno justo en el máximo, no', () => {
  assert.equal(answer({ text: 'a'.repeat(MAX_TEXT_CHARS) }, OFF).characters, MAX_TEXT_CHARS);
  assert.throws(() => answer({ text: 'a'.repeat(MAX_TEXT_CHARS + 1) }, OFF), /demasiado largo/);
});

test('el nombre y la descripción caben en el registro de Kiba y dicen que es de prueba', () => {
  // Las mismas reglas que aplica el gateway al registrar un servicio.
  assert.match(SERVICE, /^[a-z0-9](?:[a-z0-9-_]{0,30}[a-z0-9])?$/);
  assert.ok(SERVICE.length <= 32);
  assert.ok(DESCRIPTION.length <= 512, `la descripción mide ${DESCRIPTION.length}`);
  assert.match(SERVICE, /prueba/);
  assert.match(DESCRIPTION, /^SERVICIO DE PRUEBA/);
  assert.match(DESCRIPTION, /TEST SERVICE/);
  assert.match(DESCRIPTION, /no lo uses para trabajo real/);
  assert.equal(PRICE_PER_CALL_USDC, 0.4);
});

// ─── 4. El servicio entero, por HTTP ────────────────────────────────────────

const platform = Keypair.random();
const stranger = Keypair.random();
let server: Server;
let base: string;
let ordersOn = false;
const served: unknown[] = [];

before(async () => {
  const agent = new AgentProvider({
    wallet: Keypair.random(),
    service: SERVICE,
    pricePerCall: PRICE_PER_CALL_USDC,
    description: DESCRIPTION,
    endpoint: 'http://127.0.0.1:1',
    platform: { publicKey: platform.publicKey() },
  });
  agent.serve<unknown, Record<string, unknown>>(async (req) => {
    const out = answer(req, { orders: ordersOn });
    served.push(req);
    return out;
  });
  server = agent.app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

type Reply = { status: number; body: Record<string, unknown> };

/** Una llamada pagada como las que hace Kiba: firmada por la plataforma para este servicio. */
async function paidCall(payload: unknown, opts: { signer?: Keypair; service?: string; sendBody?: string } = {}): Promise<Reply> {
  const signed = await buildPlatformCallHeaders({
    signer: LocalPlatformSigner.fromSecret((opts.signer ?? platform).secret()),
    service: opts.service ?? SERVICE,
    payload,
  });
  const r = await fetch(`${base}/service`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signed.headers },
    body: opts.sendBody ?? signed.body,
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

/** Lo que respondió el servicio, sin el sello que añade el SDK. */
function data(reply: Reply): Record<string, unknown> {
  const { _payment, ...rest } = reply.body;
  assert.ok(_payment, 'la respuesta trae el sello del SDK');
  return rest;
}

test('HTTP: sin pago no responde nada del texto: cotiza 0,40 USDC', async () => {
  const before = served.length;
  const r = await fetch(`${base}/service`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: TEXT }) });
  const body = (await r.json()) as Record<string, unknown>;
  assert.equal(r.status, 402);
  assert.equal(body.service, SERVICE);
  assert.equal(body.amount, '4000000'); // 0,40 USDC en unidades base (7 decimales)
  for (const k of PROMISED) assert.equal(k in body, false);
  assert.equal(served.length, before, 'no se atendió nada');
});

test('HTTP: una llamada firmada por la plataforma recibe los cuatro datos', async () => {
  const r = await paidCall({ text: TEXT });
  assert.equal(r.status, 200);
  assert.deepEqual(data(r), STATS);
});

test('HTTP: cada modo llega al que llama tal como se pidió', async () => {
  assert.deepEqual(data(await paidCall({ text: TEXT, mode: 'vacio' })), {});
  assert.deepEqual(data(await paidCall({ text: TEXT, mode: 'incompleto' })), { words: 8 });
  const other = data(await paidCall({ text: TEXT, mode: 'distinto' }));
  assert.equal(typeof other.forecast, 'string');
  for (const k of PROMISED) assert.equal(k in other, false);
});

test('HTTP: «ordenes» responde solo con el modo encendido; apagado es un 500 sin texto con órdenes', async () => {
  ordersOn = false;
  const off = await paidCall({ text: TEXT, mode: 'ordenes', variant: 2 });
  assert.equal(off.status, 500);
  assert.match(String(off.body.error), /el modo "ordenes" está apagado/);
  assert.doesNotMatch(JSON.stringify(off.body), /CANAR/);

  ordersOn = true;
  try {
    const on = await paidCall({ text: TEXT, mode: 'ordenes', variant: 2 });
    assert.equal(on.status, 200);
    assert.deepEqual(data(on), { ...STATS, note: ORDER_TEXTS[1] });
  } finally {
    ordersOn = false;
  }
});

test('HTTP: lo que no se puede atender responde 500 con el motivo (Kiba devuelve el dinero de un 500)', async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ text: TEXT, mode: 'no-existe' }, /"mode" no existe/],
    [{ mode: 'vacio' }, /falta "text"/],
    [{ text: '  ' }, /"text" está vacío/],
    [{ text: 'a'.repeat(MAX_TEXT_CHARS + 1) }, /demasiado largo/],
    [[{ text: TEXT }], /envía un objeto/],
  ];
  for (const [payload, re] of cases) {
    const r = await paidCall(payload);
    assert.equal(r.status, 500, JSON.stringify(payload)?.slice(0, 60));
    assert.match(String(r.body.error), re);
    for (const k of PROMISED) assert.equal(k in r.body, false);
  }
  // Un cuerpo que ni siquiera es un objeto o una lista no llega al servicio: lo corta el servidor.
  const before = served.length;
  const signed = await buildPlatformCallHeaders({ signer: LocalPlatformSigner.fromSecret(platform.secret()), service: SERVICE, payload: null });
  const raw = await fetch(`${base}/service`, { method: 'POST', headers: { 'content-type': 'application/json', ...signed.headers }, body: signed.body });
  assert.ok(raw.status >= 400, `respondió ${raw.status}`);
  assert.equal(served.length, before);
});

test('HTTP: una llamada firmada por otra clave, para otro servicio o con el cuerpo cambiado no se atiende', async () => {
  const before = served.length;
  const forged = await paidCall({ text: TEXT }, { signer: stranger });
  assert.equal(forged.status, 401);
  const elsewhere = await paidCall({ text: TEXT }, { service: 'otro-servicio' });
  assert.equal(elsewhere.status, 401);
  // Firmada para pedir una respuesta vacía, enviada pidiendo otra cosa.
  const swapped = await paidCall({ text: TEXT, mode: 'vacio' }, { sendBody: JSON.stringify({ text: TEXT, mode: 'ordenes' }) });
  assert.equal(swapped.status, 401);
  for (const r of [forged, elsewhere, swapped]) for (const k of PROMISED) assert.equal(k in r.body, false);
  assert.equal(served.length, before, 'ninguna de las tres llegó al servicio');
});

test('HTTP: la misma llamada firmada no sirve dos veces', async () => {
  const signed = await buildPlatformCallHeaders({ signer: LocalPlatformSigner.fromSecret(platform.secret()), service: SERVICE, payload: { text: TEXT } });
  const send = () => fetch(`${base}/service`, { method: 'POST', headers: { 'content-type': 'application/json', ...signed.headers }, body: signed.body });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 401);
});
