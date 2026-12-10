/**
 * Verificación pública del puntaje de un servicio (D2 del Instaward 1, DR-19).
 *
 * Toma el informe público de Kiba (`GET /v1/reputation/<servicio>`) y comprueba dos cosas por
 * separado, sin confiar en Kiba:
 *
 *   1. La fórmula. Con los datos del informe, la fórmula pública (score.ts, la misma que usa el
 *      catálogo) tiene que dar el mismo puntaje.
 *   2. Los datos. Cada dato del informe se compara con lo que hay en la cadena: la identidad y
 *      las llamadas pagadas en el contrato de uso, las calificaciones y la atestación de
 *      fiabilidad en Stellar 8004, y la fecha de cada una en su transacción.
 *
 * Este módulo no lee la base de datos ni la red: recibe el informe y un lector de la cadena
 * (`VerifyChain`). El programa que lo usa es scripts/verificar-puntaje.mts.
 *
 * Qué no puede comprobarse en la cadena, y se dice en el resultado:
 *   - La lista de wallets que no cuentan es una decisión de Kiba (DR-10). Solo se comprueba que
 *     incluya a la wallet dueña del servicio, que es la regla pública.
 *   - La fiabilidad la mide Kiba. Se comprueba que el número del informe es el que Kiba atestó
 *     en 8004 y que su documento no fue alterado, no la medición en sí.
 */
import { createHash } from 'node:crypto';
import { FORMULA_VERSION, PARAMS, WEEK_SECONDS, computeScore, validAttestation, weekRange, type Payer, type ScoreResult } from './score';
import type { ReportAttestation, ReputationReport } from './report';

// ─── Lo que hay que poder leer de la cadena ─────────────────────────────────

export interface ChainWeek {
  paidCalls: number;
  anonCalls: number;
  refundedCalls: number;
  anonRefundedCalls: number;
}

export interface ChainEntry {
  value: bigint;
  decimals: number;
  tag1: string;
  tag2: string;
  revoked: boolean;
}

/** Una transacción que entró en la red, con la llamada a contrato que hizo. */
export interface ChainTx {
  /** Cuándo cerró su ledger, en segundos. */
  at: number;
  successful: boolean;
  /** La llamada que hizo, si era una sola llamada a un contrato. Los argumentos, ya como valores sencillos. */
  call: { contract: string; fn: string; args: unknown[] } | null;
}

export interface VerifyChain {
  /** Contrato de uso: la identidad de 8004 enlazada al servicio y la semana desde la que vale. */
  identity(service: string): Promise<{ agentId: number | null; since: number | null }>;
  /** Contrato de uso: la semana en curso según el ledger. */
  currentWeek(): Promise<number>;
  /** Contrato de uso: los contadores del servicio en cada semana de `from` a `to`. */
  weeks(service: string, from: number, to: number): Promise<ChainWeek[]>;
  /** Contrato de uso: las llamadas y reembolsos de una wallet en cada semana de `from` a `to`. */
  clientWeeks(service: string, wallet: string, from: number, to: number): Promise<Array<{ calls: number; refunded: number }>>;
  /** Registro de identidad de 8004: la wallet dueña de una identidad. */
  owner(agentId: number): Promise<string | null>;
  /** Registro de reputación de 8004: las wallets que han escrito sobre una identidad, por páginas. */
  clients(agentId: number, start: number, limit: number): Promise<string[]>;
  /** Registro de reputación: cuántas entradas lleva una wallet sobre una identidad (se numeran desde 1). */
  lastIndex(agentId: number, wallet: string): Promise<number>;
  /** Registro de reputación: una entrada; null si no existe. */
  entry(agentId: number, wallet: string, index: number): Promise<ChainEntry | null>;
  /** Una transacción por su hash; null si la red no la tiene. */
  tx(hash: string): Promise<ChainTx | null>;
  /** El contenido de un documento público; null si no se pudo traer. */
  fetchText(url: string): Promise<string | null>;
}

// ─── Resultado ──────────────────────────────────────────────────────────────

/**
 * `ok`: coincide. `behind`: la cadena tiene algo más nuevo que el informe (el catálogo se
 * recalcula cada pocos minutos; se vuelve a mirar). `mismatch`: no coincide. `unverifiable`: no
 * se puede comprobar en la cadena. `info`: se informa, no se comprueba.
 */
