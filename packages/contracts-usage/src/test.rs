#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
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
    e.ledger().set_timestamp(W as u64 * WEEK_SECS + 3_600);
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

/// Semana en curso en los tests.
const W: u32 = 2_970;

fn entry(client: &Address, calls: u32, volume: i128) -> BatchEntry {
    BatchEntry { client: Some(client.clone()), week: W, calls, volume }
}

fn entry_w(client: &Address, week: u32, calls: u32, volume: i128) -> BatchEntry {
    BatchEntry { client: Some(client.clone()), week, calls, volume }
}

/// Llamadas de usuarios sin wallet.
fn anon(calls: u32, volume: i128) -> BatchEntry {
    BatchEntry { client: None, week: W, calls, volume }
}

// ─── record_batch ────────────────────────────────────────────

#[test]
fn lote_suma_al_servicio_y_a_cada_cliente() {
    let t = setup();
    let (a, b) = (Address::generate(&t.e), Address::generate(&t.e));
    let svc = s(&t.e, "translator-pro");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 3, 30_000), entry(&b, 1, 10_000), anon(2, 20_000)], &h(&t.e, 1));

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
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 2, 200)], &h(&t.e, 1));
    t.c.record_batch(&svc, &2, &vec![&t.e, entry(&a, 5, 500), entry(&b, 1, 100)], &h(&t.e, 2));

    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (8, 800, 2));
    assert_eq!(t.c.client_calls(&svc, &a), 7);
}

#[test]
fn los_servicios_no_se_mezclan() {
    let t = setup();
    let a = Address::generate(&t.e);
    let (x, y) = (s(&t.e, "x"), s(&t.e, "y"));
    t.c.record_batch(&x, &1, &vec![&t.e, entry(&a, 4, 400)], &h(&t.e, 1));

    assert_eq!(t.c.stats(&y), ServiceStats::default());
    assert_eq!(t.c.client_calls(&y, &a), 0);
    assert_eq!(t.c.client_calls(&x, &a), 4);
    assert_eq!(t.c.weeks(&y, &W, &W), vec![&t.e, WeekStats::default()]);
    assert_eq!(t.c.client_weeks(&y, &a, &W, &W), vec![&t.e, ClientWeek::default()]);
}

#[test]
fn lote_solo_con_anonimos() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, anon(5, 50)], &h(&t.e, 1));
    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (5, 50, 0));
    let w = t.c.weeks(&svc, &W, &W).get_unchecked(0);
    assert_eq!((w.paid_calls, w.anon_calls), (5, 5));
}

#[test]
fn lote_repetido_se_rechaza_y_no_suma() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &7, &vec![&t.e, entry(&a, 1, 100)], &h(&t.e, 1));
    // El mismo batch_id no se acepta otra vez, aunque sea para otro servicio.
    let r = t.c.try_record_batch(&s(&t.e, "otro"), &7, &vec![&t.e, entry(&a, 1, 100)], &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::BatchExists))));
    assert_eq!(t.c.stats(&svc).paid_calls, 1);
}

#[test]
fn lote_vacio_se_rechaza() {
    let t = setup();
    let r = t.c.try_record_batch(&s(&t.e, "svc"), &1, &Vec::new(&t.e), &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::EmptyBatch))));
}

#[test]
fn entradas_invalidas_se_rechazan() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    let bad = [
        vec![&t.e, entry(&a, 0, 100)],                   // 0 llamadas
        vec![&t.e, entry(&a, 1, 0)],                     // volumen 0
        vec![&t.e, entry(&a, 1, -5)],                    // volumen negativo
        vec![&t.e, anon(3, 0)],                          // anónimas sin volumen
        vec![&t.e, entry(&a, 1, 100), anon(0, 50)],      // volumen anónimo sin llamadas
        vec![&t.e, anon(1, -1)],                         // volumen anónimo negativo
    ];
    for (i, entries) in bad.into_iter().enumerate() {
        let r = t.c.try_record_batch(&svc, &(i as u64), &entries, &h(&t.e, 1));
        assert_eq!(r, Err(Ok(ce(Error::BadEntry))), "caso {i}");
    }
    assert_eq!(t.c.stats(&svc), ServiceStats::default());
}

