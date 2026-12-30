// Lo que se escribe en el campo de un límite y cómo se muestra (src/lib/limit-input.ts).
//
// Escenarios, de lo que una persona escribe de verdad:
//   1. Medio dólar con punto y con coma (teclado en español o portugués).
//   2. Un entero, con espacios alrededor, con ceros a la izquierda, con el punto al final.
//   3. Cero, para que la conexión no pague nada.
//   4. Un valor de menos de un centavo, con sus 7 decimales.
//   5. Más de 7 decimales: no se redondea a escondidas (0.00000004 quedaría en 0).
//   6. Ceros de relleno después del séptimo decimal: sí valen.
//   7. Texto que no es un número: una letra, «1e3», solo un punto, un signo suelto.
//   8. Un negativo, con guion o con el signo menos tipográfico.
//   9. Separadores de miles («1,000.50», «1.000,50»): no se adivina, se rechaza.
//  10. El campo vacío.
//  11. Un límite guardado vuelve al campo sin notación científica (1e-7) y sin ceros de sobra.
//  12. Lo que se muestra no esconde decimales: un límite de 0.125 se lee «$0.125», no «$0.13».
//  13. Ida y vuelta: lo que se muestra en el campo, leído otra vez, es el mismo número.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LIMIT_DECIMALS, formatLimitUsd, limitToInput, parseLimit } from "../src/lib/limit-input";

const value = (raw: string) => {
  const r = parseLimit(raw);
  assert.equal(r.ok, true, `«${raw}» tenía que valer`);
  return (r as { ok: true; value: number }).value;
};
const reason = (raw: string) => {
  const r = parseLimit(raw);
  assert.equal(r.ok, false, `«${raw}» no tenía que valer`);
  return (r as { ok: false; reason: string }).reason;
};

test("medio dólar con punto y con coma", () => {
  assert.equal(value("0.5"), 0.5);
  assert.equal(value("0,5"), 0.5);
  assert.equal(value(",5"), 0.5);
  assert.equal(value(".5"), 0.5);
  assert.equal(value("0,50"), 0.5);
});

test("enteros, espacios, ceros a la izquierda y el separador al final", () => {
  assert.equal(value("5"), 5);
  assert.equal(value("  5  "), 5);
  assert.equal(value("05"), 5);
  assert.equal(value("007,25"), 7.25);
  assert.equal(value("5."), 5);
  assert.equal(value("5,"), 5);
  assert.equal(value("1000"), 1000);
});

test("cero", () => {
  assert.equal(value("0"), 0);
  assert.equal(value("0.0"), 0);
  assert.equal(value("0,00"), 0);
  assert.equal(value("000"), 0);
});

test("menos de un centavo, hasta 7 decimales", () => {
  assert.equal(value("0.005"), 0.005);
  assert.equal(value("0.0000001"), 0.0000001);
  assert.equal(value("0,0000001"), 0.0000001);
  assert.equal(value("12.3456789".slice(0, 10)), 12.3456789);
});

test("más de 7 decimales no se redondea: se rechaza", () => {
  assert.equal(reason("0.00000004"), "too_many_decimals");
  assert.equal(reason("0.123456789"), "too_many_decimals");
  assert.equal(reason("1,00000001"), "too_many_decimals");
});

test("los ceros de relleno después del séptimo decimal sí valen", () => {
  assert.equal(value("0.50000000000"), 0.5);
  assert.equal(value("0.00000010000"), 0.0000001);
});

test("texto que no es un número", () => {
  for (const raw of ["abc", "1e3", "1e-3", ".", ",", "+5", "5 USD", "$5", "5$", "0x10", "1..2", "1,,2", "１２", "NaN", "Infinity", "5 5", "1/2", "--5"]) {
    assert.equal(reason(raw), "not_a_number", raw);
  }
});

test("negativos", () => {
  assert.equal(reason("-1"), "negative");
  assert.equal(reason("-0.5"), "negative");
  assert.equal(reason("−2"), "negative");
  assert.equal(reason("- 3"), "negative");
  assert.equal(reason("-,5"), "negative");
});

test("separadores de miles: no se adivina", () => {
  assert.equal(reason("1,000.50"), "not_a_number");
  assert.equal(reason("1.000,50"), "not_a_number");
  assert.equal(reason("1 000"), "not_a_number");
  // Con un solo separador se lee como decimal: «1,000» es 1, no mil. Queda a la vista al guardar.
  assert.equal(value("1,000"), 1);
});

test("vacío", () => {
  assert.equal(reason(""), "empty");
  assert.equal(reason("   "), "empty");
});

test("un límite guardado vuelve al campo sin notación científica ni ceros de sobra", () => {
  assert.equal(limitToInput(0.0000001), "0.0000001");
  assert.equal(String(0.0000001), "1e-7", "por esto no se usa String()");
  assert.equal(limitToInput(0.5), "0.5");
  assert.equal(limitToInput(5), "5");
  assert.equal(limitToInput(0), "0");
  assert.equal(limitToInput(1000), "1000");
  assert.equal(limitToInput(0.125), "0.125");
  assert.equal(limitToInput(21.1), "21.1");
  assert.equal(limitToInput(Number.NaN), "");
  assert.equal(limitToInput(-1), "");
});

test("lo que se muestra no esconde decimales", () => {
  assert.equal(formatLimitUsd(0.125), "$0.125");
  assert.equal(formatLimitUsd(0.13), "$0.13");
  assert.equal(formatLimitUsd(0), "$0.00");
  assert.equal(formatLimitUsd(5), "$5.00");
  assert.equal(formatLimitUsd(0.3), "$0.30");
  assert.equal(formatLimitUsd(0.005), "$0.005");
  assert.equal(formatLimitUsd(0.0000001), "$0.0000001");
  assert.equal(formatLimitUsd(1000), "$1,000.00");
  assert.equal(formatLimitUsd(0.00004), "$0.00004");
  assert.equal(formatLimitUsd(Number.NaN), "$0.00");
  // Dos límites distintos nunca se leen igual.
  assert.notEqual(formatLimitUsd(0.125), formatLimitUsd(0.13));
});

test("ida y vuelta: del límite guardado al campo y otra vez al número", () => {
  for (let i = 0; i < 20_000; i++) {
    // Un límite como los que guarda el gateway: un número entero de unidades base.
    const units = Math.floor(Math.random() * 10 ** (1 + (i % 10)));
    const saved = units / 10 ** LIMIT_DECIMALS;
    const back = parseLimit(limitToInput(saved));
    assert.equal(back.ok, true, String(saved));
    assert.equal((back as { ok: true; value: number }).value, saved, String(saved));
    assert.equal(Math.round(saved * 1e7), units);
  }
});
