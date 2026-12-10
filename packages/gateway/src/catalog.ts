/**
 * El catálogo que reciben los agentes y el panel, ya ordenado (DR-17).
 *
 * El backend sabe qué servicios hay y qué tanto corresponde cada uno a una búsqueda; la
 * reputación vive en el gateway. Aquí se juntan las dos cosas:
 *
 *   1. Se le piden al backend hasta 100 servicios (con el texto de búsqueda, si hay).
 *   2. Se quitan los que no han pasado la prueba de entrada (listing.ts).
 *   3. A cada uno se le agrega su perfil de reputación (profile.ts).
 *   4. Se ordenan y se devuelven los primeros `limit`.
 *
 * El orden:
 *
 *   - Primero los servicios con historia (al menos 3 llamadas pagadas que cuentan), de mayor a
 *     menor relevancia × puntaje.
 *   - Después los «Nuevos» (sin historia suficiente o todavía sin puntaje), con la misma cuenta;
 *     el que no tiene puntaje usa el de un servicio del que no se sabe nada.
 *   - Al final los que terminaron mal para sus clientes (`lowQuality`).
 *
 * En una búsqueda van antes los que sí corresponden a lo buscado y después el resto, cada parte
 * con ese mismo orden: así un servicio con historia que no tiene nada que ver con la búsqueda no
 * queda encima de uno nuevo que sí. Sin búsqueda todos son igual de relevantes.
 *
 * Nada de esto deja al catálogo sin responder: si la reputación o la prueba de entrada no se
 * pueden leer, el catálogo sale en el orden del backend.
 */
import axios from 'axios';
import { BASE_SCORE, reputationProfiles, scoreEnabled, type ReputationProfile } from './profile';
import { checklists, listingStates, probeAndStore, probeMode, runProbeJob, type ListingState, type ProbeTarget } from './listing';

const BACKEND_URL = process.env.BACKEND_URL || 'http://backend:4000';

export const SEARCH_MODES = ['keyword', 'semantic', 'hybrid'] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
export const isSearchMode = (v: unknown): v is SearchMode => typeof v === 'string' && (SEARCH_MODES as readonly string[]).includes(v);

/** Cuántos servicios se le piden al backend: el orden se arma sobre esos (el tope del backend). */
export const CATALOG_FETCH = 100;
/** Cuántos se devuelven si no se pide otra cosa: lo mismo que devolvía el backend. */
export const CATALOG_DEFAULT_LIMIT = 20;
/** En una búsqueda, un resultado «corresponde» si su relevancia es al menos la mitad de la del mejor. */
export const RELEVANT_FROM = 0.5;

export type BackendFetch = (params: { q?: string; mode?: SearchMode; limit: number }) => Promise<unknown>;
const httpBackend: BackendFetch = async (params) => (await axios.get(`${BACKEND_URL}/agents`, { params, timeout: 20_000 })).data;
let backend: BackendFetch = httpBackend;
/** Tests: sustituye al backend (null = el de verdad). */
export function setCatalogBackend(f: BackendFetch | null): void {
  backend = f ?? httpBackend;
}

export type CatalogEntry = Record<string, unknown> & { service: string; reputation?: ReputationProfile };

export interface Candidate {
  entry: Record<string, unknown> & { service: string };
  /** La relevancia que le dio el backend en una búsqueda; null si no hubo búsqueda. */
  relevance: number | null;
  /** Posición en la respuesta del backend: el desempate final. */
  index: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Convierte la respuesta del backend (lista sin búsqueda, objeto con `results` en una búsqueda)
 * en candidatos. Lo que no sea un servicio con nombre se descarta, y un nombre repetido cuenta
 * una vez.
 */
export function candidates(raw: unknown): Candidate[] {
  const searched = isRecord(raw) && Array.isArray(raw.results);
  const list = Array.isArray(raw) ? raw : searched ? (raw.results as unknown[]) : null;
  if (!list) throw new Error('el backend no devolvió un catálogo');
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.service !== 'string' || !item.service || seen.has(item.service)) continue;
    seen.add(item.service);
    const score = Number(item.score);
    out.push({ entry: item as Candidate['entry'], relevance: searched ? (Number.isFinite(score) ? score : 0) : null, index: out.length });
  }
  return out;
}

/** 0 = con historia, 1 = «Nuevo», 2 = terminó mal. */
function groupOf(p: ReputationProfile | undefined): number {
  if (p?.lowQuality) return 2;
  return p?.state === 'established' ? 0 : 1;
}

/**
 * Ordena los candidatos (ver el encabezado del archivo). No cambia la lista que recibe.
 *
 * La relevancia de una búsqueda se lleva de 0 a 1 dentro de la lista (el mejor resultado vale 1
 * y el peor 0): así la cuenta no depende de la escala de cada modo de búsqueda.
 */
export function rank(list: Candidate[], profiles: Map<string, ReputationProfile>): Candidate[] {
  const found = list.filter((c) => c.relevance !== null).map((c) => c.relevance as number);
  const min = Math.min(...found);
  const max = Math.max(...found);
  const relevanceOf = (c: Candidate) => (c.relevance === null || max === min ? 1 : (c.relevance - min) / (max - min));
  const key = (c: Candidate) => {
    const p = profiles.get(c.entry.service);
    const score = typeof p?.score === 'number' && Number.isFinite(p.score) ? p.score : BASE_SCORE;
    const relevance = relevanceOf(c);
    return { band: relevance >= RELEVANT_FROM ? 0 : 1, group: groupOf(p), value: relevance * score, relevance };
  };
  return list
    .map((c) => ({ c, k: key(c) }))
    .sort((a, b) => a.k.band - b.k.band || a.k.group - b.k.group || b.k.value - a.k.value || b.k.relevance - a.k.relevance || a.c.index - b.c.index)
    .map((x) => x.c);
}

