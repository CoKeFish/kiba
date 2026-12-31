/**
 * openai-core — lógica del servicio de texto con los modelos de OpenAI, SIN dependencias del SDK
 * ni de express y SIN efectos de arranque (no abre puertos, no lee env al importar).
 *
 * Igual que lyria-core / meshy-core: aquí vive lo que puede romperse (normalización del pedido,
 * precio, llamada HTTP y lectura de la respuesta) para probarlo sin gastar (test/openai.test.ts).
 *
 * El precio se fija ANTES de llamar a OpenAI, porque x402 `exact` cobra un monto cerrado y el 402
 * y el cobro tienen que coincidir. Por eso se cobra el máximo que la llamada puede costar: los
 * tokens de entrada estimados por arriba más TODO el tope de salida (`maxTokens`), que se manda a
 * OpenAI como límite duro. Los tokens de razonamiento cuentan dentro de ese tope.
 */

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface OpenAiRequest {
  /** Lo que se le pide al modelo (sinónimos: text, input, query, question). */
  prompt?: string;
  /** Instrucciones de comportamiento (sinónimos: instructions, systemPrompt). */
  system?: string;
  /** Conversación previa, en vez de `prompt` (o antes de él). */
  messages?: ChatMessage[];
  /** Uno de {@link MODELS}, por id o por nombre corto (luna, terra, sol, astra). */
  model?: string;
  /** Tope de tokens de salida (sinónimos: max_tokens, max_output_tokens). Fija el precio. */
  maxTokens?: number;
}

export interface OpenAiResult {
  text: string;
  model: string;
  /** true si la respuesta se cortó al llegar a `maxTokens`. */
  truncated: boolean;
  /** true si el modelo se negó a responder (el texto es su explicación). */
  refused?: boolean;
  usage: { inputTokens: number; outputTokens: number; reasoningTokens: number };
  /** Qué hacer a continuación (pensado para el asistente que llama). */
  next?: string;
}

/** Config de runtime (la arma openai.ts desde el entorno). */
export interface OpenAiConfig {
  /** API key de OpenAI (REQUERIDA). */
  apiKey: string;
  /** Base URL de la API (default https://api.openai.com). */
  baseUrl: string;
  /** Timeout de la petición a OpenAI en ms. */
  timeoutMs: number;
}

interface ModelSpec {
  /** Nombre corto que también se acepta en `model`. */
  alias: string;
  /** USD por millón de tokens de entrada y de salida, tarifa estándar de OpenAI. */
  inputUsd: number;
  outputUsd: number;
  /** El menor esfuerzo de razonamiento que admite el modelo: el razonamiento gasta del tope de salida. */
  effort: 'none' | 'low';
}

/**
 * Modelos que se venden, con la tarifa de https://developers.openai.com/api/docs/pricing leída el
 * 2026-12-31. Si OpenAI la cambia hay que actualizarla aquí: el precio sale de estos números.
 */
export const MODELS: Record<string, ModelSpec> = {
  'gpt-6-luna': { alias: 'luna', inputUsd: 0.1, outputUsd: 0.5, effort: 'none' },
  'gpt-6.1-terra': { alias: 'terra', inputUsd: 1, outputUsd: 5, effort: 'none' },
  'gpt-6.2-sol': { alias: 'sol', inputUsd: 2, outputUsd: 10, effort: 'low' },
  'gpt-6.3-astra': { alias: 'astra', inputUsd: 8, outputUsd: 40, effort: 'low' },
};
export const DEFAULT_MODEL = 'gpt-6-luna';

/** Precio mínimo por llamada (USDC): es el que queda registrado on-chain. */
export const PRICE_FLOOR_USDC = 0.001;
/** Lo que se cobra sobre el costo máximo. Cubre la comisión de Kiba (5 %) y deja margen. */
export const MARKUP = 1.3;

export const DEFAULT_MAX_TOKENS = 1_500;
/** Por debajo de esto, un modelo que razona puede gastarse el tope sin llegar a escribir nada. */
export const MIN_MAX_TOKENS = 500;
/** Más salida no cabe en los 120 s que el gateway espera por llamada. */
export const MAX_MAX_TOKENS = 4_000;
/** Tope de entrada (bytes UTF-8 de todos los mensajes). */
export const MAX_INPUT_BYTES = 60_000;
export const MAX_MESSAGES = 50;
/** Tokens que añade el formato de cada mensaje, por arriba. */
const TOKENS_PER_MESSAGE = 20;