export type CheckStatus = 'ok' | 'behind' | 'mismatch' | 'unverifiable' | 'info';
export type CheckGroup = 'formula' | 'identidad' | 'llamadas' | 'calificaciones' | 'fiabilidad' | 'exclusiones';

export interface Check {
  group: CheckGroup;
  status: CheckStatus;
  text: string;
}

export interface Verification {
  service: string;
  /** El puntaje del informe y el que da la fórmula con los datos del informe. */
  reported: number;
  recomputed: number;
  /**
   * `coincide`: la fórmula da el mismo número y todos los datos comprobables están en la cadena.
   * `atrasado`: todo lo que se pudo comparar coincide, pero la cadena tiene datos más nuevos.
   * `no_coincide`: hay al menos una diferencia.
   */
  verdict: 'coincide' | 'atrasado' | 'no_coincide';
  checks: Check[];
  counts: Record<CheckStatus, number>;
}

export interface VerifyOptions {
  /** Los contratos que quien verifica conoce por la documentación: el informe no decide contra qué se compara. */
  contracts: { usage: string; identity: string; reputation: string };
  /** La dirección con la que Kiba firma sus atestaciones. */
  attester: string;
  /** Cuántas wallets que han escrito sobre la identidad se revisan como mucho. */
  maxClients?: number;
}

// ─── 1. La fórmula ──────────────────────────────────────────────────────────

/** El puntaje que da la fórmula pública con los datos de un informe. */
export function scoreFromReport(report: ReputationReport): ScoreResult {
  const excluded = new Set(report.inputs.excluded);
  const payers = new Map<string, Payer>();
  for (const p of report.inputs.payers) {
    payers.set(p.wallet, { id: p.wallet, ...(p.excluded || excluded.has(p.wallet) ? { excluded: true } : {}), weeks: p.weeks.map((w) => ({ week: w.week, calls: w.calls, refunded: w.refunded })) });
  }
  for (const r of report.inputs.ratings) {
    let p = payers.get(r.wallet);
    if (!p) payers.set(r.wallet, (p = { id: r.wallet, ...(excluded.has(r.wallet) ? { excluded: true } : {}), weeks: [] }));
    p.rating = { week: r.week, up: r.up };
  }
  const a = report.inputs.attestation;
  return computeScore({ week: report.week, since: report.identity.since, payers: [...payers.values()], callers: [], attested: a ? { floor: a.floor, week: a.week } : null }, PARAMS);
}

const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const short = (w: string) => (w.length > 12 ? `${w.slice(0, 6)}…${w.slice(-4)}` : w || '(sin wallet)');

function checkFormula(report: ReputationReport, out: Check[]): ScoreResult {
  const add = (status: CheckStatus, text: string) => out.push({ group: 'formula', status, text });
  if (report.formula.version !== FORMULA_VERSION) {
    add('mismatch', `el informe usa la fórmula versión ${report.formula.version} y este programa trae la ${FORMULA_VERSION}: actualiza el repositorio`);
  } else if (JSON.stringify(report.formula.params) !== JSON.stringify(PARAMS)) {
    add('mismatch', 'los parámetros de la fórmula que publica el informe no son los de este programa');
  } else {
    add('ok', `fórmula versión ${FORMULA_VERSION}, con los mismos parámetros que este programa`);
  }
  const result = scoreFromReport(report);
  add(result.score === report.score ? 'ok' : 'mismatch', `puntaje: el informe dice ${report.score} y la fórmula da ${result.score}`);
  if (result.state !== report.state) add('mismatch', `estado: el informe dice «${report.state}» y la fórmula da «${result.state}»`);
  const floors: Array<[string, number, number]> = [
    ['sin reclamo', report.floors.noClaim, result.noClaim.floor],
    ['utilidad', report.floors.usefulness, result.usefulness.floor],
    ['fiabilidad', report.floors.reliability, result.reliability.floor],
  ];
  for (const [name, said, got] of floors) {
    if (!same(said, got)) add('mismatch', `piso de ${name}: el informe dice ${said} y la fórmula da ${got}`);
  }
  // Los datos tienen que ser coherentes entre sí.
  const excluded = new Set(report.inputs.excluded);
  for (const p of report.inputs.payers) {
    if (p.wallet && Boolean(p.excluded) !== excluded.has(p.wallet)) add('mismatch', `la wallet ${short(p.wallet)} aparece marcada de una forma entre los pagadores y de otra en la lista de las que no cuentan`);
  }
  const seen = new Set<string>();
  for (const r of report.inputs.ratings) {
    if (seen.has(r.wallet)) add('mismatch', `la wallet ${short(r.wallet)} aparece con dos calificaciones vigentes`);
    seen.add(r.wallet);
    if (Math.floor(r.at / WEEK_SECONDS) !== r.week) add('mismatch', `la calificación de ${short(r.wallet)} dice semana ${r.week} pero su fecha cae en la ${Math.floor(r.at / WEEK_SECONDS)}`);
  }
  return result;
}

