// _setup-env: patchea Server.prototype.connect ANTES de importar el módulo
// para evitar que se conecte al stdio real. También settea env y captura la
// instancia.
import { getCapturedServer, TEST_TMP_DIR } from './_setup-env';

// Importar el módulo dispara la registración de handlers. Lo cargamos como
// side-effect (no tiene exports).
import '../src/index';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { rmSync } from 'node:fs';

// Mock axios.get/.post — el mcp-server usa ambas.
interface MockReq { url: string; body?: unknown; opts?: { headers?: Record<string, string> } }
const calls: MockReq[] = [];
let getQueue: Array<(req: MockReq) => Promise<{ data: unknown }>> = [];
let postQueue: Array<(req: MockReq) => Promise<{ data: unknown }>> = [];

const origPost = axios.post;
const origGet = axios.get;

before(() => {
  // @ts-expect-error monkey-patch
  axios.get = async (url: string, opts?: unknown) => {
    calls.push({ url, opts: opts as { headers?: Record<string, string> } });
    const handler = getQueue.shift();
    if (!handler) throw new Error(`unexpected GET: ${url}`);
    return handler({ url, opts: opts as { headers?: Record<string, string> } });
  };
  // @ts-expect-error monkey-patch
  axios.post = async (url: string, body: unknown, opts?: unknown) => {
    calls.push({ url, body, opts: opts as { headers?: Record<string, string> } });
    const handler = postQueue.shift();
    if (!handler) throw new Error(`unexpected POST: ${url}`);
    return handler({ url, body, opts: opts as { headers?: Record<string, string> } });
  };
});

after(() => {
  // @ts-expect-error restore
  axios.get = origGet;
  // @ts-expect-error restore
  axios.post = origPost;
  try {
    rmSync(TEST_TMP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  calls.length = 0;
  getQueue = [];
  postQueue = [];
});

// Helpers para invocar handlers
async function callHandler(method: string, params: unknown): Promise<unknown> {
  const handlers = getCapturedServer()._requestHandlers;
  const fn = handlers.get(method);
  assert.ok(fn, `handler para ${method} no registrado`);
  // El segundo arg "extra" es contexto interno; con un AbortSignal+sendNotification
  // basta para que no rompa.
  const extra = {
    signal: new AbortController().signal,
    sendNotification: () => Promise.resolve(),
    sendRequest: () => Promise.resolve({}),
    requestId: 1,
  };
  return await fn!({ method, params }, extra);
}

// ─── tools/list ────────────────────────────────────────────────

test('tools/list devuelve los 11 tools del marketplace', async () => {
  const result = (await callHandler('tools/list', {})) as {
    tools: Array<{ name: string; description: string; inputSchema: unknown }>;
  };
  assert.equal(result.tools.length, 11);
  const names = result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'call_agent',
    'call_url',
    'get_balance',
    'get_rating',
    'get_result',
    'get_transactions',
    'list_agents',
    'list_results',
    'quote_agent',
    'rate_service',
    'search_media',
  ]);
});

test('tools/list: call_agent pide el servicio y su cotización', async () => {
  const result = (await callHandler('tools/list', {})) as {
    tools: Array<{ name: string; inputSchema: { required?: string[] } }>;
  };
  const callAgent = result.tools.find((t) => t.name === 'call_agent')!;
  assert.deepEqual(callAgent.inputSchema.required, ['service', 'quoteId']);
});

// ─── tools/call: list_agents → GET /v1/agents ──────────────────

test('list_agents llama GET /v1/agents y devuelve content tipo text con JSON', async () => {
  getQueue.push(async () => ({ data: [{ service: 'translator', pricePerCall: 0.01 }] }));
  const result = (await callHandler('tools/call', {
    name: 'list_agents',
    arguments: {},
  })) as { content: Array<{ type: string; text: string }> };

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/agents$/);
  // Verifica que se mandó el Authorization header
  assert.equal(
    (calls[0].opts as { headers?: Record<string, string> })?.headers?.Authorization,
    'Bearer tok_test_dummy',
  );
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  const parsed = JSON.parse(result.content[0].text) as Array<{ service: string }>;
  assert.equal(parsed[0].service, 'translator');
});

