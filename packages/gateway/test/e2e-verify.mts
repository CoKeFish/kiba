// Prueba manual contra testnet (no corre en `npm test`): una wallet califica un servicio DIRECTO
// en Stellar 8004, sin pasar por Kiba; el gateway se entera mirando la red, publica el informe
// del puntaje y el programa público (scripts/verificar-puntaje.mts) lo compara con la cadena.
//
//   E2E_USER_SECRET=S...   (la wallet que califica: una cuenta de testnet con fondos; paga sus comisiones)
//   E2E_SERVICE=...        (opcional: un servicio de prueba ya enlazado a una identidad en el contrato de uso)
//     npx tsx test/e2e-verify.mts
//
// No usa ninguna clave de Kiba: lo único que se envía a la red son las transacciones de la wallet
// que califica (tres calificaciones y sus tres revocaciones, para dejar todo como estaba). El
// servicio es uno de prueba que quedó enlazado en el contrato de uso; aquí se anota en una base
// local vacía, y todo lo demás (los eventos de 8004, las lecturas, Horizon) es lo real.
import './_setup-env';
process.env.STELLAR_NETWORK = 'testnet';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'https://e2e.kiba.test';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Contract, Keypair, Networks, TransactionBuilder, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { TRUNCATE_SQL } from './_setup-env';
import { KNOWN_NETWORKS, StellarVerifyChain } from '../src/verify-chain';
import type { ReputationReport } from '../src/report';

const net = KNOWN_NETWORKS.testnet;
process.env.KIBA_USAGE_CONTRACT_ID = net.contracts.usage;
process.env.KIBA_8004_IDENTITY_ID = net.contracts.identity;
process.env.KIBA_8004_REPUTATION_ID = net.contracts.reputation;
delete process.env.KIBA_USAGE_REPORTER_SECRET; // esta prueba no firma nada con la clave de Kiba

const userSecret = process.env.E2E_USER_SECRET;
if (!userSecret) throw new Error('falta E2E_USER_SECRET');
const userKp = Keypair.fromSecret(userSecret);
const wallet = userKp.publicKey();
const service = process.env.E2E_SERVICE || 'prueba-fase3-1796612915';

const { db, initDb, pool } = await import('../src/db');
const { setRegistryReader } = await import('../src/agents');
const profile = await import('../src/profile');
const direct = await import('../src/direct');
const { reputationReport } = await import('../src/report');
await initDb();
await db.exec(TRUNCATE_SQL);
profile.setScoreEnabled(true);