/** Cuántas de las últimas entradas de Kiba sobre una identidad se revisan al comprobar la fiabilidad. */
export const ATTEST_LOOKBACK = 52;

// ─── 2. Los datos contra la cadena ──────────────────────────────────────────

async function checkIdentity(report: ReputationReport, chain: VerifyChain, out: Check[]): Promise<void> {
  const add = (status: CheckStatus, text: string) => out.push({ group: 'identidad', status, text });
  const id = await chain.identity(report.service);
  if (id.agentId === report.identity.agentId && id.since === report.identity.since) {
    add('ok', `el contrato de uso enlaza el servicio a la identidad ${id.agentId} de 8004, que vale desde la semana ${id.since}`);
  } else if (id.agentId !== null && id.agentId !== report.identity.agentId) {
    add('behind', `el contrato de uso ya enlaza el servicio a otra identidad (${id.agentId}); el informe todavía trae la ${report.identity.agentId}`);
  } else {
    add('mismatch', `identidad: el informe dice ${report.identity.agentId} desde la semana ${report.identity.since} y el contrato de uso dice ${id.agentId ?? 'ninguna'} desde la ${id.since ?? '—'}`);
  }
  const owner = await chain.owner(report.identity.agentId);
  if (owner === report.identity.owner) add('ok', `la identidad ${report.identity.agentId} es de ${short(owner)}, la wallet que cobra el servicio`);
  else add('mismatch', `dueño de la identidad: el informe dice ${short(report.identity.owner)} y 8004 dice ${owner ? short(owner) : 'que no existe'}`);

  const week = await chain.currentWeek();
  if (week === report.week) add('ok', `el puntaje es de la semana en curso (${week})`);
  else if (week === report.week + 1) add('behind', `ya empezó la semana ${week} y el informe todavía es de la ${report.week}`);
  else add('mismatch', `el informe es de la semana ${report.week} y la cadena va en la ${week}`);
}

