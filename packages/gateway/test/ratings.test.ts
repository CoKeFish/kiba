// _setup-env.ts establece DATABASE_URL/CHAIN/etc antes de que se carguen los
// módulos del gateway. Debe ir PRIMERO (ESM evalúa imports en orden).
import { TRUNCATE_SQL } from './_setup-env';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr, type Transaction } from '@stellar/stellar-sdk';
import { db, initDb, pool } from '../src/db';
import { setRegistryReader } from '../src/agents';
import { ContractError } from '../src/reporter';
import { setSpendChain, submitPrepared, type PreparedTx, type SpendChain } from '../src/spend';
import {
  RATING_REASONS,
  RatingError,
  createRating,
  feedbackDocument,
  getRating,
  prepareRating,
  ratingState,
  ratingsEnabled,
  runRatingsJob,
  setRatingChain,
  type FeedbackCall,
  type RatingChain,
  type RatingErrorCode,
} from '../src/ratings';

const PASS = Networks.TESTNET;
const REPUTATION = new Contract(StrKey.encodeContract(Buffer.alloc(32, 7)));
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;

interface Feedback {
  wallet: string;
  value: bigint;
  tag1: string;
  tag2: string;
  uri: string;
  hash: string;
}

/**
 * 8004 y la red en memoria, con las reglas que importan aquí: el dueño de una identidad no la
 * califica, cada cuenta tiene un número de secuencia que solo avanza, una transacción no entra
 * dos veces y una vencida no entra. Los interruptores simulan las fallas de una red real.
 */
class FakeNet implements RatingChain {
  agents = new Map<number, { owner: string; operators: Set<string>; feedback: Feedback[] }>();
  /** Número de secuencia actual de cada cuenta. */
  seq = new Map<string, bigint>();
  /** Lo que la red sabe de cada transacción, por el hash de la que firmó el usuario. */
  txs = new Map<string, { status: 'success' | 'failed'; outer: string }>();
  /** Transacciones que entraron, en orden (hash de la que quedó en la red). */
  sent: string[] = [];
  builds = 0;
  mode: {
    /** 'down' = el RPC no responde; 'fee' = la red pide más que el tope. */
    build?: 'down' | 'fee';
    /** 'fail' = no entra; 'lose' = entra pero la respuesta se pierde; 'chain-fails' = entra y falla; 'no-funds' = Kiba sin XLM. */
    submit?: 'fail' | 'lose' | 'chain-fails' | 'no-funds';
    index?: 'fail';
    /** Horizon todavía no conoce ninguna transacción. */
    status?: 'lag';
  } = {};
  delayMs = 0;

  addAgent(id: number, owner: string) {
    this.agents.set(id, { owner, operators: new Set(), feedback: [] });
  }
  all(agentId: number): Feedback[] {
    return this.agents.get(agentId)?.feedback ?? [];
  }

  async build(call: FeedbackCall): Promise<string> {
    this.builds++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.mode.build === 'down') throw new Error('RPC no responde');
    if (this.mode.build === 'fee') throw new RatingError('fee_too_high', 'la red está pidiendo una comisión más alta de lo normal; intenta de nuevo más tarde');
    const agent = this.agents.get(call.agentId);
    if (!agent) throw new ContractError(6, '8004 rechazó la calificación: error #6');
    if (agent.owner === call.wallet || agent.operators.has(call.wallet)) throw new ContractError(1, '8004 rechazó la calificación: error #1');
    const str = (s: string) => nativeToScVal(s, { type: 'string' });
    return new TransactionBuilder(new Account(call.wallet, (this.seq.get(call.wallet) ?? 0n).toString()), { fee: '100', networkPassphrase: PASS })
      .addOperation(
        REPUTATION.call(
          'give_feedback',
          nativeToScVal(call.wallet, { type: 'address' }),
          xdr.ScVal.scvU32(call.agentId),
          nativeToScVal(call.value, { type: 'i128' }),
          xdr.ScVal.scvU32(0),
          str('kiba'),
          str('utilidad'),
          str('https://api.kiba.tools/mcp'),
          str(call.uri),
          xdr.ScVal.scvBytes(Buffer.from(call.hash, 'hex')),
        ),
      )
      .setTimeout(600)
      .build()
      .toXDR();
  }

  async lastIndex(agentId: number, wallet: string): Promise<number> {
    if (this.mode.index === 'fail') throw new Error('RPC no responde');
    return this.all(agentId).filter((f) => f.wallet === wallet).length;
  }

  /** Lo que hace la red con una transacción firmada. */
  land(signedXdr: string): string {
    const tx = TransactionBuilder.fromXDR(signedXdr, PASS) as Transaction;
    const inner = tx.hash().toString('hex');
    if (BigInt(tx.sequence) !== (this.seq.get(tx.source) ?? 0n) + 1n) throw new Error('[wallet] rechazada al enviar: txBadSeq');
    if (Number(tx.timeBounds?.maxTime ?? 0) < now()) throw new Error('[wallet] rechazada al enviar: txTooLate');
    this.seq.set(tx.source, BigInt(tx.sequence));
    const outer = `bump-${inner.slice(0, 16)}`;
    if (this.mode.submit === 'chain-fails') {
      this.txs.set(inner, { status: 'failed', outer });
      throw new Error(`[wallet] tx ${outer} FAILED`);
    }
    const args = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.invokeContract().args();
    const agent = this.agents.get(args[1].u32());
    if (!agent) throw new Error('identidad inexistente');
    agent.feedback.push({
      wallet: String(scValToNative(args[0])),
      value: BigInt(scValToNative(args[2])),
      tag1: String(scValToNative(args[4])),
      tag2: String(scValToNative(args[5])),
      uri: String(scValToNative(args[7])),
      hash: Buffer.from(scValToNative(args[8]) as Uint8Array).toString('hex'),
    });
    this.txs.set(inner, { status: 'success', outer });
    this.sent.push(outer);
    return outer;
  }

  /** La parte de la red que usa spend.ts. */
  spend(): SpendChain {
    return {
      passphrase: () => PASS,
      submitSponsored: async (signedXdr: string) => {
        if (this.mode.submit === 'no-funds') throw new Error('[wallet] collector GKIBA sin fondos (XLM)');
        if (this.mode.submit === 'fail') throw new Error('[wallet] rechazada al enviar: ERROR');
        const outer = this.land(signedXdr);
        if (this.mode.submit === 'lose') throw new Error('se cortó la conexión');
        return outer;
      },
      txStatus: async (hash: string) => {
        const t = this.mode.status === 'lag' ? undefined : this.txs.get(hash);
        return t ? { status: t.status, hash: t.outer } : { status: 'not_found' as const };
      },
    } as unknown as SpendChain;
  }
}

