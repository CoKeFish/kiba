/**
 * Postgres DB setup (pg). Reemplaza a better-sqlite3 (que era síncrono).
 *
 * El wrapper `db` mantiene la MISMA forma que el código existente usaba con better-sqlite3
 * (`db.prepare(sql).get/all/run(...)`, `db.exec(sql)`) pero **async**, sobre un Pool de `pg`.
 * Las transacciones van por `withTransaction(async (tx) => ...)`, que liga las queries a un
 * único client (BEGIN/COMMIT/ROLLBACK) — necesario para la atomicidad de débitos/créditos.
 *
 * Los `?` (estilo SQLite) se convierten a `$1..$n` (estilo pg) automáticamente en el wrapper.
 */
import pg from 'pg';
import { EMAIL_KEY_SQL } from './emails';

const { Pool, types } = pg;

// pg devuelve BIGINT (oid 20) como *string* por defecto. Los `*_lamports` (stroops) van en
// BIGINT y necesitan aritmética numérica, así que los parseamos a Number (los montos realistas
// caben de sobra en 2^53). Aplica también a ids IDENTITY y a los timestamps unix (BIGINT).
types.setTypeParser(20, (v) => (v == null ? null : Number(v)));

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error('DATABASE_URL no está seteado — el gateway ahora requiere Postgres.');
}

export const pool = new Pool({ connectionString: DATABASE_URL });

