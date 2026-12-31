/**
 * OpenAI — servicio REAL (no mockeado): texto con los modelos de OpenAI, pagado por llamada.
 * Se publica/invoca on-chain como **text-generator**.
 *
 * Quien llama no necesita cuenta ni clave de OpenAI: paga en USDC cada pedido, desde Kiba o con
 * cualquier cliente x402 estándar.
 *   { prompt: "Resume esto en tres puntos: …" }
 *   { prompt: "…", system: "Eres un editor", model: "sol", maxTokens: 2000 }
 *   { messages: [{ role: "user", content: "…" }, …] }
 *
 * El precio se cotiza antes de llamar y es cerrado: sale del modelo, del largo de la entrada y de
 * `maxTokens`. Ver openai-core.ts.
 *
 * La key (OPENAI_API_KEY) es REQUERIDA; sin key no arranca. Conviene que sea de un proyecto de
 * OpenAI propio de este servicio y con límite de gasto.
 *
 * Este archivo es solo el "pegamento": la lógica vive en ./openai-core (testeada).
 */
import { AgentProvider, loadKeypairFromEnvOrFile, x402ConfigFromEnv } from 'kiba-sdk';
import {
  complete,
  priceFor,
  MAX_MAX_TOKENS,
  MODELS,
  PRICE_FLOOR_USDC,
  type OpenAiConfig,
  type OpenAiRequest,
  type OpenAiResult,
} from './openai-core';

const SERVICE = 'text-generator';
const KEYPAIR_PATH = process.env.KEYPAIR_PATH || '/app/data/openai.json';
const wallet = loadKeypairFromEnvOrFile('AGENT_WALLET_SECRET', KEYPAIR_PATH);

const config: OpenAiConfig = {
  apiKey: process.env.OPENAI_API_KEY || '',
  baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com',
  // El gateway espera ≤120 s por llamada (escrow incluido).
  timeoutMs: Number(process.env.OPENAI_TIMEOUT_MS) || 100_000,
};

// Se cobra después de responder, así que la autorización de pago tiene que seguir viva cuando el
// modelo termina: con los 60 s por defecto, una respuesta larga saldría gratis.
const x402 = x402ConfigFromEnv();

const agent = new AgentProvider({
  wallet,
  service: SERVICE,
  pricePerCall: PRICE_FLOOR_USDC,
  pricingNote:
    `Desde ${PRICE_FLOOR_USDC} USDC. Depende del modelo, del largo de la entrada y de maxTokens ` +
    `(hasta ${MAX_MAX_TOKENS}); la cotización es el precio final.`,
  priceFn: (req: unknown) => priceFor(req),
  description:
    'Genera texto con modelos de OpenAI, sin cuenta ni clave: redactar, resumir, clasificar, extraer datos, ' +
    'programar o razonar. AI text generation with OpenAI models, no account or API key needed: ' +
    `{ prompt, system?, model?, maxTokens? }. Models: ${Object.keys(MODELS).join(', ')}. ` +
    'Price is quoted per request from the model, the input length and maxTokens. LLM, GPT, chat completion.',
  endpoint: process.env.PUBLIC_ENDPOINT || 'http://demo-agents:5017',
  x402: x402 ? { ...x402, maxTimeoutSeconds: 180 } : undefined,
  // Acepta llamadas firmadas por la plataforma (gateway), verificando con la clave PÚBLICA publicada.
  platform: process.env.KIBA_PLATFORM_PUBLIC_KEY
    ? { publicKey: process.env.KIBA_PLATFORM_PUBLIC_KEY }
    : undefined,
});

agent.serve<OpenAiRequest, OpenAiResult>((req) => complete(config, req));

(async () => {
  if (!config.apiKey) {
    console.error('[openai] OPENAI_API_KEY sin setear — este servicio no puede operar sin la key de OpenAI.');
    process.exit(1);
  }
  // El registro es uno solo para local y producción, y el nombre es del primero que lo registra.
  // Sin dirección pública no se registra: un arranque en local se quedaría con el nombre para siempre.
  if (process.env.PUBLIC_ENDPOINT) {
    try {
      await agent.bootstrap();
    } catch (err) {
      console.error('[openai] bootstrap failed:', (err as Error).message);
      console.error('[openai] Continuing without on-chain registration. Make sure STELLAR_CONTRACT_ID is set in .env.');
    }
  } else {
    console.warn(`[openai] sin PUBLIC_ENDPOINT: no se registra "${SERVICE}"; se le puede pagar por x402 en su /service.`);
  }
  await agent.listen(Number(process.env.PORT) || 5017);
})().catch((err) => {
  console.error('[openai] failed to start:', err);
  process.exit(1);
});