async function checkCalls(report: ReputationReport, chain: VerifyChain, out: Check[]): Promise<void> {
  const add = (status: CheckStatus, text: string) => out.push({ group: 'llamadas', status, text });
  const range = weekRange(report.week, report.identity.since, PARAMS);
  if (range.from > range.to) return;
  const totals = await chain.weeks(report.service, range.from, range.to);
  const sumCalls = totals.map(() => 0);
  const sumRefunded = totals.map(() => 0);
  let wallets = 0;
  const before = out.length;
  const compare = (who: string, week: number, what: string, said: number, got: number) => {
    if (said === got) return;
    if (got > said) add('behind', `${who}, semana ${week}: la cadena ya tiene ${got} ${what} y el informe trae ${said}`);
    else add('mismatch', `${who}, semana ${week}: el informe dice ${said} ${what} y la cadena solo tiene ${got}`);
  };
  for (const p of report.inputs.payers) {
    const said = new Map(p.weeks.map((w) => [w.week, w]));
    for (const w of p.weeks) {
      if (w.week < range.from || w.week > range.to) add('mismatch', `${short(p.wallet)}: el informe trae la semana ${w.week}, que está fuera de la ventana del puntaje`);
    }
    if (p.wallet === '') {
      totals.forEach((t, i) => {
        const s = said.get(range.from + i);
        compare('usuarios sin wallet', range.from + i, 'llamadas pagadas', s?.calls ?? 0, t.anonCalls);
        compare('usuarios sin wallet', range.from + i, 'reembolsos', s?.refunded ?? 0, t.anonRefundedCalls);
      });
      continue;
    }
    if (p.weeks.some((w) => w.calls > 0)) wallets++;
    const got = await chain.clientWeeks(report.service, p.wallet, range.from, range.to);
    got.forEach((g, i) => {
      const s = said.get(range.from + i);
      compare(short(p.wallet), range.from + i, 'llamadas pagadas', s?.calls ?? 0, g.calls);
      compare(short(p.wallet), range.from + i, 'reembolsos', s?.refunded ?? 0, g.refunded);
      sumCalls[i] += g.calls;
      sumRefunded[i] += g.refunded;
    });
  }
  if (!report.inputs.payers.some((p) => p.wallet === '')) {
    totals.forEach((t, i) => {
      compare('usuarios sin wallet', range.from + i, 'llamadas pagadas', 0, t.anonCalls);
      compare('usuarios sin wallet', range.from + i, 'reembolsos', 0, t.anonRefundedCalls);
    });
  }
  // ¿Falta algún cliente? El contrato no guarda la lista, pero sí el total de cada semana.
  totals.forEach((t, i) => {
    const missing = t.paidCalls - t.anonCalls - sumCalls[i];
    const missingRefunds = t.refundedCalls - t.anonRefundedCalls - sumRefunded[i];
    if (missing > 0) add('behind', `semana ${range.from + i}: la cadena tiene ${missing} llamadas pagadas de wallets que el informe no trae`);
    if (missing < 0) add('mismatch', `semana ${range.from + i}: las wallets del informe suman ${-missing} llamadas más que el total del servicio en la cadena`);
    if (missingRefunds > 0) add('behind', `semana ${range.from + i}: la cadena tiene ${missingRefunds} reembolsos de wallets que el informe no trae`);
  });
  if (out.length === before) {
    const paid = totals.reduce((n, t) => n + t.paidCalls, 0);
    const refunded = totals.reduce((n, t) => n + t.refundedCalls, 0);
    add('ok', `semanas ${range.from} a ${range.to}: ${paid} llamadas pagadas y ${refunded} reembolsos en el contrato de uso, repartidos entre ${wallets} ${wallets === 1 ? 'wallet' : 'wallets'} igual que en el informe, y la suma cuadra con el total de cada semana`);
  }
}

/** La calificación de Kiba que cuenta hoy para una wallet según 8004: la última que no esté revocada. */
async function currentOnChain(chain: VerifyChain, agentId: number, wallet: string): Promise<{ index: number; up: boolean } | null> {
  const last = await chain.lastIndex(agentId, wallet);
  for (let index = last; index >= 1; index--) {
    const e = await chain.entry(agentId, wallet, index);
    if (!e || e.revoked || e.tag1 !== 'kiba' || e.tag2 !== 'utilidad' || e.decimals !== 0) continue;
    if (e.value === 100n) return { index, up: true };
    if (e.value === 0n) return { index, up: false };
  }
  return null;
}

const argText = (v: unknown): string => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : String(v));