/** `?` (sqlite) → `$1..$n` (pg). */
function convert(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

type Params = unknown[];
type Row = Record<string, unknown>;
interface Runner {
  query: (text: string, params?: Params) => Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface Stmt {
  get<T = Row>(...params: Params): Promise<T | undefined>;
  all<T = Row>(...params: Params): Promise<T[]>;
  /** `lastInsertRowid` solo se puebla si el SQL trae `RETURNING id`. */
  run(...params: Params): Promise<{ changes: number; lastInsertRowid: number | undefined }>;
}

function makePrepare(runner: Runner): (sql: string) => Stmt {
  return (sql: string): Stmt => {
    const text = convert(sql);
    return {
      async get<T = Row>(...params: Params) {
        const r = await runner.query(text, params);
        return r.rows[0] as T | undefined;
      },
      async all<T = Row>(...params: Params) {
        const r = await runner.query(text, params);
        return r.rows as T[];
      },
      async run(...params: Params) {
        const r = await runner.query(text, params);
        return {
          changes: r.rowCount ?? 0,
          lastInsertRowid: (r.rows[0] as { id?: number } | undefined)?.id,
        };
      },
    };
  };
}

export const db = {
  prepare: makePrepare(pool),
  async exec(sql: string): Promise<void> {
    await pool.query(sql);
  },
};

/** API de statements dentro de una transacción (ligada a un único client). */
export interface Tx {
  prepare: (sql: string) => Stmt;
}

/** Corre `fn` dentro de una transacción; commit al éxito, rollback ante error. */
export async function withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn({ prepare: makePrepare(client) });
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Crea el schema (idempotente) + columnas evolutivas. Se llama con `await` al arrancar el
 * gateway, ANTES de `app.listen`. Como el Postgres de prod arranca limpio, `CREATE TABLE IF NOT
 * EXISTS` basta; los `ADD COLUMN IF NOT EXISTS` protegen ante evoluciones futuras del schema.
 */
let initPromise: Promise<void> | null = null;

/**
 * Corre el DDL una sola vez por proceso. Llamadas concurrentes (p.ej. los hooks
 * `before` de varios test files en el mismo proceso) comparten la misma promesa,
 * así el DDL no se ejecuta en paralelo (evita la carrera de CREATE TABLE IF NOT
 * EXISTS → pg_type duplicate).
 */
export function initDb(): Promise<void> {
  if (!initPromise) initPromise = runInit();
  return initPromise;
}

/**
 * Pone en el historial de wallets (wallet-links.ts) las que ya estaban vinculadas cuando llegó la
 * tabla, y cualquiera que falte. Corre en cada arranque y no repite filas.
 */
export async function backfillWalletLinks(): Promise<void> {
  await pool.query(
    `INSERT INTO wallet_links (address, user_id, linked_at)
     SELECT u.spend_address, u.id, EXTRACT(EPOCH FROM NOW())::bigint FROM users u
     WHERE u.spend_address IS NOT NULL
       AND (SELECT h.user_id FROM wallet_links h WHERE h.address = u.spend_address ORDER BY h.id DESC LIMIT 1) IS DISTINCT FROM u.id`,
  );
}

/**
 * Índice único sobre el correo sin contar mayúsculas ni espacios (ver emails.ts). Respalda la
 * comprobación que hace el registro. Si la base ya tiene dos cuentas con el mismo correo, el índice
 * no se puede crear: se avisa y el arranque sigue, porque el registro no depende de él. Tampoco se
 * cae el arranque si la base no deja crearlo por otra razón: nunca lanza un error.
 *
 * `run` es la forma de hablar con la base; se puede cambiar para probar qué pasa cuando falla.
 */
export async function ensureEmailIndex(
  run: (sql: string) => Promise<{ rows: unknown[] }> = (sql) => pool.query(sql),
): Promise<{ unique: boolean; repeated: number }> {
  const create = () => run(`CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_key ON users ((${EMAIL_KEY_SQL}))`);
  const failed = (err: unknown) => {
    console.error('[db] no se pudo crear el índice único del correo:', (err as Error).message);
    return { unique: false, repeated: 0 };
  };
  try {
    await create();
    return { unique: true, repeated: 0 };
  } catch (err) {
    if ((err as { code?: string }).code !== '23505') return failed(err);
    let repeated: number;
    try {
      const r = await run(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM users GROUP BY ${EMAIL_KEY_SQL} HAVING COUNT(*) > 1) repetidos`);
      repeated = Number((r.rows[0] as { n: number }).n);
    } catch (countErr) {
      return failed(countErr);
    }
    if (repeated === 0) {
      // No hay repetidos: otro proceso estaba creando el mismo índice a la vez. Ya debe existir.
      try {
        await create();
        return { unique: true, repeated: 0 };
      } catch (again) {
        return failed(again);
      }
    }
    console.warn(
      `[db] ${repeated} correo(s) tienen más de una cuenta (cambian solo mayúsculas o espacios): no se creó el índice único del correo. El registro sigue rechazando los correos repetidos.`,
    );
    return { unique: false, repeated };
  }
}

async function runInit(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      balance_lamports BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      is_publisher INTEGER NOT NULL DEFAULT 0,
      publisher_name TEXT,
      auto_settle INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS oauth_sessions (
      session_id TEXT PRIMARY KEY,
      user_id BIGINT,
      code_challenge TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_name TEXT NOT NULL,
      code TEXT,
      expires_at BIGINT NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0,
      state TEXT,
      client_id TEXT,
      resource TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      client_name TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      resource TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id BIGINT NOT NULL,
      type TEXT NOT NULL,
      amount_lamports BIGINT NOT NULL,
      service TEXT,
      signature TEXT,
      metadata TEXT,
      created_at BIGINT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      prefix TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      last_used_at BIGINT,
      expires_at BIGINT,
      created_at BIGINT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret TEXT,
      client_name TEXT,
      redirect_uris TEXT NOT NULL,
      grant_types TEXT,
      response_types TEXT,
      scope TEXT,
      token_endpoint_auth_method TEXT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
      refresh_token TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      client_name TEXT NOT NULL,
      resource TEXT,
      access_token TEXT,
      family_id TEXT NOT NULL,
      replaced_by TEXT,
      revoked INTEGER NOT NULL DEFAULT 0,
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS user_agents (
      service TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS agent_earnings (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      amount_lamports BIGINT NOT NULL,
      settlement_id BIGINT,
      settled_at BIGINT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settlements (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      amount_lamports BIGINT NOT NULL,
      escrow_id TEXT,
      signature TEXT,
      status TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      settled_at BIGINT
    );

    CREATE TABLE IF NOT EXISTS payment_charges (
      id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      provider TEXT NOT NULL,
      method TEXT NOT NULL,
      reference TEXT NOT NULL,
      amount_cop BIGINT NOT NULL,
      amount_usd DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      metadata TEXT,
      created_at BIGINT NOT NULL,
      paid_at BIGINT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Almacén de resultados por cuenta (results.ts): cada call_agent queda guardado aunque el
    -- cliente MCP corte por timeout. payload/result = JSON en TEXT.
    CREATE TABLE IF NOT EXISTS call_results (
      id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      service TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      error TEXT,
      cost_lamports BIGINT,
      explorer_url TEXT,
      -- '<service>:<taskId>' en servicios de varios pasos (crear → consultar): agrupa el pedido.
      task_key TEXT,
      created_at BIGINT NOT NULL,
      completed_at BIGINT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Archivos de resultados (files.ts): copia en Kiba de los archivos que enlaza una respuesta
    -- (modelo 3D, texturas, audio, medios comprados). El contenido vive en RESULT_FILES_DIR/<id>;
    -- aquí, su nombre, tipo, tamaño, huella y de dónde salió.
    CREATE TABLE IF NOT EXISTS result_files (
      id TEXT PRIMARY KEY,
      result_id TEXT NOT NULL,
      user_id BIGINT NOT NULL,
      key_path TEXT NOT NULL,
      name TEXT NOT NULL,
      content_type TEXT NOT NULL,
      bytes BIGINT NOT NULL,
      sha256 TEXT NOT NULL,
      source_url TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      FOREIGN KEY (result_id) REFERENCES call_results(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Licencias de medios (licenses.ts): un documento por llamada pagada cuyo resultado trae
    -- license. doc = JSON canónico; doc_sha256 = su huella (los 8 primeros bytes viajan en el
    -- reference del pago por llamada). anchor_ok = la transacción leída lleva esa huella.
    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      user_id BIGINT NOT NULL,
      service TEXT NOT NULL,
      pay_to TEXT,
      publisher TEXT,
      asset_id TEXT,
      asset_sha256 TEXT NOT NULL,
      title TEXT,
      terms TEXT NOT NULL,
      amount_lamports BIGINT,
      tx_hash TEXT,
      doc TEXT NOT NULL,
      doc_sha256 TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'valid',
      revoked_at BIGINT,
      revoke_reason TEXT,
      anchor_ok BOOLEAN,
      anchor_checked_at BIGINT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_tokens_user ON oauth_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_licenses_user ON licenses(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_licenses_call ON licenses(call_id);
    CREATE INDEX IF NOT EXISTS idx_results_user ON call_results(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_results_task ON call_results(user_id, task_key);
    CREATE INDEX IF NOT EXISTS idx_result_files_result ON result_files(result_id);
    CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id);
    CREATE INDEX IF NOT EXISTS idx_apikeys_user ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_apikeys_hash ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_refresh_family ON oauth_refresh_tokens(family_id);
    CREATE INDEX IF NOT EXISTS idx_refresh_access ON oauth_refresh_tokens(access_token);
    CREATE INDEX IF NOT EXISTS idx_refresh_user ON oauth_refresh_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_clients_name ON oauth_clients(client_name);
    CREATE INDEX IF NOT EXISTS idx_user_agents_user ON user_agents(user_id);
    CREATE INDEX IF NOT EXISTS idx_earnings_settlement ON agent_earnings(settlement_id);
    CREATE INDEX IF NOT EXISTS idx_earnings_service ON agent_earnings(service);
    CREATE INDEX IF NOT EXISTS idx_charges_user ON payment_charges(user_id);
    CREATE INDEX IF NOT EXISTS idx_settlements_service ON settlements(service);
  `);

  // Los escrows por servicio y ciclo ya no existen: la retención usa uno por publicador.
  await pool.query(`DROP TABLE IF EXISTS service_escrows`);

  // Columnas evolutivas (idempotentes). En Postgres `ADD COLUMN IF NOT EXISTS` es nativo, así
  // que no hace falta el PRAGMA table_info / try-catch que usaba SQLite.
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at BIGINT`);
  await pool.query(`ALTER TABLE oauth_sessions ADD COLUMN IF NOT EXISTS state TEXT`);
  await pool.query(`ALTER TABLE oauth_sessions ADD COLUMN IF NOT EXISTS client_id TEXT`);
  await pool.query(`ALTER TABLE oauth_sessions ADD COLUMN IF NOT EXISTS resource TEXT`);
  await pool.query(`ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS resource TEXT`);
  // Servicios que pagan servicios: la llamada que un servicio hace a otro (o a una API x402)
  // mientras sirve una llamada del usuario apunta a esa llamada padre.
  await pool.query(`ALTER TABLE call_results ADD COLUMN IF NOT EXISTS parent_id TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_call_results_parent ON call_results(parent_id)`);
  await pool.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_publisher INTEGER NOT NULL DEFAULT 0`,
  );
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS publisher_name TEXT`);
  await ensureEmailIndex();
  await pool.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_settle INTEGER NOT NULL DEFAULT 0`,
  );
  // Kiba ya no tiene wallets de usuarios: se borran las claves que guardaba y las referencias a
  // las wallets de Privy que firmaba. Cada usuario vincula su propia wallet (spend_address).
  for (const column of ['custodial_wallet_secret', 'custodial_wallet_pubkey', 'privy_wallet_id', 'stellar_address', 'privy_wallet_owned']) {
    await pool.query(`ALTER TABLE users DROP COLUMN IF EXISTS ${column}`);
  }
  // Wallet propia del usuario (spend.ts): la dirección con la que firmó, y de qué tipo es.
  // Las columnas spend_debt, spend_blocked y spend_expires_ledger, y las tablas spend_charges y
  // spend_reads, eran del cobro a crédito anterior: ya no se usan ni se crean (las bases de datos
  // que las tengan las conservan sin efecto).
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spend_address TEXT`);
  // 'privy' (wallet de Privy cuyo dueño es el usuario) o 'external' (Freighter, xBull…).
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spend_kind TEXT`);
  // Transacciones que arma el gateway para que el usuario las firme: solo estas se envían.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS spend_prepared (
      hash TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL,
      address TEXT NOT NULL,
      xdr TEXT NOT NULL,
      meta TEXT,
      created_at BIGINT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_spend_prepared_user ON spend_prepared(user_id, kind, used)`);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_spend_address ON users(spend_address) WHERE spend_address IS NOT NULL`,
  );
  // Cada vinculación de una wallet a una cuenta (wallet-links.ts). Una cuenta puede cambiar de
  // wallet; la anterior sigue siendo suya, y hace falta saberlo para decir quién publica un
  // servicio registrado con ella.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_links (
      id BIGSERIAL PRIMARY KEY,
      address TEXT NOT NULL,
      user_id BIGINT NOT NULL,
      linked_at BIGINT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_links_address ON wallet_links(address, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_links_user ON wallet_links(user_id)`);
  await backfillWalletLinks();
  // Retención de ganancias con reclamos (retention.ts).
  // Confianza en el publicador: decide cuántos días espera su ganancia ('new' | 'verified' | 'trusted').
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS publisher_trust TEXT NOT NULL DEFAULT 'new'`);
  // Quién pagó cada ganancia y cómo, para poder reclamarla y devolverla por donde salió.
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS user_id BIGINT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS tx_id BIGINT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS paid_with TEXT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS channel_id BIGINT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS hold_id BIGINT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS refunded BIGINT NOT NULL DEFAULT 0`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_earnings_hold ON agent_earnings(hold_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_earnings_tx ON agent_earnings(tx_id)`);
  // Créditos por lotes (billing.ts): cada entrada de créditos con su fecha de vencimiento.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credit_lots (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      amount BIGINT NOT NULL,
      remaining BIGINT NOT NULL,
      expires_at BIGINT,
      created_at BIGINT NOT NULL
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS credit_lots_open ON credit_lots (user_id, expires_at) WHERE remaining > 0`);
  // Pagos sueltos de la tesorería (treasury-pay.ts): el hash se guarda antes de enviar.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS treasury_payments (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      to_address TEXT NOT NULL,
      amount BIGINT NOT NULL,
      status TEXT NOT NULL,
      hash TEXT,
      tx_hash TEXT,
      expires_at BIGINT,
      attempts INTEGER NOT NULL DEFAULT 0,
      applied BOOLEAN NOT NULL DEFAULT FALSE,
      error TEXT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      UNIQUE (kind, ref)
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS treasury_payments_open ON treasury_payments (status) WHERE status <> 'done'`);
  // Huella (SHA-256, en hexadecimal) que viaja en el memo de la transacción, cuando el pago la lleva.
  await pool.query(`ALTER TABLE treasury_payments ADD COLUMN IF NOT EXISTS memo_hash TEXT`);
  // MPP como vendedor (mpp-sell.ts): pruebas de pago ya usadas y registro de cada pago recibido.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mpp_store (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mpp_payments (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      payer TEXT,
      amount BIGINT NOT NULL,
      reference TEXT,
      status TEXT NOT NULL,
      earning_id BIGINT,
      refund_tx TEXT,
      error TEXT,
      created_at BIGINT NOT NULL
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS mpp_payments_service ON mpp_payments (service, id)`);
  // Pagos hechos por sesión: de qué canal salieron y con qué total firmado.
  await pool.query(`ALTER TABLE mpp_payments ADD COLUMN IF NOT EXISTS channel TEXT`);
  await pool.query(`ALTER TABLE mpp_payments ADD COLUMN IF NOT EXISTS voucher BIGINT`);
  // Sesiones de MPP (mpp-session.ts): canales que agentes externos abrieron hacia Kiba.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mpp_sessions (
      channel TEXT PRIMARY KEY,
      funder TEXT NOT NULL,
      commitment_key TEXT NOT NULL,
      wait_ledgers INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      cumulative BIGINT NOT NULL DEFAULT 0,
      signature TEXT,
      settled BIGINT NOT NULL DEFAULT 0,
      last_voucher_at BIGINT,
      created_at BIGINT NOT NULL
    )`);
  // Lo que queda dentro del canal en la red, según la última lectura.
  await pool.query(`ALTER TABLE mpp_sessions ADD COLUMN IF NOT EXISTS balance BIGINT NOT NULL DEFAULT 0`);
  // Servicios externos: APIs que ya cobran con x402 o MPP, listadas con su URL (external.ts).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS external_services (
      slug TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      url TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'GET',
      params TEXT NOT NULL DEFAULT '[]',
      protocol TEXT NOT NULL,
      price_lamports BIGINT,
      calls BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS external_services_user ON external_services (user_id)`);
  // El escrow de Trustless Work de cada publicador: uno de larga vida al que se agregan tramos.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS publisher_escrows (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      pay_to TEXT NOT NULL,
      engagement_id TEXT NOT NULL,
      escrow_id TEXT,
      tranches INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS publisher_escrows_pay_to ON publisher_escrows (pay_to, id)`);
  // Una retención = lo ganado por un servicio en un período, guardado en un escrow.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS earning_holds (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      engagement_id TEXT NOT NULL,
      amount BIGINT NOT NULL DEFAULT 0,
      refund_due BIGINT NOT NULL DEFAULT 0,
      trust TEXT,
      retention_days INTEGER,
      status TEXT NOT NULL,
      escrow_id TEXT,
      period_end BIGINT NOT NULL,
      release_at BIGINT,
      created_at BIGINT NOT NULL,
      funded_at BIGINT,
      released_at BIGINT,
      settlement_id BIGINT,
      error TEXT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_earning_holds_status ON earning_holds(status, release_at)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS claims (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      earning_id BIGINT NOT NULL,
      tx_id BIGINT NOT NULL,
      service TEXT NOT NULL,
      amount BIGINT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL,
      refund_amount BIGINT NOT NULL DEFAULT 0,
      note TEXT,
      created_at BIGINT NOT NULL,
      resolved_at BIGINT,
      resolved_by BIGINT
    )
  `);
  // Un reclamo por llamada.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_earning ON claims(earning_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id, id)`);
  // Arbitraje (arbitration.ts): el motivo, la etapa del publicador con su plazo, el plazo de Kiba,
  // los datos públicos de la decisión con su huella y la transacción que la deja en la red. Todas
  // admiten NULL: un reclamo anterior a este cambio se queda como estaba y se puede decidir igual.
  for (const col of [
    'category TEXT',
    'rules_version TEXT',
    'publisher_id BIGINT',
    'publisher_due_at BIGINT',
    'publisher_response TEXT',
    'publisher_amount BIGINT',
    'publisher_note TEXT',
    'publisher_responded_at BIGINT',
    'kiba_due_at BIGINT',
    'summary_rejection BOOLEAN NOT NULL DEFAULT FALSE',
    'decided_by TEXT',
    'record_json TEXT',
    'record_hash TEXT',
    'decision_tx TEXT',
  ]) {
    await pool.query(`ALTER TABLE claims ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_claims_publisher ON claims(publisher_id, id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_claims_decided ON claims(resolved_at, id) WHERE status <> 'open'`);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_claims_publisher_due ON claims(publisher_due_at) WHERE status = 'open' AND publisher_response IS NULL AND publisher_due_at IS NOT NULL`,
  );
  // Lo que le fue pasando a cada reclamo, en orden: quién hizo qué y cuándo.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS claim_events (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      claim_id BIGINT NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_id BIGINT,
      data TEXT,
      created_at BIGINT NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_claim_events_claim ON claim_events(claim_id, id)`);

  // Depósito retirable (channel.ts): un canal de pago de Stellar por usuario.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pay_channels (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      address TEXT NOT NULL,
      kind TEXT NOT NULL,
      salt TEXT NOT NULL,
      channel TEXT,
      wait_ledgers INTEGER NOT NULL,
      deposited BIGINT NOT NULL DEFAULT 0,
      spent BIGINT NOT NULL DEFAULT 0,
      settled BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      close_effective_ledger BIGINT,
      refunded BIGINT,
      created_at BIGINT NOT NULL,
      closed_at BIGINT
    )
  `);
  // Un solo canal vivo por usuario y por wallet.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_channels_live_user ON pay_channels(user_id) WHERE status IN ('open','closing','liquidating')`,
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_channels_live_address ON pay_channels(address) WHERE status IN ('open','closing','liquidating')`,
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pay_channel_moves (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      channel_id BIGINT NOT NULL REFERENCES pay_channels(id),
      kind TEXT NOT NULL,
      amount BIGINT NOT NULL,
      tx_hash TEXT,
      created_at BIGINT NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pay_channel_moves_channel ON pay_channel_moves(channel_id, id)`);
  // Consumo por llamada: `held` es lo apartado por llamadas en curso (una fila en
  // pay_channel_holds por llamada); al terminar pasa a `spent` o se suelta.
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS held BIGINT NOT NULL DEFAULT 0`);
  // Desde cuándo hay consumo sin cobrar (NULL = todo cobrado): el job cobra lo que lleva mucho.
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS unsettled_since BIGINT`);
  // Último uso (depósito, recarga o llamada): un depósito sin uso se devuelve a la wallet.
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS last_active_at BIGINT`);
  // Por qué se cerró, cuando no fue el usuario: 'idle' = devuelto por inactividad.
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS closed_reason TEXT`);
  // Lo que Kiba le debe a la wallet del usuario por reclamos aceptados sobre consumo ya cobrado.
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS owed BIGINT NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE pay_channels ADD COLUMN IF NOT EXISTS over_counted INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pay_channel_holds (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      channel_id BIGINT NOT NULL REFERENCES pay_channels(id),
      amount BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pay_channel_holds_age ON pay_channel_holds(created_at)`);
  // Fund per-call: earning fondeada on-chain apunta al escrow del ciclo (NULL = legacy/acumulado).
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS escrow_id TEXT`);
  // licenses (rama hackmeridian-2026, antes del primer despliegue): de credencial firmada a
  // documento + huella en el pago. Deja las bases locales creadas con el esquema anterior al día.
  for (const col of ['pay_to TEXT', "doc TEXT NOT NULL DEFAULT '{}'", "doc_sha256 TEXT NOT NULL DEFAULT ''", 'anchor_ok BOOLEAN', 'anchor_checked_at BIGINT']) {
    await pool.query(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS ${col}`);
  }
  for (const col of ['vc', 'seq', 'acta_vc_id', 'acta_tx', 'acta_attempts', 'acta_error', 'acta_next_at']) {
    await pool.query(`ALTER TABLE licenses DROP COLUMN IF EXISTS ${col}`);
  }
  await pool.query('DROP TABLE IF EXISTS acta_vaults');
  await pool.query('DROP TABLE IF EXISTS issuer_identities');
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_earnings_escrow ON agent_earnings(escrow_id)`);

  // Reputación (D2 del Instaward 1): reputation.ts y usage.ts.
  // La llamada de origen de cada ganancia (call_results.id): con ella se calcula el hash de las
  // llamadas de cada lote on-chain (DR-12). NULL en las ganancias anteriores.
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS call_id TEXT`);
  // Wallet que pagó, cuando no es un usuario de Kiba (agentes externos por MPP).
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS payer_address TEXT`);
  // Quién publicaba el servicio cuando se hizo la llamada: la wallet dueña en el registro y la
  // cuenta que la controlaba en ese momento (la que la tenía vinculada o, si ninguna, la última
  // que la tuvo: wallet-links.ts). A esa cuenta se le pregunta si la llamada se reclama
  // (arbitration.ts). NULL en las ganancias anteriores y en las que no pasan por el proxy.
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS owner_address TEXT`);
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS publisher_id BIGINT`);
  // Lote del contrato de uso que ya contó esta ganancia (usage_batches.id): nunca se cuenta dos veces.
  await pool.query(`ALTER TABLE agent_earnings ADD COLUMN IF NOT EXISTS usage_batch_id BIGINT`);
  // Observaciones: cada fila es algo que pasó con un servicio y dice algo de su calidad. Solo
  // crece; el score se calcula siempre a partir de aquí (DR-09).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reputation_observations (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      -- 'gateway' | 'claim' | 'rating'
      source TEXT NOT NULL,
      -- 'reliability' | 'usefulness' | 'no_claim'
      dimension TEXT NOT NULL,
      -- 1 = buena, 0 = mala
      outcome SMALLINT NOT NULL,
      payer_address TEXT,
      user_id BIGINT,
      call_id TEXT,
      latency_ms INTEGER,
      batch_id TEXT,
      created_at BIGINT NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_observations_service ON reputation_observations(service, dimension, created_at)`);
  // Una llamada o un reclamo no dejan dos observaciones de la misma dimensión.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_once ON reputation_observations(source, dimension, call_id) WHERE call_id IS NOT NULL`,
  );
  // Lotes para el contrato de uso: se guardan completos ANTES de enviarlos, así un reintento
  // manda exactamente lo mismo y el contrato rechaza el repetido (DR-14).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_batches (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      -- u64 del contrato, en decimal: tipo, id de la fila de origen y parte.
      batch_id TEXT NOT NULL UNIQUE,
      -- 'hold' (earning_holds) | 'pay' (settlements pagadas con pay())
      kind TEXT NOT NULL,
      ref_id BIGINT NOT NULL,
      part INTEGER NOT NULL,
      service TEXT NOT NULL,
      -- JSON: [{ client, week, calls, volume }]
      entries TEXT NOT NULL,
      calls INTEGER NOT NULL,
      volume BIGINT NOT NULL,
      calls_hash TEXT NOT NULL,
      -- 'pending' | 'sent'
      status TEXT NOT NULL,
      tx_hash TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      sent_at BIGINT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_batches_ref ON usage_batches(kind, ref_id)`);
  // Reembolsos para el contrato de uso: uno por reclamo aceptado.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_refunds (
      claim_id BIGINT PRIMARY KEY,
      service TEXT NOT NULL,
      client TEXT,
      amount BIGINT NOT NULL,
      week INTEGER NOT NULL,
      status TEXT NOT NULL,
      tx_hash TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      sent_at BIGINT
    )
  `);
  // Identidades de los servicios en Stellar 8004 (identity.ts). Una fila por servicio y dueño:
  // si el servicio cambia de dueño, la fila anterior queda reemplazada y se crea otra (DR-16).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_identities (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      -- Wallet dueña del servicio en el registro de Kiba cuando se creó esta identidad.
      owner TEXT NOT NULL,
      -- Semana desde la que vale la identidad: la reputación cuenta de ahí en adelante.
      since INTEGER NOT NULL,
      -- Parte final de la dirección pública del documento de la identidad (su agent_uri).
      uri_key TEXT NOT NULL UNIQUE,
      -- Dirección de Kiba que firmó el registro (la del reporter en ese momento). Si la clave se
      -- cambia con la identidad sin entregar, solo esa dirección puede transferirla.
      registrar TEXT,
      -- agent_id en 8004; vacío hasta que el registro entra en la red.
      agent_id BIGINT,
      -- 'pending' → 'registered' → 'transferred' → 'linked'; 'cancelled' si se reemplazó antes de registrarse.
      status TEXT NOT NULL,
      -- Cuándo dejó de ser la identidad del servicio (cambió de dueño). Vacío = la vigente.
      superseded_at BIGINT,
      -- Registro enviado cuyo resultado todavía no se conoce: la transacción firmada, su hash,
      -- hasta cuándo puede entrar en la red y cuándo se envió. Evita registrar dos veces.
      pending_xdr TEXT,
      pending_hash TEXT,
      pending_expires BIGINT,
      pending_sent_at BIGINT,
      register_tx TEXT,
      transfer_tx TEXT,
      link_tx TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      -- Última vez que se comparó con el registro de Kiba y con el contrato de uso.
      checked_at BIGINT,
      -- Última vez que se renovó su vigencia en la red.
      kept_alive_at BIGINT
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_service_identities_current ON service_identities(service) WHERE superseded_at IS NULL`,
  );
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_identities_status ON service_identities(status)`);
  // Calificaciones de los usuarios a los servicios (ratings.ts). La calificación vive en Stellar
  // 8004, firmada por la wallet del usuario; aquí se guarda su recorrido: pendiente de firma,
  // confirmada o vencida.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_ratings (
      -- 'rat_' + 24 hexadecimales: va en el enlace para firmar y en el documento público.
      id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      service TEXT NOT NULL,
      -- 1 = sirvió (pulgar arriba), 0 = no sirvió.
      thumb SMALLINT NOT NULL,
      -- Motivo, de la lista fija de ratings.ts.
      reason TEXT NOT NULL,
      -- 'dashboard' | 'connector'
      source TEXT NOT NULL,
      -- 'pending' (falta la firma) | 'confirmed' (está en 8004) | 'expired'
      status TEXT NOT NULL,
      -- Wallet que firma e identidad de 8004 calificada: las del momento de armar la transacción.
      wallet TEXT,
      agent_id BIGINT,
      -- Clave del documento público del motivo (service_rating_txs.doc_key) de la transacción vigente.
      doc_key TEXT,
      -- Transacción armada para firmar (spend_prepared.hash) y cuándo se armó.
      prepared_hash TEXT,
      prepared_at BIGINT,
      -- Transacción que quedó en la red y número de la calificación en 8004.
      tx_hash TEXT,
      feedback_index BIGINT,
      error TEXT,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      confirmed_at BIGINT
    )
  `);
  // Una sola calificación pendiente por cuenta y servicio.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_service_ratings_open ON service_ratings(user_id, service) WHERE status = 'pending'`,
  );
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_ratings_user ON service_ratings(user_id, status, confirmed_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_ratings_service ON service_ratings(service, status)`);
  // Una transacción de la red no se anota dos veces.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_service_ratings_tx ON service_ratings(tx_hash) WHERE tx_hash IS NOT NULL`);
  // Cada transacción que se armó para una calificación, hasta saber si entró en la red. Si el
  // usuario firma y la respuesta se pierde, por aquí se encuentra: ninguna calificación que esté
  // en 8004 se queda sin anotar.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_rating_txs (
      -- Hash de la transacción que firma el usuario (spend_prepared.hash).
      hash TEXT PRIMARY KEY,
      rating_id TEXT NOT NULL,
      -- Documento público del motivo, tal como se firmó su hash, y la clave de su dirección.
      doc_key TEXT NOT NULL UNIQUE,
      doc TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      -- Vacío = todavía no se sabe | 'landed' (entró en la red) | 'dead' (ya no puede entrar)
      outcome TEXT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_rating_txs_open ON service_rating_txs(created_at) WHERE outcome IS NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_rating_txs_rating ON service_rating_txs(rating_id)`);
  // Cuándo cerró el ledger de la transacción de cada calificación: su semana para el puntaje.
  await pool.query(`ALTER TABLE service_ratings ADD COLUMN IF NOT EXISTS landed_at BIGINT`);
  // Una calificación se puede revocar en 8004 sin pasar por Kiba: cuándo se vio revocada (deja
  // de contar) y cuándo se revisó en la red por última vez.
  await pool.query(`ALTER TABLE service_ratings ADD COLUMN IF NOT EXISTS revoked_at BIGINT`);
  await pool.query(`ALTER TABLE service_ratings ADD COLUMN IF NOT EXISTS chain_checked_at BIGINT`);
  // A quién se le preguntó ya, desde su asistente, si un servicio le sirvió: una vez por cuenta y
  // servicio, conteste o no. `rating_prompted_at` espacia las preguntas de una misma cuenta.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_rating_prompts (
      user_id BIGINT NOT NULL,
      service TEXT NOT NULL,
      asked_at BIGINT NOT NULL,
      PRIMARY KEY (user_id, service)
    )
  `);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS rating_prompted_at BIGINT`);

  // Puntaje de reputación de cada servicio (profile.ts), con la versión de la fórmula y la semana
  // para la que se calculó. Una fila por servicio, versión y semana: queda la historia.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_scores (
      service TEXT NOT NULL,
      -- Versión de la fórmula (score.ts).
      version TEXT NOT NULL,
      -- Semana para la que vale (timestamp / 604800).
      week INTEGER NOT NULL,
      -- Identidad de 8004 y dueño a los que corresponde.
      agent_id BIGINT,
      owner TEXT,
      -- 'new' | 'established'
      state TEXT NOT NULL,
      score DOUBLE PRECISION NOT NULL,
      -- JSON: el resultado completo de la fórmula y lo que mide Kiba aparte (p95).
      profile TEXT NOT NULL,
      -- sha256 de los datos de entrada: si no cambian, el puntaje no se reescribe.
      inputs_hash TEXT NOT NULL,
      -- Última vez que se revisó y última vez que cambió.
      computed_at BIGINT NOT NULL,
      changed_at BIGINT NOT NULL,
      PRIMARY KEY (service, version, week)
    )
  `);
  // Atestaciones semanales de fiabilidad en Stellar 8004 (attest.ts, DR-07). Una fila por
  // identidad, semana y versión de la fórmula: lo que Kiba publicó (o iba a publicar) al cerrar
  // esa semana. `give_feedback` agrega una entrada nueva cada vez que entra, así que la
  // transacción se firma y se guarda aquí ANTES de enviarla (`pending_*`): mientras no se sepa
  // qué pasó con ella, no se arma otra.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reliability_attestations (
      id BIGSERIAL PRIMARY KEY,
      service TEXT NOT NULL,
      agent_id BIGINT NOT NULL,
      -- Semana ya cerrada que resume (timestamp / 604800) y versión de la fórmula.
      week INTEGER NOT NULL,
      version TEXT NOT NULL,
      -- El piso de fiabilidad como entero con 4 decimales (8640 = 0,8640).
      value INTEGER NOT NULL,
      -- El documento público con el detalle, tal como se sirve; en 8004 van su enlace y su hash.
      doc_key TEXT NOT NULL UNIQUE,
      doc TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      -- 'pending'   por enviar o en camino
      -- 'confirmed' ya está en 8004
      -- 'none'      esa semana no había nada que atestar
      -- 'rejected'  8004 no la acepta (por ejemplo, la identidad es de Kiba)
      -- 'failed'    se intentó varias veces y no entró
      -- 'skipped'   no alcanzó a enviarse y ya cerró otra semana
      status TEXT NOT NULL,
      -- Dirección que firma y cuántas entradas tenía sobre esta identidad antes de enviar.
      attester TEXT,
      index_before BIGINT,
      pending_xdr TEXT,
      pending_hash TEXT,
      pending_expires BIGINT,
      pending_sent_at BIGINT,
      tx_hash TEXT,
      feedback_index BIGINT,
      -- Intentos (para espaciar los reintentos) y cuántos entraron a la red y fallaron allí.
      attempts INTEGER NOT NULL DEFAULT 0,
      chain_failures INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      retry_at BIGINT,
      created_at BIGINT NOT NULL,
      confirmed_at BIGINT,
      UNIQUE (agent_id, week, version)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_reliability_attestations_service ON reliability_attestations (service, status, week)`);
  // Pagadores que no cuentan para un servicio (DR-10): wallets que pagaron desde la misma cuenta
  // de Kiba que lo publicó. `owner` es la wallet dueña del servicio en ese momento ('' si aún no
  // tenía identidad): si el servicio cambia de dueño, la marca no pasa al dueño nuevo. Solo crece.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reputation_exclusions (
      service TEXT NOT NULL,
      wallet TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      PRIMARY KEY (service, wallet, owner)
    )
  `);
  // Los datos con los que se calculó cada puntaje, tal como se publican (report.ts, DR-19).
  await pool.query(`ALTER TABLE service_scores ADD COLUMN IF NOT EXISTS inputs TEXT`);
  // Calificaciones hechas directo en Stellar 8004, sin pasar por Kiba (direct.ts, DR-19). Se
  // encuentran leyendo los eventos del registro de reputación ('event': con su transacción y la
  // fecha de su ledger) o, si esos eventos ya no están en el RPC, en el repaso ('sweep': sin
  // transacción, con la fecha en que Kiba las vio). Solo se guardan las que vienen en el formato
  // de Kiba; si cuentan o no para el puntaje lo decide la fórmula.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_ratings (
      agent_id BIGINT NOT NULL,
      wallet TEXT NOT NULL,
      feedback_index BIGINT NOT NULL,
      service TEXT NOT NULL,
      -- 1 = sirvió (valor 100 en 8004), 0 = no sirvió (valor 0).
      thumb SMALLINT NOT NULL,
      -- 'event' | 'sweep'
      source TEXT NOT NULL,
      tx_hash TEXT,
      landed_at BIGINT NOT NULL,
      seen_at BIGINT NOT NULL,
      revoked_at BIGINT,
      chain_checked_at BIGINT,
      PRIMARY KEY (agent_id, wallet, feedback_index)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_direct_ratings_tx ON direct_ratings(tx_hash) WHERE tx_hash IS NOT NULL`);
  // Hasta dónde se leyeron los eventos de un contrato: se sigue desde ahí en la pasada siguiente.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reputation_cursors (
      name TEXT PRIMARY KEY,
      cursor TEXT,
      ledger BIGINT NOT NULL DEFAULT 0,
      -- Cuándo se notó por última vez que faltaban eventos (el RPC ya no los tenía).
      gap_at BIGINT,
      updated_at BIGINT NOT NULL
    )
  `);
  // El repaso de cada identidad: por qué cliente va y cuándo terminó la última vuelta.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_sweeps (
      agent_id BIGINT PRIMARY KEY,
      next_start INTEGER NOT NULL DEFAULT 0,
      swept_at BIGINT
    )
  `);
  // Hasta qué número de calificación de cada wallet sobre cada identidad ya revisó el repaso.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS direct_seen (
      agent_id BIGINT NOT NULL,
      wallet TEXT NOT NULL,
      last_index BIGINT NOT NULL,
      PRIMARY KEY (agent_id, wallet)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_batches_service ON usage_batches(service, status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_refunds_service ON usage_refunds(service, status)`);

  // Prueba de entrada al catálogo (listing.ts, DR-17): el último resultado de cada servicio, con
  // la dirección y el dueño que tenía cuando se probó. Si cambian, la prueba se repite.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_probes (
      service TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      owner TEXT NOT NULL,
      -- 'passed' | 'failed'
      status TEXT NOT NULL,
      -- Motivo en una palabra cuando falla (ProbeReason) y detalle para diagnóstico interno.
      reason TEXT,
      detail TEXT,
      -- Intentos seguidos con esta dirección y este dueño.
      attempts INTEGER NOT NULL DEFAULT 1,
      checked_at BIGINT NOT NULL,
      passed_at BIGINT,
      -- Cuándo toca el siguiente intento; vacío si ya pasó.
      next_at BIGINT
    )
  `);

  // Límite diario de gasto (limits.ts). El límite de la cuenta va en `users`; vacío = el valor por
  // defecto. Cada cobro aparta antes su parte del día en `spend_reservations`: lo apartado y lo
  // confirmado de un día suman lo gastado ese día, y una llamada que no cabe no se cobra.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_limit_lamports BIGINT`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS spend_reservations (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      -- Día (UTC) contra el que cuenta: días enteros desde 1970-01-01.
      day INTEGER NOT NULL,
      amount BIGINT NOT NULL,
      -- 'held' (cobro en curso) | 'confirmed' (cobrado) | 'released' (el cobro no se hizo o se devolvió)
      -- | 'returned' (el pago salió hacia una API externa y se devolvió: sigue contando ese día)
      status TEXT NOT NULL,
      -- De dónde salió el pago cuando se confirma: 'credit' | 'deposit'.
      paid_with TEXT,
      service TEXT,
      -- Llamada a la que pertenece (call_results.id), si la hay.
      call_id TEXT,
      -- Asistente o API key que gastó. Vacío mientras el límite sea solo por cuenta.
      connection_id TEXT,
      created_at BIGINT NOT NULL,
      settled_at BIGINT
    )
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_spend_reservations_day ON spend_reservations(user_id, day) WHERE status <> 'released'`,
  );

  // Límite propio de una conexión (un asistente o una API key) y botón de detener (limits.ts).
  // Sin fila en `connection_limits`, la conexión no tiene límite propio: solo la frena el de la
  // cuenta. La conexión se nombra como en `spend_reservations.connection_id` (connections.ts).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS connection_limits (
      user_id BIGINT NOT NULL REFERENCES users(id),
      connection_id TEXT NOT NULL,
      daily_limit_lamports BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (user_id, connection_id)
    )
  `);
  // Desde cuándo la persona detuvo el gasto de su cuenta (segundos Unix); vacío = no está detenida.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spending_stopped_at BIGINT`);
  // Última vez que un asistente entró con este token (connections.ts), para «último uso» en el panel.
  await pool.query(`ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS last_used_at BIGINT`);

  // Backfills idempotentes (no-op en DB fresca; protegen DBs existentes).
  await pool.query(
    `UPDATE api_keys SET expires_at = created_at + 31536000 WHERE expires_at IS NULL`,
  );
  await pool.query(
    `UPDATE users SET is_publisher = 1 WHERE is_publisher = 0 AND id IN (SELECT DISTINCT user_id FROM user_agents)`,
  );
}

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  balance_lamports: number;
  created_at: number;
  is_publisher: number;
  publisher_name: string | null;
  /** Opt-in del publisher a la liquidación automática por lotes (cron). 0 = solo bajo demanda. */
  auto_settle: number;
  /** Límite diario de gasto de la cuenta, en unidades base. null = el valor por defecto (limits.ts). */
  daily_limit_lamports?: number | null;
  /** Desde cuándo la persona detuvo el gasto de la cuenta (segundos Unix). null = no está detenida. */
  spending_stopped_at?: number | null;
  /** Privy: id de la server wallet (clave en el TEE de Privy). null = legacy/no migrado. */
  /** Privy: dirección Stellar (G...) de la wallet. null = legacy/no migrado. */
}

