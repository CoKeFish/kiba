#![no_std]
//! Kiba — contadores de uso por servicio, para la reputación (D2 del Instaward 1).
//!
//! En el flujo normal ninguna llamada pasa por un contrato: se cobran de créditos o del
//! depósito y lo ganado se junta en escrows por tandas. Por eso los contadores no se
//! actualizan en cada pago, sino por lote: cuando el gateway fondea una retención, envía
//! el desglose de esa tanda (llamadas y volumen por cliente) con `record_batch`
//! (decisiones DR-01 y DR-02).
//!
//!   record_batch    suma una tanda a los contadores del servicio y de cada cliente.
//!   record_refund   suma un reembolso aprobado (un reclamo resuelto a favor del cliente).
//!
//! Además de los acumulados, todo se guarda por semana (DR-11): la fórmula de reputación
//! le quita peso a lo viejo, y para que cualquiera la recalcule tiene que poder leer aquí
//! cuándo pasó cada cosa. Una semana es `timestamp / 604800` (semanas enteras en UTC desde
//! 1970). Cada semana de un servicio y de un cliente es una entrada propia y pequeña, que
//! no crece con el tiempo.
//!   link_identity   guarda el agent_id del servicio en Stellar 8004 y la semana desde la
//!                   que vale esa identidad (DR-16).
//!
//! Solo el `reporter` (la clave del gateway) escribe; cualquiera lee. El `admin` puede
//! cambiar el reporter y actualizar el código sin perder los contadores.
//!
//! Lo que se registra es una atestación de Kiba, no una prueba: el total de cada lote tiene
//! que cuadrar con el monto del escrow que fondea (los dos son públicos), cada lote tiene un
//! id único y `calls_hash` permite auditar la lista de llamadas que lo respalda.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, BytesN, Env, Map, String, Vec,
};

const LEDGERS_PER_DAY: u32 = 17_280; // ~5 s por ledger
const INSTANCE_TTL: u32 = 30 * LEDGERS_PER_DAY;
/// Vida de los contadores desde su última escritura. Un servicio sin uso durante más
/// tiempo se archiva y se restaura al volver a escribirlo.
const DATA_TTL: u32 = 120 * LEDGERS_PER_DAY;
/// Segundos de una semana. La semana de un instante es `timestamp / WEEK_SECS`.
pub const WEEK_SECS: u64 = 7 * 24 * 60 * 60;
/// Máximo de entradas por lote. Cada entrada con cliente escribe dos (su acumulado y su
/// semana), más las semanas del servicio, sus contadores y el registro del lote:
/// 2 × 90 + 8 + 2 = 190 escrituras, por debajo del límite de 200 entradas escritas por
/// transacción de mainnet. Un lote más grande se parte en varios.
pub const MAX_ENTRIES: u32 = 90;
/// Máximo de semanas distintas en un lote. Una retención cubre unas pocas.
pub const MAX_WEEKS: u32 = 8;
/// Máximo de semanas que devuelve una lectura por rango.
pub const MAX_RANGE: u32 = 53;

/// Contadores de un servicio. Son acumulados desde el despliegue.
#[contracttype]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ServiceStats {
    /// Llamadas pagadas.
    pub paid_calls: u64,
    /// Volumen pagado, en la unidad mínima del token (7 decimales en USDC de Stellar).
    pub volume: i128,
    /// Llamadas reembolsadas por un reclamo aprobado.
    pub refunded_calls: u64,
    /// Volumen reembolsado.
    pub refunded_volume: i128,
    /// Clientes distintos con al menos una llamada pagada.
    pub unique_payers: u32,
}

/// Contadores de un servicio en una semana.
#[contracttype]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct WeekStats {
    /// Llamadas pagadas en esa semana, con y sin wallet.
    pub paid_calls: u64,
    pub volume: i128,
    /// De las pagadas, las de usuarios sin wallet vinculada. La suma de las llamadas de
    /// todos los clientes en la semana tiene que dar `paid_calls - anon_calls`.
    pub anon_calls: u64,
    /// Llamadas de esa semana reembolsadas por un reclamo aprobado.
    pub refunded_calls: u64,
    pub refunded_volume: i128,
    /// De las reembolsadas, las de usuarios sin wallet.
    pub anon_refunded_calls: u64,
}

/// Lo que hizo un cliente con un servicio en una semana.
#[contracttype]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClientWeek {
    pub calls: u64,
    pub refunded_calls: u64,
}

