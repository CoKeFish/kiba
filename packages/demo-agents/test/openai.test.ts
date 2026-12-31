/**
 * Tests del servicio de texto con OpenAI (text-generator), sin gastar dinero:
 *
 *   1. Normalización del pedido y precio: que nunca se cobre menos de lo que puede costar (puro).
 *   2. Lectura de la respuesta de /v1/responses: texto, corte, negativa, sin texto.
 *   3. complete() contra un OpenAI FALSO local: clave, cuerpo enviado y errores.
 *   4. Compra por x402 estándar de punta a punta (facilitador simulado): paga lo cotizado, y si
 *      OpenAI falla no se liquida nada.
 *
 * Correr:  npm test            (dentro de packages/demo-agents)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { AgentProvider, type X402FacilitatorClient, type X402Payload, type X402Requirements } from 'kiba-sdk';
import {
  normalizeRequest,
  priceFor,
  maxCostUsd,
  buildBody,
  extractResult,
  complete,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  MAX_INPUT_BYTES,
  MAX_MAX_TOKENS,
  MAX_MESSAGES,
  MIN_MAX_TOKENS,
  MODELS,
  PRICE_FLOOR_USDC,
  type OpenAiConfig,
} from '../src/openai-core';

// ─── 1. Pedido y precio (puro) ────────────────────────────────────────────────

test('normalizeRequest: sinónimos, valores por defecto y orden de los mensajes', () => {
  for (const key of ['prompt', 'text', 'input', 'query', 'question']) {
    assert.deepEqual(normalizeRequest({ [key]: ' hola ' }).messages, [{ role: 'user', content: 'hola' }], `sinónimo ${key}`);
  }
  const d = normalizeRequest({ prompt: 'x' });
  assert.equal(d.model, DEFAULT_MODEL);
  assert.equal(d.maxTokens, DEFAULT_MAX_TOKENS);
  const full = normalizeRequest({
    system: 'sé breve',
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
    prompt: 'c',
  });
  assert.deepEqual(full.messages.map((m) => `${m.role}:${m.content}`), ['system:sé breve', 'user:a', 'assistant:b', 'user:c']);
});

test('normalizeRequest: modelo por id o nombre corto; uno desconocido se rechaza con la lista', () => {
  for (const [id, m] of Object.entries(MODELS)) {
    assert.equal(normalizeRequest({ prompt: 'x', model: id }).model, id);
    assert.equal(normalizeRequest({ prompt: 'x', model: m.alias.toUpperCase() }).model, id);
  }
  assert.throws(() => normalizeRequest({ prompt: 'x', model: 'gpt-4o' }), /unknown model 'gpt-4o' — available: gpt-6-luna/);
  assert.throws(() => normalizeRequest({ prompt: 'x', model: 'constructor' }), /unknown model/);
});

test('normalizeRequest: maxTokens queda dentro de los límites', () => {
  assert.equal(normalizeRequest({ prompt: 'x', maxTokens: 1 }).maxTokens, MIN_MAX_TOKENS);
  assert.equal(normalizeRequest({ prompt: 'x', max_tokens: 900 }).maxTokens, 900);
  assert.equal(normalizeRequest({ prompt: 'x', max_output_tokens: '1e9' }).maxTokens, MAX_MAX_TOKENS);
  assert.throws(() => normalizeRequest({ prompt: 'x', maxTokens: 'mucho' }), /maxTokens/);
  assert.throws(() => normalizeRequest({ prompt: 'x', maxTokens: -5 }), /maxTokens/);
});

test('normalizeRequest: rechaza lo que no sirve', () => {
  assert.throws(() => normalizeRequest(undefined), /missing 'prompt'/);
  assert.throws(() => normalizeRequest({ system: 'solo sistema' }), /missing 'prompt'/);
  assert.throws(() => normalizeRequest({ prompt: { a: 1 } }), /missing 'prompt'/);
  assert.throws(() => normalizeRequest({ messages: 'hola' }), /must be an array/);
  assert.throws(() => normalizeRequest({ messages: [null] }), /content must be/);
  assert.throws(() => normalizeRequest({ messages: [{ role: 'tool', content: 'x' }] }), /role must be/);
  assert.throws(() => normalizeRequest({ messages: [{ role: 'user', content: [{ type: 'input_image' }] }] }), /text only/);
  assert.throws(() => normalizeRequest({ prompt: 'x'.repeat(MAX_INPUT_BYTES + 1) }), /input too long/);
  assert.throws(() => normalizeRequest({ prompt: 'ñ'.repeat(MAX_INPUT_BYTES / 2 + 1) }), /input too long/);
  const many = Array.from({ length: MAX_MESSAGES + 1 }, () => ({ role: 'user', content: 'x' }));
  assert.throws(() => normalizeRequest({ messages: many }), /too many messages/);
});

test('priceFor: después de la comisión de Kiba (5 %) cubre el costo máximo, en todos los modelos', () => {
  for (const model of Object.keys(MODELS)) {
    for (const prompt of ['hola', 'x'.repeat(5_000), 'x'.repeat(MAX_INPUT_BYTES)]) {
      for (const maxTokens of [MIN_MAX_TOKENS, DEFAULT_MAX_TOKENS, MAX_MAX_TOKENS]) {
        const req = { prompt, model, maxTokens };
        const price = priceFor(req);
        assert.ok(price * 0.95 > maxCostUsd(normalizeRequest(req)), `${model} ${prompt.length} ${maxTokens}: ${price}`);
        assert.equal(price, priceFor({ ...req }), 'determinista');
      }
    }
  }
});

test('priceFor: valores concretos, mínimo y tope por debajo de 1 USD', () => {
  // astra, 1.500 tokens de salida: (1 token de "hi" + 20 de formato) × 8 + 1.500 × 40 = 60.168 → × 1,3
  assert.equal(priceFor({ prompt: 'hi', model: 'astra' }), 0.078219);
  assert.equal(priceFor({ prompt: 'hi' }), PRICE_FLOOR_USDC);
  assert.equal(priceFor({}), PRICE_FLOOR_USDC);
  assert.equal(priceFor({ prompt: 'x', model: 'nope' }), PRICE_FLOOR_USDC);
  assert.ok(priceFor({ prompt: 'x'.repeat(MAX_INPUT_BYTES), model: 'astra', maxTokens: MAX_MAX_TOKENS }) < 1);
});

test('buildBody: el tope cobrado es el que se manda, y no se guarda la conversación', () => {
  assert.deepEqual(buildBody(normalizeRequest({ prompt: 'hola', model: 'sol', maxTokens: 700 })), {
    model: 'gpt-6.2-sol',
    input: [{ role: 'user', content: 'hola' }],
    max_output_tokens: 700,
    reasoning: { effort: 'low' },
    store: false,
  });
});

// ─── 2. Respuesta de OpenAI ───────────────────────────────────────────────────

function fakeResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hola, soy el modelo.' }] },
    ],
    usage: { input_tokens: 12, output_tokens: 30, output_tokens_details: { reasoning_tokens: 8 } },
    ...over,
  };
}
const CUT = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };

test('extractResult: texto y uso; corte; negativa; sin texto → error', () => {
  assert.deepEqual(extractResult(fakeResponse(), 'gpt-6-luna'), {
    text: 'Hola, soy el modelo.',
    model: 'gpt-6-luna',
    truncated: false,
    usage: { inputTokens: 12, outputTokens: 30, reasoningTokens: 8 },
  });
  const cut = extractResult(fakeResponse(CUT), 'gpt-6-luna');
  assert.equal(cut.truncated, true);
  assert.match(cut.next!, /maxTokens/);
  const refusal = [{ type: 'message', content: [{ type: 'refusal', refusal: 'No puedo ayudar con eso.' }] }];
  const refused = extractResult(fakeResponse({ output: refusal }), 'gpt-6-luna');
  assert.equal(refused.refused, true);
  assert.equal(refused.text, 'No puedo ayudar con eso.');
  assert.throws(() => extractResult(fakeResponse({ ...CUT, output: [{ type: 'reasoning' }] }), 'gpt-6.2-sol'), /wrote nothing — raise 'maxTokens'/);
  assert.throws(() => extractResult(fakeResponse({ output: [] }), 'gpt-6-luna'), /no text/);
  assert.throws(() => extractResult(fakeResponse({ status: 'failed', error: { code: 'server_error', message: 'x' } }), 'gpt-6-luna'), /unavailable/);
});

// ─── 3. complete contra un OpenAI falso ───────────────────────────────────────

interface FakeOpenAi {
  config: OpenAiConfig;
  seen: Array<{ url?: string; auth?: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function startFakeOpenAi(opts: { status?: number; json?: unknown; delayMs?: number; timeoutMs?: number } = {}): Promise<FakeOpenAi> {
  const seen: FakeOpenAi['seen'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      setTimeout(() => {
        res.writeHead(opts.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(opts.json ?? fakeResponse()));
      }, opts.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    seen,
    config: {
      apiKey: 'sk-de-mentira',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      timeoutMs: opts.timeoutMs ?? 2_000,
    },
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test('complete: llama a /v1/responses con la clave y devuelve el texto', async () => {
  const fake = await startFakeOpenAi();
  try {
    const out = await complete(fake.config, { prompt: 'hola' });
    assert.equal(out.text, 'Hola, soy el modelo.');
    assert.equal(fake.seen.length, 1);
    assert.equal(fake.seen[0].url, '/v1/responses');
    assert.equal(fake.seen[0].auth, 'Bearer sk-de-mentira');
    assert.equal(fake.seen[0].body.max_output_tokens, DEFAULT_MAX_TOKENS);
  } finally {
    await fake.close();
  }
});

test('complete: un pedido inválido o sin clave no llega a OpenAI', async () => {
  const fake = await startFakeOpenAi();
  try {
    await assert.rejects(complete(fake.config, {}), /missing 'prompt'/);
    await assert.rejects(complete({ ...fake.config, apiKey: '' }, { prompt: 'x' }), /OPENAI_API_KEY/);
    assert.equal(fake.seen.length, 0);
  } finally {
    await fake.close();
  }
});

test('complete: los errores de nuestra cuenta no se le cuentan al cliente', async () => {
  const cases: Array<[number, string, string, RegExp]> = [
    [401, 'invalid_api_key', 'Incorrect API key provided: sk-abc***xyz', /unavailable right now \(401\)/],
    [429, 'credit_balance_exhausted', 'You exceeded your current quota', /unavailable right now \(429\)/],
    [429, 'rate_limit_exceeded', 'Rate limit reached for org-123', /busy/],
    [500, 'server_error', 'boom', /unavailable right now \(500\)/],
    [400, 'invalid_prompt', 'Invalid prompt', /rejected the request: Invalid prompt/],
  ];
  for (const [status, code, message, expected] of cases) {
    const fake = await startFakeOpenAi({ status, json: { error: { code, message } } });
    try {
      await assert.rejects(complete(fake.config, { prompt: 'x' }), (err: Error) => {
        assert.match(err.message, expected);
        assert.doesNotMatch(err.message, /sk-|org-|quota/);
        return true;
      });
    } finally {
      await fake.close();
    }
  }
});

test('complete: si OpenAI tarda demasiado, corta con un error claro', async () => {
  const fake = await startFakeOpenAi({ delayMs: 400, timeoutMs: 50 });
  try {
    await assert.rejects(complete(fake.config, { prompt: 'x' }), /did not answer within 50 ms/);
  } finally {
    await fake.close();
  }
});

// ─── 4. Compra por x402 estándar ──────────────────────────────────────────────

test('x402: el cliente paga lo cotizado y recibe el texto; si OpenAI falla no se liquida', async () => {
  const settles: X402Requirements[] = [];
  const facilitator: X402FacilitatorClient = {
    verify: async () => ({ isValid: true, payer: 'GPAYER' }),
    settle: async (_p, r) => {
      settles.push(r);
      return { success: true, transaction: 'ab'.repeat(32), network: r.network, payer: 'GPAYER' };
    },
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'stellar:testnet', extra: { areFeesSponsored: true } }],
      extensions: [],
      signers: {},
    }),
  };
  const ok = await startFakeOpenAi();
  const down = await startFakeOpenAi({ status: 500, json: { error: { code: 'server_error', message: 'boom' } } });
  let config = ok.config;
  const provider = new AgentProvider({
    secret: Keypair.random().secret(),
    service: 'text-generator',
    pricePerCall: PRICE_FLOOR_USDC,
    priceFn: priceFor,
    allowUnverified: true,
    x402: { facilitator, maxTimeoutSeconds: 180 },
  });
  provider.serve((req) => complete(config, req));
  const server = provider.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/service`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const pay = (accepted: X402Requirements) => {
    const payload: X402Payload = { x402Version: 2, accepted, payload: { transaction: 'AAAA-firmado' } };
    return { 'payment-signature': encodePaymentSignatureHeader(payload as never) };
  };
  try {
    const body = { prompt: 'hi', model: 'astra' };
    const quote = await post(body);
    assert.equal(quote.status, 402);
    assert.equal(ok.seen.length, 0, 'sin pago no se llama a OpenAI');
    const [accepted] = decodePaymentRequiredHeader(quote.headers.get('payment-required')!).accepts as X402Requirements[];
    assert.equal(accepted.amount, '782190'); // 0,078219 USDC
    assert.equal(accepted.maxTimeoutSeconds, 180);

    const paid = await post(body, pay(accepted));
    assert.equal(paid.status, 200);
    const out = (await paid.json()) as { text: string; model: string };
    assert.equal(out.text, 'Hola, soy el modelo.');
    assert.equal(out.model, 'gpt-6.3-astra');
    assert.equal(settles.length, 1);
    assert.equal(settles[0].amount, '782190');

    // El pago de un pedido barato no sirve para uno caro.
    const cheap = await post(body, pay({ ...accepted, amount: '10000' }));
    assert.equal(cheap.status, 402);
    assert.equal(ok.seen.length, 1);

    config = down.config;
    const failed = await post(body, pay(accepted));
    assert.equal(failed.status, 500);
    assert.equal(settles.length, 1, 'no se cobra una respuesta que no se entregó');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await ok.close();
    await down.close();
  }
});