export interface NormalizedRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

function resolveModel(v: unknown): string {
  const wanted = str(v).toLowerCase();
  if (!wanted) return DEFAULT_MODEL;
  const id = Object.keys(MODELS).find((m) => m === wanted || MODELS[m].alias === wanted);
  if (!id) throw new Error(`unknown model '${wanted}' — available: ${Object.keys(MODELS).join(', ')}`);
  return id;
}

function resolveMaxTokens(v: unknown): number {
  if (v === undefined || v === null || v === '') return DEFAULT_MAX_TOKENS;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) throw new Error("'maxTokens' must be a positive number");
  return Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, n));
}

function readMessages(v: unknown): ChatMessage[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error("'messages' must be an array of { role, content }");
  return v.map((m, i) => {
    const role = str((m as ChatMessage | null)?.role).toLowerCase() || 'user';
    const content = str((m as ChatMessage | null)?.content);
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      throw new Error(`messages[${i}].role must be system, user or assistant`);
    }
    if (!content) throw new Error(`messages[${i}].content must be a non-empty string (text only)`);
    return { role, content };
  });
}

/** Pedido normalizado: los LLMs adivinan los nombres de campo, así que aceptamos sinónimos. Lanza si no sirve. */
export function normalizeRequest(req: unknown): NormalizedRequest {
  const r = (req ?? {}) as Record<string, unknown>;
  const system = str(r.system ?? r.instructions ?? r.systemPrompt ?? r.system_prompt);
  const prompt = str(r.prompt ?? r.text ?? r.input ?? r.query ?? r.question);
  const messages: ChatMessage[] = [
    ...(system ? [{ role: 'system' as const, content: system }] : []),
    ...readMessages(r.messages),
    ...(prompt ? [{ role: 'user' as const, content: prompt }] : []),
  ];
  if (!messages.some((m) => m.role === 'user')) {
    throw new Error("missing 'prompt' — write what you want the model to answer (or send 'messages')");
  }
  if (messages.length > MAX_MESSAGES) throw new Error(`too many messages — the limit is ${MAX_MESSAGES}`);
  const bytes = inputBytes(messages);
  if (bytes > MAX_INPUT_BYTES) {
    throw new Error(`input too long (${bytes} bytes) — the limit is ${MAX_INPUT_BYTES}`);
  }
  return {
    model: resolveModel(r.model),
    messages,
    maxTokens: resolveMaxTokens(r.maxTokens ?? r.max_tokens ?? r.max_output_tokens ?? r.maxOutputTokens),
  };
}

function inputBytes(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8'), 0);
}

/**
 * Tokens de entrada, estimados por arriba: un token cada 2 bytes. En texto normal son 3 o 4, así
 * que sobra; queda corto solo con texto sin sentido, y ahí lo cubre el margen y la salida no usada.
 */
export function estimateInputTokens(messages: ChatMessage[]): number {
  return Math.ceil(inputBytes(messages) / 2) + messages.length * TOKENS_PER_MESSAGE;
}

/** Lo que la llamada puede costarnos en OpenAI, como máximo (USD). */
export function maxCostUsd(n: NormalizedRequest): number {
  const m = MODELS[n.model];
  return (estimateInputTokens(n.messages) * m.inputUsd + n.maxTokens * m.outputUsd) / 1_000_000;
}

/** Lo que costó de verdad, con los tokens que informa OpenAI (USD). */
export function actualCostUsd(model: string, usage: OpenAiResult['usage']): number {
  const m = MODELS[model];
  return (usage.inputTokens * m.inputUsd + usage.outputTokens * m.outputUsd) / 1_000_000;
}

/**
 * Precio (USDC) de este pedido, redondeado hacia arriba a la millonésima. Determinista en el
 * payload. Un pedido inválido cotiza el mínimo: el handler lo rechaza después y no se cobra.
 */
export function priceFor(req: unknown): number {
  let n: NormalizedRequest;
  try {
    n = normalizeRequest(req);
  } catch {
    return PRICE_FLOOR_USDC;
  }
  return Math.max(PRICE_FLOOR_USDC, Math.ceil(maxCostUsd(n) * MARKUP * 1_000_000) / 1_000_000);
}

