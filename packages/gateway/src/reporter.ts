/**
 * La clave del reporter: la cuenta de Kiba que escribe en el contrato de uso y que registra las
 * identidades de los servicios en Stellar 8004 (D2 del Instaward 1).
 *
 * Es una cuenta aparte de la tesorería y solo necesita XLM para las comisiones. Su clave llega
 * por `KIBA_USAGE_REPORTER_SECRET`.
 */
import { Account, Contract, Keypair, TransactionBuilder, rpc, scValToNative, type Transaction, type xdr } from '@stellar/stellar-sdk';
import { resolveChainConfig } from 'kiba-sdk';

/** Un contrato rechazó la llamada con uno de sus errores numerados (`Error(Contract, #N)`). */
export class ContractError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const contractCode = (err: unknown): number | null => {
  const m = /Error\(Contract, #(\d+)\)/.exec(String((err as Error)?.message ?? err));
  return m ? Number(m[1]) : null;
};

export const firstLine = (err: unknown): string => String((err as Error)?.message ?? err).split('\n')[0].slice(0, 300);

/**
 * Margen sobre la comisión de recursos que calcula la simulación, en stroops (0,05 XLM).
 *
 * La red cobra un alquiler por mantener vivas las entradas que toca la llamada, y ese alquiler
 * crece con cada bloque. La simulación lo calcula un instante antes de enviar: si la transacción
 * entra uno o dos bloques después, el cálculo se queda corto y la red la rechaza con
 * `insufficient_refundable_fee` (visto en testnet el 2026-12-06, transacción d5dde39f…f3bb).
 * Lo que no se usa de este margen la red lo devuelve, así que no encarece nada.
 */
export const RESOURCE_FEE_MARGIN = 500_000n;

/**
 * Deja una llamada ya simulada lista para firmar: con las autorizaciones y los recursos de la
 * simulación, y con la comisión de recursos subida con el margen.
 *
 * La comisión de una llamada a un contrato tiene dos partes: la de inclusión (lo que se ofrece
 * por entrar al bloque) y la de recursos. A la librería se le pasa solo la de inclusión: al
 * construir la transacción, ella le suma la de recursos. Sumarla aquí también la contaría dos
 * veces: la oferta de inclusión quedaría inflada con toda la comisión de recursos y, cuando otra
 * cuenta paga la comisión (fee-bump), la librería rechaza la transacción porque esa cuenta
 * tendría que ofrecer al menos lo mismo (visto en testnet el 2026-12-07, al enviar la primera
 * calificación con la comisión pagada por Kiba).
 */
export function withResourceMargin(
  tx: Transaction,
  sim: rpc.Api.SimulateTransactionSuccessResponse,
  networkPassphrase: string,
): Transaction {
  const resourceFee = BigInt(sim.minResourceFee) + RESOURCE_FEE_MARGIN;
  const assembled = rpc.assembleTransaction(tx, sim).build();
  return TransactionBuilder.cloneFrom(assembled, {
    // La de inclusión, por operación, tal como venía en la transacción sin simular.
    fee: (BigInt(tx.fee) / BigInt(tx.operations.length)).toString(),
    sorobanData: sim.transactionData.setResourceFee(resourceFee.toString()).build(),
    networkPassphrase,
  }).build();
}

export class Reporter {
  private readonly cfg = resolveChainConfig();
  readonly server = new rpc.Server(this.cfg.rpcUrl);
  private readonly keypair = Keypair.fromSecret(process.env.KIBA_USAGE_REPORTER_SECRET!);

  get address(): string {
    return this.keypair.publicKey();
  }

  get networkPassphrase(): string {
    return this.cfg.networkPassphrase;
  }

  private build(source: Account, contractId: string, fn: string, args: xdr.ScVal[]): Transaction {
    return new TransactionBuilder(source, { fee: '100000', networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(new Contract(contractId).call(fn, ...args))
      .setTimeout(60)
      .build();
  }

  /**
   * Arma, simula y firma una llamada, sin enviarla. Si el contrato la rechazaría (lote repetido,
   * semana futura), falla aquí con `ContractError` y no se gasta comisión.
   */
  async sign(contractId: string, fn: string, args: xdr.ScVal[]): Promise<Transaction> {
    const tx = this.build(await this.server.getAccount(this.address), contractId, fn, args);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const code = contractCode(sim.error);
      if (code != null) throw new ContractError(code, `el contrato rechazó ${fn}: error #${code}`);
      throw new Error(`no se pudo simular ${fn}: ${firstLine(sim.error)}`);
    }
    const prepared = withResourceMargin(tx, sim, this.cfg.networkPassphrase);
    prepared.sign(this.keypair);
    return prepared;
  }

  /** Envía una transacción ya firmada y espera a que entre. Devuelve su hash. */
  async send(tx: Transaction, label: string): Promise<string> {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR') {
      throw new Error(`${label} rechazada al enviar: ${sent.errorResult?.result().switch().name ?? 'ERROR'}`);
    }
    const res = await this.server.pollTransaction(sent.hash, { attempts: 60 });
    if (res.status !== 'SUCCESS') throw new Error(`${label} ${sent.hash} ${res.status}`);
    return sent.hash;
  }

  /** Arma, firma, envía y espera. Devuelve el hash de la transacción. */
  async invoke(contractId: string, fn: string, args: xdr.ScVal[]): Promise<string> {
    return this.send(await this.sign(contractId, fn, args), fn);
  }

  /** Lee de un contrato sin enviar nada (solo simula). Devuelve el valor ya convertido. */
  async read(contractId: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
    // Para simular no hace falta el número de secuencia real de la cuenta.
    const sim = await this.server.simulateTransaction(this.build(new Account(this.address, '0'), contractId, fn, args));
    if (rpc.Api.isSimulationError(sim)) {
      const code = contractCode(sim.error);
      if (code != null) throw new ContractError(code, `el contrato rechazó ${fn}: error #${code}`);
      throw new Error(`no se pudo leer ${fn}: ${firstLine(sim.error)}`);
    }
    return sim.result ? scValToNative(sim.result.retval) : null;
  }
}

let reporter: Reporter | null = null;
/** El reporter configurado. Lanza si falta `KIBA_USAGE_REPORTER_SECRET`. */
export function getReporter(): Reporter {
  return (reporter ??= new Reporter());
}