// ─── tools/call: get_balance → GET /v1/balance ─────────────────

test('get_balance llama GET /v1/balance', async () => {
  getQueue.push(async () => ({
    data: { balance_lamports: 33_333_333, balance_usd: 5.0, wallet_usd: 1.25, total_usd: 6.25 },
  }));
  const result = (await callHandler('tools/call', {
    name: 'get_balance',
    arguments: {},
  })) as { content: Array<{ type: string; text: string }> };

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/balance$/);
  const parsed = JSON.parse(result.content[0].text) as { balanceUsd: number };
  assert.deepEqual(parsed, { balanceUsd: 6.25 }, 'un solo saldo: el total');
});

// ─── tools/call: get_transactions → GET /v1/transactions ───────

test('get_transactions llama GET /v1/transactions', async () => {
  getQueue.push(async () => ({
    data: [{ id: '1', type: 'topup', amount_lamports: 1000, created_at: 0 }],
  }));
  const result = (await callHandler('tools/call', {
    name: 'get_transactions',
    arguments: {},
  })) as { content: Array<{ type: string; text: string }> };

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/transactions$/);
  const parsed = JSON.parse(result.content[0].text) as Array<{ type: string }>;
  assert.equal(parsed[0].type, 'topup');
});

// ─── tools/call: call_agent → POST /v1/call ────────────────────

test('call_agent envía POST /v1/call con service+payload', async () => {
  postQueue.push(async () => ({
    data: { result: { translated: 'hola' }, cost: { usd: 0.01 }, mode: 'virtual' },
  }));
  const result = (await callHandler('tools/call', {
    name: 'call_agent',
    arguments: { service: 'translator', payload: { text: 'hello' } },
  })) as { content: Array<{ type: string; text: string }> };

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/call$/);
  assert.deepEqual(calls[0].body, {
    service: 'translator',
    payload: { text: 'hello' },
    waitMs: 40_000,
  });
  const parsed = JSON.parse(result.content[0].text) as {
    result: { translated: string };
    mode: string;
  };
  assert.equal(parsed.result.translated, 'hola');
  assert.equal(parsed.mode, 'virtual');
});

test('quote_agent pide el precio a POST /v1/quotes y call_agent paga con esa cotización', async () => {
  postQueue.push(async () => ({ data: { quoteId: 'quo_1', price: { usd: 0.35 }, confirmationRequired: true } }));
  postQueue.push(async () => ({ data: { status: 'done' } }));
  const q = (await callHandler('tools/call', { name: 'quote_agent', arguments: { service: 'modelo-3d', payload: { a: 1 } } })) as {
    content: Array<{ text: string }>;
  };
  assert.match(calls[0].url, /\/v1\/quotes$/);
  assert.deepEqual(calls[0].body, { service: 'modelo-3d', payload: { a: 1 } });
  assert.equal(JSON.parse(q.content[0].text).confirmationRequired, true);
  await callHandler('tools/call', { name: 'call_agent', arguments: { service: 'modelo-3d', payload: { a: 1 }, quoteId: 'quo_1', confirmed: true } });
  assert.deepEqual(calls[1].body, { service: 'modelo-3d', payload: { a: 1 }, waitMs: 40_000, quoteId: 'quo_1', confirmed: true });
});