let net: FakeNet;
/** Servicios en el registro de Kiba: nombre → wallet dueña. */
const registry = new Map<string, string>();
let nextAgent = 1;

before(async () => {
  await initDb();
});

after(async () => {
  setSpendChain(null);
  setRatingChain(null);
  setRegistryReader(null);
  await pool.end();
});

beforeEach(async () => {
  await db.exec(TRUNCATE_SQL);
  net = new FakeNet();
  registry.clear();
  nextAgent = 1;
  setSpendChain(net.spend());
  setRatingChain(net);
  setRegistryReader({
    fetchAgent: async (service: string) =>
      registry.has(service)
        ? ({ service, ownerAddress: registry.get(service)!, pricePerCallBaseUnits: 1n, endpoint: 'https://x', description: '' } as never)
        : null,
  });
});

// ─── Ayudas ─────────────────────────────────────────────────────────────────

async function user(email: string, kp?: Keypair, kind: 'privy' | 'external' = 'privy'): Promise<number> {
  const r = await db
    .prepare(`INSERT INTO users (email, password_hash, balance_lamports, created_at, spend_address, spend_kind) VALUES (?, 'x', 0, ?, ?, ?) RETURNING id`)
    .run(email, now(), kp?.publicKey() ?? null, kp ? kind : null);
  return Number(r.lastInsertRowid);
}

/** Publica un servicio: queda en el registro y con su identidad de 8004 enlazada. */
async function publish(service: string, owner: string, opts: { ownerUser?: number; status?: string } = {}): Promise<number> {
  const agentId = nextAgent++;
  registry.set(service, owner);
  net.addAgent(agentId, owner);
  await db.prepare('UPDATE service_identities SET superseded_at = ? WHERE service = ? AND superseded_at IS NULL').run(now(), service);
  await db
    .prepare(`INSERT INTO service_identities (service, owner, since, uri_key, agent_id, status, created_at) VALUES (?, ?, 0, ?, ?, ?, ?)`)
    .run(service, owner, `${agentId}`.padStart(16, 'a'), agentId, opts.status ?? 'linked', now());
  if (opts.ownerUser) {
    await db
      .prepare('INSERT INTO user_agents (service, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (service) DO UPDATE SET user_id = EXCLUDED.user_id')
      .run(service, opts.ownerUser, now());
  }
  return agentId;
}

