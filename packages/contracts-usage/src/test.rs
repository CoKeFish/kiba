#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    vec, Address, BytesN, Env, IntoVal, String, Vec,
};

/// Error de contrato tal como lo ve el cliente (las funciones fallan con panic_with_error!).
fn ce(x: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(x as u32)
}

struct Setup<'a> {
    e: Env,
    c: KibaUsageClient<'a>,
    admin: Address,
    reporter: Address,
}

fn setup<'a>() -> Setup<'a> {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let reporter = Address::generate(&e);
    let id = e.register(KibaUsage, (admin.clone(), reporter.clone()));
    let c = KibaUsageClient::new(&e, &id);
    Setup { e, c, admin, reporter }
}

fn s(e: &Env, x: &str) -> String {
    String::from_str(e, x)
}

fn h(e: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(e, &[n; 32])
}

fn entry(client: &Address, calls: u32, volume: i128) -> BatchEntry {
    BatchEntry { client: client.clone(), calls, volume }
}

// ─── record_batch ────────────────────────────────────────────

#[test]
fn lote_suma_al_servicio_y_a_cada_cliente() {
    let t = setup();
    let (a, b) = (Address::generate(&t.e), Address::generate(&t.e));
    let svc = s(&t.e, "translator-pro");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 3, 30_000), entry(&b, 1, 10_000)], &2, &20_000, &h(&t.e, 1));

    let st = t.c.stats(&svc);
    assert_eq!(st.paid_calls, 6); // 3 + 1 + 2 sin wallet
    assert_eq!(st.volume, 60_000);
    assert_eq!(st.unique_payers, 2); // los anónimos no cuentan como clientes
    assert_eq!((st.refunded_calls, st.refunded_volume), (0, 0));
    assert_eq!(t.c.client_calls(&svc, &a), 3);
    assert_eq!(t.c.client_calls(&svc, &b), 1);
    assert_eq!(t.c.batch(&1), Some(h(&t.e, 1)));
}

#[test]
fn un_cliente_cuenta_una_sola_vez_entre_lotes() {
    let t = setup();
    let (a, b) = (Address::generate(&t.e), Address::generate(&t.e));
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 2, 200)], &0, &0, &h(&t.e, 1));
    t.c.record_batch(&svc, &2, &vec![&t.e, entry(&a, 5, 500), entry(&b, 1, 100)], &0, &0, &h(&t.e, 2));

    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (8, 800, 2));
    assert_eq!(t.c.client_calls(&svc, &a), 7);
}

#[test]
fn los_servicios_no_se_mezclan() {
    let t = setup();
    let a = Address::generate(&t.e);
    let (x, y) = (s(&t.e, "x"), s(&t.e, "y"));
    t.c.record_batch(&x, &1, &vec![&t.e, entry(&a, 4, 400)], &0, &0, &h(&t.e, 1));

    assert_eq!(t.c.stats(&y), ServiceStats::default());
    assert_eq!(t.c.client_calls(&y, &a), 0);
    assert_eq!(t.c.client_calls(&x, &a), 4);
}

#[test]
fn lote_solo_con_anonimos() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &Vec::new(&t.e), &5, &50, &h(&t.e, 1));
    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (5, 50, 0));
}

#[test]
fn lote_repetido_se_rechaza_y_no_suma() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &7, &vec![&t.e, entry(&a, 1, 100)], &0, &0, &h(&t.e, 1));
    // El mismo batch_id no se acepta otra vez, aunque sea para otro servicio.
    let r = t.c.try_record_batch(&s(&t.e, "otro"), &7, &vec![&t.e, entry(&a, 1, 100)], &0, &0, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::BatchExists))));
    assert_eq!(t.c.stats(&svc).paid_calls, 1);
}

#[test]
fn lote_vacio_se_rechaza() {
    let t = setup();
    let r = t.c.try_record_batch(&s(&t.e, "svc"), &1, &Vec::new(&t.e), &0, &0, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::EmptyBatch))));
}

#[test]
fn entradas_invalidas_se_rechazan() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    let bad = [
        (vec![&t.e, entry(&a, 0, 100)], 0u32, 0i128), // 0 llamadas
        (vec![&t.e, entry(&a, 1, 0)], 0, 0),          // volumen 0
        (vec![&t.e, entry(&a, 1, -5)], 0, 0),         // volumen negativo
        (Vec::new(&t.e), 3, 0),                       // anónimas sin volumen
        (vec![&t.e, entry(&a, 1, 100)], 0, 50),       // volumen anónimo sin llamadas
        (Vec::new(&t.e), 1, -1),                      // volumen anónimo negativo
    ];
    for (i, (entries, anon_calls, anon_volume)) in bad.into_iter().enumerate() {
        let r = t.c.try_record_batch(&svc, &(i as u64), &entries, &anon_calls, &anon_volume, &h(&t.e, 1));
        assert_eq!(r, Err(Ok(ce(Error::BadEntry))), "caso {i}");
    }
    assert_eq!(t.c.stats(&svc), ServiceStats::default());
}

#[test]
fn servicio_vacio_se_rechaza() {
    let t = setup();
    let a = Address::generate(&t.e);
    let r = t.c.try_record_batch(&s(&t.e, ""), &1, &vec![&t.e, entry(&a, 1, 1)], &0, &0, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::EmptyService))));
}