test('falta la confirmación: llega como el paso que sigue, no como un error, y el «no» viaja al gateway', async () => {
  const refusal = { error: 'confirmación necesaria: …', code: 'confirmation_required', quoteId: 'quo_1', price: { usd: 0.35 } };
  for (const [name, args] of [['call_agent', { service: 'modelo-3d' }], ['call_url', { url: 'https://api.test/x' }]] as const) {
    postQueue.push(async () => {
      throw Object.assign(new Error('Request failed with status code 409'), { isAxiosError: true, response: { status: 409, data: refusal } });
    });
    const r = (await callHandler('tools/call', { name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.notEqual(r.isError, true, name);
    const body = JSON.parse(r.content[0].text) as Record<string, unknown>;
    assert.equal(body.status, 'confirmation_required');
    assert.equal(body.quoteId, 'quo_1');
    assert.equal(body.message, refusal.error);
  }
  calls.length = 0;
  postQueue.push(async () => ({ data: { status: 'declined' } }));
  await callHandler('tools/call', { name: 'call_url', arguments: { url: 'https://api.test/x', quoteId: 'quo_1', confirmed: false } });
  assert.deepEqual(calls[0].body, { url: 'https://api.test/x', quoteId: 'quo_1', confirmed: false });
});

test('call_agent y get_result piden la pregunta de calificar por cabecera y la entregan tal cual', async () => {
  const ratingPrompt = { service: 'translator', question: '¿Te sirvió el resultado de translator?', howTo: 'pregunta', reasons: { up: {}, down: {} } };
  postQueue.push(async () => ({ data: { status: 'done', result: { translated: 'hola' }, ratingPrompt } }));
  getQueue.push(async () => ({ data: { status: 'done', resultId: 'res_1', ratingPrompt } }));
  const viaCall = (await callHandler('tools/call', { name: 'call_agent', arguments: { service: 'translator', payload: {} } })) as {
    content: Array<{ text: string }>;
  };
  const viaResult = (await callHandler('tools/call', { name: 'get_result', arguments: { resultId: 'res_1' } })) as {
    content: Array<{ text: string }>;
  };
  assert.deepEqual(calls.map((c) => c.opts?.headers?.['X-Kiba-Ask-Rating']), ['1', '1']);
  // En el cuerpo no: un gateway anterior rechaza los campos que no conoce.
  assert.deepEqual(Object.keys(calls[0].body as object).sort(), ['payload', 'service', 'waitMs']);
  for (const r of [viaCall, viaResult]) assert.deepEqual(JSON.parse(r.content[0].text).ratingPrompt, ratingPrompt);
});

test('las herramientas le explican al asistente qué hacer con la pregunta de calificar', async () => {
  const { tools } = (await callHandler('tools/list', {})) as { tools: Array<{ name: string; description: string }> };
  for (const name of ['call_agent', 'get_result', 'rate_service']) {
    assert.match(tools.find((t) => t.name === name)!.description, /ratingPrompt/, name);
  }
});

test('call_agent sin service: isError true con mensaje "service required"', async () => {
  const result = (await callHandler('tools/call', {
    name: 'call_agent',
    arguments: {},
  })) as { content: Array<{ text: string }>; isError?: boolean };

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /service required/i);
});

test('call_agent con payload omitido → defaults a {}', async () => {
  postQueue.push(async () => ({ data: { ok: true } }));
  await callHandler('tools/call', {
    name: 'call_agent',
    arguments: { service: 'no-payload' },
  });
  assert.deepEqual(calls[0].body, { service: 'no-payload', payload: {}, waitMs: 40_000 });
});

// ─── tools/call: get_result / list_results → GET /v1/results ───

test('get_result llama GET /v1/results/:id con long-poll', async () => {
  getQueue.push(async () => ({ data: { resultId: 'res_abc', status: 'done', result: { ok: 1 } } }));
  const result = (await callHandler('tools/call', {
    name: 'get_result',
    arguments: { resultId: 'res_abc' },
  })) as { content: Array<{ text: string }> };
  assert.match(calls[0].url, /\/v1\/results\/res_abc\?waitMs=25000$/);
  assert.equal(JSON.parse(result.content[0].text).status, 'done');
});

test('get_result sin resultId: isError true', async () => {
  const result = (await callHandler('tools/call', {
    name: 'get_result',
    arguments: {},
  })) as { isError?: boolean };
  assert.equal(result.isError, true);
});

test('list_results llama GET /v1/results con limit', async () => {
  getQueue.push(async () => ({ data: [] }));
  await callHandler('tools/call', { name: 'list_results', arguments: { limit: 5 } });
  assert.match(calls[0].url, /\/v1\/results\?limit=5$/);
});

test('call de tool desconocida → isError true con mensaje "unknown tool"', async () => {
  const result = (await callHandler('tools/call', {
    name: 'totally_made_up',
    arguments: {},
  })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unknown tool/i);
});

test('error de gateway se propaga como isError + mensaje en content', async () => {
  getQueue.push(async () => {
    throw new Error('Network down');
  });
  const result = (await callHandler('tools/call', {
    name: 'list_agents',
    arguments: {},
  })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Network down/);
});

test('error HTTP del gateway: el content lleva el { error } del cuerpo, no "status code 500"', async () => {
  // Así responde el gateway cuando el agente falla (p. ej. Firecrawl no pudo cargar la página):
  // 500 { error: "platform-signed call to 'web-scraper' failed: sitio bloqueado o inaccesible: …" }.
  postQueue.push(async () => {
    throw Object.assign(new Error('Request failed with status code 500'), {
      isAxiosError: true,
      response: { status: 500, data: { error: 'sitio bloqueado o inaccesible: https://x.test no se pudo cargar' } },
    });
  });
  const result = (await callHandler('tools/call', {
    name: 'call_agent',
    arguments: { service: 'web-scraper', payload: { url: 'https://x.test' } },
  })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /sitio bloqueado o inaccesible: https:\/\/x\.test/);
  assert.doesNotMatch(result.content[0].text, /status code 500/);
});

test('error HTTP del gateway sin { error } en el cuerpo: se conserva el mensaje de axios', async () => {
  postQueue.push(async () => {
    throw Object.assign(new Error('Request failed with status code 502'), {
      isAxiosError: true,
      response: { status: 502, data: '<html>Bad Gateway</html>' },
    });
  });
  const result = (await callHandler('tools/call', {
    name: 'call_agent',
    arguments: { service: 'web-scraper', payload: {} },
  })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /status code 502/);
});

// ─── list_agents con query (Fix #1) ────────────────────────────

test('list_agents con query manda ?q=… URL-encoded al gateway', async () => {
  getQueue.push(async () => ({ data: [{ service: 'translator-pro', score: 0.91 }] }));
  await callHandler('tools/call', {
    name: 'list_agents',
    arguments: { query: 'translate text to spanish' },
  });
  assert.equal(calls.length, 1);
  // URL debe terminar con ?q=translate%20text%20to%20spanish
  assert.match(calls[0].url, /\/v1\/agents\?q=translate%20text%20to%20spanish$/);
});

test('list_agents con query en español (utf-8) se URL-encodea correctamente', async () => {
  getQueue.push(async () => ({ data: [] }));
  await callHandler('tools/call', {
    name: 'list_agents',
    arguments: { query: 'traducción' },
  });
  // 'ó' encode → %C3%B3 ; 'ó' es 0xC3 0xB3 en UTF-8
  assert.match(calls[0].url, /\/v1\/agents\?q=traducci%C3%B3n$/);
});

test('list_agents con query="" (vacío) → cae al path sin filtro', async () => {
  getQueue.push(async () => ({ data: [] }));
  await callHandler('tools/call', {
    name: 'list_agents',
    arguments: { query: '   ' },
  });
  assert.match(calls[0].url, /\/v1\/agents$/);
});

test('list_agents declara `query` como propiedad opcional en su inputSchema', async () => {
  const result = (await callHandler('tools/list', {})) as {
    tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }>;
  };
  const list = result.tools.find((t) => t.name === 'list_agents')!;
  assert.ok(list.inputSchema.properties, 'inputSchema.properties debe existir');
  assert.ok('query' in list.inputSchema.properties, 'query debe estar declarado');
  // No debe ser required (la búsqueda es opcional)
  assert.ok(
    !list.inputSchema.required || !list.inputSchema.required.includes('query'),
    'query no debe ser required',
  );
});

// ─── tools/call: rate_service y get_rating ─────────────────────

test('rate_service declara service, thumb y reason como obligatorios, con sus valores permitidos', async () => {
  const result = (await callHandler('tools/list', {})) as {
    tools: Array<{ name: string; inputSchema: { required?: string[]; properties: Record<string, { enum?: string[] }> } }>;
  };
  const rate = result.tools.find((t) => t.name === 'rate_service')!;
  assert.deepEqual(rate.inputSchema.required, ['service', 'thumb', 'reason']);
  assert.deepEqual(rate.inputSchema.properties.thumb.enum, ['up', 'down']);
  assert.equal(rate.inputSchema.properties.reason.enum?.length, 8);
});

test('rate_service envía POST /v1/ratings y devuelve el enlace para firmar', async () => {
  postQueue.push(async () => ({
    data: { ratingId: 'rat_0123456789abcdef01234567', status: 'needs_signature', signUrl: 'https://kiba.tools/app/rate/rat_0123456789abcdef01234567' },
  }));
  const result = (await callHandler('tools/call', {
    name: 'rate_service',
    arguments: { service: 'translator', thumb: 'up', reason: 'accurate' },
  })) as { content: Array<{ type: string; text: string }>; isError?: boolean };

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/ratings$/);
  assert.deepEqual(calls[0].body, { service: 'translator', thumb: 'up', reason: 'accurate', source: 'connector' });
  assert.equal(calls[0].opts?.headers?.Authorization, 'Bearer tok_test_dummy');
  assert.notEqual(result.isError, true);
  const parsed = JSON.parse(result.content[0].text) as { status: string; signUrl: string };
  assert.equal(parsed.status, 'needs_signature');
  assert.match(parsed.signUrl, /\/app\/rate\/rat_/);
});