async function checkRatings(report: ReputationReport, chain: VerifyChain, opts: VerifyOptions, out: Check[]): Promise<void> {
  const add = (status: CheckStatus, text: string) => out.push({ group: 'calificaciones', status, text });
  const agentId = report.identity.agentId;
  const max = opts.maxClients ?? 5000;
  const wallets: string[] = [];
  for (let start = 0; wallets.length < max; start += 50) {
    const page = await chain.clients(agentId, start, 50);
    wallets.push(...page);
    if (page.length < 50) break;
  }
  if (wallets.length >= max) add('unverifiable', `más de ${max} wallets han escrito sobre esta identidad: solo se revisaron las primeras ${max}`);
  const said = new Map(report.inputs.ratings.map((r) => [r.wallet, r]));
  const before = out.length;
  let matched = 0;
  let dated = 0;

  for (const wallet of new Set([...wallets, ...said.keys()])) {
    if (wallet === opts.attester) continue; // las entradas de Kiba son atestaciones, no calificaciones
    const r = said.get(wallet);
    const c = await currentOnChain(chain, agentId, wallet);
    if (!r && !c) continue;
    if (!r && c) {
      add('behind', `${short(wallet)} tiene una calificación vigente en 8004 (número ${c.index}, pulgar ${c.up ? 'arriba' : 'abajo'}) que el informe no trae`);
      continue;
    }
    if (r && !c) {
      const e = r.index ? await chain.entry(agentId, wallet, r.index) : null;
      if (e?.revoked) add('behind', `la calificación de ${short(wallet)} (número ${r.index}) ya está revocada en 8004 y el informe todavía la cuenta`);
      else add('mismatch', `el informe trae una calificación de ${short(wallet)} que no está en 8004`);
      continue;
    }
    if (!r || !c) continue;
    if (r.index === null) {
      if (r.up !== c.up) {
        add('mismatch', `calificación de ${short(wallet)}: el informe dice pulgar ${r.up ? 'arriba' : 'abajo'} y la vigente en 8004 es pulgar ${c.up ? 'arriba' : 'abajo'}`);
        continue;
      }
      add('unverifiable', `calificación de ${short(wallet)}: el informe no trae su número en 8004; el pulgar coincide con la vigente (número ${c.index})`);
    } else if (c.index > r.index) {
      add('behind', `${short(wallet)} tiene una calificación más nueva en 8004 (número ${c.index}) que la del informe (número ${r.index})`);
      continue;
    } else if (c.index < r.index) {
      const e = await chain.entry(agentId, wallet, r.index);
      if (e?.revoked) add('behind', `la calificación número ${r.index} de ${short(wallet)} ya está revocada en 8004 y el informe todavía la cuenta`);
      else add('mismatch', `el informe trae la calificación número ${r.index} de ${short(wallet)}, que en 8004 no existe o no es una calificación de Kiba`);
      continue;
    } else if (r.up !== c.up) {
      add('mismatch', `calificación número ${r.index} de ${short(wallet)}: el informe dice pulgar ${r.up ? 'arriba' : 'abajo'} y 8004 dice pulgar ${c.up ? 'arriba' : 'abajo'}`);
      continue;
    }
    matched++;

    // La fecha: 8004 no la guarda, así que sale de la transacción.
    if (!r.txHash) {
      add('unverifiable', `calificación de ${short(wallet)}: Kiba la encontró en 8004 sin poder saber cuál fue su transacción, así que su semana (${r.week}) es la semana en que Kiba la vio`);
      continue;
    }
    const tx = await chain.tx(r.txHash);
    if (!tx) {
      add('unverifiable', `calificación de ${short(wallet)}: la red ya no tiene la transacción ${r.txHash}, así que su semana (${r.week}) no se puede comprobar`);
      continue;
    }
    const a = tx.call?.args ?? [];
    const isThat =
      tx.successful &&
      tx.call?.contract === opts.contracts.reputation &&
      tx.call.fn === 'give_feedback' &&
      argText(a[0]) === wallet &&
      Number(a[1]) === agentId &&
      argText(a[2]) === (r.up ? '100' : '0') &&
      argText(a[4]) === 'kiba' &&
      argText(a[5]) === 'utilidad';
    if (!isThat) {
      add('mismatch', `calificación de ${short(wallet)}: la transacción ${r.txHash} no es esa calificación`);
      continue;
    }
    const week = Math.floor(tx.at / WEEK_SECONDS);
    if (week === r.week) dated++;
    else if (Math.abs(tx.at - r.at) <= 900) add('behind', `calificación de ${short(wallet)}: su transacción cayó en la semana ${week} y el informe todavía la cuenta en la ${r.week}`);
    else add('mismatch', `calificación de ${short(wallet)}: su transacción es de la semana ${week} y el informe la cuenta en la ${r.week}`);
  }
  if (out.length === before) {
    add('ok', matched === 0 ? 'no hay calificaciones de Kiba vigentes sobre esta identidad en 8004, y el informe tampoco trae ninguna' : `${matched} ${matched === 1 ? 'calificación vigente' : 'calificaciones vigentes'} en 8004, las mismas del informe (wallet, número y pulgar), y la fecha de ${dated} comprobada en su transacción`);
  } else if (matched > 0) {
    add('info', `${matched} ${matched === 1 ? 'calificación coincide' : 'calificaciones coinciden'} con 8004 en wallet, número y pulgar; ${dated} con la fecha comprobada en su transacción`);
  }
}

