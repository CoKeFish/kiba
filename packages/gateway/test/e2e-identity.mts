// Prueba manual contra testnet (no corre en `npm test`): le da identidad en Stellar 8004 a un
// servicio inventado, por el mismo camino que usa el trabajo periódico, y comprueba en la red
// los casos que más importan: reintento con la respuesta perdida, cambio de dueño y renovación.
//
//   KIBA_USAGE_CONTRACT_ID=C... KIBA_USAGE_REPORTER_SECRET=S... KIBA_8004_IDENTITY_ID=C... \
//     E2E_OWNER=G... E2E_NEW_OWNER=G... npx tsx test/e2e-identity.mts
//
// El servicio no existe en el registro de Kiba: el «registro» de esta prueba es una lista en
// memoria. Lo demás (8004, el contrato de uso, la clave del reporter) es lo real.
import './_setup-env';
import assert from 'node:assert/strict';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';

const identity = await import('../src/identity');
const { getReporter, ContractError } = await import('../src/reporter');
const { weekOf } = await import('../src/usage');
const { db, initDb, pool } = await import('../src/db');
await initDb();

const IDENTITY_ID = process.env.KIBA_8004_IDENTITY_ID!;
const USAGE_ID = process.env.KIBA_USAGE_CONTRACT_ID!;
const REPUTATION_ID = process.env.KIBA_8004_REPUTATION_ID || 'CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55';
const owner = process.env.E2E_OWNER!;
const newOwner = process.env.E2E_NEW_OWNER!;
const service = process.env.E2E_SERVICE || `prueba-fase3-${Math.floor(Date.now() / 1000)}`;
const now = Math.floor(Date.now() / 1000);
const reporter = getReporter();
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });
const read = (contract: string, fn: string, args: xdr.ScVal[]) => reporter.read(contract, fn, args);
const total = async () => Number(await read(IDENTITY_ID, 'total_agents', []));
const fee = async (hash: string | null) => {
  if (!hash) return null;
  const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`);
  return r.ok ? `${Number(((await r.json()) as { fee_charged: string }).fee_charged) / 1e7} XLM` : null;
};
const row = async (svc: string) =>
  (await db.prepare('SELECT * FROM service_identities WHERE service = ? AND superseded_at IS NULL').get(svc)) as Record<string, unknown>;

// El «registro» de la prueba.
const registry = new Map<string, { service: string; owner: string; createdAt: number }>();
identity.setIdentitySources({
  catalog: async () => [...registry.values()],
  fetch: async (s) => registry.get(s) ?? null,
});
await db.exec('TRUNCATE service_identities RESTART IDENTITY');
identity.resetIdentityMemory();

console.log('reporter (Kiba):', reporter.address);
console.log('servicio:', service, '| dueño:', owner, '| dueño nuevo:', newOwner);

// ── 1. Servicio nuevo ────────────────────────────────────────────────────────
const before = await total();
const createdAt = now - 2 * 7 * 86_400;
registry.set(service, { service, owner, createdAt });
await identity.runIdentityJob();
let r = await row(service);
console.log('\n1. servicio nuevo →', { status: r.status, agent_id: r.agent_id, since: r.since, error: r.error });
assert.equal(r.status, 'linked');
const agentA = Number(r.agent_id);
assert.equal(await read(IDENTITY_ID, 'find_owner', [u32(agentA)]), owner);
assert.equal(await read(IDENTITY_ID, 'get_agent_wallet', [u32(agentA)]), null);
assert.equal(await read(IDENTITY_ID, 'agent_uri', [u32(agentA)]), identity.identityUri(String(r.uri_key)));
assert.equal(Number(await read(USAGE_ID, 'identity', [str(service)])), agentA);
assert.equal(Number(await read(USAGE_ID, 'identity_since', [str(service)])), weekOf(createdAt));
assert.equal(await total(), before + 1);
console.log('   registrar:', r.register_tx, await fee(r.register_tx as string));
console.log('   transferir:', r.transfer_tx, await fee(r.transfer_tx as string));
console.log('   enlazar:', r.link_tx, await fee(r.link_tx as string));
console.log('   agent_uri:', identity.identityUri(String(r.uri_key)));
console.log('   documento:', JSON.stringify(await identity.registrationDocument(String(r.uri_key))));

// ── 2. Segunda pasada: nada nuevo ────────────────────────────────────────────
await identity.runIdentityJob();
assert.equal(await total(), before + 1);
console.log('\n2. segunda pasada → sin identidades nuevas');

// ── 3. El registro entra pero el gateway no se entera ────────────────────────
const lost = `${service}-perdida`;
registry.set(lost, { service: lost, owner, createdAt: now });
await identity.ensureIdentity(registry.get(lost)!);
const pendingRow = await row(lost);
{
  // Lo que hace el trabajo, hasta justo después de enviar: firma, guarda y envía. No anota el resultado.
  const signed = await (async () => {
    const tx = await reporter.sign(IDENTITY_ID, 'register_with_uri', [addr(reporter.address), str(identity.identityUri(String(pendingRow.uri_key)))]);
    return { hash: tx.hash().toString('hex'), xdr: tx.toXDR(), expiresAt: Number(tx.timeBounds?.maxTime ?? 0), tx };
  })();
  await db
    .prepare(`UPDATE service_identities SET pending_xdr = ?, pending_hash = ?, pending_expires = ?, pending_sent_at = ?, registrar = ? WHERE id = ?`)
    .run(signed.xdr, signed.hash, signed.expiresAt, now, reporter.address, pendingRow.id);
  await reporter.send(signed.tx, 'register_with_uri');
  console.log('\n3. registro enviado sin anotar:', signed.hash);
}
assert.equal(await total(), before + 2);
await identity.runIdentityJob();
r = await row(lost);
console.log('   siguiente pasada →', { status: r.status, agent_id: r.agent_id, error: r.error });
assert.equal(r.status, 'linked');
assert.equal(Number(r.agent_id), before + 1);
assert.equal(await total(), before + 2); // no se registró otra
assert.equal(await read(IDENTITY_ID, 'find_owner', [u32(Number(r.agent_id))]), owner);

// ── 4. Kiba no puede calificar una identidad que todavía es suya ─────────────
const held = `${service}-de-kiba`;
registry.set(held, { service: held, owner: reporter.address, createdAt: now });
await identity.runIdentityJob();
r = await row(held);
assert.equal(r.status, 'linked');
assert.equal(r.transfer_tx, null);
const agentHeld = Number(r.agent_id);
const feedback = (agentId: number, uri: string) => [
  addr(reporter.address),
  u32(agentId),
  nativeToScVal(97n, { type: 'i128' }),
  u32(2),
  str('kiba'),
  str('prueba-fase3'),
  str('https://api.kiba.tools'),
  str(uri),
  xdr.ScVal.scvBytes(Buffer.alloc(32)),
];
let selfError: unknown = null;
try {
  await reporter.sign(REPUTATION_ID, 'give_feedback', feedback(agentHeld, 'https://api.kiba.tools/prueba'));
} catch (err) {
  selfError = err;
}
console.log('\n4. Kiba califica una identidad suya →', (selfError as Error)?.message);
assert.ok(selfError instanceof ContractError && selfError.code === 1);

// ── 5. Kiba atesta sobre una identidad ya transferida, con el enlace del motivo vacío ──
const emptyUriTx = await reporter.invoke(REPUTATION_ID, 'give_feedback', feedback(agentA, ''));
console.log('\n5. atestación con feedback_uri vacío → aceptada:', emptyUriTx, await fee(emptyUriTx));
console.log('   last_index de Kiba:', await read(REPUTATION_ID, 'get_last_index', [u32(agentA), addr(reporter.address)]));

// ── 6. Cambio de dueño (DR-16) ───────────────────────────────────────────────
registry.set(service, { service, owner: newOwner, createdAt: now });
await identity.runIdentityJob();
r = await row(service);
console.log('\n6. cambio de dueño →', { status: r.status, agent_id: r.agent_id, since: r.since, owner: r.owner, error: r.error });
assert.equal(r.status, 'linked');
const agentB = Number(r.agent_id);
assert.notEqual(agentB, agentA);
assert.equal(Number(r.since), weekOf(now) + 1);
assert.equal(await read(IDENTITY_ID, 'find_owner', [u32(agentB)]), newOwner);
assert.equal(await read(IDENTITY_ID, 'find_owner', [u32(agentA)]), owner); // la anterior sigue con su dueño
assert.equal(Number(await read(USAGE_ID, 'identity', [str(service)])), agentB);
assert.equal(Number(await read(USAGE_ID, 'identity_since', [str(service)])), weekOf(now) + 1);
console.log('   enlazar:', r.link_tx);
// La semana no retrocede: el contrato rechaza volver a la identidad anterior con su semana vieja.
let backError: unknown = null;
try {
  await reporter.sign(USAGE_ID, 'link_identity', [str(service), u32(agentA), u32(weekOf(createdAt))]);
} catch (err) {
  backError = err;
}
console.log('   volver a la identidad anterior →', (backError as Error)?.message);
assert.ok(backError instanceof ContractError && backError.code === 10);

// ── 7. Renovación de vigencia ────────────────────────────────────────────────
await db.prepare('UPDATE service_identities SET checked_at = ?, kept_alive_at = ? WHERE id = ?').run(now - 2 * 86_400, now - 31 * 86_400, r.id);
const kept = await identity.maintainIdentities();
console.log('\n7. renovación →', kept);
assert.equal(kept.keptAlive, 1);
assert.equal(Number(await read(USAGE_ID, 'identity', [str(service)])), agentB);
assert.equal(Number(await read(USAGE_ID, 'identity_since', [str(service)])), weekOf(now) + 1);

// ── 8. Varias escrituras seguidas al contrato de uso ─────────────────────────
// Cada una paga un alquiler que crece con cada bloque; sin margen en la comisión, alguna
// falla con `insufficient_refundable_fee` cuando entra un bloque después de simularse.
const burst: string[] = [];
for (let i = 0; i < 8; i++) burst.push(await reporter.invoke(USAGE_ID, 'link_identity', [str(service), u32(agentB), u32(weekOf(now) + 1)]));
console.log('\n8. ocho enlaces seguidos → todos entraron:', burst.length, '| último:', burst.at(-1), await fee(burst.at(-1)!));

console.log('\nTodo comprobado en testnet. Identidades creadas:', before, 'a', (await total()) - 1);
await pool.end();
