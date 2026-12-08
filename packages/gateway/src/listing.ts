/**
 * Quién entra al catálogo (DR-17) y qué le falta a un publicador para su badge (DR-18).
 *
 * Prueba de entrada: antes de listar un servicio, Kiba comprueba que su dirección responde, que
 * es de quien dice el registro y que tiene puesta la clave pública de Kiba. Sin eso, el servicio
 * aparecería en el catálogo y fallaría en cada llamada. La prueba no ejecuta el servicio, así
 * que al publicador no le cuesta nada:
 *
 *   1. `GET <dirección>/manifest` tiene que responder con el nombre y la wallet del registro.
 *   2. Una llamada firmada por Kiba para un nombre de servicio que no existe (un señuelo). La
 *      librería de Kiba revisa primero la firma y después el nombre (platform-auth.ts del SDK):
 *      si contesta «wrong-service», la firma pasó y por tanto la clave es la correcta; si
 *      contesta «bad-signature» o que la firma de plataforma no está activa, no lo es. Como el
 *      nombre nunca coincide, el servicio no llega a ejecutarse.
 *
 * Un servicio que falla se vuelve a probar solo (cada 10 minutos la primera hora, después cada
 * 6 horas) y también cuando cambia su dirección o su dueño. Uno que ya pasó no se vuelve a
 * probar: de ahí en adelante lo juzga su reputación.
 *
 * La prueba visita la misma dirección que visitaría una llamada real, con las mismas reglas de
 * red: ni más abierta ni más cerrada. No sigue redirecciones y al publicador solo se le dice el
 * motivo en una palabra.
 */
import axios from 'axios';
import { buildPlatformCallHeaders } from 'kiba-sdk';
import { db } from './db';
import { getPlatformSigner } from './wallets';

const nowS = () => Math.floor(Date.now() / 1000);

/** Nombre del señuelo. Lleva «:», que el registro no admite, así que ningún servicio se llama así. */
export const DECOY_SERVICE = 'kiba:entry-probe';

export type ProbeMode = 'enforce' | 'observe' | 'off';
/**
 * `enforce` (por defecto): el que no pasa no aparece. `observe`: se prueba y se anota, pero
 * todos aparecen. `off`: no se prueba.
 */
export function probeMode(): ProbeMode {
  const v = (process.env.KIBA_ENTRY_PROBE ?? '').toLowerCase();
  return v === 'off' || v === 'observe' ? v : 'enforce';
}

export type ProbeReason =
  /** No respondió, respondió con error o lo que respondió no es la ficha de un servicio. */
  | 'unreachable'
  /** La ficha es de otro servicio o de otra wallet. */
  | 'manifest_mismatch'
  /** No tiene puesta la clave pública de Kiba. */
  | 'no_platform_key'
  /** Tiene puesta una clave que no es la de Kiba. */
  | 'wrong_platform_key'
  /** Respondió algo que no es lo que responde la librería de Kiba. */
  | 'unexpected';

export interface ProbeOutcome {
  ok: boolean;
  reason?: ProbeReason;
  /** Para diagnóstico interno; no se le muestra al publicador. */
  detail?: string;
}

export interface ProbeTarget {
  service: string;
  endpoint: string;
  owner: string;
}

export interface ProbeResponse {
  status: number;
  body: unknown;
}
/** Las dos visitas de la prueba. Inyectable en tests. */
export interface ProbeNet {
  get(url: string): Promise<ProbeResponse>;
  post(url: string, body: unknown, headers: Record<string, string>): Promise<ProbeResponse>;
}

/** Cuánto espera cada visita de la prueba. */
const timeoutMs = () => Number(process.env.KIBA_ENTRY_PROBE_TIMEOUT_MS) || 10_000;
const httpNet: ProbeNet = {
  async get(url) {
    const r = await axios.get(url, { timeout: timeoutMs(), maxRedirects: 0, maxContentLength: 65_536, validateStatus: () => true });
    return { status: r.status, body: r.data };
  },
  async post(url, body, headers) {
    const r = await axios.post(url, body, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      timeout: timeoutMs(),
      maxRedirects: 0,
      maxContentLength: 65_536,
      validateStatus: () => true,
    });
    return { status: r.status, body: r.data };
  },
};
let net: ProbeNet = httpNet;
/** Tests: sustituye las visitas de la prueba (null = la red). */
export function setProbeNet(n: ProbeNet | null): void {
  net = n ?? httpNet;
}

