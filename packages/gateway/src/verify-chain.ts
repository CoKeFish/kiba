/**
 * El lector de la cadena que usa el verificador público del puntaje (verify.ts): lecturas
 * simuladas a los contratos por el RPC de Soroban y transacciones por Horizon. No firma nada, no
 * necesita ninguna clave ni cuenta, y no usa nada del gateway (ni su base de datos ni su
 * configuración): cualquiera puede correrlo desde su máquina.
 */
import { Account, Address, Contract, FeeBumpTransaction, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { ChainEntry, ChainTx, ChainWeek, VerifyChain } from './verify';

export interface KnownNetwork {
  passphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  /** Los contratos y la dirección con la que Kiba atesta: son los publicados en la documentación. */
  contracts: { usage: string; identity: string; reputation: string };
  attester: string;
}

/**
 * Las redes en las que corre Kiba. Estos valores viven aquí, y no se toman del informe de Kiba,
 * para que el informe no pueda decidir contra qué se le compara. Mainnet se agrega cuando Kiba
 * despliegue ahí.
 */
export const KNOWN_NETWORKS: Record<string, KnownNetwork> = {
  testnet: {
    passphrase: Networks.TESTNET,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    contracts: {
      usage: 'CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL',
      identity: 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH',
      reputation: 'CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55',
    },
    attester: 'GAJCSYRAPRSSPO3OSN2Q4RP2ZSCJQYNAJIB22S6ZTNAJPAAPEC6KP5GT',
  },
};

/** Una cuenta cualquiera para simular lecturas: no tiene que existir ni firma nada. */
const READ_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const addr = (a: string) => nativeToScVal(a, { type: 'address' });
const firstLine = (s: string) => s.split('\n')[0].slice(0, 200);

/** Saca de una transacción la llamada a contrato que hizo, con los argumentos como valores sencillos. */
export function decodeCall(envelopeXdr: string, passphrase: string): ChainTx['call'] {
  let tx = TransactionBuilder.fromXDR(envelopeXdr, passphrase);
  // Una transacción con la comisión pagada por otro (fee bump) lleva la original por dentro.
  if (tx instanceof FeeBumpTransaction) tx = tx.innerTransaction;
  if (tx.operations.length !== 1) return null;
  const op = tx.operations[0];
  if (op.type !== 'invokeHostFunction') return null;
  if (op.func.switch().name !== 'hostFunctionTypeInvokeContract') return null;
  const call = op.func.invokeContract();
  return {
    contract: Address.fromScAddress(call.contractAddress()).toString(),
    fn: call.functionName().toString(),
    args: call.args().map((a) => scValToNative(a) as unknown),
  };
}

export class StellarVerifyChain implements VerifyChain {
  private readonly server: rpc.Server;
  /** Cuántas consultas se hicieron a la red. */
  reads = 0;

  constructor(private readonly net: KnownNetwork) {
    this.server = new rpc.Server(net.rpcUrl);
  }

  /** Una lectura simulada. `undefined` si el contrato responde con un error propio (no tiene lo que se pide). */
  private async read(contractId: string, fn: string, args: xdr.ScVal[]): Promise<unknown | undefined> {
    this.reads++;
    const tx = new TransactionBuilder(new Account(READ_SOURCE, '0'), { fee: '100', networkPassphrase: this.net.passphrase })
      .addOperation(new Contract(contractId).call(fn, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (/Error\(Contract, #\d+\)/.test(sim.error)) return undefined;
      throw new Error(`no se pudo leer ${fn}: ${firstLine(sim.error)}`);
    }
    if (!sim.result) throw new Error(`no se pudo leer ${fn}: sin resultado`);
    return scValToNative(sim.result.retval);
  }

  /** Una lectura que el contrato no puede negar: si responde con error, la verificación no puede seguir. */
  private async must(contractId: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
    const r = await this.read(contractId, fn, args);
    if (r === undefined) throw new Error(`el contrato rechazó la lectura ${fn}`);
    return r;
  }

  async identity(service: string): Promise<{ agentId: number | null; since: number | null }> {
    const id = await this.must(this.net.contracts.usage, 'identity', [str(service)]);
    const since = await this.must(this.net.contracts.usage, 'identity_since', [str(service)]);
    return { agentId: id === null ? null : Number(id), since: since === null ? null : Number(since) };
  }

  async currentWeek(): Promise<number> {
    return Number(await this.must(this.net.contracts.usage, 'current_week', []));
  }

  async weeks(service: string, from: number, to: number): Promise<ChainWeek[]> {
    const r = (await this.must(this.net.contracts.usage, 'weeks', [str(service), u32(from), u32(to)])) as Array<Record<string, unknown>>;
    return r.map((w) => ({
      paidCalls: Number(w.paid_calls),
      anonCalls: Number(w.anon_calls),
      refundedCalls: Number(w.refunded_calls),
      anonRefundedCalls: Number(w.anon_refunded_calls),
    }));
  }

  async clientWeeks(service: string, wallet: string, from: number, to: number): Promise<Array<{ calls: number; refunded: number }>> {
    const r = (await this.must(this.net.contracts.usage, 'client_weeks', [str(service), addr(wallet), u32(from), u32(to)])) as Array<Record<string, unknown>>;
    return r.map((w) => ({ calls: Number(w.calls), refunded: Number(w.refunded_calls) }));
  }

  async owner(agentId: number): Promise<string | null> {
    const r = await this.read(this.net.contracts.identity, 'find_owner', [u32(agentId)]);
    return r === undefined || r === null ? null : String(r);
  }

  async clients(agentId: number, start: number, limit: number): Promise<string[]> {
    const r = await this.read(this.net.contracts.reputation, 'get_clients_paginated', [u32(agentId), u32(start), u32(limit)]);
    return Array.isArray(r) ? r.map(String) : [];
  }

  async lastIndex(agentId: number, wallet: string): Promise<number> {
    const r = await this.read(this.net.contracts.reputation, 'get_last_index', [u32(agentId), addr(wallet)]);
    return r === undefined ? 0 : Number(r);
  }

  async entry(agentId: number, wallet: string, index: number): Promise<ChainEntry | null> {
    const r = (await this.read(this.net.contracts.reputation, 'read_feedback', [u32(agentId), addr(wallet), nativeToScVal(BigInt(index), { type: 'u64' })])) as Record<string, unknown> | undefined;
    if (!r || typeof r !== 'object') return null;
    return {
      value: BigInt(r.value as bigint),
      decimals: Number(r.value_decimals),
      tag1: String(r.tag1 ?? ''),
      tag2: String(r.tag2 ?? ''),
      revoked: Boolean(r.is_revoked),
    };
  }

  async tx(hash: string): Promise<ChainTx | null> {
    this.reads++;
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const res = await fetch(`${this.net.horizonUrl}/transactions/${hash}`, { signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon respondió ${res.status} a la transacción ${hash}`);
    const t = (await res.json()) as { created_at?: string; successful?: boolean; envelope_xdr?: string };
    const at = Math.floor(Date.parse(String(t.created_at)) / 1000);
    if (!Number.isFinite(at) || !t.envelope_xdr) throw new Error(`Horizon devolvió la transacción ${hash} incompleta`);
    let call: ChainTx['call'] = null;
    try {
      call = decodeCall(t.envelope_xdr, this.net.passphrase);
    } catch {
      call = null;
    }
    return { at, successful: t.successful === true, call };
  }

  async fetchText(url: string): Promise<string | null> {
    this.reads++;
    if (!/^https?:\/\//.test(url)) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      return res.ok ? await res.text() : null;
    } catch {
      return null;
    }
  }
}