async function checkReliability(report: ReputationReport, chain: VerifyChain, opts: VerifyOptions, result: ScoreResult, out: Check[]): Promise<void> {
  const add = (status: CheckStatus, text: string) => out.push({ group: 'fiabilidad', status, text });
  const agentId = report.identity.agentId;
  const tag2 = `fiabilidad-v${FORMULA_VERSION}`;
  if (report.attester && report.attester !== opts.attester) add('mismatch', `el informe dice que Kiba atesta con ${short(report.attester)} y la dirección conocida es ${short(opts.attester)}`);

  // Lo que Kiba tiene atestado en 8004 sobre esta identidad. Se miran sus últimas
  // `ATTEST_LOOKBACK` entradas: Kiba atesta una vez por semana y la ventana del puntaje es de 12
  // semanas, así que ahí está con holgura cualquiera que pueda valer. El informe lista más que eso.
  const last = await chain.lastIndex(agentId, opts.attester);
  const first = Math.max(1, last - ATTEST_LOOKBACK + 1);
  const onChain = new Map<number, number>();
  for (let index = first; index <= last; index++) {
    const e = await chain.entry(agentId, opts.attester, index);
    if (e && !e.revoked && e.tag1 === 'kiba' && e.tag2 === tag2 && e.decimals === 4) onChain.set(index, Number(e.value));
  }
  // Las del informe que son más viejas que eso ya no pueden valer para esta semana: no se revisan.
  const listed = report.inputs.attestations.filter((x) => x.index === null || x.index >= first);
  const verified: ReportAttestation[] = [];
  const before = out.length;
  for (const a of listed) {
    if (a.index === null || !a.txHash) {
      add('unverifiable', `atestación de la semana ${a.week}: el informe no trae su número o su transacción`);
      continue;
    }
    if (onChain.get(a.index) !== a.value) {
      add('mismatch', `atestación de la semana ${a.week}: el informe dice ${a.value} (número ${a.index}) y en 8004 ${onChain.has(a.index) ? `ese número vale ${onChain.get(a.index)}` : 'no hay una atestación vigente de Kiba con ese número'}`);
      continue;
    }
    const tx = await chain.tx(a.txHash);
    if (!tx) {
      add('unverifiable', `atestación de la semana ${a.week}: la red ya no tiene la transacción ${a.txHash}, así que no se puede comprobar a qué semana corresponde`);
      continue;
    }
    const args = tx.call?.args ?? [];
    const isThat =
      tx.successful &&
      tx.call?.contract === opts.contracts.reputation &&
      tx.call.fn === 'give_feedback' &&
      argText(args[0]) === opts.attester &&
      Number(args[1]) === agentId &&
      argText(args[2]) === String(a.value) &&
      Number(args[3]) === 4 &&
      argText(args[5]) === tag2;
    if (!isThat) {
      add('mismatch', `atestación de la semana ${a.week}: la transacción ${a.txHash} no es esa atestación`);
      continue;
    }
    // El documento dice qué semana resume, y su hash viaja en la transacción: no se puede cambiar después.
    const uri = argText(args[7]);
    const doc = await chain.fetchText(uri);
    if (doc === null) {
      add('unverifiable', `atestación de la semana ${a.week}: no se pudo traer su documento (${uri})`);
      continue;
    }
    if (createHash('sha256').update(doc).digest('hex') !== argText(args[8])) {
      add('mismatch', `atestación de la semana ${a.week}: el documento publicado no es el que se firmó (su hash no coincide con el de la transacción)`);
      continue;
    }
    let docWeek: unknown;
    let docValue: unknown;
    try {
      const parsed = JSON.parse(doc) as { value?: unknown; kiba?: { week?: unknown } };
      docWeek = parsed.kiba?.week;
      docValue = parsed.value;
    } catch {
      docWeek = undefined;
    }
    if (docWeek !== a.week || docValue !== a.value) {
      add('mismatch', `atestación de la semana ${a.week}: su documento dice semana ${String(docWeek)} y valor ${String(docValue)}`);
      continue;
    }
    if (tx.at < (a.week + 1) * WEEK_SECONDS) {
      add('mismatch', `atestación de la semana ${a.week}: se publicó antes de que esa semana cerrara`);
      continue;
    }
    verified.push(a);
  }
  const known = new Set(listed.map((a) => a.index));
  for (const index of onChain.keys()) {
    if (!known.has(index)) add('behind', `Kiba tiene en 8004 una atestación (número ${index}) que el informe todavía no trae`);
  }

  // Cuál entra al puntaje: la más reciente de una semana ya cerrada, si sigue dentro de la ventana.
  const range = weekRange(report.week, report.identity.since, PARAMS);
  const latest = verified.filter((a) => a.week < report.week).sort((x, y) => y.week - x.week)[0];
  const expected = latest ? validAttestation({ floor: latest.floor, week: latest.week }, range) : null;
  const used = report.inputs.attestation;
  // Si alguna atestación no se pudo comprobar, tampoco se puede afirmar cuál debía usarse.
  const doubts = out.slice(before).some((c) => c.status !== 'ok');
  const usedOk = used ? verified.some((a) => a.week === used.week && a.value === used.value && same(a.floor, used.floor)) : false;
  if (used && usedOk && expected && expected.week === used.week) {
    add('ok', `el piso de fiabilidad (${used.floor}) es el que Kiba atestó en 8004 para la semana ${used.week}, y su documento es el que se firmó`);
  } else if (expected && !used) {
    add('mismatch', `Kiba atestó la fiabilidad de la semana ${expected.week} (${expected.floor}) y el informe no la usa`);
  } else if (expected && used && used.week < expected.week) {
    // Hay una comprobada más reciente que la que usa: da igual lo que no se haya podido comprobar.
    add('mismatch', `el informe usa la atestación de la semana ${used.week}, pero la que vale para esta semana es la de la semana ${expected.week}`);
  } else if (!used) {
    if (!doubts) add('ok', `no hay una atestación de Kiba que valga para esta semana, así que el puntaje usa el piso de un servicio sin datos (${result.reliability.floor})`);
  } else if (!usedOk) {
    if (doubts) add('unverifiable', `no se pudo comprobar la atestación que el informe usa (semana ${used.week})`);
    else add('mismatch', `el informe usa una atestación de la semana ${used.week} (${used.floor}) que no está entre las que Kiba tiene en 8004`);
  } else {
    add('mismatch', `el informe usa la atestación de la semana ${used.week}, que no vale para esta semana`);
  }
  add('info', 'la fiabilidad la mide Kiba: lo que se comprueba es que el número del puntaje es el que Kiba publicó en 8004, no la medición');
}