const short = (v: unknown): string => {
  let s: string;
  try {
    s = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
  } catch {
    s = String(v);
  }
  return s.replace(/\s+/g, ' ').slice(0, 200);
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Hace la prueba de entrada a un servicio. No lanza: siempre devuelve un resultado. */
export async function probeService(target: ProbeTarget): Promise<ProbeOutcome> {
  if (!/^https?:\/\/[^\s]+$/i.test(target.endpoint)) return { ok: false, reason: 'unreachable', detail: 'la dirección no es http(s)' };

  // 1. La ficha: responde, y es la de este servicio y esta wallet.
  let manifest: ProbeResponse;
  try {
    manifest = await net.get(`${target.endpoint}/manifest`);
  } catch (err) {
    return { ok: false, reason: 'unreachable', detail: short((err as Error).message) };
  }
  if (manifest.status < 200 || manifest.status >= 300 || !isRecord(manifest.body)) {
    return { ok: false, reason: 'unreachable', detail: `manifest: ${manifest.status} ${short(manifest.body)}` };
  }
  if (manifest.body.service !== target.service || manifest.body.ownerWallet !== target.owner) {
    return { ok: false, reason: 'manifest_mismatch', detail: `manifest de ${short(manifest.body.service)} / ${short(manifest.body.ownerWallet)}` };
  }
  if (manifest.body.platformAuth === false) return { ok: false, reason: 'no_platform_key', detail: 'platformAuth: false' };

  // 2. La clave de Kiba: una llamada firmada para el señuelo. El servicio no se ejecuta.
  let decoy: ProbeResponse;
  try {
    const { headers, body } = await buildPlatformCallHeaders({ signer: getPlatformSigner(), service: DECOY_SERVICE, payload: {} });
    decoy = await net.post(`${target.endpoint}/service`, body, headers);
  } catch (err) {
    return { ok: false, reason: 'unreachable', detail: short((err as Error).message) };
  }
  const answer = isRecord(decoy.body) ? decoy.body : {};
  if (decoy.status === 401 && answer.reason === 'wrong-service') return { ok: true };
  if (decoy.status === 401 && answer.reason === 'bad-signature') return { ok: false, reason: 'wrong_platform_key', detail: short(answer.error) };
  if (decoy.status === 401 && typeof answer.error === 'string' && /platform-auth is not enabled/i.test(answer.error)) {
    return { ok: false, reason: 'no_platform_key', detail: short(answer.error) };
  }
  if (decoy.status >= 500 || decoy.status === 404) return { ok: false, reason: 'unreachable', detail: `service: ${decoy.status} ${short(decoy.body)}` };
  return { ok: false, reason: 'unexpected', detail: `service: ${decoy.status} ${short(decoy.body)}` };
}

// ─── Estado guardado ────────────────────────────────────────────────────────

interface ProbeRow {
  service: string;
  endpoint: string;
  owner: string;
  status: 'passed' | 'failed';
  reason: string | null;
  attempts: number | string;
  checked_at: number | string;
  next_at: number | string | null;
}

/** Cuándo se reintenta un servicio que falló: cada 10 minutos la primera hora, después cada 6 horas. */
export function retryDelay(attempts: number): number {
  return attempts <= 6 ? 600 : 6 * 3600;
}

async function rowsOf(services: string[]): Promise<Map<string, ProbeRow>> {
  if (services.length === 0) return new Map();
  const rows = (await db.prepare('SELECT * FROM service_probes WHERE service = ANY(?)').all(services)) as ProbeRow[];
  return new Map(rows.map((r) => [r.service, r]));
}
const sameTarget = (row: ProbeRow | undefined, t: ProbeTarget): row is ProbeRow => !!row && row.endpoint === t.endpoint && row.owner === t.owner;

/** Prueba un servicio ahora y guarda el resultado. */
export async function probeAndStore(target: ProbeTarget): Promise<ProbeOutcome> {
  const outcome = await probeService(target);
  const now = nowS();
  // Los intentos se cuentan por dirección y dueño: si cambian, la cuenta empieza de nuevo.
  await db
    .prepare(
      `INSERT INTO service_probes (service, endpoint, owner, status, reason, detail, attempts, checked_at, passed_at, next_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT (service) DO UPDATE SET
         attempts = CASE WHEN service_probes.endpoint = EXCLUDED.endpoint AND service_probes.owner = EXCLUDED.owner THEN service_probes.attempts + 1 ELSE 1 END,
         endpoint = EXCLUDED.endpoint, owner = EXCLUDED.owner, status = EXCLUDED.status, reason = EXCLUDED.reason, detail = EXCLUDED.detail,
         checked_at = EXCLUDED.checked_at, passed_at = EXCLUDED.passed_at, next_at = EXCLUDED.next_at`,
    )
    .run(target.service, target.endpoint, target.owner, outcome.ok ? 'passed' : 'failed', outcome.reason ?? null, outcome.detail ?? null, now, outcome.ok ? now : null, null);
  if (!outcome.ok) {
    await db.prepare('UPDATE service_probes SET next_at = checked_at + (CASE WHEN attempts <= 6 THEN 600 ELSE 21600 END) WHERE service = ?').run(target.service);
  }
  return outcome;
}

let running = false;
/**
 * Trabajo periódico: prueba los servicios que todavía no tienen prueba, los que cambiaron de
 * dirección o de dueño y los que fallaron y ya les toca reintento. Una sola pasada a la vez.
 */
export async function runProbeJob(targets: ProbeTarget[]): Promise<{ probed: number; passed: number; failed: number }> {
  const out = { probed: 0, passed: 0, failed: 0 };
  if (probeMode() === 'off' || running) return out;
  running = true;
  try {
    const max = Math.max(1, Math.floor(Number(process.env.KIBA_ENTRY_PROBE_MAX_PER_RUN) || 50));
    const rows = await rowsOf(targets.map((t) => t.service));
    const now = nowS();
    const due = targets
      .filter((t) => {
        const row = rows.get(t.service);
        if (!sameTarget(row, t)) return true;
        return row.status === 'failed' && Number(row.next_at ?? 0) <= now;
      })
      // Primero los que nunca se han probado, después los reintentos más viejos.
      .sort((a, b) => Number(rows.get(a.service)?.checked_at ?? 0) - Number(rows.get(b.service)?.checked_at ?? 0))
      .slice(0, max);
    // De a pocos a la vez: una pasada no abre decenas de conexiones.
    for (let i = 0; i < due.length; i += 5) {
      const results = await Promise.all(
        due.slice(i, i + 5).map((t) =>
          probeAndStore(t).catch((err: Error) => {
            console.error(`[entrada] no se pudo guardar la prueba de ${t.service}:`, err.message);
            return null;
          }),
        ),
      );
      results.forEach((r, j) => {
        if (!r) return;
        out.probed++;
        if (r.ok) return void out.passed++;
        out.failed++;
        // Queda en el registro del gateway para quien lo opera; al publicador se le dice solo el motivo.
        console.log(`[entrada] ${due[i + j].service} no pasó la prueba: ${r.reason}${r.detail ? ` (${r.detail})` : ''}`);
      });
    }
    return out;
  } finally {
    running = false;
  }
}

export interface ListingState {
  /** Si aparece en el catálogo. */
  listed: boolean;
  /** `pending`: todavía no se ha probado con su dirección y dueño de ahora. */
  probe: 'passed' | 'failed' | 'pending' | 'off';
  reason?: ProbeReason;
  checkedAt?: number;
  nextAt?: number;
}

/** El estado de entrada de cada servicio, con la dirección y el dueño que tiene ahora. */
export async function listingStates(targets: ProbeTarget[]): Promise<Map<string, ListingState>> {
  const mode = probeMode();
  const out = new Map<string, ListingState>();
  if (mode === 'off') {
    for (const t of targets) out.set(t.service, { listed: true, probe: 'off' });
    return out;
  }
  const rows = await rowsOf(targets.map((t) => t.service));
  for (const t of targets) {
    const row = rows.get(t.service);
    if (!sameTarget(row, t)) {
      out.set(t.service, { listed: mode === 'observe', probe: 'pending' });
      continue;
    }
    const passed = row.status === 'passed';
    out.set(t.service, {
      listed: passed || mode === 'observe',
      probe: passed ? 'passed' : 'failed',
      ...(passed ? {} : { reason: (row.reason ?? 'unreachable') as ProbeReason }),
      checkedAt: Number(row.checked_at),
      ...(row.next_at != null ? { nextAt: Number(row.next_at) } : {}),
    });
  }
  return out;
}

// ─── Checklist y badge del publicador (DR-18) ───────────────────────────────

export interface Checklist {
  /** El servicio pasó la prueba de entrada. */
  probe: boolean;
  /** Tiene su identidad en Stellar 8004 enlazada. */
  identity: boolean;
  /** La cuenta que lo publicó tiene una wallet vinculada. */
  wallet: boolean;
  /** Nivel que Kiba le puso al publicador: 'new' | 'verified' | 'trusted'; null si no tiene cuenta. */
  level: string | null;
  /** Badge «Publicador verificado»: nivel verified o trusted y todo lo demás cumplido. */
  verified: boolean;
}

/** El checklist de cada servicio. `states` son sus estados de entrada (de `listingStates`). */
export async function checklists(states: Map<string, ListingState>): Promise<Map<string, Checklist>> {
  const out = new Map<string, Checklist>();
  const names = [...states.keys()];
  if (names.length === 0) return out;
  const [identities, publishers] = await Promise.all([
    db
      .prepare(`SELECT service FROM service_identities WHERE service = ANY(?) AND superseded_at IS NULL AND status = 'linked' AND agent_id IS NOT NULL`)
      .all(names) as Promise<Array<{ service: string }>>,
    db
      .prepare(`SELECT ua.service, u.publisher_trust AS level, u.spend_address AS wallet FROM user_agents ua JOIN users u ON u.id = ua.user_id WHERE ua.service = ANY(?)`)
      .all(names) as Promise<Array<{ service: string; level: string | null; wallet: string | null }>>,
  ]);
  const linked = new Set(identities.map((i) => i.service));
  const publisher = new Map(publishers.map((p) => [p.service, p]));
  for (const [service, state] of states) {
    const p = publisher.get(service);
    const probe = state.probe === 'passed' || state.probe === 'off';
    const identity = linked.has(service);
    const wallet = !!p?.wallet;
    const level = p?.level ?? null;
    out.set(service, { probe, identity, wallet, level, verified: (level === 'verified' || level === 'trusted') && probe && identity && wallet });
  }
  return out;
}
