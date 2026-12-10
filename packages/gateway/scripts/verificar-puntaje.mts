/**
 * Verifica el puntaje de confianza de un servicio de Kiba sin confiar en Kiba.
 *
 *   npx tsx scripts/verificar-puntaje.mts <servicio>        un servicio
 *   npx tsx scripts/verificar-puntaje.mts --todos           todos los que tienen puntaje
 *
 * Qué hace: pide a Kiba el informe público del servicio (los datos con los que dice haber
 * calculado el puntaje), vuelve a calcular el puntaje con la fórmula de este repositorio
 * (src/score.ts) y compara cada dato con lo que hay en Stellar: el contrato de uso, Stellar 8004
 * y las transacciones. No necesita claves, cuenta ni base de datos.
 *
 * Opciones:
 *   --api <url>         de dónde se pide el informe (por defecto https://api.kiba.tools)
 *   --red <nombre>      la red contra la que se compara (por defecto testnet)
 *   --rpc <url>         otro RPC de Soroban
 *   --horizon <url>     otro Horizon
 *   --reintentos <n>    si la cadena tiene datos más nuevos que el informe, cuántas veces volver a mirar (por defecto 0)
 *   --pausa <segundos>  cuánto esperar entre reintentos (por defecto 120)
 *   --json              imprime el resultado completo en JSON
 *
 * Código de salida: 0 coincide · 1 no coincide · 2 no se pudo verificar · 3 la cadena tiene datos
 * más nuevos que el informe (si pasados unos minutos sigue igual, cuenta como que no coincide).
 */
import { KNOWN_NETWORKS, StellarVerifyChain } from '../src/verify-chain';
import { verifyReport, type CheckGroup, type CheckStatus, type Verification } from '../src/verify';
import type { ReputationReport } from '../src/report';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);
const withValue = new Set(['api', 'red', 'rpc', 'horizon', 'reintentos', 'pausa']);
const services = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && withValue.has(args[i - 1].slice(2))));

const API = (flag('api') ?? 'https://api.kiba.tools').replace(/\/+$/, '');
const NETWORK = flag('red') ?? 'testnet';
const RETRIES = Math.max(0, Number(flag('reintentos') ?? 0) || 0);
const PAUSE = Math.max(1, Number(flag('pausa') ?? 120) || 120);
const JSON_OUT = has('json');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line = '') => {
  if (!JSON_OUT) console.log(line);
};

class CannotVerify extends Error {}

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new CannotVerify(`no se pudo llegar a ${url}: ${(e as Error).message}`);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    throw new CannotVerify(`${url} no respondió JSON (estado ${res.status})`);
  }
  return { status: res.status, body };
}

async function fetchReport(service: string): Promise<ReputationReport> {
  const { status, body } = await getJson(`${API}/v1/reputation/${encodeURIComponent(service)}`);
  if (status === 404) throw new CannotVerify(`Kiba no tiene un puntaje calculado para «${service}» (no existe, es externo o todavía no tiene identidad en Stellar 8004)`);
  if (status !== 200) throw new CannotVerify(`Kiba respondió ${status} al pedir el informe de «${service}»`);
  const r = body as ReputationReport;
  if (!r || typeof r !== 'object' || r.service !== service || !r.inputs || !r.identity || !r.formula || !r.floors) throw new CannotVerify(`el informe de «${service}» no tiene la forma esperada`);
  return r;
}

const MARK: Record<CheckStatus, string> = { ok: '  ✓', behind: '  …', mismatch: '  ✗', unverifiable: '  ?', info: '  ·' };
const TITLE: Record<CheckGroup, string> = {
  formula: 'La fórmula',
  identidad: 'La identidad',
  llamadas: 'Las llamadas pagadas',
  calificaciones: 'Las calificaciones',
  fiabilidad: 'La fiabilidad',
  exclusiones: 'Las wallets que no cuentan',
};