#[test]
fn servicio_vacio_se_rechaza() {
    let t = setup();
    let a = Address::generate(&t.e);
    let r = t.c.try_record_batch(&s(&t.e, ""), &1, &vec![&t.e, entry(&a, 1, 1)], &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::EmptyService))));
}

#[test]
fn lote_con_mas_de_max_entries_se_rechaza() {
    let t = setup();
    let mut entries = Vec::new(&t.e);
    for _ in 0..=MAX_ENTRIES {
        entries.push_back(entry(&Address::generate(&t.e), 1, 1));
    }
    let r = t.c.try_record_batch(&s(&t.e, "svc"), &1, &entries, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::TooManyEntries))));
}

#[test]
fn lote_de_max_entries_se_acepta() {
    let t = setup();
    // El peor caso: todos clientes distintos y repartidos en el máximo de semanas.
    let mut entries = Vec::new(&t.e);
    for i in 0..MAX_ENTRIES {
        entries.push_back(entry_w(&Address::generate(&t.e), W - (i % MAX_WEEKS), 1, 10));
    }
    let svc = s(&t.e, "svc");
    t.e.cost_estimate().budget().reset_unlimited();
    t.c.record_batch(&svc, &1, &entries, &h(&t.e, 1));
    // Cabe en una transacción de mainnet: 200 entradas escritas como máximo.
    let res = t.e.cost_estimate().resources();
    std::println!("lote de {MAX_ENTRIES}: {} entradas escritas, {} leídas, {} bytes escritos, {} instrucciones", res.write_entries, res.read_entries, res.write_bytes, res.instructions);
    assert!(res.write_entries <= 200, "escribe {} entradas", res.write_entries);
    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume, st.unique_payers), (90, 900, 90));
}

#[test]
fn lote_emite_un_solo_evento_con_el_resumen() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &9, &vec![&t.e, entry(&a, 2, 200), anon(1, 100)], &h(&t.e, 3));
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

// ─── Semanas (DR-11) ─────────────────────────────────────────

#[test]
fn un_lote_reparte_las_llamadas_por_semana() {
    let t = setup();
    let (a, b) = (Address::generate(&t.e), Address::generate(&t.e));
    let svc = s(&t.e, "svc");
    // Una retención que cruza dos semanas: `a` llamó en las dos.
    t.c.record_batch(
        &svc,
        &1,
        &vec![&t.e, entry_w(&a, W - 1, 2, 200), entry_w(&a, W, 3, 300), entry_w(&b, W, 1, 100), anon(4, 400)],
        &h(&t.e, 1),
    );

    let weeks = t.c.weeks(&svc, &(W - 2), &W);
    assert_eq!(weeks.len(), 3);
    assert_eq!(weeks.get_unchecked(0), WeekStats::default()); // semana sin datos
    let (w1, w2) = (weeks.get_unchecked(1), weeks.get_unchecked(2));
    assert_eq!((w1.paid_calls, w1.volume, w1.anon_calls), (2, 200, 0));
    assert_eq!((w2.paid_calls, w2.volume, w2.anon_calls), (8, 800, 4));

    let cw = t.c.client_weeks(&svc, &a, &(W - 1), &W);
    assert_eq!((cw.get_unchecked(0).calls, cw.get_unchecked(1).calls), (2, 3));
    assert_eq!(t.c.client_calls(&svc, &a), 5);
    // `a` es un solo cliente aunque aparezca en dos semanas.
    assert_eq!(t.c.stats(&svc).unique_payers, 2);
}

