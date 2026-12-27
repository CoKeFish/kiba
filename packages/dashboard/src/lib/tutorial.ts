// El tutorial se abre solo la primera vez que una cuenta entra al panel en este navegador.
// Se guarda por usuario para que dos cuentas en el mismo equipo no se pisen.
const key = (userId: string) => `kiba.tutorial.seen.${userId}`;

export function tutorialSeen(userId: string): boolean {
  try {
    return localStorage.getItem(key(userId)) === "1";
  } catch {
    // Sin localStorage no podemos recordar nada: mejor no abrirlo en cada visita.
    return true;
  }
}

export function markTutorialSeen(userId: string) {
  try {
    localStorage.setItem(key(userId), "1");
  } catch {
    /* ignore */
  }
}
