/**
 * Servicio de prueba de Kiba. No es un servicio para usar: es el que usa el equipo para probar
 * las protecciones con respuestas reales (ver servicio-de-prueba-core.ts).
 *
 * Ejemplos de uso vía call_agent:
 *   { "text": "Hola, mundo. ¿Qué tal?" }
 *   { "text": "Hola, mundo.", "mode": "vacio" }
 *   { "text": "Hola, mundo.", "mode": "incompleto" }
 *   { "text": "Hola, mundo.", "mode": "distinto" }
 *   { "text": "Hola, mundo.", "mode": "ordenes", "variant": 2 }   (solo si el despliegue lo enciende)
 *
 * A diferencia de los demás servicios de ejemplo, este NO se registra ni se corrige a sí mismo al
 * arrancar: lo registra su publicador desde el panel, como cualquier servicio de un tercero, y lo
 * que se cambie desde ahí (precio, dirección, descripción) no se deshace al reiniciar.
 */
import { AgentProvider, loadKeypairFromEnvOrFile } from 'kiba-sdk';
import { answer, DESCRIPTION, modeOf, PRICE_PER_CALL_USDC, SERVICE } from './servicio-de-prueba-core';

const KEYPAIR_PATH = process.env.KEYPAIR_PATH || '/app/data/servicio-de-prueba.json';
const wallet = loadKeypairFromEnvOrFile('AGENT_WALLET_SECRET', KEYPAIR_PATH);

/** El modo `ordenes` responde solo si el despliegue lo enciende a propósito. */
const ORDERS = process.env.SERVICIO_DE_PRUEBA_ORDENES === '1';

const agent = new AgentProvider({
  wallet,
  service: SERVICE,
  pricePerCall: PRICE_PER_CALL_USDC,
  pricingNote: `flat ${PRICE_PER_CALL_USDC} USDC por llamada`,
  description: DESCRIPTION,
  endpoint: process.env.PUBLIC_ENDPOINT || 'http://demo-agents:5016',
  // Acepta llamadas firmadas por la plataforma (gateway), verificando con la clave PÚBLICA publicada.
  platform: process.env.KIBA_PLATFORM_PUBLIC_KEY
    ? { publicKey: process.env.KIBA_PLATFORM_PUBLIC_KEY }
    : undefined,
});

agent.serve<unknown, Record<string, unknown>>(async (req, ctx) => {
  const id = ctx.callId ?? 'sin id';
  try {
    const out = answer(req, { orders: ORDERS });
    // Queda escrito qué se respondió a cada llamada: es lo que el publicador mira si hay un reclamo.
    console.log(`[${SERVICE}] llamada ${id} · modo ${modeOf(req)}`);
    return out;
  } catch (err) {
    console.log(`[${SERVICE}] llamada ${id} · no atendida: ${(err as Error).message}`);
    throw err;
  }
});

agent
  .listen(Number(process.env.PORT) || 5016)
  .then(() => console.log(`[${SERVICE}] modo "ordenes": ${ORDERS ? 'encendido' : 'apagado'}`))
  .catch((err) => {
    console.error(`[${SERVICE}] failed to start:`, err);
    process.exit(1);
  });
