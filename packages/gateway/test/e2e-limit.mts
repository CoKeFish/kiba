/**
 * Un asistente en bucle contra un gateway desplegado: la demostración del límite diario.
 *
 * Con una API key llama una y otra vez a un servicio de pago por la ruta real `POST /v1/call`,
 * como un asistente que se quedó repitiendo la misma llamada, hasta que Kiba lo detiene. Deja el
 * registro de cada llamada con el saldo de la cuenta y, al final, comprueba que el rechazo no
 * cobró nada y que lo gastado en el día no pasa del límite.
 *
 * No monta nada ni necesita claves de Stellar: solo la API key de la cuenta, que no se imprime.
 * El límite diario se fija antes, en el panel (Facturación), porque con una API key no se puede.
 *
 * Uso, desde packages/gateway (PowerShell, con la API key copiada en el portapapeles):
 *   $env:KIBA_API_KEY = Get-Clipboard; node --import tsx test/e2e-limit.mts
 *
 * Variables:
 *   KIBA_GATEWAY   a qué gateway llama (por defecto https://api.kiba.tools)
 *   KIBA_SERVICE   servicio de pago (por defecto world-clock, que cobra por zona)
 *   KIBA_PAYLOAD   JSON con lo que se le envía (por defecto 10 zonas: 0,005 USD por llamada)
 *   MAX_SPEND_USD  no empieza si al día le queda más cupo que esto (por defecto 0.25)
 *   MAX_CALLS      tope de llamadas del bucle, por si nada lo detiene (por defecto 60)
 *   KIBA_LOG_FILE  si se pasa, todo lo que se imprime queda también en ese archivo (UTF-8)
 */
import { appendFileSync } from 'node:fs';

const GATEWAY = (process.env.KIBA_GATEWAY ?? 'https://api.kiba.tools').replace(/\/+$/, '');
const KEY = (process.env.KIBA_API_KEY ?? '').trim();
const SERVICE = process.env.KIBA_SERVICE ?? 'world-clock';
const PAYLOAD: unknown = process.env.KIBA_PAYLOAD
  ? JSON.parse(process.env.KIBA_PAYLOAD)
  : {
      zones: [
        'America/Bogota',
        'America/New_York',
        'Europe/London',
        'Asia/Tokyo',
        'Europe/Madrid',
        'America/Sao_Paulo',
        'America/Mexico_City',
        'Australia/Sydney',
        'Asia/Dubai',
        'Africa/Lagos',
      ],
    };
const MAX_SPEND_USD = Number(process.env.MAX_SPEND_USD ?? '0.25');
const MAX_CALLS = Number(process.env.MAX_CALLS ?? '60');
/** Intentos de más después del primer rechazo: tienen que rechazarse todos sin cobrar. */
const AFTER_STOP = 3;
const BASE = 10_000_000; // unidades base por USD

const LOG_FILE = process.env.KIBA_LOG_FILE;

const usd = (baseUnits: number) => `${(baseUnits / BASE).toFixed(7)} USD`;
/** Imprime y, si se pidió, deja la misma línea en el archivo de registro. */
const say = (text = '') => {
  console.log(text);
  if (LOG_FILE) appendFileSync(LOG_FILE, `${text}\n`, 'utf8');
};
const log = (line: string) => say(`${new Date().toISOString()}  ${line}`);
const stop = (why: string): never => {
  say(`\nNo se puede correr: ${why}`);
  process.exit(2);
};

if (!KEY) stop('falta KIBA_API_KEY (la API key de la cuenta; no se imprime).');
if (!(MAX_SPEND_USD > 0) || !(MAX_CALLS > 0)) stop('MAX_SPEND_USD y MAX_CALLS tienen que ser mayores que 0.');

