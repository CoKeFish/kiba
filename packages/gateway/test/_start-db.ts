// Arranca la base como lo hace el gateway (initDb) y termina. accounts.test.ts lo corre en un
// proceso aparte para comprobar el arranque de verdad: dentro de una prueba, initDb ya corrió.
import { initDb, pool } from '../src/db';

initDb()
  .then(() => pool.end())
  .then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
