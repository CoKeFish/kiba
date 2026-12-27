#!/usr/bin/env node
/**
 * kiba-mcp
 *
 * MCP server que conecta cualquier LLM agent (Claude Code, Cursor, etc.) al
 * marketplace Kiba.
 *
 * En el primer arranque, dispara OAuth 2.0 con PKCE — abre el browser del
 * usuario, recibe el token cuando autoriza, lo persiste en disco. De ahí en
 * adelante, las tools list_agents y call usan ese token automáticamente.
 *
 * Cero API keys. Cero copy-paste. UX tipo Notion/Linear MCP.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import open from 'open';

const GATEWAY_URL = process.env.KIBA_URL || 'https://api.kiba.tools';
const TOKEN_PATH = process.env.KIBA_TOKEN_PATH || join(homedir(), '.config', 'kiba', 'token.json');
const CLIENT_NAME = process.env.KIBA_CLIENT_NAME || 'kiba-mcp';
// Headless / CI / server-side: si KIBA_API_KEY está seteado, lo usamos
// como bearer y saltamos el OAuth flow entero. El gateway acepta tanto tokens
// OAuth como API keys (sk_live_…) en el mismo header Authorization.
const API_KEY = process.env.KIBA_API_KEY;

// ─── Token persistence ─────────────────────────────────────────

interface SavedToken {
  access_token: string;
  expires_at: number;
  saved_at: number;
}

function loadToken(): SavedToken | null {
  if (!existsSync(TOKEN_PATH)) return null;
  try {
    const data = JSON.parse(readFileSync(TOKEN_PATH, 'utf8')) as SavedToken;
    if (data.expires_at < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function saveToken(token: { access_token: string; expires_in: number }) {
  mkdirSync(dirname(TOKEN_PATH), { recursive: true });
  const data: SavedToken = {
    access_token: token.access_token,
    expires_at: Math.floor(Date.now() / 1000) + token.expires_in,
    saved_at: Math.floor(Date.now() / 1000),
  };
  writeFileSync(TOKEN_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ─── PKCE helpers ──────────────────────────────────────────────

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// ─── OAuth flow ────────────────────────────────────────────────

async function authorize(): Promise<string> {
  const { verifier, challenge } = generatePkce();

  // Levantar local server para recibir callback
  const port = 49152 + Math.floor(Math.random() * 1000);
  const redirectUri = `http://localhost:${port}/callback`;

  const codePromise = new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      if (!req.url) return;
      const url = new URL(req.url, redirectUri);
      const code = url.searchParams.get('code');

      if (code) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html><html><head><title>Autorizado</title>
          <style>body{background:#111111;color:#ffffff;font-family:Poppins,system-ui,sans-serif;text-align:center;padding:80px 20px;line-height:1.5}h1{font-family:"Space Grotesk",system-ui,sans-serif;font-size:40px;letter-spacing:-.04em;margin:0 0 12px;color:#4fb94f}a{color:#8ec8e0}.dim{color:rgba(255,255,255,.74)}</style>
          </head><body>
          <h1>✓ Autorizado</h1>
          <p>Tu agente IA ahora puede usar Kiba.</p>
          <p class="dim">Puedes cerrar esta pestaña.</p>
          </body></html>`);
        server.close();
        resolve(code);
      } else {
        res.writeHead(400);
        res.end('Missing code');
      }
    });

    server.on('error', reject);
    server.listen(port, () => {
      // Browser
      const authUrl = new URL(`${GATEWAY_URL}/auth/connect`);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('client_name', CLIENT_NAME);

      console.error(`\n[kiba] Autorización requerida.`);
      console.error(`[kiba] Abriendo browser: ${authUrl.toString()}\n`);
      console.error(`[kiba] Si no abre automáticamente, copia el link a tu browser.\n`);

      open(authUrl.toString()).catch(() => {/* user opens manually */});
    });

    setTimeout(() => {
      server.close();
      reject(new Error('Authorization timeout (5 min)'));
    }, 5 * 60 * 1000);
  });

  const code = await codePromise;

  // Intercambia code por token
  const tokenResp = await axios.post(`${GATEWAY_URL}/oauth/token`, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
  });

  saveToken(tokenResp.data);
  console.error('[kiba] ✓ Token guardado en', TOKEN_PATH, '\n');
  return tokenResp.data.access_token;
}

async function getValidToken(): Promise<string> {
  if (API_KEY) return API_KEY;
  const saved = loadToken();
  if (saved) return saved.access_token;
  return await authorize();
}