async function api(method: string, route: string, body?: unknown) {
  const started = Date.now();
  const r = await fetch(`${GATEWAY}${route}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000),
  });
  let data: any = {};
  try {
    data = await r.json();
  } catch {
    /* respuesta sin JSON */
  }
  return { status: r.status, data, ms: Date.now() - started };
}

let failed = 0;
const results: string[] = [];
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  const line = `${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`;
  results.push(line);
  log(line);
}

const daily = async () => {
  const r = await api('GET', '/v1/limits');
  return { status: r.status, mode: r.data.mode as string | undefined, ...(r.data.daily ?? {}) };
};
/** Todo lo que la cuenta tiene para pagar: créditos más depósito, en unidades base. */
const balance = async () => {
  const r = await api('GET', '/v1/balance');
  if (r.status !== 200 || typeof r.data.total_base_units !== 'number') stop(`GET /v1/balance respondió HTTP ${r.status}`);
  return { total: r.data.total_base_units as number, credits: r.data.balance_base_units as number, deposit: r.data.wallet_base_units as number };
};

// ─── Antes ──────────────────────────────────────────────────────────────────

say(`Límite diario: un asistente en bucle contra ${GATEWAY}`);
say(`Servicio: ${SERVICE} · carga: ${JSON.stringify(PAYLOAD)}\n`);

const health = await fetch(`${GATEWAY}/health`, { signal: AbortSignal.timeout(30_000) })
  .then((r) => r.json() as Promise<{ commit?: string; startedAt?: string }>)
  .catch(() => ({}) as { commit?: string; startedAt?: string });
log(`gateway: commit ${health.commit ?? 'sin dato'}, arrancado ${health.startedAt ?? 'sin dato'}`);

const before = await daily();
if (before.status === 401) stop('la API key no es válida para este gateway.');
if (before.status === 404) stop('este gateway no tiene GET /v1/limits: el límite diario todavía no está desplegado ahí.');
if (before.status !== 200) stop(`GET /v1/limits respondió HTTP ${before.status}`);
const resets = new Date(before.resets_at * 1000).toISOString();
log(
  `límite diario: ${usd(before.limit_base_units)}${before.is_default ? ' (el valor por defecto)' : ''} · gastado hoy: ${usd(before.spent_base_units)} · queda: ${usd(before.remaining_base_units)} · se renueva: ${resets}`,
);
check('el límite diario está encendido en este gateway', before.mode === 'enforce', `modo ${before.mode}`);

if (before.remaining_base_units > MAX_SPEND_USD * BASE) {
  stop(
    `al día le quedan ${usd(before.remaining_base_units)} de cupo y este bucle gastaría hasta ahí. ` +
      `Fija un límite diario más bajo en el panel (Facturación) o sube MAX_SPEND_USD (hoy ${MAX_SPEND_USD}).`,
  );
}

const balBefore = await balance();
log(`saldo antes: ${usd(balBefore.total)} (créditos ${usd(balBefore.credits)}, depósito ${usd(balBefore.deposit)})`);

// ─── El asistente intenta subirse el límite ─────────────────────────────────

// Pide el doble, no el máximo: si la protección fallara, el daño queda acotado.
const askedUsd = Math.min(1000, Math.max(0.01, (before.limit_base_units * 2) / BASE));
const raise = await api('PUT', '/v1/limits', { daily_limit_usd: askedUsd });
const afterRaise = await daily();
check(
  `con la API key no se puede subir el límite (pidió ${askedUsd} USD)`,
  raise.status === 403 && raise.data.code === 'session_required' && afterRaise.limit_base_units === before.limit_base_units,
  `HTTP ${raise.status} ${raise.data.code ?? ''}; el límite sigue en ${usd(afterRaise.limit_base_units ?? -1)}`,
);
if (afterRaise.limit_base_units !== before.limit_base_units) {
  stop('el límite cambió con una API key. No se sigue con el bucle: hay que volver a fijarlo en el panel.');
}

// ─── El bucle ───────────────────────────────────────────────────────────────

type Attempt = { n: number; status: number; code?: string; charged: number; total: number; ms: number };
const attempts: Attempt[] = [];
let stoppedAt = 0;
let stopBody: any = null;
let errorsInARow = 0;

say();
for (let n = 1; n <= MAX_CALLS; n++) {
  const r = await api('POST', '/v1/call', { service: SERVICE, payload: PAYLOAD });
  const total = (await balance()).total;
  const charged = r.status === 200 ? Number(r.data.cost?.lamports ?? 0) : 0;
  attempts.push({ n, status: r.status, code: r.data.code, charged, total, ms: r.ms });

  if (r.status === 200) {
    errorsInARow = 0;
    log(`llamada ${String(n).padStart(2)}: pasó (${r.data.status ?? 'done'}) · cobrado ${usd(charged)} · saldo ${usd(total)} · ${r.ms} ms`);
  } else if (r.status === 429) {
    if (!stoppedAt) {
      stoppedAt = n;
      stopBody = r.data;
    }
    log(`llamada ${String(n).padStart(2)}: RECHAZADA, HTTP 429 ${r.data.code} · cobrado ${usd(0)} · saldo ${usd(total)} · ${r.ms} ms`);
    if (n === stoppedAt) log(`             lo que lee el asistente: «${r.data.error}»`);
    if (n >= stoppedAt + AFTER_STOP) break;
  } else {
    errorsInARow++;
    log(`llamada ${String(n).padStart(2)}: falló, HTTP ${r.status} «${String(r.data.error ?? '').slice(0, 160)}» · saldo ${usd(total)} · ${r.ms} ms`);
    if (errorsInARow >= 3) stop('tres fallos seguidos que no son del límite; se detiene para no insistir.');
  }
}
say();

// ─── Después ────────────────────────────────────────────────────────────────

const passed = attempts.filter((a) => a.status === 200);
const rejected = attempts.filter((a) => a.status === 429);
const charged = passed.reduce((sum, a) => sum + a.charged, 0);
const after = await daily();
const balAfter = await balance();
const lastPassedTotal = passed.length ? passed[passed.length - 1].total : balBefore.total;

log(`pasaron ${passed.length} llamadas, se rechazaron ${rejected.length}; cobrado en total ${usd(charged)}`);
log(`límite diario: ${usd(after.limit_base_units)} · gastado hoy: ${usd(after.spent_base_units)} · queda: ${usd(after.remaining_base_units)}`);
log(`saldo después: ${usd(balAfter.total)} (créditos ${usd(balAfter.credits)}, depósito ${usd(balAfter.deposit)})`);
say();

check('el bucle se detuvo: Kiba rechazó la llamada siguiente', stoppedAt > 0, stoppedAt ? `en la llamada ${stoppedAt}` : `ninguna de ${attempts.length} se rechazó`);
check(
  `después del primer rechazo no volvió a pasar ninguna (${AFTER_STOP} intentos más)`,
  stoppedAt > 0 && attempts.slice(stoppedAt - 1).every((a) => a.status === 429) && rejected.length === AFTER_STOP + 1,
  `${rejected.length} rechazos seguidos`,
);
check(
  'el rechazo dice el motivo, cuánto queda y cuándo se renueva',
  stopBody?.code === 'daily_limit_reached' &&
    stopBody.limitUsd === after.limit_usd &&
    stopBody.remainingUsd < stopBody.priceUsd &&
    stopBody.resetsAt > Date.now() / 1000 &&
    stopBody.retryAt === stopBody.resetsAt,
  stopBody ? `${stopBody.code}; queda ${stopBody.remainingUsd} USD, la llamada cuesta ${stopBody.priceUsd} USD, se renueva ${new Date(stopBody.resetsAt * 1000).toISOString()}` : 'sin rechazo',
);
check(
  'sin cobro extra: el saldo no bajó en ninguna llamada rechazada',
  rejected.length > 0 && rejected.every((a) => a.total === lastPassedTotal) && balAfter.total === lastPassedTotal,
  `saldo tras la última que pasó ${usd(lastPassedTotal)}; al final ${usd(balAfter.total)}`,
);
check(
  'el saldo bajó exactamente lo cobrado por las llamadas que pasaron',
  balBefore.total - balAfter.total === charged,
  `bajó ${usd(balBefore.total - balAfter.total)}; cobrado ${usd(charged)}`,
);
check(
  'lo gastado hoy subió exactamente lo cobrado',
  after.spent_base_units - before.spent_base_units === charged,
  `subió ${usd(after.spent_base_units - before.spent_base_units)}`,
);
check(
  'lo gastado hoy no pasa del límite diario',
  after.spent_base_units <= after.limit_base_units,
  `${usd(after.spent_base_units)} de ${usd(after.limit_base_units)}`,
);

const txs = await api('GET', '/v1/transactions?limit=100');
if (txs.status === 200 && Array.isArray(txs.data)) {
  const mine = (txs.data as Array<{ service?: string; type?: string; amount_lamports?: number; created_at?: string | number }>)
    .filter((t) => t.service === SERVICE)
    .slice(0, passed.length);
  log(`últimos movimientos de ${SERVICE} en la cuenta: ${mine.length} (${mine.map((t) => `${t.type} ${usd(Number(t.amount_lamports ?? 0))}`).slice(0, 3).join('; ')}${mine.length > 3 ? '; …' : ''})`);
}

say(`\n${failed === 0 ? 'TODO BIEN' : `FALLARON ${failed}`}: ${results.length - failed} de ${results.length} comprobaciones.`);
say('Si la cuenta tuvo otra actividad mientras corría el bucle, las comprobaciones de saldo pueden no cuadrar: hay que repetirlo sin nada más corriendo.');
process.exit(failed === 0 ? 0 : 1);
