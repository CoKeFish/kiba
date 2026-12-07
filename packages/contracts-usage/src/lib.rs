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
//!   link_identity   guarda el agent_id del servicio en Stellar 8004.
//!
//! Solo el `reporter` (la clave del gateway) escribe; cualquiera lee. El `admin` puede
//! cambiar el reporter y actualizar el código sin perder los contadores.
//!
//! Lo que se registra es una atestación de Kiba, no una prueba: el total de cada lote tiene
//! que cuadrar con el monto del escrow que fondea (los dos son públicos), cada lote tiene un
//! id único y `calls_hash` permite auditar la lista de llamadas que lo respalda.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, BytesN, Env, String, Vec,
};

const LEDGERS_PER_DAY: u32 = 17_280; // ~5 s por ledger
const INSTANCE_TTL: u32 = 30 * LEDGERS_PER_DAY;
/// Vida de los contadores desde su última escritura. Un servicio sin uso durante más
/// tiempo se archiva y se restaura al volver a escribirlo.
const DATA_TTL: u32 = 120 * LEDGERS_PER_DAY;
/// Máximo de clientes por lote. Cada cliente escribe una entrada, más los contadores del
/// servicio y el registro del lote: 150 + 2 escrituras, por debajo del límite de 200
/// entradas escritas por transacción de mainnet. Un lote más grande se parte en varios.
pub const MAX_ENTRIES: u32 = 150;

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

/// Lo que pagó un cliente en una tanda.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct BatchEntry {
    /// La wallet vinculada del usuario (`spend_address`, DR-03).
    pub client: Address,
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
    /// Hash de las llamadas de un lote ya registrado (evita contarlo dos veces).
    Batch(u64),
    /// Reclamo ya registrado como reembolso.
    Refund(u64),
    /// agent_id del servicio en Stellar 8004.
    Identity(String),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Ese batch_id ya se registró.
    BatchExists = 1,
    /// El lote no trae llamadas.
    EmptyBatch = 2,
    /// Una entrada con 0 llamadas, volumen no positivo, o llamadas anónimas sin volumen.
    BadEntry = 3,
    /// Más de MAX_ENTRIES clientes en un lote.
    TooManyEntries = 4,
    /// El nombre del servicio está vacío.
    EmptyService = 5,
    /// Ese reclamo ya se registró como reembolso.
    RefundExists = 6,
    /// Monto de reembolso no positivo.
    BadAmount = 7,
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

    /// Suma una tanda a los contadores. `entries` trae las llamadas y el volumen de cada
    /// cliente con wallet; `anon_calls` y `anon_volume`, los de usuarios sin wallet vinculada,
    /// que cuentan para el servicio pero no por cliente. `calls_hash` es el hash de la lista
    /// de llamadas de la tanda, para auditarla.
    pub fn record_batch(
        e: Env,
        service: String,
        batch_id: u64,
        entries: Vec<BatchEntry>,
        anon_calls: u32,
        anon_volume: i128,
        calls_hash: BytesN<32>,
    ) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        if entries.len() > MAX_ENTRIES {
            panic_with_error!(&e, Error::TooManyEntries);
        }
        if entries.is_empty() && anon_calls == 0 {
            panic_with_error!(&e, Error::EmptyBatch);
        }
        if anon_volume < 0 || (anon_calls == 0) != (anon_volume == 0) {
            panic_with_error!(&e, Error::BadEntry);
        }
        let batch_key = Key::Batch(batch_id);
        if e.storage().persistent().has(&batch_key) {
            panic_with_error!(&e, Error::BatchExists);
        }

        let mut stats = load_stats(&e, &service);
        let mut calls: u64 = anon_calls as u64;
        let mut volume: i128 = anon_volume;
        for entry in entries.iter() {
            if entry.calls == 0 || entry.volume <= 0 {
                panic_with_error!(&e, Error::BadEntry);
            }
            let key = Key::Client(service.clone(), entry.client.clone());
            let before: u64 = e.storage().persistent().get(&key).unwrap_or(0);
            if before == 0 {
                stats.unique_payers += 1;
            }
            e.storage().persistent().set(&key, &(before + entry.calls as u64));
            keep(&e, &key);
            calls += entry.calls as u64;
            volume += entry.volume;
        }
        stats.paid_calls += calls;
        stats.volume += volume;
        save_stats(&e, &service, &stats);

        e.storage().persistent().set(&batch_key, &calls_hash);
        keep(&e, &batch_key);
        e.events().publish(("usage", service), (batch_id, calls, volume, calls_hash));
    }

    /// Suma un reembolso aprobado. `client` es la wallet del cliente si la tenía; `claim_id`
    /// es el id del reclamo en Kiba y no puede repetirse.
    pub fn record_refund(e: Env, service: String, client: Option<Address>, amount: i128, claim_id: u64) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        if amount <= 0 {
            panic_with_error!(&e, Error::BadAmount);
        }
        let refund_key = Key::Refund(claim_id);
        if e.storage().persistent().has(&refund_key) {
            panic_with_error!(&e, Error::RefundExists);
        }
        let mut stats = load_stats(&e, &service);
        stats.refunded_calls += 1;
        stats.refunded_volume += amount;
        save_stats(&e, &service, &stats);

        e.storage().persistent().set(&refund_key, &true);
        keep(&e, &refund_key);
        e.events().publish(("refund", service), (claim_id, client, amount));
    }

    /// Guarda el agent_id del servicio en Stellar 8004, para que cualquiera pueda juntar
    /// estos contadores con sus calificaciones. Si se vuelve a llamar, lo reemplaza.
    pub fn link_identity(e: Env, service: String, agent_id: u32) {
        reporter(&e).require_auth();
        check_service(&e, &service);
        let key = Key::Identity(service.clone());
        e.storage().persistent().set(&key, &agent_id);
        keep(&e, &key);
        e.events().publish(("identity", service), agent_id);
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

    pub fn identity(e: Env, service: String) -> Option<u32> {
        e.storage().persistent().get(&Key::Identity(service))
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