#[test]
fn las_semanas_cuadran_con_los_clientes_y_con_el_total() {
    let t = setup();
    let (a, b) = (Address::generate(&t.e), Address::generate(&t.e));
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry_w(&a, W - 1, 2, 200), anon(1, 100)], &h(&t.e, 1));
    t.c.record_batch(&svc, &2, &vec![&t.e, entry(&a, 1, 100), entry(&b, 6, 600), anon(2, 200)], &h(&t.e, 2));

    // Con la lista de clientes, cualquiera comprueba que no falta ninguno: en cada semana,
    // la suma de sus llamadas es lo pagado menos lo anónimo.
    let weeks = t.c.weeks(&svc, &(W - 1), &W);
    let (ca, cb) = (t.c.client_weeks(&svc, &a, &(W - 1), &W), t.c.client_weeks(&svc, &b, &(W - 1), &W));
    let mut total = 0;
    for i in 0..2 {
        let w = weeks.get_unchecked(i);
        assert_eq!(ca.get_unchecked(i).calls + cb.get_unchecked(i).calls, w.paid_calls - w.anon_calls);
        total += w.paid_calls;
    }
    assert_eq!(total, t.c.stats(&svc).paid_calls);
}

#[test]
fn semana_futura_se_rechaza() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.current_week(), W);
    let r = t.c.try_record_batch(&svc, &1, &vec![&t.e, entry_w(&a, W + 1, 1, 100)], &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::BadWeek))));
    assert_eq!(t.c.try_record_refund(&svc, &None, &100, &1, &(W + 1)), Err(Ok(ce(Error::BadWeek))));
    assert_eq!(t.c.stats(&svc), ServiceStats::default());
}

#[test]
fn lote_con_demasiadas_semanas_se_rechaza() {
    let t = setup();
    let a = Address::generate(&t.e);
    let mut entries = Vec::new(&t.e);
    for i in 0..=MAX_WEEKS {
        entries.push_back(entry_w(&a, W - i, 1, 10));
    }
    let r = t.c.try_record_batch(&s(&t.e, "svc"), &1, &entries, &h(&t.e, 1));
    assert_eq!(r, Err(Ok(ce(Error::TooManyWeeks))));
}

#[test]
fn rango_de_lectura_invalido_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.try_weeks(&svc, &W, &(W - 1)), Err(Ok(ce(Error::BadWeek))));
    assert_eq!(t.c.try_weeks(&svc, &(W - MAX_RANGE), &W), Err(Ok(ce(Error::BadWeek))));
    assert_eq!(t.c.weeks(&svc, &(W - MAX_RANGE + 1), &W).len(), MAX_RANGE);
}

// ─── record_refund ───────────────────────────────────────────

#[test]
fn reembolso_suma_a_los_contadores() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 10, 1_000)], &h(&t.e, 1));
    t.c.record_refund(&svc, &Some(a.clone()), &100, &42, &W);
    t.c.record_refund(&svc, &None, &50, &43, &W);

    let st = t.c.stats(&svc);
    assert_eq!((st.refunded_calls, st.refunded_volume), (2, 150));
    // Las llamadas pagadas no cambian: el reembolso se cuenta aparte.
    assert_eq!((st.paid_calls, st.volume), (10, 1_000));
    assert_eq!(t.c.client_calls(&svc, &a), 10);

    let w = t.c.weeks(&svc, &W, &W).get_unchecked(0);
    assert_eq!((w.refunded_calls, w.refunded_volume, w.anon_refunded_calls), (2, 150, 1));
    assert_eq!(t.c.client_weeks(&svc, &a, &W, &W).get_unchecked(0), ClientWeek { calls: 10, refunded_calls: 1 });
}

#[test]
fn reembolso_antes_que_su_lote() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    // Devuelto antes de fondear la retención (DR-13): el lote llega después, con el bruto.
    t.c.record_refund(&svc, &Some(a.clone()), &100, &42, &(W - 1));
    assert_eq!(t.c.client_weeks(&svc, &a, &(W - 1), &(W - 1)).get_unchecked(0), ClientWeek { calls: 0, refunded_calls: 1 });
    // Sin llamadas pagadas todavía, no cuenta como cliente.
    assert_eq!(t.c.stats(&svc).unique_payers, 0);

    t.c.record_batch(&svc, &1, &vec![&t.e, entry_w(&a, W - 1, 1, 100)], &h(&t.e, 1));
    assert_eq!(t.c.client_weeks(&svc, &a, &(W - 1), &(W - 1)).get_unchecked(0), ClientWeek { calls: 1, refunded_calls: 1 });
    assert_eq!(t.c.stats(&svc).unique_payers, 1);
}

