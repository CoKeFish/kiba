/**
 * Red de seguridad de las rutas.
 *
 * Express 4 no espera a los manejadores asíncronos. Si uno falla después de un `await` (una
 * consulta que la base rechaza, un servicio que no responde), el fallo no le llega a Express: la
 * petición se queda sin respuesta y el proceso entero termina, con las llamadas de las demás
 * cuentas a medio hacer.
 *
 * `guardAsyncRoutes(app)` envuelve todo manejador que se registre después en la aplicación: su
 * fallo pasa a `next(err)`. `routeErrors` es el manejador final, que le responde a esa petición
 * con un error y deja el proceso en pie. Hay que llamar a la primera apenas se crea la aplicación,
 * antes de registrar nada, y montar la segunda después de la última ruta.
 */
import type { ErrorRequestHandler, Express, NextFunction, Request, Response } from 'express';

type Handler = (this: unknown, req: Request, res: Response, next: NextFunction) => unknown;

const METHODS = ['use', 'all', 'get', 'post', 'put', 'patch', 'delete', 'options', 'head'] as const;

/** Un router o una aplicación montada: se dejan como están, o Express deja de reconocerlos. */
function isMountable(fn: unknown): boolean {
  const f = fn as { handle?: unknown; stack?: unknown; set?: unknown };
  return typeof f.handle === 'function' || Array.isArray(f.stack) || typeof f.set === 'function';
}

function guard(fn: Handler): Handler {
  const guarded: Handler = function (req, res, next) {
    // Si el manejador ya le pasó la petición al siguiente, un fallo posterior no se le vuelve a
    // pasar: esa petición ya siguió su camino. Queda en el registro.
    let passed = false;
    const fail = (err: unknown) => {
      if (passed) return console.error(`[http] ${req.method} ${req.path}: fallo después de ceder la petición:`, message(err));
      passed = true;
      next(err ?? new Error('fallo sin detalle'));
    };
    const step: NextFunction = (...args: unknown[]) => {
      passed = true;
      (next as (...a: unknown[]) => void)(...args);
    };
    try {
      const out = fn.call(this, req, res, step);
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') (out as PromiseLike<unknown>).then(undefined, fail);
    } catch (err) {
      fail(err);
    }
  };
  return guarded;
}

/** Envuelve los manejadores de una lista de argumentos de `app.get(...)`, `app.use(...)`, etc. */
function guardArgs(args: unknown[]): unknown[] {
  return args.map((a) => {
    if (Array.isArray(a)) return guardArgs(a);
    // Los manejadores de error (cuatro argumentos) no se envuelven: Express los reconoce por eso.
    if (typeof a !== 'function' || a.length >= 4 || isMountable(a)) return a;
    return guard(a as Handler);
  });
}

/** Desde aquí, el fallo de cualquier manejador que se registre en `app` llega a `next(err)`. */
export function guardAsyncRoutes(app: Express): void {
  const target = app as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of METHODS) {
    const original = target[method].bind(app);
    target[method] = (...args: unknown[]) => {
      // `app.get('trust proxy')` lee un ajuste: no registra nada.
      if (method === 'get' && args.length === 1) return original(...args);
      return original(...guardArgs(args));
    };
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 300);

/**
 * Qué estado le corresponde a la petición. Un fallo que trae su estado (cuerpo mal formado,
 * cuerpo demasiado grande) lo conserva. Un dato que la base no acepta por su forma (clase 22 de
 * SQLSTATE) es culpa de la petición. Lo demás es un fallo del gateway.
 */
function statusOf(err: unknown): number {
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; code?: unknown; severity?: unknown };
  const given = Number(e.status ?? e.statusCode);
  if (Number.isInteger(given) && given >= 400 && given <= 599) return given;
  if (typeof e.code === 'string' && /^22[0-9A-Z]{3}$/.test(e.code) && typeof e.severity === 'string') return 400;
  return 500;
}

/**
 * Manejador final de errores: responde y deja el proceso en pie. No le cuenta a quien llama qué
 * falló por dentro; eso queda en el registro.
 */
export const routeErrors: ErrorRequestHandler = (err, req, res, next) => {
  // Con la respuesta ya empezada no se puede escribir otra: Express corta la conexión.
  if (res.headersSent) return next(err);
  const status = statusOf(err);
  if (status >= 500) console.error(`[http] ${req.method} ${req.path}:`, message(err));
  res.status(status).json({ error: status >= 500 ? 'internal error' : 'invalid request' });
};