const targetOf = (e: Record<string, unknown> & { service: string }): ProbeTarget => ({
  service: e.service,
  endpoint: typeof e.endpoint === 'string' ? e.endpoint : '',
  owner: typeof e.ownerWallet === 'string' ? e.ownerWallet : '',
});

export interface Catalog {
  /** Presentes solo en una búsqueda. */
  query?: string;
  mode?: SearchMode;
  agents: CatalogEntry[];
}

/** El catálogo ordenado. `limit` va de 1 a 100 (20 si no se da). Lanza si el backend no responde. */
export async function catalog(opts: { q?: string; mode?: SearchMode; limit?: number } = {}): Promise<Catalog> {
  const q = opts.q?.trim() || undefined;
  const mode = q ? (opts.mode ?? 'hybrid') : undefined;
  const wanted = Number(opts.limit);
  const limit = Number.isFinite(wanted) && wanted >= 1 ? Math.min(Math.floor(wanted), CATALOG_FETCH) : CATALOG_DEFAULT_LIMIT;
  let list = candidates(await backend({ ...(q ? { q, mode } : {}), limit: CATALOG_FETCH }));

  // Prueba de entrada: el que no la ha pasado no aparece.
  let states = new Map<string, ListingState>();
  try {
    states = await listingStates(list.map((c) => targetOf(c.entry)));
    list = list.filter((c) => states.get(c.entry.service)?.listed !== false);
  } catch (err) {
    console.error('[catálogo] no se leyó la prueba de entrada; salen todos los servicios:', (err as Error).message);
  }

  let profiles = new Map<string, ReputationProfile>();
  if (scoreEnabled()) {
    try {
      profiles = await reputationProfiles(list.map((c) => c.entry.service));
    } catch (err) {
      console.error('[catálogo] sale sin perfil de reputación, en el orden del backend:', (err as Error).message);
    }
    // El badge «Publicador verificado» (DR-18) depende de la prueba de entrada: se pone aquí.
    const checks = await checklists(new Map(list.map((c) => [c.entry.service, states.get(c.entry.service) ?? { listed: true, probe: 'pending' as const }]))).catch(
      (err: Error) => {
        console.error('[catálogo] no se leyó el checklist de los publicadores:', err.message);
        return new Map<string, { verified: boolean }>();
      },
    );
    for (const [service, p] of profiles) p.publisher = { ...p.publisher, verified: checks.get(service)?.verified === true };
  }

  const agents = rank(list, profiles)
    .slice(0, limit)
    .map((c): CatalogEntry => {
      const reputation = profiles.get(c.entry.service);
      return reputation ? { ...c.entry, reputation } : { ...c.entry };
    });
  return { ...(q ? { query: q, mode } : {}), agents };
}

/** Los servicios registrados, como los ve la prueba de entrada. */
export async function registeredTargets(): Promise<ProbeTarget[]> {
  return candidates(await backend({ limit: CATALOG_FETCH })).map((c) => targetOf(c.entry));
}

/** Trabajo periódico de la prueba de entrada sobre los servicios registrados. Nunca lanza. */
export async function runEntryProbes(): Promise<{ probed: number; passed: number; failed: number }> {
  try {
    return await runProbeJob(await registeredTargets());
  } catch (err) {
    console.error('[entrada] no se pudo hacer la pasada de pruebas:', (err as Error).message);
    return { probed: 0, passed: 0, failed: 0 };
  }
}

// ─── Lo que ve el publicador de sus servicios ───────────────────────────────

/** Un servicio propio tal como está en el registro. */
export interface OwnService {
  service: string;
  endpoint: string;
  owner: string;
}

/**
 * Le agrega a cada servicio del publicador cómo va su entrada al catálogo (`listing`), lo que le
 * falta para el badge (`checklist`) y su perfil de reputación. Si algo no se puede leer, los
 * devuelve tal como llegaron.
 */
export async function withListing<T extends OwnService>(agents: T[]): Promise<T[]> {
  if (agents.length === 0) return agents;
  try {
    const states = await listingStates(agents.map((a) => ({ service: a.service, endpoint: a.endpoint, owner: a.owner })));
    const checks = await checklists(states);
    const profiles = scoreEnabled() ? await reputationProfiles(agents.map((a) => a.service)).catch(() => new Map<string, ReputationProfile>()) : new Map<string, ReputationProfile>();
    return agents.map((a) => {
      const checklist = checks.get(a.service);
      const profile = profiles.get(a.service);
      const reputation = profile ? { ...profile, publisher: { ...profile.publisher, verified: checklist?.verified === true } } : undefined;
      return { ...a, listing: states.get(a.service), checklist, ...(reputation ? { reputation } : {}) };
    });
  } catch (err) {
    console.error('[catálogo] no se leyó el estado de entrada de los servicios propios:', (err as Error).message);
    return agents;
  }
}

/** Entre un «probar ahora» y el siguiente, para que el botón no sirva para bombardear una dirección. */
export const PROBE_NOW_EVERY_SECONDS = 30;

/**
 * «Probar ahora»: el publicador pide la prueba de entrada de un servicio suyo sin esperar al
 * reintento. Si se probó hace menos de 30 segundos devuelve ese resultado sin volver a visitar.
 */
export async function probeNow<T extends OwnService>(agent: T): Promise<T> {
  const target = { service: agent.service, endpoint: agent.endpoint, owner: agent.owner };
  const before = (await listingStates([target])).get(agent.service);
  const recent = before?.checkedAt != null && Math.floor(Date.now() / 1000) - before.checkedAt < PROBE_NOW_EVERY_SECONDS;
  if (probeMode() !== 'off' && !recent) await probeAndStore(target);
  return (await withListing([agent]))[0];
}
