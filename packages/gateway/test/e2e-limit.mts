/**
 * Un asistente en bucle contra un gateway desplegado: la demostración del límite diario, del
 * límite propio de cada conexión y del botón de detener.
 *
 * Con una API key llama una y otra vez a un servicio de pago por la ruta real `POST /v1/call`,
 * como un asistente que se quedó repitiendo la misma llamada, hasta que Kiba lo detiene. Deja el
 * registro de cada llamada con el saldo de la cuenta y, al final, comprueba que el rechazo no
 * cobró nada y que lo gastado en el día no pasa del límite.
 *
 * Mira solo qué lo va a frenar y lo comprueba:
 *   - Si la API key tiene límite propio y le queda menos que a la cuenta, tiene que frenarla el
 *     suyo: el rechazo nombra la conexión y trae sus cifras. Para ver dos conexiones con límites
 *     distintos se corre dos veces, una con cada API key: cada una se detiene en el suyo.
 *   - Si no, la frena el límite de la cuenta, como en la primera versión.
 *   - Si la persona detuvo el gasto desde el panel, ninguna llamada de pago pasa: hace unos
 *     intentos, comprueba que todos se rechazan sin cobrar y que la API key no puede reanudarlo.
 *
 * No monta nada ni necesita claves de Stellar: solo la API key de la cuenta, que no se imprime.
 * Los límites se fijan antes, en el panel (Límites), porque con una API key no se puede.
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

/** La conexión que hace la pregunta, como la devuelve /v1/limits (con una API key solo se ve la propia). */
type Own = { id: string; kind: string; name: string; limit_base_units: number | null; spent_base_units: number; remaining_base_units: number | null };
const daily = async () => {
  const r = await api('GET', '/v1/limits');
  const own = ((r.data.connections ?? []) as Array<Own & { current?: boolean }>).find((c) => c.current) ?? null;
  return { status: r.status, mode: r.data.mode as string | undefined, stopped: r.data.spending?.stopped === true, own: own as Own | null, ...(r.data.daily ?? {}) };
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

// La conexión con la que llama este bucle y su límite propio, si tiene.
const own: Own | null = before.own;
const ownLimited = own !== null && own.limit_base_units !== null;
if (own) {
  log(
    `conexión: «${own.name}» (${own.kind === 'assistant' ? 'asistente' : 'API key'}) · ` +
      (ownLimited
        ? `límite propio: ${usd(own.limit_base_units!)} · gastado hoy: ${usd(own.spent_base_units)} · queda: ${usd(own.remaining_base_units ?? 0)}`
        : `sin límite propio: solo la frena el de la cuenta · gastado hoy: ${usd(own.spent_base_units)}`),
  );
} else {
  log('conexión: este gateway no informa de la conexión (todavía no tiene límites por conexión): solo cuenta el límite de la cuenta');
}
/** Qué límite tiene que frenar el bucle: el propio de la conexión si le queda menos que a la cuenta. */
const expected: 'connection' | 'account' = ownLimited && own!.remaining_base_units! <= before.remaining_base_units ? 'connection' : 'account';
const room: number = expected === 'connection' ? own!.remaining_base_units! : before.remaining_base_units;
log(`lo que tiene que frenar este bucle: el límite ${expected === 'connection' ? `propio de «${own!.name}»` : 'de la cuenta'} (le quedan ${usd(room)})`);

const balBefore = await balance();
log(`saldo antes: ${usd(balBefore.total)} (créditos ${usd(balBefore.credits)}, depósito ${usd(balBefore.deposit)})`);

// ─── La persona detuvo el gasto ──────────────────────────────────────────────────────────────

if (before.stopped) {
  log('la cuenta tiene el gasto DETENIDO desde el panel: ninguna llamada de pago tiene que pasar');
  say();
  const tries: { status: number; code?: string; total: number }[] = [];
  for (let n = 1; n <= AFTER_STOP; n++) {
    const r = await api('POST', '/v1/call', { service: SERVICE, payload: PAYLOAD });
    const total = (await balance()).total;
    tries.push({ status: r.status, code: r.data.code, total });
    log(`llamada ${String(n).padStart(2)}: ${r.status === 403 ? 'RECHAZADA' : 'respondió'}, HTTP ${r.status} ${r.data.code ?? ''} · saldo ${usd(total)} · ${r.ms} ms`);
    if (n === 1) log(`             lo que lee el asistente: «${r.data.error}»`);
  }
  say();
  // Reanudar no cambia nada si la protección falla estando ya detenida: se puede intentar sin riesgo.
  const resume = await api('POST', '/v1/limits/resume');
  const afterResume = await daily();
  const oneMore = await api('POST', '/v1/call', { service: SERVICE, payload: PAYLOAD });
  const balStopped = await balance();
  const afterStopped = await daily();
  check(
    `con el gasto detenido, las ${AFTER_STOP} llamadas de pago se rechazan diciendo que está detenido`,
    tries.every((a) => a.status === 403 && a.code === 'spending_stopped'),
    tries.map((a) => `HTTP ${a.status} ${a.code ?? ''}`).join('; '),
  );
  check(
    'con la API key no se puede reanudar el gasto: sigue detenido y la llamada siguiente tampoco pasa',
    resume.status === 403 && resume.data.code === 'session_required' && afterResume.stopped && oneMore.status === 403 && oneMore.data.code === 'spending_stopped',
    `reanudar: HTTP ${resume.status} ${resume.data.code ?? ''}; la llamada siguiente: HTTP ${oneMore.status} ${oneMore.data.code ?? ''}`,
  );
  check(
    'sin cobro: el saldo y lo gastado hoy no se movieron',
    balStopped.total === balBefore.total && tries.every((a) => a.total === balBefore.total) && afterStopped.spent_base_units === before.spent_base_units,
    `saldo antes ${usd(balBefore.total)}, después ${usd(balStopped.total)}; gastado hoy ${usd(afterStopped.spent_base_units)}`,
  );
  say(`\n${failed === 0 ? 'TODO BIEN' : `FALLARON ${failed}`}: ${results.length - failed} de ${results.length} comprobaciones.`);
  say('Para ver que vuelve a pagar: reanuda el gasto en el panel (Límites) y corre el bucle otra vez.');
  process.exit(failed === 0 ? 0 : 1);
}

if (room > MAX_SPEND_USD * BASE) {
  stop(
    `a este bucle le quedan ${usd(room)} de cupo y gastaría hasta ahí. ` +
      `Fija un límite más bajo en el panel (Límites) o sube MAX_SPEND_USD (hoy ${MAX_SPEND_USD}).`,
  );
}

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

// Y el suyo propio: una conexión no puede cambiar su límite. Pide el doble, por lo mismo.
if (ownLimited) {
  const askedOwnUsd = Math.min(afterRaise.limit_base_units / BASE, Math.max(0.01, (own!.limit_base_units! * 2) / BASE));
  const raiseOwn = await api('PUT', `/v1/limits/connections/${encodeURIComponent(own!.id)}`, { daily_limit_usd: askedOwnUsd });
  const ownAfterRaise = (await daily()).own;
  check(
    `con la API key no se puede subir el límite propio de la conexión (pidió ${askedOwnUsd} USD)`,
    raiseOwn.status === 403 && raiseOwn.data.code === 'session_required' && ownAfterRaise?.limit_base_units === own!.limit_base_units,
    `HTTP ${raiseOwn.status} ${raiseOwn.data.code ?? ''}; su límite sigue en ${usd(ownAfterRaise?.limit_base_units ?? -1)}`,
  );
  if (ownAfterRaise?.limit_base_units !== own!.limit_base_units) {
    stop('el límite de la conexión cambió con una API key. No se sigue con el bucle: hay que volver a fijarlo en el panel.');
  }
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
const ownAfter: Own | null = after.own;
if (ownAfter) {
  log(`conexión «${ownAfter.name}»: gastado hoy ${usd(ownAfter.spent_base_units)}${ownAfter.limit_base_units !== null ? ` de ${usd(ownAfter.limit_base_units)}` : ' (sin límite propio)'}`);
}
if (expected === 'connection') {
  check(
    `lo frenó el límite propio de «${own!.name}», no el de la cuenta: el rechazo nombra la conexión`,
    stopBody?.limitedBy === 'connection' && stopBody.connection?.id === own!.id && String(stopBody.error ?? '').includes(stopBody.connection?.name ?? '\u0000'),
    stopBody ? `frenó: ${stopBody.limitedBy}; conexión: «${stopBody.connection?.name ?? ''}»` : 'sin rechazo',
  );
  check(
    'lo gastado hoy por la conexión subió exactamente lo cobrado y no pasa de su límite',
    ownAfter !== null && ownAfter.spent_base_units <= ownAfter.limit_base_units! && ownAfter.spent_base_units - own!.spent_base_units === charged,
    ownAfter ? `conexión ${usd(ownAfter.spent_base_units)} de ${usd(ownAfter.limit_base_units ?? -1)}; a la cuenta le quedan ${usd(after.remaining_base_units)}` : 'sin dato de la conexión',
  );
} else if (own) {
  check('lo frenó el límite de la cuenta', stopBody?.limitedBy === 'account', stopBody ? `frenó: ${stopBody.limitedBy}` : 'sin rechazo');
}
/** Los números del rechazo son del límite que frenó. */
const stoppingLimitUsd = expected === 'connection' ? (ownAfter?.limit_base_units ?? -1) / BASE : after.limit_usd;
check(
  'el rechazo dice el motivo, cuánto queda y cuándo se renueva',
  stopBody?.code === 'daily_limit_reached' &&
    stopBody.limitUsd === stoppingLimitUsd &&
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
