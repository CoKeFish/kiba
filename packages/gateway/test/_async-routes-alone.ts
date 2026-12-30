// Un servidor mínimo en su propio proceso, para test/async-routes.test.ts: una ruta asíncrona
// que falla, pedida una vez, y después una ruta que responde bien. Con `con` lleva la red de
// seguridad; con `sin`, no, y el proceso tiene que terminar al fallar la ruta.
import type { AddressInfo } from 'node:net';
import express from 'express';
import { guardAsyncRoutes, routeErrors } from '../src/async-routes';

const withGuard = process.argv[2] === 'con';
const app = express();
if (withGuard) guardAsyncRoutes(app);
app.get('/falla', async () => {
  await new Promise((r) => setTimeout(r, 5));
  throw new Error('FALLO-DE-LA-RUTA');
});
app.get('/bien', (_req, res) => {
  res.json({ ok: true });
});
if (withGuard) app.use(routeErrors);

const server = app.listen(0, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log('ESCUCHANDO');
  const ask = (p: string) =>
    fetch(base + p, { signal: AbortSignal.timeout(4000) }).then(
      (r) => String(r.status),
      () => 'sin respuesta',
    );
  void (async () => {
    const first = await ask('/falla');
    const second = await ask('/bien');
    console.log(`RESULTADO ${first} ${second}`);
    process.exit(0);
  })();
});