#[test]
fn lote_con_mas_de_max_entries_se_rechaza() {
    let t = setup();
    let mut entries = Vec::new(&t.e);
    for _ in 0..=MAX_ENTRIES {
        entries.push_back(entry(&Address::generate(&t.e), 1, 1));
    }
    let r = t.c.try_record_batch(&s(&t.e, "svc"), &1, &entries, &0, &0, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::TooManyEntries))));
}

#[test]
fn lote_de_max_entries_se_acepta() {
    let t = setup();
    let mut entries = Vec::new(&t.e);
    for _ in 0..MAX_ENTRIES {
        entries.push_back(entry(&Address::generate(&t.e), 1, 10));
    }
    let svc = s(&t.e, "svc");
    t.e.cost_estimate().budget().reset_unlimited();
    t.c.record_batch(&svc, &1, &entries, &0, &0, &h(&t.e, 1));
    // Cabe en una transacción de mainnet: 200 entradas escritas como máximo.
    let res = t.e.cost_estimate().resources();
    std::println!("lote de {MAX_ENTRIES}: {} entradas escritas, {} leídas, {} bytes escritos, {} instrucciones", res.write_entries, res.read_entries, res.write_bytes, res.instructions);
    assert!(res.write_entries <= 200, "escribe {} entradas", res.write_entries);
    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (150, 1_500, 150));
}

#[test]
fn lote_emite_un_solo_evento_con_el_resumen() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &9, &vec![&t.e, entry(&a, 2, 200)], &1, &100, &h(&t.e, 3));
    assert_eq!(
        t.e.events().all(),
        vec![
            &t.e,
            (
                t.c.address.clone(),
                ("usage", svc).into_val(&t.e),
                (9u64, 3u64, 300i128, h(&t.e, 3)).into_val(&t.e),
            )
        ]
    );
}

// ─── record_refund ───────────────────────────────────────────

#[test]
fn reembolso_suma_a_los_contadores() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 10, 1_000)], &0, &0, &h(&t.e, 1));
    t.c.record_refund(&svc, &Some(a.clone()), &100, &42);
    t.c.record_refund(&svc, &None, &50, &43);

    let st = t.c.stats(&svc);
    assert_eq!((st.refunded_calls, st.refunded_volume), (2, 150));
    // Las llamadas pagadas no cambian: el reembolso se cuenta aparte.
    assert_eq!((st.paid_calls, st.volume), (10, 1_000));
    assert_eq!(t.c.client_calls(&svc, &a), 10);
}

#[test]
fn reclamo_repetido_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.record_refund(&svc, &None, &100, &42);
    assert_eq!(t.c.try_record_refund(&svc, &None, &100, &42), Err(Ok(ce(Error::RefundExists))));
    assert_eq!(t.c.stats(&svc).refunded_calls, 1);
}

#[test]
fn reembolso_no_positivo_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.try_record_refund(&svc, &None, &0, &1), Err(Ok(ce(Error::BadAmount))));
}

// ─── link_identity ───────────────────────────────────────────

#[test]
fn identidad_se_guarda_y_se_puede_corregir() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.identity(&svc), None);
    t.c.link_identity(&svc, &17);
    assert_eq!(t.c.identity(&svc), Some(17));
    t.c.link_identity(&svc, &18);
    assert_eq!(t.c.identity(&svc), Some(18));
}

// ─── Permisos ────────────────────────────────────────────────

#[test]
fn escribir_exige_la_firma_del_reporter() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");

    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 1, 1)], &0, &0, &h(&t.e, 1));
    assert_eq!(t.e.auths().len(), 1);
    assert_eq!(t.e.auths()[0].0, t.reporter);

    t.c.record_refund(&svc, &None, &1, &1);
    assert_eq!(t.e.auths()[0].0, t.reporter);

    t.c.link_identity(&svc, &1);
    assert_eq!(t.e.auths()[0].0, t.reporter);
}

#[test]
#[should_panic]
fn sin_la_firma_del_reporter_no_se_escribe() {
    let e = Env::default(); // sin mock_all_auths: require_auth no pasa
    let (admin, reporter) = (Address::generate(&e), Address::generate(&e));
    let id = e.register(KibaUsage, (admin, reporter));
    let c = KibaUsageClient::new(&e, &id);
    let a = Address::generate(&e);
    c.record_batch(&s(&e, "svc"), &1, &vec![&e, entry(&a, 1, 1)], &0, &0, &h(&e, 1));
}

#[test]
fn el_admin_cambia_el_reporter() {
    let t = setup();
    let nuevo = Address::generate(&t.e);
    t.c.set_reporter(&nuevo);
    assert_eq!(t.e.auths()[0].0, t.admin);
    assert_eq!(t.c.reporter(), nuevo);

    t.c.link_identity(&s(&t.e, "svc"), &1);
    assert_eq!(t.e.auths()[0].0, nuevo);
}

#[test]
fn lecturas_de_un_servicio_desconocido_dan_cero() {
    let t = setup();
    let svc = s(&t.e, "nadie");
    assert_eq!(t.c.stats(&svc), ServiceStats::default());
    assert_eq!(t.c.client_calls(&svc, &Address::generate(&t.e)), 0);
    assert_eq!(t.c.identity(&svc), None);
    assert_eq!(t.c.batch(&123), None);
    assert_eq!(t.c.admin(), t.admin);
}