/// Lo que pagó un cliente en una semana, dentro de una tanda.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct BatchEntry {
    /// La wallet vinculada del usuario (`spend_address`, DR-03). `None` junta las llamadas
    /// de usuarios sin wallet: cuentan para el servicio, pero no por cliente.
    pub client: Option<Address>,
    /// Semana en la que se hicieron las llamadas.
    pub week: u32,
    pub calls: u32,
    pub volume: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Reporter,
    /// Contadores de un servicio.
    Stats(String),
    /// Llamadas pagadas de un cliente a un servicio.
    Client(String, Address),
    /// Contadores de un servicio en una semana.
    Week(String, u32),
    /// Llamadas y reembolsos de un cliente con un servicio en una semana.
    ClientWeek(String, Address, u32),
    /// Hash de las llamadas de un lote ya registrado (evita contarlo dos veces).
    Batch(u64),
    /// Reclamo ya registrado como reembolso.
    Refund(u64),
    /// agent_id del servicio en Stellar 8004.
    Identity(String),
    /// Semana desde la que vale la identidad enlazada del servicio (DR-16).
    IdentitySince(String),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Ese batch_id ya se registró.
    BatchExists = 1,
    /// El lote no trae llamadas.
    EmptyBatch = 2,
    /// Una entrada con 0 llamadas o volumen no positivo.
    BadEntry = 3,
    /// Más de MAX_ENTRIES entradas en un lote.
    TooManyEntries = 4,
    /// El nombre del servicio está vacío.
    EmptyService = 5,
    /// Ese reclamo ya se registró como reembolso.
    RefundExists = 6,
    /// Monto de reembolso no positivo.
    BadAmount = 7,
    /// Una semana futura, o un rango de lectura al revés o de más de MAX_RANGE semanas.
    BadWeek = 8,
    /// Más de MAX_WEEKS semanas distintas en un lote.
    TooManyWeeks = 9,
    /// La semana «desde» de una identidad no puede ser anterior a la que ya tiene el servicio.
    SinceGoesBack = 10,
}

fn bump_instance(e: &Env) {
    e.storage().instance().extend_ttl(INSTANCE_TTL, INSTANCE_TTL);
}

fn reporter(e: &Env) -> Address {
    bump_instance(e);
    e.storage().instance().get(&Key::Reporter).unwrap()
}

fn admin(e: &Env) -> Address {
    bump_instance(e);
    e.storage().instance().get(&Key::Admin).unwrap()
}

fn check_service(e: &Env, service: &String) {
    if service.is_empty() {
        panic_with_error!(e, Error::EmptyService);
    }
}

fn keep(e: &Env, key: &Key) {
    e.storage().persistent().extend_ttl(key, DATA_TTL, DATA_TTL);
}

fn load_stats(e: &Env, service: &String) -> ServiceStats {
    e.storage().persistent().get(&Key::Stats(service.clone())).unwrap_or_default()
}

fn save_stats(e: &Env, service: &String, stats: &ServiceStats) {
    let key = Key::Stats(service.clone());
    e.storage().persistent().set(&key, stats);
    keep(e, &key);
}

fn current_week(e: &Env) -> u32 {
    (e.ledger().timestamp() / WEEK_SECS) as u32
}

fn check_week(e: &Env, week: u32) {
    if week > current_week(e) {
        panic_with_error!(e, Error::BadWeek);
    }
}

fn check_range(e: &Env, from: u32, to: u32) {
    if from > to || to - from >= MAX_RANGE {
        panic_with_error!(e, Error::BadWeek);
    }
}

fn load_week(e: &Env, service: &String, week: u32) -> WeekStats {
    e.storage().persistent().get(&Key::Week(service.clone(), week)).unwrap_or_default()
}

fn save_week(e: &Env, service: &String, week: u32, stats: &WeekStats) {
    let key = Key::Week(service.clone(), week);
    e.storage().persistent().set(&key, stats);
    keep(e, &key);
}

fn load_client_week(e: &Env, key: &Key) -> ClientWeek {
    e.storage().persistent().get(key).unwrap_or_default()
}

#[contract]
pub struct KibaUsage;

#[contractimpl]
impl KibaUsage {
    pub fn __constructor(e: Env, admin: Address, reporter: Address) {
        e.storage().instance().set(&Key::Admin, &admin);
        e.storage().instance().set(&Key::Reporter, &reporter);
        bump_instance(&e);
    }

    // ─── Escritura (solo el reporter) ──────────────────────────

