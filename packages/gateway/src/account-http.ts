/**
 * La cuenta por HTTP: registro, inicio de sesión y los datos de la cuenta (`/v1/me`).
 *
 * Vive aparte de index.ts para poder probarlo con peticiones reales (index.ts arranca el servidor
 * y sus temporizadores al importarse).
 */
import type { Express, Response } from 'express';
import { isAdminUser } from './admins';
import { authenticate, createUser, getUser, signJwt } from './auth';
import { requireAuth, wantsJson } from './http-auth';
import { loginView, signupView } from './views';
import { getUserBalances } from './wallets';
import type { UserRow } from './db';

/** Deja la sesión del panel: la cookie con la que después se reconoce a la persona. */
function startSession(res: Response, user: UserRow): void {
  const token = signJwt({ id: user.id, email: user.email });
  res.cookie('session', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
}

const userDto = (user: UserRow) => ({
  id: String(user.id),
  email: user.email,
  balance_lamports: user.balance_lamports,
  is_publisher: !!user.is_publisher,
  publisher_name: user.publisher_name ?? null,
  created_at: user.created_at,
});

/** Tienen que montarse después de `cookieParser()` y `loadSession`. */
export function mountAccountRoutes(app: Express): void {
  app.post('/signup', async (req, res) => {
    const json = wantsJson(req);
    const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
    const next_url = (req.query.next as string) || '/dashboard';
    const fail = (status: number, msg: string) => {
      if (json) return res.status(status).json({ error: msg });
      return res.status(status).send(signupView(msg, req.query.next as string | undefined));
    };

    // Un formulario o un JSON pueden traer cualquier cosa en estos campos: solo valen textos.
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      return fail(400, 'Email y contraseña requeridos');
    }
    if (password.length < 6) return fail(400, 'Mínimo 6 caracteres');

    try {
      const result = await createUser(email, password);
      if ('error' in result) return fail(400, result.error);

      startSession(res, result);
      if (json) return res.json({ user: userDto(result) });
      res.redirect(next_url);
    } catch (err) {
      console.error('[auth] registro:', (err as Error).message);
      fail(500, 'No se pudo crear la cuenta');
    }
  });

  app.post('/login', async (req, res) => {
    const json = wantsJson(req);
    const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
    const next_url = (req.query.next as string) || '/dashboard';
    const fail = (status: number, msg: string) => {
      if (json) return res.status(status).json({ error: msg });
      return res.status(status).send(loginView(msg, next_url));
    };
    try {
      const user = await authenticate(email, password);
      if (!user) return fail(401, 'Email o contraseña incorrectos');
      startSession(res, user);
      if (json) return res.json({ user: userDto(user) });
      res.redirect(next_url);
    } catch (err) {
      console.error('[auth] inicio de sesión:', (err as Error).message);
      fail(500, 'No se pudo iniciar la sesión');
    }
  });

  app.get('/v1/me', requireAuth, async (req, res) => {
    const user = await getUser(req.bearerUser!.id);
    if (!user) return res.status(404).json({ error: 'user not found' });
    const balances = await getUserBalances(user.id);
    res.json({
      id: String(user.id),
      email: user.email,
      is_publisher: !!user.is_publisher,
      publisher_name: user.publisher_name ?? null,
      // Es un dato de la cuenta. Las rutas de administrador piden además la sesión del panel.
      is_admin: await isAdminUser(user.id),
      // Chain context (preferido para integraciones nuevas).
      asset: balances.asset,
      base_unit_name: balances.baseUnitName,
      balance_base_units: balances.creditBaseUnits,
      balance_usd: balances.creditUsd,
      wallet_base_units: balances.walletBaseUnits,
      wallet_asset_amount: balances.walletAssetAmount,
      wallet_usd: balances.walletUsd,
      total_base_units: balances.totalBaseUnits,
      total_asset_amount: balances.totalAssetAmount,
      total_usd: balances.totalUsd,
      // Legacy (deprecated): mismos valores que los *_base_units / *_asset_amount.
      balance_lamports: balances.creditLamports,
      wallet_lamports: balances.walletLamports,
      wallet_sol: balances.walletSol,
      total_lamports: balances.totalLamports,
      total_sol: balances.totalSol,
      created_at: user.created_at,
    });
  });
}
