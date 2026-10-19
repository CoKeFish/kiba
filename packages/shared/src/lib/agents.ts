import { chain } from "./chain";

// Helpers de servicios compartidos por la web de usuario y la de desarrollador.
export const solToUsd = (sol: number) => sol * chain.usdRate;
export const usdToLamports = (usd: number) =>
  Math.floor((usd / chain.usdRate) * chain.baseUnitsPerToken);

export function serviceToName(service: string): string {
  return service
    .split(/[-_]/)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}