export interface OAuthSessionRow {
  session_id: string;
  user_id: number | null;
  code_challenge: string;
  redirect_uri: string;
  client_name: string;
  code: string | null;
  expires_at: number;
  consumed: number;
  // Columnas del flujo OAuth estándar (connectors remotos). Nullable: el flujo
  // stdio existente no las setea.
  state: string | null;
  client_id: string | null;
  resource: string | null;
}

export interface OAuthClientRow {
  client_id: string;
  client_secret: string | null;
  client_name: string | null;
  redirect_uris: string; // JSON array
  grant_types: string | null; // JSON array
  response_types: string | null; // JSON array
  scope: string | null;
  token_endpoint_auth_method: string | null;
  created_at: number;
}

export interface OAuthTokenRow {
  token: string;
  user_id: number;
  client_name: string;
  // Audiencia RFC 8707 a la que se ligó el token (flujo OAuth estándar). NULL
  // en tokens del flujo stdio/legacy.
  resource: string | null;
  expires_at: number;
  revoked: number;
  created_at: number;
}

export interface OAuthRefreshTokenRow {
  refresh_token: string;
  user_id: number;
  client_name: string;
  resource: string | null;
  access_token: string | null;
  family_id: string;
  replaced_by: string | null;
  revoked: number;
  expires_at: number;
  created_at: number;
}

export interface TransactionRow {
  id: number;
  user_id: number;
  type: 'topup' | 'call' | 'fee' | 'refund';
  amount_lamports: number;
  service: string | null;
  signature: string | null;
  metadata: string | null;
  created_at: number;
}

export interface AgentEarningRow {
  id: number;
  service: string;
  /** dirección Stellar (G...) del agente que recibe el pago en la liquidación. */
  pay_to: string;
  /** precio COMPLETO de la llamada en unidades base (el 95/5 se aplica al liquidar vía TW). */
  amount_lamports: number;
  /** id de la liquidación que reclamó esta fila; NULL = acumulado (pendiente). */
  settlement_id: number | null;
  /** timestamp de confirmación on-chain de la liquidación; NULL hasta que liquida. */
  settled_at: number | null;
  created_at: number;
}

export interface SettlementRow {
  id: number;
  service: string;
  pay_to: string;
  amount_lamports: number;
  escrow_id: string | null;
  signature: string | null;
  status: 'pending' | 'settled' | 'failed';
  created_at: number;
  settled_at: number | null;
}