    /// Suma una tanda a los contadores. Cada entrada trae las llamadas y el volumen de un
    /// cliente en una semana; las de usuarios sin wallet van juntas, con `client` vacío.
    /// `calls_hash` es el hash de la lista de llamadas de la tanda, para auditarla.
    pub fn record_batch(e: Env, service: String, batch_id: u64, entries: Vec<BatchEntry>, calls_hash: BytesN<32>) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        if entries.len() > MAX_ENTRIES {
            panic_with_error!(&e, Error::TooManyEntries);
        }
        if entries.is_empty() {
            panic_with_error!(&e, Error::EmptyBatch);
        }
        let batch_key = Key::Batch(batch_id);
        if e.storage().persistent().has(&batch_key) {
            panic_with_error!(&e, Error::BatchExists);
        }

        let mut stats = load_stats(&e, &service);
        // Las semanas del servicio se juntan en memoria y se escriben una sola vez cada una.
        let mut weeks: Map<u32, WeekStats> = Map::new(&e);
        let mut calls: u64 = 0;
        let mut volume: i128 = 0;
        for entry in entries.iter() {
            if entry.calls == 0 || entry.volume <= 0 {
                panic_with_error!(&e, Error::BadEntry);
            }
            check_week(&e, entry.week);
            let mut week = match weeks.get(entry.week) {
                Some(w) => w,
                None => {
                    if weeks.len() >= MAX_WEEKS {
                        panic_with_error!(&e, Error::TooManyWeeks);
                    }
                    load_week(&e, &service, entry.week)
                }
            };
            week.paid_calls += entry.calls as u64;
            week.volume += entry.volume;
            match &entry.client {
                Some(client) => {
                    let key = Key::Client(service.clone(), client.clone());
                    let before: u64 = e.storage().persistent().get(&key).unwrap_or(0);
                    if before == 0 {
                        stats.unique_payers += 1;
                    }
                    e.storage().persistent().set(&key, &(before + entry.calls as u64));
                    keep(&e, &key);

                    let week_key = Key::ClientWeek(service.clone(), client.clone(), entry.week);
                    let mut cw = load_client_week(&e, &week_key);
                    cw.calls += entry.calls as u64;
                    e.storage().persistent().set(&week_key, &cw);
                    keep(&e, &week_key);
                }
                None => week.anon_calls += entry.calls as u64,
            }
            weeks.set(entry.week, week);
            calls += entry.calls as u64;
            volume += entry.volume;
        }
        for (week, week_stats) in weeks.iter() {
            save_week(&e, &service, week, &week_stats);
        }
        stats.paid_calls += calls;
        stats.volume += volume;
        save_stats(&e, &service, &stats);

