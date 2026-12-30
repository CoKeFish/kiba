/**
 * Servicios de pago de prueba, para las baterías que hacen llamadas de punta a punta: un servicio
 * del catálogo de Kiba (descubrimiento, cotización con 402 y llamada firmada) y una API externa
 * que cobra con x402. Cotizan y responden como los reales; solo la cadena está fuera (el pago a la
 * API externa lo firma un esquema simulado).
 *
 * Quien lo importa ya importó './_setup-env' (y './_setup-limits-env' si usa el depósito).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements, SchemeNetworkClient } from '@x402/core/types';
import { USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { PLATFORM_CERT_HEADER } from 'kiba-sdk';
import { setX402Scheme, X402_NETWORK } from '../src/x402';

export const PAY_TO = 'GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVPEQOTDN64VJBDQBYX';
/** La wallet dueña de cada servicio en el registro. No es la que cobra: un servicio puede cobrar con otra. */
export const OWNER_WALLET = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57';
const nowS = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FakeService {
  /** Lo que cotiza, tal cual viaja en `amount` (los servicios reales mandan un entero en texto). */
  amount: unknown;
  behave?: 'ok' | 'fail';
  delayMs?: number;
  /** Lo que el servicio hace mientras sirve (por ejemplo, pagarle a otro servicio). */
  serve?: (callId: string | undefined) => Promise<unknown>;
}

export interface PaidServices {
  /** Los servicios del catálogo que existen ahora: nombre → cómo cotiza y responde. */
  services: Map<string, FakeService>;
  /** Llamadas firmadas que llegaron a un servicio: las que Kiba de verdad mandó a servir. */
  served: Array<{ service: string; callId?: string }>;
  /** La API externa de pago. */
  seller: {
    base: string;
    /** Precio en unidades base. */
    price: unknown;
    onPaid: 'settle' | 'fail';
    /** Cuántas veces recibió un pago. */
    paid: number;
  };
  /** Deja todo como al empezar (entre pruebas). */
  reset(): void;
  stop(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });
}
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>): Promise<[Server, string]> {
  const server = createServer((req, res) => void handler(req, res).catch((err) => json(res, 500, { error: (err as Error).message })));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

/** Arranca los servicios de prueba y apunta el gateway a ellos. Hay que llamar a `stop()` al final. */
export async function startPaidServices(): Promise<PaidServices> {
  // Los servidores de prueba escuchan en 127.0.0.1 por http: hay que abrir el guardián de URLs.
  process.env.X402_ALLOW_HTTP = '1';
  process.env.X402_ALLOW_PRIVATE = '1';
  // Nada de cadena: ni pago por llamada ni retención de ganancias.
  process.env.PER_CALL_FUND = '0';
  process.env.RETENTION = '0';

  const services = new Map<string, FakeService>();
  const served: Array<{ service: string; callId?: string }> = [];
  let quotes = 0;
  let agentBase = '';

  const [agent, base] = await listen(async (req, res) => {
    await readBody(req);
    const url = req.url ?? '';
    const discover = /^\/agents\/([^/]+)$/.exec(url);
    if (req.method === 'GET' && discover) {
      const name = decodeURIComponent(discover[1]);
      if (!services.has(name)) return json(res, 404, { error: 'not found' });
      return json(res, 200, {
        service: name,
        pricePerCall: 0.01,
        description: 'servicio de prueba',
        endpoint: `${agentBase}/svc/${name}`,
        ownerWallet: OWNER_WALLET,
        acceptedToken: 'USDC',
      });
    }
    const call = /^\/svc\/([^/]+)\/service$/.exec(url);
    if (req.method === 'POST' && call) {
      const name = decodeURIComponent(call[1]);
      const svc = services.get(name);
      if (!svc) return json(res, 404, { error: 'not found' });
      if (!req.headers[PLATFORM_CERT_HEADER.toLowerCase()]) {
        // Sin certificado de llamada es la pregunta del precio: responde 402 con la cotización.
        return json(res, 402, { amount: svc.amount, payTo: PAY_TO, asset: 'USDC', service: name, nonce: String(++quotes), expiresAt: nowS() + 300 });
      }
      const callId = typeof req.headers['x-kiba-call-id'] === 'string' ? req.headers['x-kiba-call-id'] : undefined;
      served.push({ service: name, callId });
      if (svc.delayMs) await sleep(svc.delayMs);
      if (svc.behave === 'fail') return json(res, 500, { error: 'el servicio falló' });
      try {
        return json(res, 200, svc.serve ? await svc.serve(callId) : { ok: true, service: name });
      } catch (err) {
        return json(res, 500, { error: (err as Error).message });
      }
    }
    json(res, 404, { error: 'not found' });
  });
  agentBase = base;
  // El gateway pregunta por cada servicio a esta dirección (no hay registro on-chain en pruebas).
  process.env.KIBA_DISCOVERY_URL = agentBase;

  const seller: PaidServices['seller'] = { base: '', price: '100000', onPaid: 'settle', paid: 0 };
  // Esquema de pago simulado: firma «algo» sin tocar la cadena.
  const fakeScheme: SchemeNetworkClient = {
    scheme: 'exact',
    async createPaymentPayload(x402Version) {
      return { x402Version, payload: { transaction: 'AAAA-fake-xdr' } };
    },
  };
  setX402Scheme(() => fakeScheme);
  const [sellerServer, sellerBase] = await listen(async (req, res) => {
    await readBody(req);
    const sig = req.headers['payment-signature'];
    if (!sig) {
      const accepts = [
        { scheme: 'exact', network: X402_NETWORK, asset: USDC_TESTNET_ADDRESS, amount: seller.price, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} },
      ] as unknown as PaymentRequirements[];
      const required = { x402Version: 2, resource: { url: `${seller.base}${req.url}`, description: 'test' }, accepts };
      return json(res, 402, { error: 'payment required' }, { 'payment-required': encodePaymentRequiredHeader(required) });
    }
    seller.paid++;
    if (seller.onPaid === 'fail') return json(res, 500, { error: 'boom' });
    const payload = decodePaymentSignatureHeader(String(sig));
    json(res, 200, { ok: true, paidFor: req.url }, {
      'payment-response': encodePaymentResponseHeader({ success: true, transaction: 'deadbeef'.repeat(8), network: payload.accepted.network, payer: 'GPAYER' }),
    });
  });
  seller.base = sellerBase;

  return {
    services,
    served,
    seller,
    reset() {
      services.clear();
      served.length = 0;
      seller.price = '100000';
      seller.onPaid = 'settle';
      seller.paid = 0;
    },
    async stop() {
      setX402Scheme(null);
      for (const s of [agent, sellerServer]) await new Promise<void>((r) => s.close(() => r()));
    },
  };
}