// ─── HTTP wrappers ─────────────────────────────────────────────

// El gateway responde 4xx/5xx con { error } y la causa real ("sitio bloqueado o
// inaccesible…", "página sin contenido…", saldo insuficiente…): eso es lo que el
// modelo debe ver, no el "Request failed with status code 500" de axios.
function gatewayError(err: unknown): Error {
  if (axios.isAxiosError(err)) {
    const detail = (err.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof detail === 'string' && detail) return new Error(detail);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Le dice al gateway que este conector sabe preguntar si un servicio sirvió (`ratingPrompt`). Va
 * en una cabecera y no en el cuerpo: un gateway que no la conozca la ignora.
 */
const ASK_RATING = { 'X-Kiba-Ask-Rating': '1' };

async function gatewayGet(path: string): Promise<unknown> {
  const token = await getValidToken();
  try {
    const r = await axios.get(`${GATEWAY_URL}${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...ASK_RATING },
    });
    return r.data;
  } catch (err) {
    throw gatewayError(err);
  }
}

async function gatewayPost(path: string, body: unknown): Promise<unknown> {
  const token = await getValidToken();
  try {
    const r = await axios.post(`${GATEWAY_URL}${path}`, body, {
      headers: { Authorization: `Bearer ${token}`, ...ASK_RATING },
    });
    return r.data;
  } catch (err) {
    throw gatewayError(err);
  }
}

// ─── MCP server ────────────────────────────────────────────────

const server = new Server(
  { name: 'kiba', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'list_agents',
        description:
          'Descubre servicios del marketplace Kiba. Si pasas `query` (palabra clave o lenguaje natural en cualquier idioma), corre búsqueda híbrida (FTS5 keyword + semántica) y devuelve los servicios que corresponden a lo buscado. Sin `query` devuelve el catálogo. La lista ya viene ordenada por relevancia y reputación: primero los servicios con historia, después los nuevos y al final los que terminaron mal para sus clientes; y solo trae servicios cuya dirección pasó la prueba de entrada de Kiba (responde y acepta las llamadas de Kiba). Cada servicio trae service, endpoint, descripción, pricePerCall y stats. Cada servicio de Kiba trae además `reputation`, su perfil de confianza: `score` (de 0 a 1) es la probabilidad, calculada con cautela, de que una llamada pagada salga bien, y es el producto de tres partes que vienen separadas: `reliability` (responde bien), `usefulness` (quienes pagaron lo calificaron útil) y `noClaim` (no termina en reembolso). `reliability.floor` es el valor que Kiba publicó en Stellar 8004 al cerrar la última semana (`reliability.attested: true`, con su transacción en `reliability.attestation`); `reliability.measured` es lo que Kiba lleva medido hasta hoy, que entra al puntaje en el siguiente cierre. `state: "new"` significa que todavía tiene muy pocas llamadas pagadas para juzgarlo; `"unrated"`, que aún no tiene puntaje. `reputation.lowQuality: true` avisa que más de la mitad de sus llamadas recientes fallaron o se reembolsaron: evítalo si hay otra opción. `reputation.publisher.verified: true` es el badge «Publicador verificado»: Kiba verificó a quien lo publica. Para elegir entre servicios parecidos, prefiere el de mayor `reputation.score`.',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'Texto libre. Ejemplos: "translate text to spanish", "auditar smart contract", "yield farming".',
            },
          },
        },
      },
      {
        name: 'call_agent',
        description:
          'Llama un servicio especializado en el marketplace. El gateway maneja el pago automáticamente descontando del saldo del usuario. Devuelve el resultado del servicio más el costo y saldo restante. Todo resultado queda guardado en la cuenta (resultId + resultUrl). Si el servicio tarda, responde `status: "pending"` con un `resultId`: NO vuelvas a llamar (se cobraría otra vez); consulta get_result(resultId) en unos segundos o comparte resultUrl con el usuario. Si la respuesta trae `ratingPrompt`, termina tu mensaje haciéndole esa pregunta al usuario.',
        inputSchema: {
          type: 'object',
          properties: {
            service: {
              type: 'string',
              description: 'Identificador del servicio (ej. "yield-hunter", "risk-auditor")',
            },
            payload: {
              type: 'object',
              description: 'Payload JSON específico del servicio',
            },
          },
          required: ['service'],
        },
      },
      {
        name: 'call_url',
        description:
          'Llama una API externa que cobra con x402 (HTTP 402) en Stellar, aunque no esté en el catálogo de Kiba. Kiba lee la cotización del 402, paga en USDC desde el saldo del usuario y devuelve la respuesta de la API más el costo, el saldo restante y el enlace a la transacción en stellar.expert. Si la URL no cobra, devuelve la respuesta sin cobrar. Rechaza precios mayores a 1 USD salvo que el usuario autorice más con `maxUsd`. Úsala cuando el usuario te dé una URL que cobra por consulta; para los servicios del catálogo usa call_agent.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL https de la API.' },
            method: {
              type: 'string',
              enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
              description: 'Método HTTP. Por defecto GET, o POST si mandas body.',
            },
            body: { type: 'object', description: 'Cuerpo JSON para POST/PUT/PATCH.' },
            headers: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description: 'Cabeceras extra. Las de pago las pone Kiba.',
            },
            maxUsd: { type: 'number', description: 'Precio máximo autorizado para esta llamada, en USD (default 1).' },
          },
          required: ['url'],
        },
      },
      {
        name: 'get_result',
        description:
          'Recupera un resultado guardado de call_agent por su `resultId` (status pending | done | error). Si sigue pending, espera hasta ~25 s antes de responder; vuelve a consultar si aún no termina. Incluye resultUrl para verlo en la web de Kiba. Si trae `ratingPrompt`, termina tu mensaje haciéndole esa pregunta al usuario.',
        inputSchema: {
          type: 'object',
          properties: {
            resultId: { type: 'string', description: 'El resultId devuelto por call_agent (res_...).' },
          },
          required: ['resultId'],
        },
      },
      {
        name: 'search_media',
        description:
          'Busca archivos con licencia (imágenes, música, modelos 3D, documentos, fuentes tipográficas) en todos los catálogos de Kiba, gratis. Devuelve ítems con service, assetId, título, tipo, precio en USD, previewUrl y resumen de la licencia. Para comprar uno: call_agent(service, { assetId }); la respuesta trae el enlace de descarga y la licencia: un documento con el archivo (hash), los términos y el precio, cuya huella viaja en el pago en Stellar.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Qué buscas, en cualquier idioma (p.ej. "lofi beat", "fondo atardecer").' },
            type: { type: 'string', enum: ['image', 'audio', 'video', 'model', 'document', 'font', 'other'], description: 'Filtra por tipo de archivo.' },
            maxPriceUsd: { type: 'number', description: 'Precio máximo por ítem en USD.' },
            limit: { type: 'number', description: 'Máximo de ítems (default 20, max 50).' },
          },
          required: ['query'],
        },
      },
      {
        name: 'list_results',
        description:
          'Lista los resultados guardados más recientes de la cuenta (sin el contenido; usa get_result para verlo). Útil si una llamada se cortó y no tienes su resultId.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Máximo de resultados (default 20, max 200).' },
          },
        },
      },
      {
        name: 'get_balance',
        description:
          'Consulta el saldo del usuario en USD: lo que tiene para pagar servicios, ya descontado lo usado. Muéstraselo como un solo número.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'get_transactions',
        description: 'Devuelve las últimas transacciones del usuario en el marketplace.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'rate_service',
        description:
          'Califica un servicio que el usuario ya pagó: pulgar arriba ("up") o abajo ("down"), con un motivo. La calificación queda en Stellar 8004 firmada con la wallet del usuario, así que esta herramienta NO la envía: la deja pendiente y devuelve `signUrl`, un enlace que el usuario abre para firmarla (Kiba paga la comisión). Muéstrale el enlace y, cuando diga que firmó, confirma con get_rating(ratingId). Úsala solo con lo que diga el usuario: cuando conteste la pregunta de `ratingPrompt` (llega con el resultado de un servicio que aún no ha calificado) o cuando comente si un resultado le sirvió. Si no dijo el motivo, pregúntaselo en vez de suponerlo. Motivos con "up": accurate (respondió bien lo que pidió), fast (fue rápido), good_value (vale lo que cuesta). Con "down": wrong (la respuesta estaba mal), incomplete (quedó incompleta), slow (tardó demasiado), not_as_described (no hace lo que dice su descripción), overpriced (cuesta más de lo que vale). Se puede calificar cada servicio una vez cada 24 horas; cuenta la última.',
        inputSchema: {
          type: 'object',
          properties: {
            service: { type: 'string', description: 'Identificador del servicio, el mismo que se usó en call_agent.' },
            thumb: { type: 'string', enum: ['up', 'down'], description: '"up" si le sirvió, "down" si no.' },
            reason: {
              type: 'string',
              enum: ['accurate', 'fast', 'good_value', 'wrong', 'incomplete', 'slow', 'not_as_described', 'overpriced'],
              description: 'Motivo. Los tres primeros van con "up"; los demás, con "down".',
            },
          },
          required: ['service', 'thumb', 'reason'],
        },
      },
      {
        name: 'get_rating',
        description:
          'Consulta una calificación por su `ratingId`. `status` puede ser `needs_signature` (el usuario todavía no la firma; trae `signUrl`), `confirmed` (ya está en Stellar 8004; trae `txHash` y `explorerUrl` para comprobarla) o `expired` (pasaron 7 días sin firmarla).',
        inputSchema: {
          type: 'object',
          properties: {
            ratingId: { type: 'string', description: 'El ratingId devuelto por rate_service (rat_...).' },
          },
          required: ['ratingId'],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    switch (name) {
      case 'list_agents': {
        const { query } = (args ?? {}) as { query?: string };
        const path =
          typeof query === 'string' && query.trim().length > 0
            ? `/v1/agents?q=${encodeURIComponent(query.trim())}`
            : '/v1/agents';
        const data = await gatewayGet(path);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'call_agent': {
        const { service, payload } = (args ?? {}) as { service: string; payload?: unknown };
        if (!service) throw new Error('service required');
        // waitMs: el gateway devuelve `pending` + resultId antes de que el cliente MCP corte.
        const data = await gatewayPost('/v1/call', { service, payload: payload ?? {}, waitMs: 40_000 });
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'call_url': {
        const { url, method, body, headers, maxUsd } = (args ?? {}) as {
          url?: string;
          method?: string;
          body?: unknown;
          headers?: Record<string, string>;
          maxUsd?: number;
        };
        if (!url) throw new Error('url required');
        const data = await gatewayPost('/v1/x402/call', { url, method, body, headers, maxUsd });
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'get_result': {
        const { resultId } = (args ?? {}) as { resultId?: string };
        if (!resultId) throw new Error('resultId required');
        const data = await gatewayGet(`/v1/results/${encodeURIComponent(resultId)}?waitMs=25000`);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'search_media': {
        const { query, type, maxPriceUsd, limit } = (args ?? {}) as {
          query?: string;
          type?: string;
          maxPriceUsd?: number;
          limit?: number;
        };
        if (!query || !query.trim()) throw new Error('query required');
        const qs = new URLSearchParams({ q: query.trim() });
        if (type) qs.set('type', type);
        if (maxPriceUsd !== undefined) qs.set('maxPriceUsd', String(maxPriceUsd));
        if (limit !== undefined) qs.set('limit', String(limit));
        const data = await gatewayGet(`/v1/media/search?${qs.toString()}`);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'list_results': {
        const { limit } = (args ?? {}) as { limit?: number };
        const data = await gatewayGet(`/v1/results?limit=${Math.min(limit ?? 20, 200)}`);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'get_balance': {
        // Un solo saldo (regalo + wallet de pagos, ya descontado lo usado).
        const data = (await gatewayGet('/v1/balance')) as { total_usd?: number; balance_usd?: number };
        const balanceUsd = data.total_usd ?? data.balance_usd ?? 0;
        return { content: [{ type: 'text', text: JSON.stringify({ balanceUsd }, null, 2) }] };
      }
      case 'get_transactions': {
        const data = await gatewayGet('/v1/transactions');
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'rate_service': {
        const { service, thumb, reason } = (args ?? {}) as { service?: string; thumb?: string; reason?: string };
        if (!service) throw new Error('service required');
        if (!thumb) throw new Error('thumb required');
        if (!reason) throw new Error('reason required');
        // La calificación la firma el usuario con su wallet: el gateway la deja pendiente y
        // devuelve el enlace (signUrl) donde se firma.
        const data = await gatewayPost('/v1/ratings', { service, thumb, reason, source: 'connector' });
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      case 'get_rating': {
        const { ratingId } = (args ?? {}) as { ratingId?: string };
        if (!ratingId) throw new Error('ratingId required');
        const data = await gatewayGet(`/v1/ratings/${encodeURIComponent(ratingId)}`);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      }
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Error: ${msg}` }],
      isError: true,
    };
  }
});

// ─── Start ─────────────────────────────────────────────────────

const transport = new StdioServerTransport();
server.connect(transport).then(() => {
  console.error(`[kiba-mcp] connected to ${GATEWAY_URL}`);
});
