// Crea una billetera de prueba (testnet) con 5 USDC y la guarda en .env
import { writeFileSync } from 'node:fs';
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const red = new Horizon.Server('https://horizon-testnet.stellar.org');
const kp = Keypair.random();
writeFileSync('.env', `STELLAR_SECRET_KEY=${kp.secret()}\n`, { mode: 0o600, flag: 'wx' });
const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
if (!r.ok) throw new Error(`friendbot ${r.status}`);
const tx = new TransactionBuilder(await red.loadAccount(kp.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.changeTrust({ asset: USDC }))
  .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '5000', destination: kp.publicKey(), destAsset: USDC, destAmount: '5' }))
  .setTimeout(60).build();
tx.sign(kp);
await red.submitTransaction(tx);
console.log('billetera lista:', kp.publicKey());