/** Una llamada pagada de ese usuario a ese servicio. Devuelve el id de la ganancia. */
async function pay(userId: number, service: string, amount = 1_000_000, extra: { refunded?: number; batch?: number | null; payer?: string } = {}): Promise<number> {
  const r = await db
    .prepare(
      `INSERT INTO agent_earnings (service, pay_to, amount_lamports, created_at, user_id, refunded, usage_batch_id, payer_address)
       VALUES (?, 'GPUBLISHER', ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .run(service, amount, now(), userId, extra.refunded ?? 0, extra.batch ?? null, extra.payer ?? null);
  return Number(r.lastInsertRowid);
}

/** Firma del hash, como la devuelve Privy. */
const signHash = (kp: Keypair, hash: string) => '0x' + kp.sign(Buffer.from(hash, 'hex')).toString('hex');
const send = (userId: number, kp: Keypair, tx: PreparedTx) => submitPrepared(userId, { hash: tx.hash, signature: signHash(kp, tx.hash) });
/** Firma del XDR completo, como una wallet externa. */
function signXdr(kp: Keypair, tx: PreparedTx): string {
  const t = TransactionBuilder.fromXDR(tx.xdr, PASS) as Transaction;
  t.sign(kp);
  return t.toXDR();
}

/** Califica de principio a fin: crea, arma, firma y envía. */
async function rate(userId: number, kp: Keypair, service: string, thumb: 'up' | 'down' = 'up', reason?: string) {
  const created = await createRating(userId, { service, thumb, reason: reason ?? RATING_REASONS[thumb][0] });
  const p = await prepareRating(userId, created.ratingId);
  await send(userId, kp, p.tx!);
  return getRating(userId, created.ratingId);
}

async function fails(p: Promise<unknown>, code: RatingErrorCode): Promise<RatingError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof RatingError, `se esperaba un RatingError «${code}», llegó: ${(err as Error).message}`);
    assert.equal(err.code, code, err.message);
    return err;
  }
  assert.fail(`se esperaba el rechazo «${code}» y no hubo`);
}

const observations = async () =>
  (await db.prepare(`SELECT * FROM reputation_observations WHERE source = 'rating' ORDER BY id`).all()) as Array<Record<string, unknown>>;
const usable = async () =>
  ((await db.prepare(`SELECT COUNT(*)::int AS n FROM spend_prepared WHERE kind = 'rating' AND used = 0`).get()) as { n: number }).n;
const ratingRows = async () => (await db.prepare('SELECT * FROM service_ratings ORDER BY created_at, id').all()) as Array<Record<string, unknown>>;
/** Hace pasar el tiempo para una calificación: sus transacciones armadas quedan `seconds` más viejas. */
async function age(ratingId: string, seconds: number) {
  await db.prepare('UPDATE service_ratings SET prepared_at = prepared_at - ? WHERE id = ?').run(seconds, ratingId);
  await db.prepare('UPDATE service_rating_txs SET created_at = created_at - ? WHERE rating_id = ?').run(seconds, ratingId);
  await db
    .prepare(`UPDATE spend_prepared SET created_at = created_at - ? WHERE hash IN (SELECT hash FROM service_rating_txs WHERE rating_id = ?)`)
    .run(seconds, ratingId);
}

/** Lo de siempre: un publicador con su servicio y un cliente con wallet que ya lo pagó. */
async function scene(service = 'traductor') {
  const ownerKp = Keypair.random();
  const owner = await user(`dueno-${service}@x.com`, ownerKp);
  const agentId = await publish(service, ownerKp.publicKey(), { ownerUser: owner });
  const kp = Keypair.random();
  const client = await user(`cliente-${service}@x.com`, kp);
  await pay(client, service);
  return { service, owner, ownerKp, agentId, client, kp };
}

// ─── Quién puede calificar ──────────────────────────────────────────────────

test('quien pagó un servicio puede calificarlo: queda pendiente, con un enlace para firmar', async () => {
  const s = await scene();
  const r = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'accurate' });
  assert.equal(r.status, 'needs_signature');
  assert.match(r.ratingId, /^rat_[0-9a-f]{24}$/);
  assert.ok(r.signUrl?.endsWith(`/app/rate/${r.ratingId}`));
  assert.equal(r.thumb, 'up');
  assert.equal(r.reasonLabel, 'Respondió bien lo que pedí');
  assert.equal(r.hasWallet, true);
  assert.equal(r.counts, true);
  assert.match(r.nextStep, /abrir signUrl y firmarla con su wallet/);
  assert.match(r.nextStep, /nadie puede calificar por él, ni siquiera Kiba/, 'explica por qué se firma');
  assert.match(r.nextStep, /si su wallet muestra una comisión, la paga Kiba/, 'aclara que no le cuesta');
  assert.doesNotMatch(r.nextStep, /empezará a contar/);
  assert.equal(net.builds, 0, 'crear no arma ninguna transacción');
  assert.equal(net.sent.length, 0);
});

test('sin wallet vinculada se puede dejar pendiente, pero no se arma nada para firmar', async () => {
  const s = await scene();
  const sinWallet = await user('sinwallet@x.com');
  await pay(sinWallet, s.service);
  const r = await createRating(sinWallet, { service: s.service, thumb: 'down', reason: 'slow' });
  assert.equal(r.hasWallet, false);
  assert.equal(r.counts, false);
  assert.match(r.nextStep, /todavía no tiene una wallet vinculada/);
  assert.match(r.nextStep, /nadie puede calificar por él, ni siquiera Kiba/, 'también se explica a quien aún no tiene wallet');
  assert.match(r.nextStep, /si su wallet muestra una comisión, la paga Kiba/);
  const err = await fails(prepareRating(sinWallet, r.ratingId), 'no_wallet');
  assert.match(err.message, /vincular tu wallet/);
  assert.equal(net.builds, 0);
  assert.equal(await usable(), 0);
});

test('quien nunca pagó ese servicio no lo califica', async () => {
  const s = await scene();
  const kp = Keypair.random();
  const otro = await user('otro@x.com', kp);
  await fails(createRating(otro, { service: s.service, thumb: 'up', reason: 'fast' }), 'not_paid');
  // Haber pagado otro servicio no cuenta.
  const s2 = await scene('resumidor');
  await pay(otro, s2.service);
  await fails(createRating(otro, { service: s.service, thumb: 'up', reason: 'fast' }), 'not_paid');
  assert.equal((await ratingRows()).length, 0);
});

test('una llamada que costó 0 no da derecho a calificar', async () => {
  const s = await scene();
  const kp = Keypair.random();
  const gratis = await user('gratis@x.com', kp);
  await pay(gratis, s.service, 0);
  await fails(createRating(gratis, { service: s.service, thumb: 'up', reason: 'fast' }), 'not_paid');
});

test('si la llamada se reembolsó, igual puede calificar: pagó y algo salió mal', async () => {
  const s = await scene();
  const kp = Keypair.random();
  const reembolsado = await user('reembolsado@x.com', kp);
  await pay(reembolsado, s.service, 1_000_000, { refunded: 1_000_000 });
  const r = await rate(reembolsado, kp, s.service, 'down', 'wrong');
  assert.equal(r.status, 'confirmed');
  assert.equal(net.all(s.agentId)[0].value, 0n);
});

test('un servicio sin identidad lista todavía no se puede calificar', async () => {
  const kp = Keypair.random();
  const client = await user('c@x.com', kp);
  // Publicado, pero su identidad aún no está enlazada en el contrato de uso.
  await publish('nuevo', Keypair.random().publicKey(), { status: 'transferred' });
  await pay(client, 'nuevo');
  const err = await fails(createRating(client, { service: 'nuevo', thumb: 'up', reason: 'fast' }), 'no_identity');
  assert.match(err.message, /todavía no tiene lista/);
  // Publicado y sin ninguna fila de identidad.
  registry.set('sin-fila', Keypair.random().publicKey());
  await pay(client, 'sin-fila');
  await fails(createRating(client, { service: 'sin-fila', thumb: 'up', reason: 'fast' }), 'no_identity');
});

test('los servicios externos no se califican en esta versión', async () => {
  const kp = Keypair.random();
  const client = await user('c@x.com', kp);
  await pay(client, 'ext:clima');
  await fails(createRating(client, { service: 'ext:clima', thumb: 'up', reason: 'fast' }), 'external');
});

test('un servicio dado de baja ya no se califica, aunque se haya pagado antes', async () => {
  const s = await scene();
  registry.delete(s.service);
  await fails(createRating(s.client, { service: s.service, thumb: 'down', reason: 'wrong' }), 'not_published');
  // Un nombre que nunca existió y que nadie pagó: no se le dice más que «no lo pagaste».
  await fails(createRating(s.client, { service: 'no-existe', thumb: 'up', reason: 'fast' }), 'not_paid');
});

test('la cuenta que publicó el servicio no lo califica, aunque se haya pagado a sí misma', async () => {
  const s = await scene();
  await pay(s.owner, s.service);
  await fails(createRating(s.owner, { service: s.service, thumb: 'up', reason: 'accurate' }), 'own_service');
  assert.equal(net.builds, 0);
});

test('otra cuenta con la wallet dueña del servicio tampoco lo califica', async () => {
  // El servicio se publicó desde código: no está en la lista de ninguna cuenta.
  const ownerKp = Keypair.random();
  const agentId = await publish('desde-codigo', ownerKp.publicKey());
  const cuenta = await user('duena@x.com', ownerKp);
  await pay(cuenta, 'desde-codigo');
  await fails(createRating(cuenta, { service: 'desde-codigo', thumb: 'up', reason: 'accurate' }), 'own_service');
  assert.equal(net.all(agentId).length, 0);
});

test('si 8004 dice que quien califica es operador de la identidad, no se arma nada', async () => {
  const s = await scene();
  net.agents.get(s.agentId)!.operators.add(s.kp.publicKey());
  const r = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'accurate' });
  await fails(prepareRating(s.client, r.ratingId), 'own_service');
  assert.equal(await usable(), 0);
});

test('si la identidad ya no existe en 8004, se le dice que intente después', async () => {
  const s = await scene();
  const r = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'accurate' });
  net.agents.delete(s.agentId);
  await fails(prepareRating(s.client, r.ratingId), 'no_identity');
  assert.equal(await usable(), 0);
});

test('pulgar o motivo inválidos se rechazan antes de guardar nada', async () => {
  const s = await scene();
  const bad: Array<[unknown, unknown]> = [
    ['arriba', 'accurate'],
    [undefined, 'accurate'],
    [1, 'accurate'],
    ['up', 'wrong'], // motivo de pulgar abajo
    ['down', 'fast'], // motivo de pulgar arriba
    ['up', ''],
    ['up', undefined],
    ['up', 'me encantó, 10/10'], // texto libre
    ['down', { $ne: null }],
  ];
  for (const [thumb, reason] of bad) {
    await fails(createRating(s.client, { service: s.service, thumb, reason }), 'invalid');
  }
  await fails(createRating(s.client, { service: '', thumb: 'up', reason: 'fast' }), 'invalid');
  await fails(createRating(s.client, { service: 'x'.repeat(65), thumb: 'up', reason: 'fast' }), 'invalid');
  assert.equal((await ratingRows()).length, 0);
});

test('sin los contratos de 8004 configurados, calificar está apagado', async () => {
  const s = await scene();
  setRatingChain(null);
  const saved = process.env.KIBA_8004_REPUTATION_ID;
  delete process.env.KIBA_8004_REPUTATION_ID;
  try {
    assert.equal(ratingsEnabled(), false);
    await fails(createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' }), 'disabled');
    assert.deepEqual(await runRatingsJob(), { checked: 0 });
  } finally {
    if (saved !== undefined) process.env.KIBA_8004_REPUTATION_ID = saved;
    setRatingChain(net);
  }
});

// ─── Firmar y enviar ────────────────────────────────────────────────────────

test('pulgar arriba firmado con wallet de Privy: queda en 8004 y deja una observación', async () => {
  const s = await scene();
  const r = await rate(s.client, s.kp, s.service, 'up', 'accurate');
  assert.equal(r.status, 'confirmed');
  assert.equal(r.signUrl, null);
  assert.equal(r.txHash, net.sent[0]);
  assert.ok(r.explorerUrl?.includes(net.sent[0]));
  assert.equal(r.feedbackIndex, 1);
  assert.equal(r.agentId, s.agentId);
  assert.equal(r.wallet, s.kp.publicKey());
  const fb = net.all(s.agentId);
  assert.equal(fb.length, 1);
  assert.deepEqual({ wallet: fb[0].wallet, value: fb[0].value, tag1: fb[0].tag1, tag2: fb[0].tag2 }, { wallet: s.kp.publicKey(), value: 100n, tag1: 'kiba', tag2: 'utilidad' });
  const obs = await observations();
  assert.equal(obs.length, 1);
  assert.equal(obs[0].service, s.service);
  assert.equal(obs[0].dimension, 'usefulness');
  assert.equal(Number(obs[0].outcome), 1);
  assert.equal(obs[0].payer_address, s.kp.publicKey());
  assert.equal(Number(obs[0].user_id), s.client);
});

test('pulgar abajo firmado con wallet externa (el XDR completo): vale 0 en 8004', async () => {
  const ownerKp = Keypair.random();
  const agentId = await publish('lento', ownerKp.publicKey());
  const kp = Keypair.random();
  const client = await user('externa@x.com', kp, 'external');
  await pay(client, 'lento');
  const created = await createRating(client, { service: 'lento', thumb: 'down', reason: 'slow' });
  const p = await prepareRating(client, created.ratingId);
  assert.deepEqual(p.wallet, { address: kp.publicKey(), kind: 'external' });
  await submitPrepared(client, { signedXdr: signXdr(kp, p.tx!) });
  assert.equal(net.all(agentId)[0].value, 0n);
  assert.equal(Number((await observations())[0].outcome), 0);
  assert.equal((await getRating(client, created.ratingId)).status, 'confirmed');
});

test('una firma de otra wallet se rechaza y la calificación sigue pendiente', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  const intruso = Keypair.random();
  await assert.rejects(send(s.client, intruso, p.tx!), /la firma no corresponde a la wallet/);
  await assert.rejects(submitPrepared(s.client, { signedXdr: signXdr(intruso, p.tx!) }), /la firma no corresponde a la wallet/);
  assert.equal(net.sent.length, 0);
  assert.equal((await getRating(s.client, created.ratingId)).status, 'needs_signature');
  // Con la firma correcta, la misma transacción sí entra.
  await send(s.client, s.kp, p.tx!);
  assert.equal(net.sent.length, 1);
});

test('otra cuenta no puede enviar la transacción de una calificación ajena, ni con una firma válida', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  const otro = await user('otro@x.com', Keypair.random());
  await assert.rejects(submitPrepared(otro, { hash: p.tx!.hash, signature: signHash(s.kp, p.tx!.hash) }), /no preparada por Kiba/);
  assert.equal(net.sent.length, 0);
});

test('doble clic al firmar: entra una sola transacción y queda una sola observación', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  const results = await Promise.allSettled([send(s.client, s.kp, p.tx!), send(s.client, s.kp, p.tx!), send(s.client, s.kp, p.tx!)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(net.sent.length, 1);
  assert.equal(net.all(s.agentId).length, 1);
  assert.equal((await observations()).length, 1);
  // Y enviarla otra vez después tampoco hace nada.
  await assert.rejects(send(s.client, s.kp, p.tx!), /ya enviada/);
  assert.equal(net.all(s.agentId).length, 1);
});

test('si tarda más de 10 minutos en firmar, la transacción vence y se arma otra', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  await age(created.ratingId, 601);
  await assert.rejects(send(s.client, s.kp, p1.tx!), /venció/);
  assert.equal(net.sent.length, 0);
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  await send(s.client, s.kp, p2.tx!);
  assert.equal((await getRating(s.client, created.ratingId)).status, 'confirmed');
  assert.equal(net.all(s.agentId).length, 1);
});

test('a una transacción armada con menos de 2 minutos de vida no se la reutiliza', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  await age(created.ratingId, 500);
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  await assert.rejects(send(s.client, s.kp, p1.tx!), /ya enviada/, 'la anterior deja de servir');
  await send(s.client, s.kp, p2.tx!);
  assert.equal(net.all(s.agentId).length, 1);
});

test('si firmó otra cosa en medio (cambió la secuencia de su cuenta), se arma otra y entra', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'incomplete' });
  const p1 = await prepareRating(s.client, created.ratingId);
  // El usuario recarga su depósito con la misma wallet antes de firmar la calificación.
  net.seq.set(s.kp.publicKey(), 5n);
  await assert.rejects(send(s.client, s.kp, p1.tx!), /txBadSeq/);
  assert.equal(net.sent.length, 0);
  assert.equal((await getRating(s.client, created.ratingId)).status, 'needs_signature');
  // Sin pedir una nueva, el gateway devolvería la misma (sigue vigente): por eso el panel pide `fresh`.
  assert.equal((await prepareRating(s.client, created.ratingId)).tx!.hash, p1.tx!.hash);
  const p2 = await prepareRating(s.client, created.ratingId, { fresh: true });
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  await send(s.client, s.kp, p2.tx!);
  assert.equal(net.all(s.agentId).length, 1);
  assert.equal((await observations()).length, 1);
});

test('si cambia de wallet entre crear la calificación y firmarla, se arma con la wallet actual', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const nueva = Keypair.random();
  await db.prepare('UPDATE users SET spend_address = ?, spend_kind = ? WHERE id = ?').run(nueva.publicKey(), 'external', s.client);
  const p = await prepareRating(s.client, created.ratingId);
  assert.equal(p.wallet!.address, nueva.publicKey());
  assert.equal((TransactionBuilder.fromXDR(p.tx!.xdr, PASS) as Transaction).source, nueva.publicKey());
  await assert.rejects(send(s.client, s.kp, p.tx!), /la firma no corresponde/);
  await submitPrepared(s.client, { signedXdr: signXdr(nueva, p.tx!) });
  assert.equal(net.all(s.agentId)[0].wallet, nueva.publicKey());
  assert.equal((await observations())[0].payer_address, nueva.publicKey());
});

test('si cambia de wallet con la transacción ya armada, la vieja deja de servir', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  const nueva = Keypair.random();
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(nueva.publicKey(), s.client);
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  assert.equal(p2.wallet!.address, nueva.publicKey());
  await assert.rejects(send(s.client, s.kp, p1.tx!), /ya enviada/);
  await send(s.client, nueva, p2.tx!);
  assert.equal(net.all(s.agentId).length, 1);
  assert.equal(net.all(s.agentId)[0].wallet, nueva.publicKey());
});

test('si el servicio cambia de dueño antes de firmar, la calificación va a la identidad nueva (DR-16)', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'wrong' });
  const p1 = await prepareRating(s.client, created.ratingId);
  // Otro publicador registra el mismo nombre. Mientras el gateway no le da identidad, no se califica.
  const nuevoDueno = Keypair.random().publicKey();
  registry.set(s.service, nuevoDueno);
  await fails(prepareRating(s.client, created.ratingId), 'no_identity');
  // Ya tiene su identidad nueva.
  const agentB = await publish(s.service, nuevoDueno);
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  await assert.rejects(send(s.client, s.kp, p1.tx!), /ya enviada/, 'la armada para el dueño anterior ya no sirve');
  await send(s.client, s.kp, p2.tx!);
  assert.equal(net.all(s.agentId).length, 0, 'el dueño anterior no recibe la calificación');
  assert.equal(net.all(agentB).length, 1);
  assert.equal((await getRating(s.client, created.ratingId)).agentId, agentB);
});

// ─── Cuando algo se corta ───────────────────────────────────────────────────

test('la red aceptó la firma pero la respuesta se perdió: queda confirmada sin duplicar nada', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'good_value' });
  const p = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p.tx!), /se cortó la conexión/);
  net.mode.submit = undefined;
  assert.equal(net.all(s.agentId).length, 1, 'la calificación sí entró en 8004');
  // El trabajo periódico espera 30 segundos antes de mirar una transacción recién armada.
  assert.deepEqual(await runRatingsJob(), { checked: 0 });
  await age(created.ratingId, 31);
  assert.deepEqual(await runRatingsJob(), { checked: 1 });
  const r = await getRating(s.client, created.ratingId);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.txHash, net.sent[0]);
  assert.equal(r.feedbackIndex, 1);
  assert.equal((await observations()).length, 1);
  // Otra pasada y otro intento del usuario no cambian nada.
  await runRatingsJob();
  const again = await prepareRating(s.client, created.ratingId);
  assert.equal(again.tx, undefined);
  assert.equal(again.rating.status, 'confirmed');
  assert.equal((await observations()).length, 1);
  assert.equal(net.all(s.agentId).length, 1);
});

test('la respuesta se perdió y el usuario vuelve a intentar enseguida: se entera de que ya quedó', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p.tx!));
  net.mode.submit = undefined;
  // El panel, tras el error, pide una transacción nueva. No hace falta: la anterior entró.
  const again = await prepareRating(s.client, created.ratingId, { fresh: true });
  assert.equal(again.tx, undefined);
  assert.equal(again.rating.status, 'confirmed');
  assert.equal(net.builds, 1, 'no se arma una segunda transacción');
  assert.equal(net.all(s.agentId).length, 1);
  assert.equal((await observations()).length, 1);
});

test('el gateway se cae justo después de enviar: la siguiente pasada la confirma', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'not_as_described' });
  const p = await prepareRating(s.client, created.ratingId);
  // Lo que alcanzó a pasar antes de la caída: la marcó como enviada y la red la aceptó.
  await db.prepare('UPDATE spend_prepared SET used = 1 WHERE hash = ?').run(p.tx!.hash);
  net.land(signXdr(s.kp, p.tx!));
  assert.equal((await observations()).length, 0);
  // Mientras no se sepa en qué quedó, no se arma otra.
  net.mode.status = 'lag';
  await fails(prepareRating(s.client, created.ratingId, { fresh: true }), 'in_flight');
  net.mode.status = undefined;
  await age(created.ratingId, 60);
  await runRatingsJob();
  const r = await getRating(s.client, created.ratingId);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.thumb, 'down');
  const obs = await observations();
  assert.equal(obs.length, 1);
  assert.equal(Number(obs[0].outcome), 0);
});

test('consultar la calificación también la pone al día, sin esperar al trabajo periódico', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p.tx!));
  net.mode.submit = undefined;
  assert.equal((await getRating(s.client, created.ratingId)).status, 'confirmed');
  assert.equal((await observations()).length, 1);
});

test('respuesta perdida, Horizon atrasado y el usuario firma otra: las dos quedan anotadas, ninguna dos veces', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p1.tx!));
  net.mode.submit = undefined;
  // Horizon todavía no muestra la primera: el gateway cree que no entró y arma otra.
  net.mode.status = 'lag';
  const p2 = await prepareRating(s.client, created.ratingId, { fresh: true });
  assert.ok(p2.tx);
  await send(s.client, s.kp, p2.tx!);
  net.mode.status = undefined;
  assert.equal(net.all(s.agentId).length, 2, 'en 8004 hay dos calificaciones');
  assert.equal((await getRating(s.client, created.ratingId)).txHash, net.sent[1]);
  // La primera aparece después: se anota aparte, para que la lista de Kiba esté completa.
  await age(created.ratingId, 31);
  await runRatingsJob();
  const rows = await ratingRows();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.tx_hash).sort(), [...net.sent].sort());
  assert.ok(rows.every((r) => r.status === 'confirmed'));
  assert.equal((await observations()).length, 2);
  // Más pasadas no agregan nada.
  await runRatingsJob();
  await runRatingsJob();
  assert.equal((await ratingRows()).length, 2);
  assert.equal((await observations()).length, 2);
});

test('la transacción entra y falla en la red: se le avisa y puede volver a firmar', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'chain-fails';
  await assert.rejects(send(s.client, s.kp, p1.tx!), /FAILED/);
  net.mode.submit = undefined;
  const st = await getRating(s.client, created.ratingId);
  assert.equal(st.status, 'needs_signature');
  assert.match(st.error ?? '', /falló en la red/);
  assert.equal((await observations()).length, 0);
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.notEqual(p2.tx!.hash, p1.tx!.hash);
  await send(s.client, s.kp, p2.tx!);
  const done = await getRating(s.client, created.ratingId);
  assert.equal(done.status, 'confirmed');
  assert.equal(done.error, null);
  assert.equal(net.all(s.agentId).length, 1);
});

test('la red no recibe la firma (se cortó antes): la misma transacción sirve para reintentar', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'fail';
  await assert.rejects(send(s.client, s.kp, p.tx!), /rechazada al enviar/);
  net.mode.submit = undefined;
  assert.equal((await getRating(s.client, created.ratingId)).status, 'needs_signature');
  assert.equal((await prepareRating(s.client, created.ratingId)).tx!.hash, p.tx!.hash);
  await send(s.client, s.kp, p.tx!);
  assert.equal(net.all(s.agentId).length, 1);
  assert.equal((await observations()).length, 1);
});

test('Kiba se queda sin XLM para la comisión: error claro y la calificación sigue pendiente', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  net.mode.submit = 'no-funds';
  await assert.rejects(send(s.client, s.kp, p.tx!), /sin fondos/);
  net.mode.submit = undefined;
  assert.equal((await getRating(s.client, created.ratingId)).status, 'needs_signature');
  await send(s.client, s.kp, p.tx!);
  assert.equal((await getRating(s.client, created.ratingId)).status, 'confirmed');
});

test('si nunca firma, la transacción armada se da por muerta y la calificación sigue pendiente', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  await age(created.ratingId, 600 + 121);
  await runRatingsJob();
  const row = (await ratingRows())[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.prepared_hash, null);
  const tx = (await db.prepare('SELECT outcome FROM service_rating_txs WHERE hash = ?').get(p.tx!.hash)) as { outcome: string };
  assert.equal(tx.outcome, 'dead');
  // No vuelve a revisarla en cada pasada.
  assert.deepEqual(await runRatingsJob(), { checked: 0 });
  // Y todavía puede firmarla dentro de sus 7 días.
  const p2 = await prepareRating(s.client, created.ratingId);
  await send(s.client, s.kp, p2.tx!);
  assert.equal(net.all(s.agentId).length, 1);
});

test('si la red pide una comisión por encima del tope, no se arma nada', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  net.mode.build = 'fee';
  const err = await fails(prepareRating(s.client, created.ratingId), 'fee_too_high');
  assert.match(err.message, /más tarde/);
  assert.equal(await usable(), 0);
  net.mode.build = undefined;
  const p = await prepareRating(s.client, created.ratingId);
  await send(s.client, s.kp, p.tx!);
  assert.equal(net.all(s.agentId).length, 1);
});

test('si armar la transacción nueva falla, la calificación no queda trabada', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  // Pide una nueva y justo el RPC no responde.
  net.mode.build = 'down';
  await assert.rejects(prepareRating(s.client, created.ratingId, { fresh: true }), /RPC no responde/);
  net.mode.build = undefined;
  await assert.rejects(send(s.client, s.kp, p1.tx!), /ya enviada/, 'la anterior ya se había retirado');
  const p2 = await prepareRating(s.client, created.ratingId);
  assert.ok(p2.tx, 'se puede armar otra enseguida');
  await send(s.client, s.kp, p2.tx!);
  assert.equal((await getRating(s.client, created.ratingId)).status, 'confirmed');
  assert.equal(net.all(s.agentId).length, 1);
});

test('si no se puede leer el número de la calificación en 8004, queda confirmada igual', async () => {
  const s = await scene();
  net.mode.index = 'fail';
  const r = await rate(s.client, s.kp, s.service);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.feedbackIndex, null);
  assert.equal((await observations()).length, 1);
});

// ─── Repetir y límites ──────────────────────────────────────────────────────

test('una segunda calificación al mismo servicio antes de 24 horas se rechaza y dice cuándo podrá', async () => {
  const s = await scene();
  const first = await rate(s.client, s.kp, s.service, 'up', 'fast');
  const err = await fails(createRating(s.client, { service: s.service, thumb: 'down', reason: 'wrong' }), 'too_soon');
  assert.equal(err.retryAt, first.confirmedAt! + DAY);
  const st = await ratingState(s.client, s.service);
  assert.equal(st.canRate, false);
  assert.equal(st.blocked?.code, 'too_soon');
  assert.equal(st.blocked?.retryAt, first.confirmedAt! + DAY);
  assert.equal(st.last?.ratingId, first.ratingId);
  assert.equal(net.all(s.agentId).length, 1);
  // A otro servicio sí puede.
  const s2 = await scene('resumidor');
  await pay(s.client, s2.service);
  assert.equal((await rate(s.client, s.kp, s2.service)).status, 'confirmed');
});

test('pasadas 24 horas puede cambiar de opinión: es una calificación nueva y la última es la que vale', async () => {
  const s = await scene();
  const first = await rate(s.client, s.kp, s.service, 'up', 'fast');
  await db.prepare('UPDATE service_ratings SET confirmed_at = confirmed_at - ? WHERE id = ?').run(DAY + 1, first.ratingId);
  const second = await rate(s.client, s.kp, s.service, 'down', 'wrong');
  assert.notEqual(second.ratingId, first.ratingId);
  assert.equal(second.feedbackIndex, 2);
  assert.deepEqual(
    net.all(s.agentId).map((f) => f.value),
    [100n, 0n],
  );
  assert.equal((await observations()).length, 2);
  const st = await ratingState(s.client, s.service);
  assert.equal(st.last?.ratingId, second.ratingId);
  assert.equal(st.last?.thumb, 'down');
});

test('más de 10 calificaciones en un día se rechazan', async () => {
  const kp = Keypair.random();
  const client = await user('muchos@x.com', kp);
  for (let i = 0; i < 11; i++) {
    await publish(`servicio-${i}`, Keypair.random().publicKey());
    await pay(client, `servicio-${i}`);
  }
  for (let i = 0; i < 10; i++) assert.equal((await rate(client, kp, `servicio-${i}`)).status, 'confirmed');
  const err = await fails(createRating(client, { service: 'servicio-10', thumb: 'up', reason: 'fast' }), 'daily_limit');
  assert.ok(err.retryAt && err.retryAt > now());
  assert.equal(net.sent.length, 10);
  // Al día siguiente vuelve a poder.
  await db.prepare('UPDATE service_ratings SET confirmed_at = confirmed_at - ?').run(DAY + 1);
  assert.equal((await rate(client, kp, 'servicio-10')).status, 'confirmed');
});

test('el límite diario también frena una calificación que ya estaba pendiente', async () => {
  const kp = Keypair.random();
  const client = await user('muchos@x.com', kp);
  for (let i = 0; i < 11; i++) {
    await publish(`servicio-${i}`, Keypair.random().publicKey());
    await pay(client, `servicio-${i}`);
  }
  const pendiente = await createRating(client, { service: 'servicio-10', thumb: 'up', reason: 'fast' });
  for (let i = 0; i < 10; i++) await rate(client, kp, `servicio-${i}`);
  await fails(prepareRating(client, pendiente.ratingId), 'daily_limit');
  assert.equal(net.sent.length, 10);
});

test('dos pestañas arman a la vez: reciben la misma transacción y solo una se puede enviar', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  net.delayMs = 30;
  const [a, b, c] = await Promise.all([
    prepareRating(s.client, created.ratingId),
    prepareRating(s.client, created.ratingId),
    prepareRating(s.client, created.ratingId),
  ]);
  net.delayMs = 0;
  assert.equal(a.tx!.hash, b.tx!.hash);
  assert.equal(a.tx!.hash, c.tx!.hash);
  assert.equal(await usable(), 1);
  await send(s.client, s.kp, a.tx!);
  await assert.rejects(send(s.client, s.kp, b.tx!), /ya enviada/);
  assert.equal(net.all(s.agentId).length, 1);
});

test('dos pedidos de calificar a la vez dejan una sola pendiente', async () => {
  const s = await scene();
  const results = await Promise.all([
    createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' }),
    createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' }),
    createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' }),
  ]);
  assert.equal(new Set(results.map((r) => r.ratingId)).size, 1);
  assert.equal((await ratingRows()).length, 1);
});

test('calificar otra vez con una pendiente abierta la actualiza; lo armado con la opinión vieja deja de servir', async () => {
  const s = await scene();
  const first = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, first.ratingId);
  const second = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'wrong', source: 'connector' });
  assert.equal(second.ratingId, first.ratingId);
  assert.equal(second.thumb, 'down');
  assert.equal((await ratingRows()).length, 1);
  await assert.rejects(send(s.client, s.kp, p1.tx!), /ya enviada/, 'no puede entrar el pulgar arriba que ya no quiere');
  const p2 = await prepareRating(s.client, second.ratingId);
  await send(s.client, s.kp, p2.tx!);
  assert.deepEqual(
    net.all(s.agentId).map((f) => f.value),
    [0n],
  );
  assert.equal(Number((await observations())[0].outcome), 0);
});

test('repetir la misma calificación pendiente no desarma lo que ya estaba listo para firmar', async () => {
  const s = await scene();
  const first = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, first.ratingId);
  const again = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  assert.equal(again.ratingId, first.ratingId);
  assert.equal((await prepareRating(s.client, first.ratingId)).tx!.hash, p1.tx!.hash);
  assert.equal(net.builds, 1);
});

test('cambia de opinión cuando su firma anterior ya había entrado sin que el gateway lo supiera', async () => {
  const s = await scene();
  const first = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, first.ratingId);
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p1.tx!));
  net.mode.submit = undefined;
  // Quiere cambiarla a pulgar abajo: primero se descubre que la anterior ya está en 8004.
  await fails(createRating(s.client, { service: s.service, thumb: 'down', reason: 'wrong' }), 'too_soon');
  const r = await getRating(s.client, first.ratingId);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.thumb, 'up');
  assert.equal((await ratingRows()).length, 1);
  assert.equal((await observations()).length, 1);
});

// ─── El enlace del conector ─────────────────────────────────────────────────

test('desde el conector: queda pendiente con su enlace, y después se puede confirmar que entró', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'accurate', source: 'connector' });
  assert.equal((await ratingRows())[0].source, 'connector');
  const before = await getRating(s.client, created.ratingId);
  assert.equal(before.status, 'needs_signature');
  assert.equal(before.signUrl, created.signUrl);
  assert.equal(before.txHash, null);
  // El usuario abre el enlace en el dashboard y firma.
  const p = await prepareRating(s.client, created.ratingId);
  await send(s.client, s.kp, p.tx!);
  const done = await getRating(s.client, created.ratingId);
  assert.equal(done.status, 'confirmed');
  assert.equal(done.txHash, net.sent[0]);
  assert.ok(done.explorerUrl);
  assert.ok(done.documentUrl);
});

test('otra cuenta no ve ni puede armar una calificación ajena con su enlace', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const kp = Keypair.random();
  const otro = await user('curioso@x.com', kp);
  await pay(otro, s.service);
  await fails(getRating(otro, created.ratingId), 'not_found');
  await fails(prepareRating(otro, created.ratingId), 'not_found');
  for (const id of ['', 'rat_', 'rat_zzzz', "rat_' OR 1=1 --", '../../etc/passwd', 'rat_' + 'a'.repeat(23), 'rat_' + 'a'.repeat(25)]) {
    await fails(getRating(s.client, id), 'not_found');
    await fails(prepareRating(s.client, id), 'not_found');
  }
  assert.equal(net.builds, 0);
});

test('un enlace con más de 7 días ya no sirve', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  assert.equal(created.expiresAt - created.createdAt, 7 * DAY);
  await db.prepare('UPDATE service_ratings SET expires_at = ? WHERE id = ?').run(now() - 1, created.ratingId);
  await fails(prepareRating(s.client, created.ratingId), 'expired');
  const r = await getRating(s.client, created.ratingId);
  assert.equal(r.status, 'expired');
  assert.equal(r.signUrl, null);
  assert.equal(net.builds, 0);
  // Puede volver a calificar: es una calificación nueva.
  const again = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  assert.notEqual(again.ratingId, created.ratingId);
});

test('el trabajo periódico vence las pendientes sin firmar que pasaron de plazo', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  await db.prepare('UPDATE service_ratings SET expires_at = ? WHERE id = ?').run(now() - 1, created.ratingId);
  assert.deepEqual(await runRatingsJob(), { checked: 1 });
  assert.equal((await ratingRows())[0].status, 'expired');
  assert.deepEqual(await runRatingsJob(), { checked: 0 });
});

test('una pendiente no vence mientras su firma pueda estar entrando en la red', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p = await prepareRating(s.client, created.ratingId);
  // Firma en el último minuto del plazo y la respuesta se pierde.
  net.mode.submit = 'lose';
  await assert.rejects(send(s.client, s.kp, p.tx!));
  net.mode.submit = undefined;
  await db.prepare('UPDATE service_ratings SET expires_at = ? WHERE id = ?').run(now() - 1, created.ratingId);
  net.mode.status = 'lag';
  await age(created.ratingId, 31);
  await runRatingsJob();
  assert.equal((await ratingRows())[0].status, 'pending', 'todavía no se sabe en qué quedó');
  net.mode.status = undefined;
  await runRatingsJob();
  assert.equal((await ratingRows())[0].status, 'confirmed');
  assert.equal((await observations()).length, 1);
});

// ─── El documento del motivo ────────────────────────────────────────────────

test('el documento público del motivo es el que se firmó: su hash coincide con el de 8004', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'overpriced' });
  const p = await prepareRating(s.client, created.ratingId);
  const key = p.rating.documentUrl!.match(/\/v1\/8004\/feedback\/([0-9a-f]{24})\.json$/)![1];
  assert.equal(await feedbackDocument(key), null, 'no se publica mientras no esté en la red');
  await send(s.client, s.kp, p.tx!);
  const doc = await feedbackDocument(key);
  assert.ok(doc);
  const fb = net.all(s.agentId)[0];
  assert.equal(createHash('sha256').update(doc!).digest('hex'), fb.hash);
  assert.equal(fb.uri, p.rating.documentUrl);
  const parsed = JSON.parse(doc!) as Record<string, unknown>;
  assert.equal(parsed.agentId, s.agentId);
  assert.equal(parsed.clientAddress, s.kp.publicKey());
  assert.equal(parsed.value, 0);
  assert.equal(parsed.valueDecimals, 0);
  assert.equal(parsed.tag1, 'kiba');
  assert.equal(parsed.tag2, 'utilidad');
  assert.deepEqual(parsed.kiba, { service: s.service, thumb: 'down', reason: 'overpriced', reasonLabel: 'Cuesta más de lo que vale' });
  // No lleva nada de la cuenta de Kiba del usuario.
  assert.ok(!doc!.includes('@'));
  assert.equal(parsed.userId, undefined);
  for (const bad of ['', 'x', created.ratingId, '../secreto', 'a'.repeat(23), 'g'.repeat(24)]) assert.equal(await feedbackDocument(bad), null);
});

test('cada transacción tiene su propio documento: si se arma otra, el hash sigue coincidiendo', async () => {
  const s = await scene();
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  const p1 = await prepareRating(s.client, created.ratingId);
  const changed = await createRating(s.client, { service: s.service, thumb: 'down', reason: 'slow' });
  const p2 = await prepareRating(s.client, changed.ratingId);
  assert.notEqual(p2.rating.documentUrl, p1.rating.documentUrl);
  await send(s.client, s.kp, p2.tx!);
  const fb = net.all(s.agentId)[0];
  const key = fb.uri.match(/([0-9a-f]{24})\.json$/)![1];
  const doc = (await feedbackDocument(key))!;
  assert.equal(createHash('sha256').update(doc).digest('hex'), fb.hash);
  assert.equal((JSON.parse(doc) as { kiba: { thumb: string } }).kiba.thumb, 'down');
  // El documento de la que nunca se firmó no se publica.
  assert.equal(await feedbackDocument(p1.rating.documentUrl!.match(/([0-9a-f]{24})\.json$/)![1]), null);
});

// ─── ¿Cuenta en la fórmula? ─────────────────────────────────────────────────

test('quien pagó antes de vincular su wallet: puede calificar, y se le avisa si todavía no cuenta', async () => {
  const s = await scene();
  // Pagó con créditos, sin wallet, y su llamada ya se registró en el contrato de uso como «sin wallet».
  const tarde = await user('tarde@x.com');
  const batch = await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at)
       VALUES ('1', 'hold', 1, 0, ?, ?, 1, 1000000, 'h', 'sent', ?) RETURNING id`,
    )
    .run(s.service, JSON.stringify([{ client: null, week: 1, calls: 1, volume: '1000000' }]), now());
  await pay(tarde, s.service, 1_000_000, { batch: Number(batch.lastInsertRowid) });
  const kp = Keypair.random();
  await db.prepare('UPDATE users SET spend_address = ?, spend_kind = ? WHERE id = ?').run(kp.publicKey(), 'privy', tarde);
  const created = await createRating(tarde, { service: s.service, thumb: 'up', reason: 'fast' });
  assert.equal(created.hasWallet, true);
  assert.equal(created.counts, false, 'su única llamada quedó registrada sin wallet');
  assert.match(created.nextStep, /empezará a contar en la reputación cuando haga una llamada pagada/);
  assert.equal((await ratingState(tarde, s.service)).counts, false);
  // Hace otra llamada pagada, ya con wallet: todavía no está en un lote, pero irá a su nombre.
  await pay(tarde, s.service);
  assert.equal((await ratingState(tarde, s.service)).counts, true);
});

