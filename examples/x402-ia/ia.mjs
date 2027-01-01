// Uso: node ia.mjs "tu pregunta" [luna|terra|sol|astra]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';

const RED = 'stellar:testnet', ARCHIVO = 'billetera.txt';
const [prompt = 'Hola, ¿qué es un micropago?', model = 'luna'] = process.argv.slice(2);

// La primera vez crea una billetera de prueba con 5 USDC (no es dinero real).
if (!existsSync(ARCHIVO)) {
  const kp = Keypair.random(), yo = kp.publicKey();
  const usdc = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
  const red = new Horizon.Server('https://horizon-testnet.stellar.org');
  const r = await fetch(`https://friendbot.stellar.org?addr=${yo}`);
  if (!r.ok) throw new Error(`no se pudo crear la billetera (${r.status})`);
  const tx = new TransactionBuilder(await red.loadAccount(yo), { fee: '10000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '5000', destination: yo, destAsset: usdc, destAmount: '5' }))
    .setTimeout(60).build();
  tx.sign(kp);
  await red.submitTransaction(tx);
  writeFileSync(ARCHIVO, kp.secret(), { mode: 0o600 });
}

const firma = createEd25519Signer(readFileSync(ARCHIVO, 'utf8').trim(), RED);
const pagar = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: RED, client: new ExactStellarScheme(firma) }],
  spendControls: { maxAmountPerPayment: '0.5' },
});
const res = await pagar('https://agent-openai.kiba.tools/service', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ prompt, model }),
});
const out = await res.json();
console.log(res.ok ? out.text : `Error ${res.status}: ${out.error}`);
if (out._payment) console.log(`\n(pagado: ${Number(out._payment.amount) / 1e7} USDC de prueba)`);
