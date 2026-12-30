/**
 * Firmar una calificación pendiente con la wallet del usuario y enviarla a la red.
 *
 * El gateway arma la transacción (`give_feedback` en el registro de reputación de Stellar 8004),
 * el usuario la firma con la wallet que vinculó a su cuenta y Kiba paga la comisión. Lo usan la
 * tarjeta «¿Te sirvió?» de un resultado y la página `/app/rate/:id`, a la que llega quien
 * calificó desde su asistente.
 *
 * Quien lo use debe montar `<RegistrySigner />`: con una wallet de Privy, la firma lo necesita.
 */
import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import type { TFunction } from "i18next";
import i18n from "@/i18n";
import { api, ApiError, type Rating } from "@/lib/api";
import { asUnconfirmed, isSignatureRejected, TxUnconfirmedError } from "@/lib/wallet-errors";
import { signPrepared } from "@/lib/wallet-sign";

/** El envío de la firma falló. `message` es el detalle técnico que dio el gateway. */
export class SubmitFailed extends Error {}

/**
 * Tope de la espera tras enviar la firma: pasado este tiempo la pantalla deja de consultar sola y
 * dice «enviada, todavía sin confirmar», con un botón para volver a comprobar.
 */
export const RATING_CONFIRM_WAIT_MS = 90_000;

export function useSignRating() {
  const qc = useQueryClient();
  // Si el envío falla, la transacción ya armada puede no servir más (su número de secuencia
  // quedó viejo, o venció mientras se firmaba): el siguiente intento pide una nueva. Antes de
  // armarla, el gateway revisa si la anterior sí llegó a la red; si llegó, no hay nada que firmar.
  const rebuild = useRef(false);
  return useMutation({
    mutationFn: async (id: string): Promise<Rating> => {
      const p = await api.prepareRating(id, rebuild.current);
      rebuild.current = false;
      if (!p.tx || !p.wallet) return p.rating;
      const signed = await signPrepared(p.tx, p.wallet);
      try {
        await api.spendSubmit(signed);
      } catch (err) {
        rebuild.current = true;
        // Se envió pero no se supo en qué quedó (se cortó la conexión o la red tardó): todavía no
        // es un fallo. El gateway lo averigua al consultar la calificación, así que se sigue como
        // «enviada» y la pantalla espera con tope. Si ni eso se puede consultar, se dice.
        const unknown = asUnconfirmed(err, { hash: p.tx.hash });
        if (unknown) {
          return api.rating(id).catch(() => {
            throw unknown;
          });
        }
        throw new SubmitFailed((err as Error)?.message ?? String(err));
      }
      return api.rating(id);
    },
    onSettled: (_rating, _err, id) => {
      qc.invalidateQueries({ queryKey: ["rating-state"] });
      qc.invalidateQueries({ queryKey: ["rating", id] });
    },
  });
}

export const ratingDate = (unixSeconds: number) => format(new Date(unixSeconds * 1000), "MMM d, HH:mm");

/**
 * El error de una calificación en el idioma del panel. El gateway manda un código estable; si el
 * panel no lo conoce (o el error viene de la wallet), se muestra el mensaje tal como llegó.
 */
export function ratingErrorText(t: TFunction, err: unknown): string {
  // La red no dice gran cosa al rechazar un envío (`txFeeBumpInnerFailed`…): se explica qué hacer.
  if (err instanceof SubmitFailed) return t("ratings.error.submit_failed", { detail: err.message });
  // No se supo si la firma llegó. Al firmar de nuevo, el gateway mira primero si la anterior entró.
  if (err instanceof TxUnconfirmedError) return t("ratings.error.unconfirmed");
  // La persona cerró o rechazó la ventana de su wallet: la calificación sigue guardada sin firmar.
  if (isSignatureRejected(err)) return t("ratings.error.signature_rejected");
  if (err instanceof ApiError && err.code) {
    const key = `ratings.error.${err.code}`;
    if (i18n.exists(key)) return t(key, { date: err.retryAt ? ratingDate(err.retryAt) : "" });
  }
  return (err as Error)?.message ?? String(err);
}

/** El motivo en el idioma del panel; si el código es nuevo para el panel, el texto del gateway. */
export function reasonText(t: TFunction, code: string, fallback?: string): string {
  return t(`ratings.reason.${code}`, { defaultValue: fallback ?? code });
}