test('cuenta cuando su llamada ya está registrada a nombre de su wallet', async () => {
  const s = await scene();
  const kp = Keypair.random();
  const client = await user('registrado@x.com', kp);
  const batch = await db
    .prepare(
      `INSERT INTO usage_batches (batch_id, kind, ref_id, part, service, entries, calls, volume, calls_hash, status, created_at)
       VALUES ('2', 'hold', 2, 0, ?, ?, 2, 2000000, 'h', 'sent', ?) RETURNING id`,
    )
    .run(s.service, JSON.stringify([{ client: null, week: 1, calls: 1, volume: '1000000' }, { client: kp.publicKey(), week: 1, calls: 1, volume: '1000000' }]), now());
  await pay(client, s.service, 1_000_000, { batch: Number(batch.lastInsertRowid) });
  assert.equal((await ratingState(client, s.service)).counts, true);
  // Si después cambia de wallet, esa llamada ya no está a nombre de la nueva.
  await db.prepare('UPDATE users SET spend_address = ? WHERE id = ?').run(Keypair.random().publicKey(), client);
  assert.equal((await ratingState(client, s.service)).counts, false);
});

// ─── Lo que ve el panel ─────────────────────────────────────────────────────

test('la tarjeta del panel: motivos, si puede calificar, su pendiente y su última calificación', async () => {
  const s = await scene();
  let st = await ratingState(s.client, s.service);
  assert.equal(st.canRate, true);
  assert.equal(st.blocked, null);
  assert.equal(st.hasWallet, true);
  assert.equal(st.pending, null);
  assert.equal(st.last, null);
  assert.deepEqual(
    st.reasons.up.map((r) => r.code),
    [...RATING_REASONS.up],
  );
  assert.deepEqual(
    st.reasons.down.map((r) => r.code),
    [...RATING_REASONS.down],
  );
  assert.ok(st.reasons.down.every((r) => r.label && r.label !== r.code));
  const created = await createRating(s.client, { service: s.service, thumb: 'up', reason: 'fast' });
  st = await ratingState(s.client, s.service);
  assert.equal(st.pending?.ratingId, created.ratingId);
  assert.equal(st.canRate, true);
  // Quien no pagó ve por qué no puede, sin error.
  const otro = await user('mirando@x.com', Keypair.random());
  const stOtro = await ratingState(otro, s.service);
  assert.equal(stOtro.canRate, false);
  assert.equal(stOtro.blocked?.code, 'not_paid');
  assert.equal(stOtro.pending, null);
  // El dueño ve que es su servicio, haya pagado o no.
  assert.equal((await ratingState(s.owner, s.service)).blocked?.code, 'own_service');
  await pay(s.owner, s.service);
  assert.equal((await ratingState(s.owner, s.service)).blocked?.code, 'own_service');
});