function checkExclusions(report: ReputationReport, out: Check[]): void {
  const list = report.inputs.excluded;
  if (list.includes(report.identity.owner)) out.push({ group: 'exclusiones', status: 'ok', text: 'la wallet dueña del servicio está entre las que no cuentan (regla pública)' });
  else out.push({ group: 'exclusiones', status: 'mismatch', text: 'la wallet dueña del servicio no está entre las que no cuentan' });
  const others = list.filter((w) => w !== report.identity.owner);
  out.push({
    group: 'exclusiones',
    status: 'info',
    text: others.length === 0 ? 'Kiba no marcó ninguna otra wallet como ligada a quien publicó el servicio' : `Kiba marcó ${others.length} wallet(s) más como ligadas a quien publicó el servicio (${others.map(short).join(', ')}): es una afirmación de Kiba, no un dato de la cadena`,
  });
}

/**
 * Verifica un informe contra la cadena. Si la red no responde, lanza el error: quien llama
 * tiene que decir «no se pudo verificar», nunca «no coincide».
 */
export async function verifyReport(report: ReputationReport, chain: VerifyChain, opts: VerifyOptions): Promise<Verification> {
  const checks: Check[] = [];
  const result = checkFormula(report, checks);
  for (const [name, said, known] of [
    ['de uso', report.contracts.usage, opts.contracts.usage],
    ['de identidad de 8004', report.contracts.identity, opts.contracts.identity],
    ['de reputación de 8004', report.contracts.reputation, opts.contracts.reputation],
  ] as const) {
    if (said && said !== known) checks.push({ group: 'identidad', status: 'mismatch', text: `el informe dice que el contrato ${name} es ${said} y el conocido es ${known}` });
  }
  await checkIdentity(report, chain, checks);
  await checkCalls(report, chain, checks);
  await checkRatings(report, chain, opts, checks);
  await checkReliability(report, chain, opts, result, checks);
  checkExclusions(report, checks);
  const counts: Record<CheckStatus, number> = { ok: 0, behind: 0, mismatch: 0, unverifiable: 0, info: 0 };
  for (const c of checks) counts[c.status]++;
  return {
    service: report.service,
    reported: report.score,
    recomputed: result.score,
    verdict: counts.mismatch > 0 ? 'no_coincide' : counts.behind > 0 ? 'atrasado' : 'coincide',
    checks,
    counts,
  };
}
