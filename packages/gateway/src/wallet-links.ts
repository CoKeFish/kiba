/**
 * Qué cuenta controla una wallet, también después de que vincule otra.
 *
 * Una cuenta tiene una sola wallet vinculada a la vez (`users.spend_address`) y la puede cambiar
 * firmando con otra. La anterior sigue siendo suya: firmó con ella. `wallet_links` guarda cada
 * vinculación, para poder decir quién publica un servicio registrado con una wallet que su cuenta
 * ya no tiene vinculada (arbitration.ts, settlement.ts).
 */
import { db } from './db';

/**
 * SQL que da la cuenta que controla una wallet: la que la tiene vinculada hoy y, si ninguna, la
 * última que la tuvo. `address` es una expresión SQL (una columna, o `?::text`) y aparece dos
 * veces: con `?` hay que pasar el valor dos veces.
 */
export const walletHolderSql = (address: string): string =>
  `COALESCE(
     (SELECT hu.id FROM users hu WHERE hu.spend_address = ${address}),
     (SELECT h.user_id FROM wallet_links h JOIN users hu ON hu.id = h.user_id WHERE h.address = ${address} ORDER BY h.id DESC LIMIT 1)
   )`;

/**
 * Anota que la cuenta vinculó esa wallet. Solo se llama después de comprobar su firma (spend.ts).
 * No repite la fila si la última cuenta anotada para esa wallet ya es esta.
 */
export async function recordWalletLink(userId: number, address: string, at = Math.floor(Date.now() / 1000)): Promise<void> {
  await db
    .prepare(
      `INSERT INTO wallet_links (address, user_id, linked_at)
       SELECT ?::text, ?::bigint, ?::bigint
       WHERE (SELECT h.user_id FROM wallet_links h WHERE h.address = ?::text ORDER BY h.id DESC LIMIT 1) IS DISTINCT FROM ?::bigint`,
    )
    .run(address, userId, at, address, userId);
}