        e.storage().persistent().set(&batch_key, &calls_hash);
        keep(&e, &batch_key);
        e.events().publish(("usage", service), (batch_id, calls, volume, calls_hash));
    }

    /// Suma un reembolso aprobado. `client` es la wallet del cliente si la tenía; `week`, la
    /// semana de la llamada que se devuelve; `claim_id` es el id del reclamo en Kiba y no
    /// puede repetirse. Puede llegar antes que el lote de esa llamada (DR-13).
    pub fn record_refund(e: Env, service: String, client: Option<Address>, amount: i128, claim_id: u64, week: u32) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        if amount <= 0 {
            panic_with_error!(&e, Error::BadAmount);
        }
        check_week(&e, week);
        let refund_key = Key::Refund(claim_id);
        if e.storage().persistent().has(&refund_key) {
            panic_with_error!(&e, Error::RefundExists);
        }
        let mut stats = load_stats(&e, &service);
        stats.refunded_calls += 1;
        stats.refunded_volume += amount;
        save_stats(&e, &service, &stats);

        let mut week_stats = load_week(&e, &service, week);
        week_stats.refunded_calls += 1;
        week_stats.refunded_volume += amount;
        match &client {
            Some(c) => {
                let week_key = Key::ClientWeek(service.clone(), c.clone(), week);
                let mut cw = load_client_week(&e, &week_key);
                cw.refunded_calls += 1;
                e.storage().persistent().set(&week_key, &cw);
                keep(&e, &week_key);
            }
            None => week_stats.anon_refunded_calls += 1,
        }
        save_week(&e, &service, week, &week_stats);

        e.storage().persistent().set(&refund_key, &true);
        keep(&e, &refund_key);
        e.events().publish(("refund", service), (claim_id, client, amount, week));
    }

    /// Guarda el agent_id del servicio en Stellar 8004, para que cualquiera pueda juntar
    /// estos contadores con sus calificaciones, y la semana `since` desde la que vale esa
    /// identidad.
    ///
    /// Un nombre de servicio puede cambiar de dueño (se da de baja y otra wallet lo registra).
    /// El dueño nuevo recibe una identidad nueva y la reputación del servicio solo cuenta
    /// desde `since`: lo anterior sigue aquí, pero es del dueño anterior (DR-16). Por eso
    /// `since` nunca retrocede. Repetir el mismo enlace no cambia nada y renueva su vigencia.
    pub fn link_identity(e: Env, service: String, agent_id: u32, since: u32) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        // Como mucho la semana que viene: un dueño nuevo empieza en la semana siguiente a su registro.
        if since > current_week(&e) + 1 {
            panic_with_error!(&e, Error::BadWeek);
        }
        let since_key = Key::IdentitySince(service.clone());
        let before: Option<u32> = e.storage().persistent().get(&since_key);
        if let Some(b) = before {
            if since < b {
                panic_with_error!(&e, Error::SinceGoesBack);
            }
        }
        let key = Key::Identity(service.clone());
        e.storage().persistent().set(&key, &agent_id);
        keep(&e, &key);
        e.storage().persistent().set(&since_key, &since);
        keep(&e, &since_key);
        e.events().publish(("identity", service), (agent_id, since));
    }

    // ─── Lectura (cualquiera) ─────────────────────────────────

    /// Contadores del servicio. Todo en cero si nunca se registró nada.
    pub fn stats(e: Env, service: String) -> ServiceStats {
        load_stats(&e, &service)
    }

    /// Llamadas pagadas de `client` a `service`. Una calificación cuenta si es mayor que 0 (DR-04).
    pub fn client_calls(e: Env, service: String, client: Address) -> u64 {
        e.storage().persistent().get(&Key::Client(service, client)).unwrap_or(0)
    }

    /// Contadores del servicio en cada semana de `from` a `to`, las dos incluidas y en orden.
    /// Una semana sin datos sale en cero. Máximo MAX_RANGE semanas por lectura.
    pub fn weeks(e: Env, service: String, from: u32, to: u32) -> Vec<WeekStats> {
        check_range(&e, from, to);
        let mut out = Vec::new(&e);
        for week in from..=to {
            out.push_back(load_week(&e, &service, week));
        }
        out
    }

    /// Llamadas y reembolsos de `client` con `service` en cada semana de `from` a `to`.
    pub fn client_weeks(e: Env, service: String, client: Address, from: u32, to: u32) -> Vec<ClientWeek> {
        check_range(&e, from, to);
        let mut out = Vec::new(&e);
        for week in from..=to {
            out.push_back(load_client_week(&e, &Key::ClientWeek(service.clone(), client.clone(), week)));
        }
        out
    }

    /// Semana en curso según el ledger: la más reciente que acepta un lote.
    pub fn current_week(e: Env) -> u32 {
        current_week(&e)
    }

    /// agent_id del servicio en Stellar 8004, si ya se enlazó.
    pub fn identity(e: Env, service: String) -> Option<u32> {
        e.storage().persistent().get(&Key::Identity(service))
    }

    /// Semana desde la que vale la identidad del servicio: la fórmula solo cuenta lo de esa
    /// semana en adelante. Vacío si el servicio no tiene identidad enlazada.
    pub fn identity_since(e: Env, service: String) -> Option<u32> {
        e.storage().persistent().get(&Key::IdentitySince(service))
    }

    /// Hash de las llamadas de un lote, si ya se registró.
    pub fn batch(e: Env, batch_id: u64) -> Option<BytesN<32>> {
        e.storage().persistent().get(&Key::Batch(batch_id))
    }

    pub fn reporter(e: Env) -> Address {
        reporter(&e)
    }

    pub fn admin(e: Env) -> Address {
        admin(&e)
    }

    // ─── Administración (solo el admin) ───────────────────────

    /// Cambia la clave que puede escribir.
    pub fn set_reporter(e: Env, reporter: Address) {
        admin(&e).require_auth();
        e.storage().instance().set(&Key::Reporter, &reporter);
        e.events().publish(("reporter",), reporter);
    }

    /// Reemplaza el código del contrato. Los contadores se conservan.
    pub fn upgrade(e: Env, wasm_hash: BytesN<32>) {
        admin(&e).require_auth();
        e.deployer().update_current_contract_wasm(wasm_hash);
    }
}

mod test;
