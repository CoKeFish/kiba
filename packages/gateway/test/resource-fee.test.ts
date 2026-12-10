// La comisión de una llamada a un contrato, tal como queda lista para firmar (reporter.ts).
//
// Sin red: se arma una llamada y una simulación como las que devuelve el RPC, y se mira la
// transacción que sale. El caso que importa es el de las calificaciones: la firma el usuario y
// la comisión la paga otra cuenta (fee-bump), que es donde una comisión mal sumada se rechaza.
import './_setup-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Account,
  Address,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { RESOURCE_FEE_MARGIN, withResourceMargin } from '../src/reporter';

const PASS = Networks.TESTNET;
const CONTRACT = 'CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55';
/** Lo que la simulación midió en testnet para una calificación el 2026-12-07 (0,1887813 XLM). */
const MIN_RESOURCE_FEE = 1_887_813n;

function call(source: Keypair, inclusionFee = '100', sequence = '41'): Transaction {
  return new TransactionBuilder(new Account(source.publicKey(), sequence), { fee: inclusionFee, networkPassphrase: PASS })
    .addOperation(new Contract(CONTRACT).call('give_feedback', nativeToScVal(source.publicKey(), { type: 'address' }), xdr.ScVal.scvU32(7)))
    .setTimeout(600)
    .build();
}

/** Una simulación exitosa: recursos, comisión mínima y la autorización del que firma. */
function simulation(signer: Keypair, minResourceFee = MIN_RESOURCE_FEE): rpc.Api.SimulateTransactionSuccessResponse {
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(CONTRACT).toScAddress(),
          functionName: 'give_feedback',
          args: [nativeToScVal(signer.publicKey(), { type: 'address' }), xdr.ScVal.scvU32(7)],
        }),
      ),
      subInvocations: [],
    }),
  });
  return {
    _parsed: true,
    id: '1',
    latestLedger: 100,
    events: [],
    minResourceFee: minResourceFee.toString(),
    transactionData: new SorobanDataBuilder().setResources(4_000_000, 2_000, 1_500).setResourceFee(minResourceFee.toString()),
    result: { auth: [auth], retval: xdr.ScVal.scvVoid() },
  } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}

const resourceFeeOf = (tx: Transaction) => BigInt(tx.toEnvelope().v1().tx().ext().sorobanData().resourceFee().toString());

test('la comisión total es la de inclusión más la de recursos con margen, una sola vez', () => {
  const user = Keypair.random();
  const tx = withResourceMargin(call(user), simulation(user), PASS);
  const resources = MIN_RESOURCE_FEE + RESOURCE_FEE_MARGIN;
  assert.equal(resourceFeeOf(tx), resources);
  assert.equal(BigInt(tx.fee), 100n + resources);
});

test('otra cuenta puede pagar la comisión de una calificación (fee-bump), como hace Kiba', () => {
  const user = Keypair.random();
  const kiba = Keypair.random();
  const inner = withResourceMargin(call(user), simulation(user), PASS);
  inner.sign(user);
  // Exactamente lo que hace `submitSponsored` (spend.ts) con la transacción que firmó el usuario.
  const bump = TransactionBuilder.buildFeeBumpTransaction(kiba, '10000', inner, PASS);
  bump.sign(kiba);
  assert.ok(bump instanceof FeeBumpTransaction);
  assert.equal(bump.feeSource, kiba.publicKey());
  assert.equal(bump.innerTransaction.source, user.publicKey());
  // Lo máximo que puede pagar Kiba: su oferta de inclusión (por la operación y por el fee-bump)
  // más los recursos con margen. Nada de pagar los recursos dos veces.
  assert.equal(BigInt(bump.fee), 2n * 10_000n + MIN_RESOURCE_FEE + RESOURCE_FEE_MARGIN);
});

test('la oferta de inclusión del reporter (0,01 XLM) no arrastra la comisión de recursos', () => {
  const reporter = Keypair.random();
  const tx = withResourceMargin(call(reporter, '100000'), simulation(reporter), PASS);
  assert.equal(BigInt(tx.fee) - resourceFeeOf(tx), 100_000n);
});

test('la transacción conserva la cuenta, el número de secuencia y el plazo que el usuario va a firmar', () => {
  const user = Keypair.random();
  const raw = call(user, '100', '41');
  const tx = withResourceMargin(raw, simulation(user), PASS);
  assert.equal(tx.source, user.publicKey());
  assert.equal(tx.sequence, '42');
  assert.equal(tx.sequence, raw.sequence);
  assert.deepEqual(tx.timeBounds, raw.timeBounds);
  assert.equal(tx.operations.length, 1);
});

test('la llamada sale con la autorización y los recursos que midió la simulación', () => {
  const user = Keypair.random();
  const tx = withResourceMargin(call(user), simulation(user), PASS);
  const op = tx.operations[0] as { type: string; auth?: xdr.SorobanAuthorizationEntry[] };
  assert.equal(op.type, 'invokeHostFunction');
  assert.equal(op.auth?.length, 1);
  const resources = tx.toEnvelope().v1().tx().ext().sorobanData().resources();
  assert.equal(resources.instructions(), 4_000_000);
});

test('con otra medida de la simulación, el margen se suma sobre esa medida', () => {
  const user = Keypair.random();
  for (const min of [1n, 250_000n, 9_999_999n]) {
    const tx = withResourceMargin(call(user), simulation(user, min), PASS);
    assert.equal(resourceFeeOf(tx), min + RESOURCE_FEE_MARGIN);
    assert.equal(BigInt(tx.fee), 100n + min + RESOURCE_FEE_MARGIN);
    assert.doesNotThrow(() => TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), '10000', tx, PASS));
  }
});

test('la firma del usuario sigue valiendo dentro de la transacción que paga Kiba', () => {
  const user = Keypair.random();
  const inner = withResourceMargin(call(user), simulation(user), PASS);
  inner.sign(user);
  const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), '10000', inner, PASS);
  const again = TransactionBuilder.fromXDR(bump.toXDR(), PASS) as FeeBumpTransaction;
  assert.equal(again.innerTransaction.hash().toString('hex'), inner.hash().toString('hex'));
  assert.ok(user.verify(again.innerTransaction.hash(), again.innerTransaction.signatures[0].signature()));
});