/** Cuerpo de POST /v1/responses. `store: false`: OpenAI no guarda la conversación del cliente. */
export function buildBody(n: NormalizedRequest): Record<string, unknown> {
  return {
    model: n.model,
    input: n.messages.map((m) => ({ role: m.role, content: m.content })),
    max_output_tokens: n.maxTokens,
    reasoning: { effort: MODELS[n.model].effort },
    store: false,
  };
}

/**
 * Error que ve quien paga. Los fallos de nuestra cuenta (clave, saldo, límites) se cuentan sin
 * detalle: el motivo va al log, no al cliente.
 */
function upstreamError(status: number, code: string, message: string): Error {
  console.error(`[openai] error ${status} ${code}: ${message}`);
  if (status === 400) return new Error(`the model rejected the request: ${message}`);
  if (status === 429 && (code === 'rate_limit_exceeded' || code === 'slow_down')) {
    return new Error('the service is busy — try again in a few seconds');
  }
  return new Error(`the AI provider is unavailable right now (${status}) — try again later`);
}

/** Llamada HTTP a OpenAI con auth, timeout y errores legibles. */
export async function callOpenAi(config: OpenAiConfig, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let res: Response;
  let raw: string;
  try {
    res = await fetch(`${config.baseUrl.replace(/\/+$/, '')}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    raw = await res.text();
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') {
      throw new Error(`the model did not answer within ${config.timeoutMs} ms — ask for a shorter answer`);
    }
    throw upstreamError(0, 'network', (err as Error).message);
  }
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* se trata abajo */
  }
  if (!res.ok) {
    const e = (json?.error ?? {}) as { code?: string; message?: string };
    throw upstreamError(res.status, str(e.code), (str(e.message) || raw).slice(0, 300));
  }
  if (!json) throw upstreamError(res.status, 'bad_response', 'respuesta vacía o que no es JSON');
  return json;
}

/** Saca el texto, el uso y el estado de la respuesta de /v1/responses. */
export function extractResult(json: Record<string, unknown>, model: string): OpenAiResult {
  if (json.status === 'failed') {
    const e = (json.error ?? {}) as { code?: string; message?: string };
    throw upstreamError(502, str(e.code), str(e.message));
  }
  const texts: string[] = [];
  let refused = false;
  for (const item of (json.output as Array<Record<string, unknown>> | undefined) ?? []) {
    if (item.type !== 'message') continue;
    for (const c of (item.content as Array<Record<string, unknown>> | undefined) ?? []) {
      if (c.type === 'output_text') texts.push(String(c.text ?? ''));
      if (c.type === 'refusal') {
        refused = true;
        texts.push(String(c.refusal ?? ''));
      }
    }
  }
  const u = (json.usage ?? {}) as Record<string, unknown>;
  const details = (u.output_tokens_details ?? {}) as Record<string, unknown>;
  const reason = (json.incomplete_details as { reason?: string } | null | undefined)?.reason;
  const truncated = json.status === 'incomplete' && reason === 'max_output_tokens';
  const text = texts.join('\n').trim();
  if (!text) {
    // Sin texto no hay nada que vender: al lanzar, no se cobra.
    throw new Error(
      truncated
        ? `the model used all its tokens reasoning and wrote nothing — raise 'maxTokens' (up to ${MAX_MAX_TOKENS})`
        : 'the model returned no text',
    );
  }
  return {
    text,
    model,
    truncated,
    ...(refused ? { refused } : {}),
    usage: {
      inputTokens: Number(u.input_tokens) || 0,
      outputTokens: Number(u.output_tokens) || 0,
      reasoningTokens: Number(details.reasoning_tokens) || 0,
    },
    ...(truncated
      ? { next: `The answer was cut off at maxTokens. Call again with a higher 'maxTokens' (up to ${MAX_MAX_TOKENS}) if you need the rest.` }
      : {}),
  };
}

/** Handler completo del servicio. */
export async function complete(config: OpenAiConfig, req: unknown): Promise<OpenAiResult> {
  if (!config.apiKey) throw new Error('OPENAI_API_KEY is not configured on this service');
  const n = normalizeRequest(req);
  const result = extractResult(await callOpenAi(config, buildBody(n)), n.model);
  const cost = actualCostUsd(n.model, result.usage);
  const price = priceFor(req);
  if (cost > price) {
    console.warn(`[openai] ${n.model} costó ${cost} USD y se cobró ${price}: revisar las tarifas de MODELS`);
  }
  return result;
}