#[test]
fn reclamo_repetido_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.record_refund(&svc, &None, &100, &42, &W);
    assert_eq!(t.c.try_record_refund(&svc, &None, &100, &42, &W), Err(Ok(ce(Error::RefundExists))));
    assert_eq!(t.c.stats(&svc).refunded_calls, 1);
}

#[test]
fn reembolso_no_positivo_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.try_record_refund(&svc, &None, &0, &1, &W), Err(Ok(ce(Error::BadAmount))));
}

// ─── link_identity ───────────────────────────────────────────

#[test]
fn identidad_se_guarda_con_su_semana() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.identity(&svc), None);
    assert_eq!(t.c.identity_since(&svc), None);
    t.c.link_identity(&svc, &17, &(W - 3));
    assert_eq!(t.c.identity(&svc), Some(17));
    assert_eq!(t.c.identity_since(&svc), Some(W - 3));
    // Otro servicio no se entera.
    assert_eq!(t.c.identity(&s(&t.e, "otro")), None);
    assert_eq!(t.c.identity_since(&s(&t.e, "otro")), None);
}

#[test]
fn servicio_que_cambia_de_dueno_recibe_otra_identidad_y_empieza_despues() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    // El primer dueño: identidad 17 desde hace diez semanas, con uso.
    t.c.link_identity(&svc, &17, &(W - 10));
    t.c.record_batch(&svc, &1, &vec![&t.e, entry_w(&a, W - 2, 5, 500)], &h(&t.e, 1));

    // Se da de baja y otra wallet registra el nombre esta semana: identidad nueva, que
    // vale desde la semana siguiente.
    t.c.link_identity(&svc, &40, &(W + 1));
    assert_eq!(t.c.identity(&svc), Some(40));
    assert_eq!(t.c.identity_since(&svc), Some(W + 1));

    // Lo anterior no se borra: sigue ahí para auditar, pero queda antes de `since`.
    let st = t.c.stats(&svc);
    assert_eq!((st.paid_calls, st.volume), (5, 500));
    assert_eq!(t.c.weeks(&svc, &(W - 2), &(W - 2)).get_unchecked(0).paid_calls, 5);
    assert!(W - 2 < t.c.identity_since(&svc).unwrap());
}

#[test]
fn la_semana_de_una_identidad_no_retrocede() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.link_identity(&svc, &17, &(W - 1));
    // Ni con otra identidad ni con la misma: nadie recupera la reputación de un dueño anterior.
    assert_eq!(t.c.try_link_identity(&svc, &18, &(W - 2)), Err(Ok(ce(Error::SinceGoesBack))));
    assert_eq!(t.c.try_link_identity(&svc, &17, &0), Err(Ok(ce(Error::SinceGoesBack))));
    assert_eq!(t.c.identity(&svc), Some(17));
    assert_eq!(t.c.identity_since(&svc), Some(W - 1));
}

#[test]
fn repetir_el_mismo_enlace_no_cambia_nada() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.link_identity(&svc, &17, &(W - 1));
    // Un reintento del gateway, o la renovación periódica de la vigencia.
    t.c.link_identity(&svc, &17, &(W - 1));
    assert_eq!(t.c.identity(&svc), Some(17));
    assert_eq!(t.c.identity_since(&svc), Some(W - 1));
}

#[test]
fn identidad_se_puede_corregir_sin_mover_la_semana() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.link_identity(&svc, &17, &W);
    t.c.link_identity(&svc, &18, &W);
    assert_eq!(t.c.identity(&svc), Some(18));
    assert_eq!(t.c.identity_since(&svc), Some(W));
}