const server = new rpc.Server(net.rpcUrl);
const chain = new StellarVerifyChain(net);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── El servicio, tal como está en la cadena ──────────────────────────────────
const id = await chain.identity(service);
assert.ok(id.agentId !== null && id.since !== null, `el servicio ${service} no tiene identidad enlazada en el contrato de uso`);
const agentId = id.agentId;
const owner = await chain.owner(agentId);
assert.ok(owner, `la identidad ${agentId} no existe en 8004`);
assert.notEqual(owner, wallet, 'la wallet que califica es la dueña del servicio: usa otra');
setRegistryReader({
  fetchAgent: (async (s: string) =>
    s === service ? { service, ownerAddress: owner, pricePerCallBaseUnits: 1_000_000n, endpoint: 'https://e2e.kiba.test', description: 'prueba', createdAt: BigInt(now()) } : null) as never,
});
await db
  .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'linked', ?)`)
  .run(service, owner, id.since, createHash('sha256').update(service).digest('hex').slice(0, 16), agentId, now());
console.log(`servicio ${service} → identidad ${agentId} de 8004 (desde la semana ${id.since}), dueño ${owner}`);
console.log('wallet que califica directo en 8004:', wallet);
const before = await chain.lastIndex(agentId, wallet);
console.log(`entradas previas de esa wallet sobre la identidad: ${before}`);

// ── Lo que hace la wallet, directo en el contrato de reputación ──────────────
async function send(fn: string, args: xdr.ScVal[]): Promise<string> {
  const tx = new TransactionBuilder(await server.getAccount(wallet), { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(net.contracts.reputation).call(fn, ...args))
    .setTimeout(120)
    .build();
  const ready = await server.prepareTransaction(tx);
  ready.sign(userKp);
  const sent = await server.sendTransaction(ready);
  assert.notEqual(sent.status, 'ERROR', `la red rechazó ${fn}: ${JSON.stringify(sent.errorResult ?? sent.status)}`);
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return sent.hash;
    if (r.status === 'FAILED') throw new Error(`${fn} falló en la red: ${sent.hash}`);
    await sleep(1500);
  }
  throw new Error(`${fn} no se confirmó: ${sent.hash}`);
}
async function giveDirect(value: number, tag1 = 'kiba', tag2 = 'utilidad'): Promise<{ index: number; hash: string }> {
  const hash = await send('give_feedback', [
    addr(wallet),
    u32(agentId),
    nativeToScVal(BigInt(value), { type: 'i128' }),
    u32(0),
    str(tag1),
    str(tag2),
    str(''),
    str(''),
    xdr.ScVal.scvBytes(Buffer.alloc(32)),
  ]);
  const index = await chain.lastIndex(agentId, wallet);
  console.log(`   → give_feedback(${tag1}/${tag2}, ${value}) directo en 8004: transacción ${hash}, número ${index}`);
  return { index, hash };
}
async function revokeDirect(index: number): Promise<void> {
  const hash = await send('revoke_feedback', [addr(wallet), u32(agentId), nativeToScVal(BigInt(index), { type: 'u64' })]);
  console.log(`   → revoke_feedback(número ${index}) directo en 8004: transacción ${hash}`);
}

// ── El gateway: mira la red, calcula y publica el informe ────────────────────
let tamper: ((r: ReputationReport) => void) | null = null;
const http = createServer((req, res) => {
  void (async () => {
    const m = /^\/v1\/reputation\/([^/?]+)$/.exec(req.url ?? '');
    const report = m ? await reputationReport(decodeURIComponent(m[1])) : null;
    if (!report) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'no_score' }));
      return;
    }
    const body = JSON.parse(JSON.stringify(report)) as ReputationReport;
    tamper?.(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  })();
});
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const api = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

type Mine = { up: boolean; index: number; via: string } | null;
async function myRating(): Promise<Mine> {
  const r = await reputationReport(service);
  const mine = r?.inputs.ratings.find((x) => x.wallet === wallet);
  return mine ? { up: mine.up, index: mine.index as number, via: mine.via } : null;
}
/** El gateway hace su pasada (leer los eventos de 8004 y recalcular) hasta ver lo esperado. */
async function gatewayPass(expected: Mine): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const run = await direct.runDirectJob();
    await profile.computeService(service);
    const mine = await myRating();
    if (JSON.stringify(mine && { up: mine.up, index: mine.index }) === JSON.stringify(expected && { up: expected.up, index: expected.index })) {
      console.log(`   el gateway leyó la red (${run.events} eventos, ${run.added} nuevas, ${run.revoked} revocadas) y recalculó: ${mine ? `cuenta el pulgar ${mine.up ? 'arriba' : 'abajo'} número ${mine.index}, visto «${mine.via}»` : 'no cuenta ninguna calificación de esa wallet'}`);
      return;
    }
    await sleep(3000);
  }
  throw new Error(`el gateway no llegó a ver lo esperado: ${JSON.stringify(expected)} (tiene ${JSON.stringify(await myRating())})`);
}
/** Corre el programa público contra el informe del gateway y devuelve su código de salida. */
async function verify(target = service): Promise<number> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/verificar-puntaje.mts', target, '--api', api], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += String(d)));
  child.stderr.on('data', (d) => (out += String(d)));
  const code = await new Promise<number>((r) => child.on('close', (c) => r(c ?? -1)));
  console.log(out.trimEnd().split('\n').map((l) => `   │ ${l}`).join('\n'));
  return code;
}
const CODES: Record<number, string> = { 0: 'coincide', 1: 'no coincide', 2: 'no se pudo verificar', 3: 'atrasado' };
async function expectVerdict(step: string, code: number, target = service): Promise<void> {
  console.log(`\n${step}`);
  const got = await verify(target);
  assert.equal(CODES[got] ?? got, CODES[code], `se esperaba «${CODES[code]}»`);
}

try {
  // ── 0. Lo que ya había en la red ───────────────────────────────────────────
  console.log('\n0. El gateway arranca con la base vacía y lee lo que ya hay en 8004');
  await gatewayPass(null);
  await expectVerdict('   El verificador, antes de calificar: coincide', 0);

  // ── 1. Pulgar abajo directo en 8004 ────────────────────────────────────────
  console.log('\n1. La wallet califica pulgar abajo DIRECTO en 8004, sin pasar por Kiba');
  const down = await giveDirect(0);
  await expectVerdict('   Antes de que el gateway lo vea: el verificador avisa que la cadena va adelante', 3);
  await gatewayPass({ up: false, index: down.index, via: 'direct' });
  await expectVerdict('   Después de la pasada del gateway: coincide', 0);

  // ── 2. Una entrada con otro formato no es una calificación de Kiba ─────────
  console.log('\n2. La misma wallet escribe en 8004 una entrada con otro formato (otro/cosa, 55)');
  await giveDirect(55, 'otro', 'cosa');
  await gatewayPass({ up: false, index: down.index, via: 'direct' });
  await expectVerdict('   No cuenta, ni para el gateway ni para el verificador: coincide', 0);

  // ── 3. Cambia de opinión, también directo ──────────────────────────────────
  console.log('\n3. Cambia de opinión: pulgar arriba directo en 8004');
  const up = await giveDirect(100);
  await gatewayPass({ up: true, index: up.index, via: 'direct' });
  await expectVerdict('   Cuenta la más nueva: coincide', 0);

  // ── 4. Si Kiba publicara otra cosa, se nota ────────────────────────────────
  tamper = (r) => {
    const mine = r.inputs.ratings.find((x) => x.wallet === wallet);
    if (mine) mine.up = false;
  };
  await expectVerdict('\n4. Si Kiba publicara ese pulgar arriba como pulgar abajo: no coincide', 1);
  tamper = (r) => {
    r.inputs.ratings = r.inputs.ratings.filter((x) => x.wallet !== wallet);
  };
  await expectVerdict('   Si Kiba escondiera la calificación: el verificador la encuentra en 8004', 3);
  tamper = (r) => {
    r.score = 0.99;
  };
  await expectVerdict('   Si Kiba publicara un puntaje más alto que el que dan sus datos: no coincide', 1);
  tamper = null;
  await expectVerdict('   Un servicio que no existe: no se puede verificar', 2, 'servicio-que-no-existe');

  // ── 5. Revoca directo: vuelve a contar la anterior ─────────────────────────
  console.log('\n5. Revoca el pulgar arriba directo en 8004');
  await revokeDirect(up.index);
  await expectVerdict('   Antes de que el gateway lo vea: el verificador avisa que ya está revocada', 3);
  await gatewayPass({ up: false, index: down.index, via: 'direct' });
  await expectVerdict('   Después de la pasada: vuelve a contar el pulgar abajo, y coincide', 0);

  // ── 6. Limpieza: la identidad de prueba queda como estaba ──────────────────
  console.log('\n6. Limpieza: revoca lo que quedaba');
  await revokeDirect(down.index);
  await revokeDirect(down.index + 1);
  await gatewayPass(null);
  await expectVerdict('   Sin calificaciones vigentes de esa wallet: coincide', 0);

  console.log('\nTodo comprobado en testnet.');
} finally {
  http.close();
  await pool.end();
}