function print(v: Verification, report: ReputationReport, reads: number): void {
  say();
  say(`━━ ${v.service} ━━ Confianza ${Math.round(v.reported * 100)} % (${v.reported}) · semana ${report.week} · identidad ${report.identity.agentId} de Stellar 8004`);
  for (const group of Object.keys(TITLE) as CheckGroup[]) {
    const mine = v.checks.filter((c) => c.group === group);
    if (mine.length === 0) continue;
    say(`${TITLE[group]}`);
    for (const c of mine) say(`${MARK[c.status]} ${c.text}`);
  }
  const verdict =
    v.verdict === 'coincide'
      ? 'COINCIDE: la fórmula da el mismo puntaje y los datos están en la cadena.'
      : v.verdict === 'atrasado'
        ? 'ATRASADO: lo que se pudo comparar coincide, pero la cadena tiene datos más nuevos que el informe (líneas con «…»).'
        : 'NO COINCIDE: hay diferencias (líneas con «✗»).';
  say(`→ ${verdict}${v.counts.unverifiable ? ` ${v.counts.unverifiable} dato(s) no se pudieron comprobar («?»).` : ''} (${reads} consultas a la red)`);
}

async function verifyOne(service: string): Promise<{ verification: Verification; report: ReputationReport }> {
  const known = KNOWN_NETWORKS[NETWORK];
  if (!known) throw new CannotVerify(`este programa no conoce los contratos de Kiba en la red «${NETWORK}» (conoce: ${Object.keys(KNOWN_NETWORKS).join(', ')})`);
  const net = { ...known, rpcUrl: flag('rpc') ?? known.rpcUrl, horizonUrl: (flag('horizon') ?? known.horizonUrl).replace(/\/+$/, '') };
  for (let attempt = 0; ; attempt++) {
    const report = await fetchReport(service);
    if (report.network !== NETWORK) throw new CannotVerify(`el informe es de la red «${report.network}» y se está comparando contra «${NETWORK}»: usa --red ${report.network}`);
    const chain = new StellarVerifyChain(net);
    let verification: Verification;
    try {
      verification = await verifyReport(report, chain, { contracts: net.contracts, attester: net.attester });
    } catch (e) {
      throw new CannotVerify(`la red no respondió mientras se comparaba «${service}»: ${(e as Error).message}`);
    }
    if (verification.verdict !== 'atrasado' || attempt >= RETRIES) {
      print(verification, report, chain.reads);
      return { verification, report };
    }
    say(`«${service}»: la cadena tiene datos más nuevos que el informe; se vuelve a mirar en ${PAUSE} s (intento ${attempt + 1} de ${RETRIES})…`);
    await sleep(PAUSE * 1000);
  }
}

async function main(): Promise<number> {
  let list = services;
  if (has('todos')) {
    const { status, body } = await getJson(`${API}/v1/reputation`);
    if (status !== 200) throw new CannotVerify(`Kiba respondió ${status} al pedir la lista de servicios`);
    list = ((body as { services?: Array<{ service: string }> }).services ?? []).map((s) => s.service);
    if (list.length === 0) throw new CannotVerify('Kiba no tiene ningún servicio con puntaje calculado');
  }
  if (list.length === 0) {
    console.error('Uso: npx tsx scripts/verificar-puntaje.mts <servicio> [--api <url>] [--red testnet] [--reintentos <n>] [--json]\n     npx tsx scripts/verificar-puntaje.mts --todos');
    return 2;
  }
  say(`Informe: ${API}/v1/reputation/<servicio> · red: ${NETWORK}`);
  const results: Array<{ service: string; verdict: string; verification?: Verification; error?: string }> = [];
  for (const service of list) {
    try {
      const { verification } = await verifyOne(service);
      results.push({ service, verdict: verification.verdict, verification });
    } catch (e) {
      if (!(e instanceof CannotVerify)) throw e;
      say();
      say(`━━ ${service} ━━`);
      say(`→ NO SE PUDO VERIFICAR: ${e.message}`);
      results.push({ service, verdict: 'sin_verificar', error: e.message });
    }
  }
  const count = (v: string) => results.filter((r) => r.verdict === v).length;
  if (JSON_OUT) {
    console.log(JSON.stringify({ api: API, network: NETWORK, results }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  } else if (results.length > 1) {
    say();
    say(`Resumen: ${count('coincide')} coinciden · ${count('atrasado')} atrasados · ${count('no_coincide')} no coinciden · ${count('sin_verificar')} sin verificar`);
  }
  if (count('no_coincide') > 0) return 1;
  if (count('sin_verificar') > 0) return 2;
  if (count('atrasado') > 0) return 3;
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`No se pudo verificar: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