#[test]
fn semana_de_identidad_demasiado_adelante_se_rechaza() {
    let t = setup();
    let svc = s(&t.e, "svc");
    assert_eq!(t.c.try_link_identity(&svc, &17, &(W + 2)), Err(Ok(ce(Error::BadWeek))));
    assert_eq!(t.c.identity(&svc), None);
    assert_eq!(t.c.identity_since(&svc), None);
    // La semana siguiente sí: es donde empieza un dueño nuevo.
    t.c.link_identity(&svc, &17, &(W + 1));
    assert_eq!(t.c.identity_since(&svc), Some(W + 1));
}

#[test]
fn identidad_enlazada_antes_de_esta_version_se_puede_volver_a_enlazar() {
    let t = setup();
    let svc = s(&t.e, "svc");
    // Así quedaba un enlace con el código anterior: el agent_id, sin semana.
    t.e.as_contract(&t.c.address, || {
        t.e.storage().persistent().set(&Key::Identity(svc.clone()), &7u32);
    });
    assert_eq!(t.c.identity(&svc), Some(7));
    assert_eq!(t.c.identity_since(&svc), None);
    t.c.link_identity(&svc, &7, &(W - 4));
    assert_eq!(t.c.identity_since(&svc), Some(W - 4));
}

#[test]
fn enlazar_la_identidad_no_toca_los_contadores() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");
    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 3, 300)], &h(&t.e, 1));
    let antes = t.c.stats(&svc);
    t.c.link_identity(&svc, &17, &W);
    assert_eq!(t.c.stats(&svc), antes);
    assert_eq!(t.c.client_calls(&svc, &a), 3);
}

#[test]
fn enlazar_con_servicio_vacio_se_rechaza() {
    let t = setup();
    assert_eq!(t.c.try_link_identity(&s(&t.e, ""), &1, &W), Err(Ok(ce(Error::EmptyService))));
}

#[test]
fn enlazar_emite_un_evento_con_la_identidad_y_la_semana() {
    let t = setup();
    let svc = s(&t.e, "svc");
    t.c.link_identity(&svc, &17, &(W - 1));
    assert_eq!(
        t.e.events().all(),
        vec![&t.e, (t.c.address.clone(), ("identity", svc).into_val(&t.e), (17u32, W - 1).into_val(&t.e))]
    );
}

// ─── Permisos ────────────────────────────────────────────────

#[test]
fn escribir_exige_la_firma_del_reporter() {
    let t = setup();
    let a = Address::generate(&t.e);
    let svc = s(&t.e, "svc");

    t.c.record_batch(&svc, &1, &vec![&t.e, entry(&a, 1, 1)], &h(&t.e, 1));
    assert_eq!(t.e.auths().len(), 1);
    assert_eq!(t.e.auths()[0].0, t.reporter);

    t.c.record_refund(&svc, &None, &1, &1, &W);
    assert_eq!(t.e.auths()[0].0, t.reporter);

    t.c.link_identity(&svc, &1, &W);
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
    c.record_batch(&s(&e, "svc"), &1, &vec![&e, BatchEntry { client: Some(a), week: 0, calls: 1, volume: 1 }], &h(&e, 1));
}

#[test]
fn el_admin_cambia_el_reporter() {
    let t = setup();
    let nuevo = Address::generate(&t.e);
    t.c.set_reporter(&nuevo);
    assert_eq!(t.e.auths()[0].0, t.admin);
    assert_eq!(t.c.reporter(), nuevo);

    t.c.link_identity(&s(&t.e, "svc"), &1, &W);
    assert_eq!(t.e.auths()[0].0, nuevo);
}

#[test]
fn lecturas_de_un_servicio_desconocido_dan_cero() {
    let t = setup();
    let svc = s(&t.e, "nadie");
    assert_eq!(t.c.stats(&svc), ServiceStats::default());
    assert_eq!(t.c.client_calls(&svc, &Address::generate(&t.e)), 0);
    assert_eq!(t.c.identity(&svc), None);
    assert_eq!(t.c.identity_since(&svc), None);
    assert_eq!(t.c.batch(&123), None);
    assert_eq!(t.c.admin(), t.admin);
}