test('rate_service sin service, thumb o reason: isError y no llama al gateway', async () => {
  for (const args of [{ thumb: 'up', reason: 'fast' }, { service: 'translator', reason: 'fast' }, { service: 'translator', thumb: 'up' }, {}]) {
    const result = (await callHandler('tools/call', { name: 'rate_service', arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /required/);
  }
  assert.equal(calls.length, 0);
});

test('rate_service: el motivo por el que el gateway no deja calificar llega tal cual al asistente', async () => {
  postQueue.push(async () => {
    throw Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      response: { status: 400, data: { error: 'solo puedes calificar un servicio que hayas pagado al menos una vez', code: 'not_paid' } },
    });
  });
  const result = (await callHandler('tools/call', {
    name: 'rate_service',
    arguments: { service: 'translator', thumb: 'down', reason: 'wrong' },
  })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /solo puedes calificar un servicio que hayas pagado/);
});

test('get_rating llama GET /v1/ratings/:id con el id URL-encoded', async () => {
  getQueue.push(async () => ({ data: { ratingId: 'rat_0123456789abcdef01234567', status: 'confirmed', txHash: 'abc' } }));
  const result = (await callHandler('tools/call', {
    name: 'get_rating',
    arguments: { ratingId: 'rat_0123456789abcdef01234567' },
  })) as { content: Array<{ text: string }> };
  assert.match(calls[0].url, /\/v1\/ratings\/rat_0123456789abcdef01234567$/);
  assert.equal((JSON.parse(result.content[0].text) as { status: string }).status, 'confirmed');

  getQueue.push(async () => ({ data: {} }));
  await callHandler('tools/call', { name: 'get_rating', arguments: { ratingId: '../admin?x=1' } });
  assert.match(calls[1].url, /\/v1\/ratings\/\.\.%2Fadmin%3Fx%3D1$/);
});

test('get_rating sin ratingId: isError true', async () => {
  const result = (await callHandler('tools/call', { name: 'get_rating', arguments: {} })) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /ratingId required/);
});
