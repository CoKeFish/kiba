/**
 * Recarga de la wallet Privy (invisible) del usuario vía Stellar Wallets Kit.
 *
 * El usuario conecta una wallet EXTERNA que sí controla (Freighter, xBull, Albedo, Lobstr…)
 * y envía USDC directo a SU dirección Privy. Como es su propia dirección, NO hace falta memo,
 * QR ni verificación por backend: el USDC cae en la dirección y el saldo on-chain
 * (`/v1/balance` → wallet_usd) sube porque se relee de Horizon.
 *
 * Los fallos de la wallet salen de aquí ya reconocibles (lib/wallet-errors.ts): si la persona no
 * firmó, `SignatureRejectedError`; si se envió y no se supo en qué quedó, `TxUnconfirmedError`.
 */
import { Asset, BASE_FEE, Horizon, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { Networks, StellarWalletsKit } from "@creit.tech/stellar-wallets-kit";
import { defaultModules } from "@creit.tech/stellar-wallets-kit/modules/utils";
import i18n from "@/i18n";
import { chain } from "./chain";
import { TxUnconfirmedError, toWalletError } from "./wallet-errors";

let initialized = false;

/** Inicializa el kit una sola vez (modal + módulos de wallets, red activa). */
function ensureKit(): void {
  if (initialized) return;
  const network =
    chain.networkPassphrase === Networks.PUBLIC ? Networks.PUBLIC : Networks.TESTNET;
  StellarWalletsKit.init({ modules: defaultModules(), network });
  initialized = true;
}

/** Abre el modal de selección de wallet y devuelve la dirección conectada (G...). */
export async function connectStellarWallet(): Promise<string> {
  ensureKit();
  try {
    const { address } = await StellarWalletsKit.authModal();
    return address;
  } catch (e) {
    // Cerrar el selector también cuenta como «no firmó».
    throw toWalletError(e);
  }
}

export interface SendUsdcArgs {
  /** Wallet externa que paga (la conectada con el kit). */
  source: string;
  /** Dirección Privy del usuario que recibe el USDC. */
  destination: string;
  /** Monto en USDC (token, no unidades base). */
  amount: number;
  /** Avisa en qué paso va: esperando la firma o enviando a la red. */
  onStep?: (step: "sign" | "submit") => void;
}

/**
 * Arma un pago USDC `source` → `destination`, lo firma con la wallet conectada y lo envía a
 * Horizon. Devuelve el hash de la transacción.
 */
export async function sendUsdc({ source, destination, amount, onStep }: SendUsdcArgs): Promise<string> {
  ensureKit();
  const server = new Horizon.Server(chain.horizonUrl);

  let account;
  try {
    account = await server.loadAccount(source);
  } catch (e) {
    throw new Error(friendlyError(e, i18n.t("payments.wallet.err_load")));
  }

  const asset = new Asset(chain.usdcCode, chain.usdcIssuer);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: chain.networkPassphrase,
  })
    .addOperation(Operation.payment({ destination, asset, amount: amount.toFixed(7) }))
    .setTimeout(180)
    .build();

  onStep?.("sign");
  let signedTxXdr: string;
  try {
    ({ signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), {
      networkPassphrase: chain.networkPassphrase,
      address: source,
    }));
  } catch (e) {
    // Aquí todavía no se envió nada: si la persona no firmó, queda reconocible.
    throw toWalletError(e);
  }

  const signed = TransactionBuilder.fromXDR(signedTxXdr, chain.networkPassphrase);
  onStep?.("submit");
  try {
    const res = await server.submitTransaction(signed);
    return res.hash;
  } catch (e) {
    // Horizon no respondió a tiempo o se cortó la conexión: la transacción pudo entrar igual.
    const reason = unknownOutcome(e);
    if (reason) {
      throw new TxUnconfirmedError(reason, {
        hash: signed.hash().toString("hex"),
        validUntil: maxTimeOf(signed),
      });
    }
    throw new Error(friendlyError(e, i18n.t("payments.wallet.send_error")));
  }
}

/** Firma con la wallet conectada una transacción armada por el gateway (p.ej. un depósito). */
export async function signXdr(xdr: string, address: string): Promise<string> {
  ensureKit();
  try {
    const { signedTxXdr } = await StellarWalletsKit.signTransaction(xdr, {
      networkPassphrase: chain.networkPassphrase,
      address,
    });
    return signedTxXdr;
  } catch (e) {
    throw toWalletError(e);
  }
}

/**
 * Hasta cuándo puede entrar en la red una transacción (segundos Unix), leído de la propia
 * transacción. null si no tiene plazo o no se puede leer.
 */
export function txValidUntil(xdr: string, networkPassphrase: string): number | null {
  try {
    return maxTimeOf(TransactionBuilder.fromXDR(xdr, networkPassphrase));
  } catch {
    return null;
  }
}

function maxTimeOf(tx: ReturnType<typeof TransactionBuilder.fromXDR>): number | null {
  // Si otra cuenta paga la comisión, el plazo es el de la transacción de dentro.
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  const max = Number(inner.timeBounds?.maxTime ?? 0);
  return Number.isFinite(max) && max > 0 ? max : null;
}

/**
 * ¿El fallo al enviar deja sin saber si la transacción entró? Sí cuando Horizon respondió con un
 * error de servidor (504 = se cansó de esperar) o cuando la petición no volvió.
 */
function unknownOutcome(e: unknown): "timeout" | "connection" | null {
  const err = e as { name?: string; message?: string; response?: { status?: number } };
  const status = err?.response?.status;
  if (typeof status === "number") return status >= 500 ? "timeout" : null;
  if (/^timeout of/i.test(err?.message ?? "") || err?.name === "TimeoutError") return "timeout";
  if (err?.name === "TypeError" || err?.name === "AbortError" || /network|failed to fetch|load failed/i.test(err?.message ?? ""))
    return "connection";
  return null;
}

/** Traduce errores de Horizon/SDK a mensajes claros para el usuario. */
function friendlyError(e: unknown, fallback: string): string {
  const err = e as {
    name?: string;
    message?: string;
    response?: {
      status?: number;
      data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } };
    };
  };
  const status = err?.response?.status;
  const codes = err?.response?.data?.extras?.result_codes;
  const ops = codes?.operations ?? [];

  if (err?.name === "NotFoundError" || status === 404) return i18n.t("payments.wallet.err_not_activated");
  if (ops.includes("op_no_trust")) return i18n.t("payments.wallet.err_no_trustline");
  if (ops.includes("op_underfunded")) return i18n.t("payments.wallet.err_underfunded");
  if (ops.includes("op_line_full")) return i18n.t("payments.wallet.err_line_full");
  if (codes?.transaction === "tx_insufficient_balance") return i18n.t("payments.wallet.err_no_xlm");
  if (codes?.transaction === "tx_too_late") return i18n.t("payments.wallet.err_too_late");
  return err?.message ? i18n.t("errors.with_detail", { message: fallback, detail: err.message }) : fallback;
}
