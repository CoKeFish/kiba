import type { Tone } from "@kiba/shared/ui/kit";
import { mascotFor } from "@kiba/shared/lib/agentMascots";

// Color de cada personaje, para teñir lo que pertenece a un servicio (como en la landing).
const MASCOT_TONE: Record<string, Tone> = {
  corazon: "pink",
  triangulo: "yellow",
  circulo: "green",
  morado: "purple",
  estrella: "blue",
  cuadrado: "red",
};

/** Mascota y color de un servicio. */
export function serviceLook(service: string): { mascot: string; tone: Tone } {
  const mascot = mascotFor(service);
  const key = mascot.split("/").pop()!.replace(".png", "");
  return { mascot, tone: MASCOT_TONE[key] ?? "blue" };
}
