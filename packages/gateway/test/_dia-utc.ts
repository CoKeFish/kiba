/**
 * Side-effect import para las pruebas del límite diario.
 *
 * El gasto del día vuelve a cero a las 00:00 UTC. Estas pruebas hacen varias llamadas seguidas y
 * dan por hecho que todas caen en el mismo día: si la corrida cruza las 00:00 UTC a mitad de una
 * prueba, lo gastado vuelve a cero, la llamada que tenía que rechazarse pasa y la prueba falla sin
 * que el código tenga nada malo. Para que no pase, si al empezar el archivo faltan menos de diez
 * minutos para el cambio de día, se espera a que cambie antes de correr la primera prueba.
 */
import { before } from 'node:test';

/** Margen antes de las 00:00 UTC: más de lo que tarda el archivo de pruebas más largo. */
export const UTC_DAY_MARGIN_S = 600;

/**
 * Segundos que hay que esperar para empezar ya en el día siguiente; 0 si falta más que el margen.
 * `nowMs` es la hora en milisegundos (por defecto, la del reloj).
 */
export function secondsToWaitForNextUtcDay(nowMs = Date.now(), marginS = UTC_DAY_MARGIN_S): number {
  const left = 86_400 - (Math.floor(nowMs / 1000) % 86_400);
  return left <= marginS ? left + 2 : 0;
}

before(async () => {
  const wait = secondsToWaitForNextUtcDay();
  if (wait === 0) return;
  console.log(`[pruebas] faltan ${wait - 2} s para las 00:00 UTC: se espera al cambio de día antes de empezar`);
  await new Promise((resolve) => setTimeout(resolve, wait * 1000));
});
