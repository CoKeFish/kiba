// Lo que el panel calcula de un reclamo antes de pedirle nada al gateway (src/lib/claim-stage.ts).
//
// Escenarios, de lo que pasa de verdad con un reclamo:
//
// En manos de quién está
//   1. Recién presentado: el publicador tiene 48 horas y todavía no respondió.
//   2. El segundo exacto en que vence el plazo del publicador: ya no espera al publicador.
//   3. El publicador propuso una parte o no aceptó antes de su plazo: pasa a Kiba aunque el plazo
//      no haya vencido.
//   4. El plazo venció y el gateway todavía no lo marcó «no respondió»: ya lo tiene Kiba.
//   5. Un servicio sin cuenta de publicador: nace «no respondió», sin plazo, y lo tiene Kiba.
//   6. Un reclamo anterior al arbitraje, o servido por un gateway anterior: sin ningún campo nuevo.
//   7. Decidido: devuelto, rechazado, aceptado por el publicador, rechazado sin más trámite
//      mientras corría el plazo del publicador.
//   7b. Al publicador no se le preguntó: el servicio no tiene cuenta que responda, o quien reclama
//       es quien lo publica. Dicho por el gateway de hoy y por uno anterior. No se confunde con el
//       que dejó pasar su plazo, con el que todavía tiene plazo, con el que respondió, con un
//       rechazo sin más trámite ni con un reclamo anterior al arbitraje.
//
// Plazos
//   8. Quedan 48 horas justas, 47 h 59 min, una hora justa, menos de una hora, segundos.
//   9. El plazo ya pasó, o pasa en este segundo.
//
// Lo que se escribe
//  10. Nueve caracteres, diez, con espacios alrededor, solo espacios, vacío.
//  11. Dos mil caracteres, dos mil uno.
//  12. Emojis: cada uno cuenta uno, como en el gateway.
//  13. Caracteres de control pegados desde otro programa: no cuentan; el salto de línea sí.
//  13b. Marcas que no se ven pegadas con el texto (espacios de ancho cero, cambios del sentido de
//       lectura): tampoco cuentan ni se envían. Las que unen un emoji compuesto sí se quedan.
//  13c. Diez signos de exclamación, diez emojis, una fila de puntos: el largo da, pero no dicen
//       qué pasó. Con una sola letra o un número ya vale.
//  13d. Los mismos textos de ejemplo que comprueba el gateway (su test/claim-text-vectors.json):
//       el panel guarda, cuenta y acepta lo mismo. Y las reglas con que se limpia el texto están
//       escritas igual en los dos lados: si una copia cambia y la otra no, falla.
//  14. Un mínimo distinto de diez.
//  14b. El contador se lee con el separador de miles de cada idioma, como en las reglas.
//
// Montos en USDC
//  15. La mitad de lo que costó, con punto y con coma.
//  16. El publicador propone todo, más que todo, cero, o deja el campo vacío.
//  17. Quien decide devuelve exactamente todo, o más que todo.
//  18. Más de 7 decimales, texto que no es un número, un negativo, separadores de miles.
//  19. Lo que se envía al gateway, leído como lo lee el gateway, es el mismo número de unidades.
//  20. Un monto se muestra exacto: 0.0000001 no es «0.00».
//  21. Los montos del registro público llegan con 7 decimales: se les quitan los ceros de sobra.
//
// Porcentajes
//  22. El ejemplo de las reglas: pidió 10 resultados y llegaron 6, se devuelve el 40 %.
//  23. Con coma, con punto, con «%», con dos decimales, el 100 %.
//  24. Cero, más de 100, negativo, tres decimales, texto.
//  25. El redondeo es hacia arriba, a favor del usuario, igual que en el gateway.
//
// Errores
//  26. Cada código que manda el gateway tiene su frase; uno que el panel no conoce da la general.
//  26b. Los casos que el gateway corta: la cuenta ya tiene el máximo de reclamos abiertos; el
//       publicador intenta responder un reclamo que presentó su propia cuenta; quien decide quiere
//       rechazar sin más trámite a una cuenta que no tiene otros dos reclamos; un entorno donde la
//       ganancia no se retiene.
//  27. El gateway no respondió.
//  28. El mismo código dice cosas distintas al presentar, al responder y al decidir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CLAIM_CATEGORIES,
  CLAIM_ERROR_CODES,
  CLAIM_TEXT_MAX,
  CLAIM_TEXT_MIN,
  STALE_CLAIM_CODES,
  checkClaimText,
  claimErrorKey,
  claimStage,
  claimTextLength,
  claimTextRead,
  cleanClaimText,
  formatCount,
  formatUsdc,
  isClaimCategory,
  parsePercent,
  parseUsdcAmount,
  publisherNotAsked,
  refundOfPercent,
  timeLeft,
  trimUsdcText,
  usdcToInput,
  type StageFields,
} from "../src/lib/claim-stage";

const HOUR = 3600;
const NOW = 1_798_000_000;
const USDC = 10_000_000;

// ─── En manos de quién está ─────────────────────────────────────────────────

test("recién presentado: espera al publicador", () => {
  const claim: StageFields = { status: "open", publisherResponse: null, publisherDueAt: NOW + 48 * HOUR };
  assert.equal(claimStage(claim, NOW), "publisher");
  assert.equal(claimStage(claim, NOW + 47 * HOUR), "publisher");
});

test("el segundo en que vence el plazo del publicador ya no espera al publicador", () => {
  const due = NOW + 48 * HOUR;
  const claim: StageFields = { status: "open", publisherResponse: null, publisherDueAt: due };
  assert.equal(claimStage(claim, due - 1), "publisher");
  assert.equal(claimStage(claim, due), "kiba");
  assert.equal(claimStage(claim, due + 1), "kiba");
});

test("el publicador respondió antes de su plazo: pasa a Kiba", () => {
  for (const publisherResponse of ["partial", "rejected"]) {
    assert.equal(claimStage({ status: "open", publisherResponse, publisherDueAt: NOW + 40 * HOUR }, NOW), "kiba", publisherResponse);
  }
});

test("plazo vencido que el gateway todavía no marcó «no respondió»: lo tiene Kiba", () => {
  assert.equal(claimStage({ status: "open", publisherResponse: null, publisherDueAt: NOW - 60 }, NOW), "kiba");
  assert.equal(claimStage({ status: "open", publisherResponse: "none", publisherDueAt: NOW - 60 }, NOW), "kiba");
});

test("servicio sin cuenta de publicador: nace en manos de Kiba", () => {
  assert.equal(claimStage({ status: "open", publisherResponse: "none", publisherDueAt: null }, NOW), "kiba");
});

test("un reclamo anterior al arbitraje no trae los campos nuevos", () => {
  assert.equal(claimStage({ status: "open" }, NOW), "kiba");
  assert.equal(claimStage({ status: "open", publisherResponse: null, publisherDueAt: null }, NOW), "kiba");
  assert.equal(claimStage({ status: "refunded" }, NOW), "decided");
  assert.equal(claimStage({ status: "rejected" }, NOW), "decided");
});

test("decidido, sin importar en qué quedó lo demás", () => {
  // Lo aceptó el publicador.
  assert.equal(claimStage({ status: "refunded", publisherResponse: "accepted", publisherDueAt: NOW + 40 * HOUR }, NOW), "decided");
  // Lo decidió Kiba después de una propuesta.
  assert.equal(claimStage({ status: "refunded", publisherResponse: "partial", publisherDueAt: NOW - HOUR }, NOW), "decided");
  assert.equal(claimStage({ status: "rejected", publisherResponse: "rejected", publisherDueAt: NOW - HOUR }, NOW), "decided");
  // Rechazado sin más trámite mientras corría el plazo del publicador.
  assert.equal(claimStage({ status: "rejected", publisherResponse: null, publisherDueAt: NOW + 40 * HOUR }, NOW), "decided");
});

// ─── Al publicador no se le preguntó ────────────────────────────────────────

test("servicio sin cuenta de publicador: no se le preguntó a nadie", () => {
  // Como lo manda el gateway de hoy.
  assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: "not_asked", publisherDueAt: null }), true);
  // Como lo manda uno anterior: «no respondió», pero sin plazo.
  assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: "none", publisherDueAt: null }), true);
});

test("reclamo sobre un servicio propio: tampoco se le pregunta", () => {
  assert.equal(publisherNotAsked({ category: "incomplete_or_damaged", publisherResponse: "not_asked", publisherDueAt: null }), true);
  // Un gateway anterior lo manda sin respuesta y sin plazo.
  assert.equal(publisherNotAsked({ category: "incomplete_or_damaged", publisherResponse: null, publisherDueAt: null }), true);
  assert.equal(publisherNotAsked({ category: "incomplete_or_damaged" }), true);
});

test("el publicador que dejó pasar su plazo sí fue preguntado: «no respondió»", () => {
  assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: "none", publisherDueAt: NOW - HOUR }), false);
  // Vencido y todavía sin marcar.
  assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: null, publisherDueAt: NOW - 60 }), false);
});

test("con el plazo corriendo, o ya respondido, se le preguntó", () => {
  assert.equal(publisherNotAsked({ category: "not_as_described", publisherResponse: null, publisherDueAt: NOW + 48 * HOUR }), false);
  for (const publisherResponse of ["accepted", "partial", "rejected"]) {
    assert.equal(publisherNotAsked({ category: "not_as_described", publisherResponse, publisherDueAt: NOW + 40 * HOUR }), false, publisherResponse);
    assert.equal(publisherNotAsked({ category: "not_as_described", publisherResponse, publisherDueAt: NOW - HOUR }), false, publisherResponse);
  }
});

test("rechazado sin más trámite mientras corría el plazo, servido por un gateway anterior: el reclamo guarda ese plazo y no dice nada", () => {
  assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: null, publisherDueAt: NOW + 40 * HOUR }), false);
});

test("rechazado sin más trámite, como lo dice el gateway de hoy: no se le preguntó, aunque el reclamo guarde el plazo", () => {
  for (const publisherDueAt of [NOW + 40 * HOUR, NOW - HOUR, null]) {
    assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse: "not_asked", publisherDueAt }), true, String(publisherDueAt));
  }
  // Con el plazo puesto, cualquier otra respuesta sí es una etapa que hubo.
  for (const publisherResponse of ["none", "accepted", "partial", "rejected"]) {
    assert.equal(publisherNotAsked({ category: "not_delivered", publisherResponse, publisherDueAt: NOW + 40 * HOUR }), false, publisherResponse);
  }
});

test("un reclamo anterior al arbitraje no tuvo etapa del publicador ni nada que decir de ella", () => {
  assert.equal(publisherNotAsked({}), false);
  assert.equal(publisherNotAsked({ category: null, publisherResponse: null, publisherDueAt: null }), false);
  assert.equal(publisherNotAsked({ category: null, publisherResponse: "none", publisherDueAt: null }), false);
});

test("«no se le preguntó» no cambia en manos de quién está el reclamo: lo tiene Kiba", () => {
  assert.equal(claimStage({ status: "open", publisherResponse: "not_asked", publisherDueAt: null }, NOW), "kiba");
  assert.equal(claimStage({ status: "refunded", publisherResponse: "not_asked", publisherDueAt: null }, NOW), "decided");
});

// ─── Plazos ─────────────────────────────────────────────────────────────────

test("cuánto falta: horas enteras hacia abajo, minutos cuando queda menos de una hora", () => {
  assert.deepEqual(timeLeft(NOW + 48 * HOUR, NOW), { expired: false, unit: "hours", count: 48 });
  assert.deepEqual(timeLeft(NOW + 48 * HOUR - 60, NOW), { expired: false, unit: "hours", count: 47 });
  assert.deepEqual(timeLeft(NOW + HOUR, NOW), { expired: false, unit: "hours", count: 1 });
  assert.deepEqual(timeLeft(NOW + 2 * HOUR - 1, NOW), { expired: false, unit: "hours", count: 1 });
  assert.deepEqual(timeLeft(NOW + HOUR - 1, NOW), { expired: false, unit: "minutes", count: 59 });
  assert.deepEqual(timeLeft(NOW + 90, NOW), { expired: false, unit: "minutes", count: 1 });
  // Con segundos por delante todavía no venció: se dice un minuto, no cero.
  assert.deepEqual(timeLeft(NOW + 30, NOW), { expired: false, unit: "minutes", count: 1 });
  assert.deepEqual(timeLeft(NOW + 1, NOW), { expired: false, unit: "minutes", count: 1 });
});

test("el plazo ya pasó, o pasa en este segundo", () => {
  assert.deepEqual(timeLeft(NOW, NOW), { expired: true });
  assert.deepEqual(timeLeft(NOW - 1, NOW), { expired: true });
  assert.deepEqual(timeLeft(NOW - 72 * HOUR, NOW), { expired: true });
  assert.deepEqual(timeLeft(Number.NaN, NOW), { expired: true });
});

test("lo que dice el plazo y la etapa no se contradicen", () => {
  // Mientras el reclamo espera al publicador, el plazo no figura como vencido; y al revés.
  const due = NOW + 48 * HOUR;
  const claim: StageFields = { status: "open", publisherResponse: null, publisherDueAt: due };
  for (const at of [NOW, due - HOUR, due - 61, due - 1, due, due + 1, due + HOUR]) {
    assert.equal(claimStage(claim, at) === "publisher", !timeLeft(due, at).expired, String(at - due));
  }
});

// ─── Lo que se escribe ──────────────────────────────────────────────────────

const checked = (raw: string, min?: number) => checkClaimText(raw, min);

test("el mínimo de diez caracteres", () => {
  assert.deepEqual(checked("no llegó."), { ok: false, reason: "too_short", length: 9 });
  assert.deepEqual(checked("no llegó.."), { ok: true, text: "no llegó..", length: 10 });
  // Los espacios de las puntas no cuentan.
  assert.deepEqual(checked("   no llegó.   "), { ok: false, reason: "too_short", length: 9 });
  assert.deepEqual(checked("  no llegó nada  "), { ok: true, text: "no llegó nada", length: 13 });
  assert.deepEqual(checked("            "), { ok: false, reason: "too_short", length: 0 });
  assert.deepEqual(checked(""), { ok: false, reason: "too_short", length: 0 });
  // Los de adentro sí, pero varios seguidos cuentan como uno: no sirven para rellenar.
  assert.deepEqual(checked("no  llegó."), { ok: false, reason: "too_short", length: 9 });
  assert.deepEqual(checked("a        b"), { ok: false, reason: "too_short", length: 3 });
  assert.deepEqual(checked("a\n\n\n\n\n\n\n\nb"), { ok: false, reason: "too_short", length: 3 });
  assert.deepEqual(checked("a" + "\u3000".repeat(8) + "b"), { ok: false, reason: "too_short", length: 3 });
  // Un texto corto de verdad se guarda con sus saltos de línea.
  assert.deepEqual(checked("No llegó.\n\nNada más."), { ok: true, text: "No llegó.\n\nNada más.", length: 20 });
  assert.equal(CLAIM_TEXT_MIN, 10);
});

test("para el mínimo cuenta lo que se lee, igual que en el gateway", () => {
  // Rellenos que no se ven: se quitan y no cuentan.
  for (const pad of ["\u200d", "\u3164", "\u2800", "\ufff9", "\ufffc", "\ufdd0", "\ud800", "\u{e0041}", "\u17b4", "\u{1d173}"]) {
    assert.deepEqual(checked("a" + pad.repeat(12)), { ok: false, reason: "too_short", length: 1 }, JSON.stringify(pad));
  }
  // Lo que se ve como un recuadro (uso privado, sin asignar) se queda en el texto, pero no cuenta.
  assert.equal(claimTextRead("a" + "\ue000".repeat(9)), 1);
  assert.equal(claimTextRead("a" + "\u0378".repeat(9)), 1);
  assert.equal(cleanClaimText("Llegó esto: \ue000\ue001 y nada más"), "Llegó esto: \ue000\ue001 y nada más");
  // Las uniones del persa y de los emojis compuestos se conservan, sin contar para el mínimo.
  const persian = "می\u200cخواهم پولم برگردد لطفا";
  assert.deepEqual([cleanClaimText(persian), claimTextRead(persian), claimTextLength(persian)], [persian, 24, 25]);
  assert.equal(cleanClaimText("No llegó nada 👩\u200d❤\ufe0f\u200d👨 gracias"), "No llegó nada 👩\u200d❤\ufe0f\u200d👨 gracias");
  assert.deepEqual(checked("a\u200db\u200dc\u200dd\u200de\u200df"), { ok: false, reason: "too_short", length: 6 });
  // Nunca más de dos seguidas, ni al principio; separarlas con algo que se quita no sirve.
  assert.equal(cleanClaimText("\u200d\u200c Reclamo que empieza con uniones"), "Reclamo que empieza con uniones");
  assert.equal(cleanClaimText("Reclamo normal" + "\u200d\u200b".repeat(40) + " y sigue"), "Reclamo normal\u200d\u200d y sigue");
  assert.equal(cleanClaimText("Reclamo normal" + "\u200d\ufff9\u200c\ufff9".repeat(40) + " y sigue"), "Reclamo normal\u200d\u200c y sigue");
  // En otros alfabetos cada letra y cada signo cuenta.
  assert.equal(checked("सेवा ने कुछ नहीं दिया").ok, true);
});

test("el máximo de dos mil caracteres", () => {
  assert.equal(CLAIM_TEXT_MAX, 2000);
  assert.equal(checked("a".repeat(2000)).ok, true);
  assert.deepEqual(checked("a".repeat(2001)), { ok: false, reason: "too_long", length: 2001 });
  // Los espacios de las puntas tampoco cuentan para el máximo.
  assert.equal(checked(`  ${"a".repeat(2000)}  `).ok, true);
});

test("un emoji cuenta como un carácter, como en el gateway", () => {
  assert.equal("😀".length, 2, "por esto no se usa .length");
  assert.equal(claimTextLength("😀".repeat(10)), 10);
  assert.deepEqual(checked(`no llegó${"😀".repeat(1)}`), { ok: false, reason: "too_short", length: 9 });
  assert.deepEqual(checked(`no llegó${"😀".repeat(2)}`), { ok: true, text: "no llegó😀😀", length: 10 });
  assert.equal(checked(`a${"😀".repeat(1999)}`).ok, true);
  assert.deepEqual(checked(`a${"😀".repeat(2000)}`), { ok: false, reason: "too_long", length: 2001 });
  assert.deepEqual(checked("😀".repeat(2001)), { ok: false, reason: "too_long", length: 2001 });
  // Las letras con acento escritas en una sola pieza cuentan una.
  assert.equal(claimTextLength("llegó vacío"), 11);
});

test("los caracteres de control que no se ven no cuentan; el salto de línea y la tabulación sí", () => {
  assert.equal(cleanClaimText("no\u0000 llegó\u0007 nada\u007f"), "no llegó nada");
  assert.equal(claimTextLength("\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008\u000b"), 0);
  assert.equal(checked("123456789\u0000").ok, false, "nueve caracteres y uno que no se ve");
  assert.equal(cleanClaimText("línea uno\nlínea dos\tfin"), "línea uno\nlínea dos\tfin");
  assert.equal(claimTextLength("12345\n6789"), 10);
  assert.equal(checked("12345\n6789").ok, true);
  // Un salto de línea de Windows son dos caracteres y los dos se quedan.
  assert.equal(claimTextLength("1234\r\n5678"), 10);
  // Saltos de línea en las puntas: se quitan con los espacios.
  assert.equal(cleanClaimText("\n\n  qué pasó  \n"), "qué pasó");
});

test("las marcas que no se ven no cuentan ni se envían", () => {
  // Espacio de ancho cero, marca de orden de bytes, guion opcional, unión de palabras.
  assert.equal(cleanClaimText("no\u200b llegó\ufeff na\u00adda\u2060"), "no llegó nada");
  // Las que cambian el sentido de lectura: lo escrito se lee como se guardó.
  assert.equal(cleanClaimText("\u202eodatsni on\u202c"), "odatsni on");
  assert.equal(cleanClaimText("a\u200eb\u200fc\u061cd\u2066e\u2069f"), "abcdef");
  // Los controles de la segunda tanda (pegados desde un programa viejo) tampoco.
  assert.equal(cleanClaimText("no\u0085 llegó\u009f"), "no llegó");
  // Diez de estas marcas no son diez caracteres.
  assert.deepEqual(checked("\u200b".repeat(10)), { ok: false, reason: "too_short", length: 0 });
  assert.deepEqual(checked(`no llegó\u200b\u200b`), { ok: false, reason: "too_short", length: 8 });
  assert.equal(claimTextLength("12345\u200b67890"), 10);
  // Si quedan en una punta, lo que va después de quitarlas también se recorta.
  assert.equal(cleanClaimText(" \u200b qué pasó \ufeff "), "qué pasó");
  // La unión que arma un emoji compuesto se queda: sin ella serían dos dibujos sueltos.
  assert.equal(cleanClaimText("👩\u200d💻 no llegó nada"), "👩\u200d💻 no llegó nada");
  // Lo que se envía es lo que quedó.
  assert.deepEqual(checked("no\u200b llegó nada"), { ok: true, text: "no llegó nada", length: 13 });
});

test("lo escrito tiene que decir algo: al menos una letra o un número", () => {
  assert.deepEqual(checked("!!!!!!!!!!"), { ok: false, reason: "no_words", length: 10 });
  assert.deepEqual(checked(".........."), { ok: false, reason: "no_words", length: 10 });
  assert.deepEqual(checked("¿¿¿??? ---"), { ok: false, reason: "no_words", length: 10 });
  assert.deepEqual(checked("😀".repeat(10)), { ok: false, reason: "no_words", length: 10 });
  assert.deepEqual(checked("😀".repeat(2000)), { ok: false, reason: "no_words", length: 2000 });
  // Con una letra o un número ya vale, en cualquier alfabeto.
  assert.equal(checked("!!!!!!!!!a").ok, true);
  assert.equal(checked("!!!!!!!!!7").ok, true);
  assert.equal(checked("?????????ñ").ok, true);
  assert.equal(checked("没有收到任何回复内容。").ok, true);
  assert.equal(checked("не пришёл ответ").ok, true);
  assert.equal(checked("1234567890").ok, true);
  // Primero el largo: a un texto corto se le dice que falta, y a uno largo que sobra.
  assert.equal((checked("!!!") as { reason: string }).reason, "too_short");
  assert.equal((checked("!".repeat(2001)) as { reason: string }).reason, "too_long");
});

test("un mínimo distinto de diez", () => {
  assert.equal(checked("ok", 1).ok, true);
  assert.equal(checked(" ", 1).ok, false);
  assert.equal(checked("123456789", 9).ok, true);
  // Con mínimo de uno no se pide que explique nada: un signo basta, como en el gateway.
  assert.equal(checked("!", 1).ok, true);
  assert.deepEqual(checked("!!", 2), { ok: false, reason: "no_words", length: 2 });
});

test("el contador se lee como en las reglas: «2.000» en español y portugués, «2,000» en inglés", () => {
  assert.equal(formatCount(2000, "es"), "2.000");
  assert.equal(formatCount(2000, "pt"), "2.000");
  assert.equal(formatCount(2000, "en"), "2,000");
  assert.equal(formatCount(2000, "en-US"), "2,000");
  assert.equal(formatCount(2000, "es-CO"), "2.000");
  // Sin idioma resuelto todavía.
  assert.equal(formatCount(2000, undefined), "2.000");
  assert.equal(formatCount(0, "es"), "0");
  assert.equal(formatCount(10, "es"), "10");
  assert.equal(formatCount(999, "en"), "999");
  assert.equal(formatCount(1000, "es"), "1.000");
  assert.equal(formatCount(1234, "es"), "1.234");
  assert.equal(formatCount(12345, "en"), "12,345");
  assert.equal(formatCount(1234567, "es"), "1.234.567");
  assert.equal(formatCount(Number.NaN, "es"), "0");
});

// ─── Montos en USDC ─────────────────────────────────────────────────────────

const TOTAL = USDC / 10; // una llamada de 0.10 USDC

const amount = (raw: string, total = TOTAL, partial = false) => {
  const r = parseUsdcAmount(raw, total, { partial });
  assert.equal(r.ok, true, `«${raw}» tenía que valer`);
  return r as { ok: true; baseUnits: number; text: string };
};
const amountProblem = (raw: string, total = TOTAL, partial = false) => {
  const r = parseUsdcAmount(raw, total, { partial });
  assert.equal(r.ok, false, `«${raw}» no tenía que valer`);
  return (r as { ok: false; reason: string }).reason;
};

test("la mitad de lo que costó, con punto y con coma", () => {
  assert.deepEqual(amount("0.05", TOTAL, true), { ok: true, baseUnits: 500_000, text: "0.05" });
  assert.deepEqual(amount("0,05", TOTAL, true), { ok: true, baseUnits: 500_000, text: "0.05" });
  assert.deepEqual(amount(",05", TOTAL, true), { ok: true, baseUnits: 500_000, text: "0.05" });
  assert.deepEqual(amount("  0.050  ", TOTAL, true), { ok: true, baseUnits: 500_000, text: "0.05" });
  assert.deepEqual(amount("0.0000001", TOTAL, true), { ok: true, baseUnits: 1, text: "0.0000001" });
  assert.deepEqual(amount("1", 2 * USDC, true), { ok: true, baseUnits: USDC, text: "1" });
  assert.deepEqual(amount("1.", 2 * USDC, true), { ok: true, baseUnits: USDC, text: "1" });
  assert.deepEqual(amount("01,50", 2 * USDC, true), { ok: true, baseUnits: 15_000_000, text: "1.5" });
});

test("la propuesta del publicador es mayor que cero y menor que todo", () => {
  assert.equal(amountProblem("0.10", TOTAL, true), "not_partial");
  assert.equal(amountProblem("0,1", TOTAL, true), "not_partial");
  assert.equal(amountProblem("0.11", TOTAL, true), "over");
  assert.equal(amountProblem("5", TOTAL, true), "over");
  assert.equal(amountProblem("0", TOTAL, true), "zero");
  assert.equal(amountProblem("0.00", TOTAL, true), "zero");
  assert.equal(amountProblem("", TOTAL, true), "empty");
  assert.equal(amountProblem("   ", TOTAL, true), "empty");
  // Una unidad menos que todo sí es una parte.
  assert.equal(amount("0.0999999", TOTAL, true).baseUnits, TOTAL - 1);
  // Una llamada de una sola unidad base no admite una parte.
  assert.equal(amountProblem("0.0000001", 1, true), "not_partial");
});

test("quien decide puede devolver exactamente todo, pero no más", () => {
  assert.deepEqual(amount("0.10"), { ok: true, baseUnits: TOTAL, text: "0.1" });
  assert.equal(amount("0.04").baseUnits, 400_000);
  assert.equal(amountProblem("0.1000001"), "over");
  assert.equal(amountProblem("1"), "over");
  assert.equal(amountProblem("0"), "zero");
  // Un número enorme no se convierte en otra cosa: es más que todo.
  assert.equal(amountProblem("99999999999999999999"), "over");
});

test("lo que no es un monto", () => {
  assert.equal(amountProblem("0.00000001"), "too_many_decimals");
  assert.equal(amountProblem("0,123456789"), "too_many_decimals");
  // Los ceros de relleno después del séptimo decimal sí valen.
  assert.equal(amount("0.05000000000").baseUnits, 500_000);
  for (const raw of ["abc", "1e-2", ".", ",", "+0.05", "0.05 USDC", "$0.05", "0..5", "NaN", "Infinity", "0 05", "1/2", "--1"]) {
    assert.equal(amountProblem(raw), "not_a_number", raw);
  }
  assert.equal(amountProblem("-0.05"), "negative");
  assert.equal(amountProblem("−0,05"), "negative");
  // Separadores de miles: no se adivina.
  assert.equal(amountProblem("1,000.50", 5000 * USDC), "not_a_number");
  assert.equal(amountProblem("1.000,50", 5000 * USDC), "not_a_number");
});

test("lo que se envía, leído como lo lee el gateway, es el mismo número de unidades", () => {
  for (let i = 0; i < 20_000; i++) {
    const units = 1 + Math.floor(Math.random() * 10 ** (1 + (i % 11)));
    const text = usdcToInput(units);
    assert.doesNotMatch(text, /e/i, `${units} salió en notación científica`);
    // El gateway hace Math.round(Number(monto) * 10 000 000).
    assert.equal(Math.round(Number(text) * USDC), units, text);
    const back = parseUsdcAmount(text, units);
    assert.deepEqual(back, { ok: true, baseUnits: units, text }, text);
  }
});

test("un monto se muestra exacto y con dos decimales por lo menos", () => {
  assert.equal(formatUsdc(500_000), "0.05");
  assert.equal(formatUsdc(TOTAL), "0.10");
  assert.equal(formatUsdc(15_000_000), "1.50");
  assert.equal(formatUsdc(12 * USDC), "12.00");
  assert.equal(formatUsdc(1), "0.0000001");
  assert.equal(formatUsdc(333_334), "0.0333334");
  assert.equal(formatUsdc(0), "0.00");
  assert.equal(formatUsdc(1234 * USDC + 5_000_000), "1234.50");
  assert.equal(formatUsdc(Number.NaN), "0.00");
  // Dos montos distintos nunca se leen igual.
  assert.notEqual(formatUsdc(500_000), formatUsdc(500_001));
  assert.equal(usdcToInput(TOTAL), "0.1");
  assert.equal(usdcToInput(12 * USDC), "12");
  assert.equal(usdcToInput(1), "0.0000001");
  assert.equal(String(1 / USDC), "1e-7", "por esto no se usa String()");
});

test("los montos del registro público pierden los ceros de sobra", () => {
  assert.equal(trimUsdcText("0.0500000"), "0.05");
  assert.equal(trimUsdcText("0.1000000"), "0.10");
  assert.equal(trimUsdcText("1.0000000"), "1.00");
  assert.equal(trimUsdcText("0.0000000"), "0.00");
  assert.equal(trimUsdcText("0.0333334"), "0.0333334");
  assert.equal(trimUsdcText("12"), "12");
  // Lo que no es un monto se deja como vino.
  assert.equal(trimUsdcText(""), "");
  assert.equal(trimUsdcText("n/a"), "n/a");
  // Lo mismo que se ve en las otras pantallas.
  for (const units of [1, 500_000, TOTAL, 15_000_000, 12 * USDC]) {
    const sevenDecimals = `${Math.floor(units / USDC)}.${String(units % USDC).padStart(7, "0")}`;
    assert.equal(trimUsdcText(sevenDecimals), formatUsdc(units), sevenDecimals);
  }
});

// ─── Porcentajes ────────────────────────────────────────────────────────────

const percent = (raw: string) => {
  const r = parsePercent(raw);
  assert.equal(r.ok, true, `«${raw}» tenía que valer`);
  return r as { ok: true; value: number; hundredths: number };
};
const percentProblem = (raw: string) => {
  const r = parsePercent(raw);
  assert.equal(r.ok, false, `«${raw}» no tenía que valer`);
  return (r as { ok: false; reason: string }).reason;
};

test("el ejemplo de las reglas: pidió 10 resultados y llegaron 6, se devuelve el 40 %", () => {
  const p = percent("40");
  assert.deepEqual(p, { ok: true, value: 40, hundredths: 4000 });
  assert.equal(refundOfPercent(TOTAL, p.hundredths), 400_000);
  assert.equal(formatUsdc(refundOfPercent(TOTAL, p.hundredths)), "0.04");
});

test("porcentajes que valen", () => {
  assert.deepEqual(percent("33,33"), { ok: true, value: 33.33, hundredths: 3333 });
  assert.deepEqual(percent("33.33"), { ok: true, value: 33.33, hundredths: 3333 });
  assert.deepEqual(percent("40%"), { ok: true, value: 40, hundredths: 4000 });
  assert.deepEqual(percent(" 40 % "), { ok: true, value: 40, hundredths: 4000 });
  assert.deepEqual(percent("100"), { ok: true, value: 100, hundredths: 10_000 });
  assert.deepEqual(percent("100,00"), { ok: true, value: 100, hundredths: 10_000 });
  assert.deepEqual(percent("0.01"), { ok: true, value: 0.01, hundredths: 1 });
  assert.deepEqual(percent(",5"), { ok: true, value: 0.5, hundredths: 50 });
  assert.deepEqual(percent("7."), { ok: true, value: 7, hundredths: 700 });
  // Los ceros de relleno después del segundo decimal sí valen.
  assert.deepEqual(percent("33.330"), { ok: true, value: 33.33, hundredths: 3333 });
});

test("porcentajes que no valen", () => {
  assert.equal(percentProblem("0"), "out_of_range");
  assert.equal(percentProblem("0,00"), "out_of_range");
  assert.equal(percentProblem("100.01"), "out_of_range");
  assert.equal(percentProblem("150"), "out_of_range");
  assert.equal(percentProblem("-5"), "out_of_range");
  assert.equal(percentProblem("−5"), "out_of_range");
  assert.equal(percentProblem("33.333"), "too_many_decimals");
  assert.equal(percentProblem("0,001"), "too_many_decimals");
  assert.equal(percentProblem(""), "empty");
  assert.equal(percentProblem("   "), "empty");
  for (const raw of ["abc", "%", "1e2", "40 por ciento", "40%%", ".", "4 0", "+40", "40/100"]) {
    assert.equal(percentProblem(raw), "not_a_number", raw);
  }
});

test("lo que vale aquí, el gateway lo lee igual", () => {
  // El gateway hace Math.round(p * 100) y rechaza si p * 100 no es casi entero.
  for (let hundredths = 1; hundredths <= 10_000; hundredths++) {
    const text = `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, "0")}`;
    const p = percent(text);
    assert.equal(p.hundredths, hundredths, text);
    assert.equal(Math.round(p.value * 100), hundredths, text);
    assert.ok(Math.abs(p.value * 100 - hundredths) <= 1e-6, text);
  }
});

test("una parte en porcentaje se redondea hacia arriba, a favor del usuario", () => {
  assert.equal(refundOfPercent(TOTAL, 10_000), TOTAL, "el 100 % es todo");
  assert.equal(refundOfPercent(TOTAL, 5000), TOTAL / 2);
  // Un tercio de 0.10 USDC no da un número exacto de unidades: sube.
  assert.equal(refundOfPercent(TOTAL, 3333), 333_300);
  assert.equal(refundOfPercent(1, 3333), 1, "de una sola unidad, cualquier parte es esa unidad");
  assert.equal(refundOfPercent(3, 3333), 1);
  assert.equal(refundOfPercent(3, 3334), 2);
  assert.equal(refundOfPercent(USDC, 1), 1000, "el 0,01 % de 1 USDC");
  assert.equal(refundOfPercent(7, 1), 1);
  // Nunca devuelve más de lo reclamado ni cero.
  for (let i = 0; i < 5000; i++) {
    const total = 1 + Math.floor(Math.random() * 10 ** (1 + (i % 9)));
    const hundredths = 1 + Math.floor(Math.random() * 10_000);
    const refund = refundOfPercent(total, hundredths);
    assert.ok(refund >= 1 && refund <= total, `${hundredths / 100} % de ${total} dio ${refund}`);
    assert.ok(refund * 10_000 >= total * hundredths, "nunca menos que la parte exacta");
    assert.ok((refund - 1) * 10_000 < total * hundredths, "y nunca una unidad de más");
  }
});

// ─── Motivos ────────────────────────────────────────────────────────────────

test("los cuatro motivos de las reglas, en su orden", () => {
  assert.deepEqual([...CLAIM_CATEGORIES], ["not_delivered", "not_as_described", "incomplete_or_damaged", "instructs_assistant"]);
  for (const c of CLAIM_CATEGORIES) assert.equal(isClaimCategory(c), true);
  for (const v of ["", "other", "NOT_DELIVERED", null, undefined, 3]) assert.equal(isClaimCategory(v), false, String(v));
});

// ─── Errores ────────────────────────────────────────────────────────────────

test("cada código del gateway tiene su clave; uno desconocido da la frase general", () => {
  assert.equal(claimErrorKey("file", { reached: true, code: "too_late" }), "claims.error.file.too_late");
  assert.equal(claimErrorKey("file", { reached: true, code: "license_purchase" }), "claims.error.file.license_purchase");
  assert.equal(claimErrorKey("respond", { reached: true, code: "deadline_passed" }), "claims.error.respond.deadline_passed");
  assert.equal(claimErrorKey("decide", { reached: true, code: "party_cannot_decide" }), "claims.error.decide.party_cannot_decide");
  // Lo que el gateway corta: el tope de abiertos, el reclamo propio, el rechazo sin más trámite
  // a una cuenta sin otros dos reclamos, y un entorno donde no se retiene.
  assert.equal(claimErrorKey("file", { reached: true, code: "too_many_open" }), "claims.error.file.too_many_open");
  assert.equal(claimErrorKey("file", { reached: true, code: "nothing_held" }), "claims.error.file.nothing_held");
  assert.equal(claimErrorKey("respond", { reached: true, code: "self_claim" }), "claims.error.respond.self_claim");
  assert.equal(claimErrorKey("decide", { reached: true, code: "summary_not_allowed" }), "claims.error.decide.summary_not_allowed");
  assert.equal(claimErrorKey("decide", { reached: true, code: "retention_off" }), "claims.error.decide.retention_off");
  for (const flow of ["file", "respond", "decide"] as const) {
    for (const code of CLAIM_ERROR_CODES[flow]) {
      assert.equal(claimErrorKey(flow, { reached: true, code }), `claims.error.${flow}.${code}`);
    }
    // Un código nuevo del gateway, un 500 sin código, un código de otra parte del gateway.
    assert.equal(claimErrorKey(flow, { reached: true, code: "algo_nuevo" }), "claims.error.generic");
    assert.equal(claimErrorKey(flow, { reached: true }), "claims.error.generic");
    assert.equal(claimErrorKey(flow, { reached: true, code: "" }), "claims.error.generic");
    assert.equal(claimErrorKey(flow, { reached: true, code: "__proto__" }), "claims.error.generic");
    assert.equal(claimErrorKey(flow, { reached: true, code: "daily_limit_exceeded" }), "claims.error.generic");
  }
});

test("el gateway no respondió", () => {
  assert.equal(claimErrorKey("file", { reached: false }), "claims.error.network");
  assert.equal(claimErrorKey("respond", { reached: false }), "claims.error.network");
  // Aunque venga un código, sin respuesta no hay nada que creerle.
  assert.equal(claimErrorKey("decide", { reached: false, code: "not_open" }), "claims.error.network");
});

test("un código de otro paso no vale en este", () => {
  // «already_claimed» solo sale al presentar; «deadline_passed», solo al responder.
  assert.equal(claimErrorKey("respond", { reached: true, code: "already_claimed" }), "claims.error.generic");
  assert.equal(claimErrorKey("decide", { reached: true, code: "deadline_passed" }), "claims.error.generic");
  assert.equal(claimErrorKey("file", { reached: true, code: "party_cannot_decide" }), "claims.error.generic");
  assert.equal(claimErrorKey("decide", { reached: true, code: "self_claim" }), "claims.error.generic");
  assert.equal(claimErrorKey("respond", { reached: true, code: "too_many_open" }), "claims.error.generic");
  assert.equal(claimErrorKey("file", { reached: true, code: "summary_not_allowed" }), "claims.error.generic");
  // «not_found» sale en los tres y en cada uno dice otra cosa.
  assert.equal(claimErrorKey("file", { reached: true, code: "not_found" }), "claims.error.file.not_found");
  assert.equal(claimErrorKey("respond", { reached: true, code: "not_found" }), "claims.error.respond.not_found");
  assert.equal(claimErrorKey("decide", { reached: true, code: "not_found" }), "claims.error.decide.not_found");
});

test("los códigos que piden volver a cargar la lista son códigos que existen", () => {
  const all = new Set<string>([...CLAIM_ERROR_CODES.file, ...CLAIM_ERROR_CODES.respond, ...CLAIM_ERROR_CODES.decide]);
  for (const code of STALE_CLAIM_CODES) assert.ok(all.has(code), code);
});

// ─── Igual que el gateway ───────────────────────────────────────────────────

const fileText = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
/** Textos de ejemplo que comprueban por igual el gateway y el panel. */
const TEXT_VECTORS = JSON.parse(fileText("../../gateway/test/claim-text-vectors.json")) as Array<{
  name: string;
  text: string;
  clean: string;
  read: number;
  valid: boolean;
}>;

test("los textos de ejemplo que también comprueba el gateway: el panel guarda, cuenta y acepta lo mismo", () => {
  assert.equal(TEXT_VECTORS.length >= 25, true);
  for (const v of TEXT_VECTORS) {
    assert.equal(cleanClaimText(v.text), v.clean, v.name);
    assert.equal(claimTextRead(v.text), v.read, v.name);
    assert.equal(checkClaimText(v.text).ok, v.valid, v.name);
    // Limpiar dos veces da lo mismo: el panel puede enviar el texto ya limpio.
    assert.equal(cleanClaimText(cleanClaimText(v.text)), v.clean, v.name);
  }
});

test("las reglas del texto están escritas igual en el panel y en el gateway", () => {
  const rules = (source: string) => {
    const flat = source.replace(/\r\n/g, "\n").replace(/"/g, "'");
    const constants = ["KEPT_MARKS", "HIDDEN", "UNREAD", "MARKS_AT_START", "MARKS_IN_A_ROW", "CLAIM_TEXT_MIN", "CLAIM_TEXT_MAX"].map((name) => {
      const found = new RegExp(`^(?:export )?const ${name} = ([^;]*);`, "m").exec(flat);
      assert.ok(found, name);
      return `${name} = ${found[1].replace(/\s+/g, " ").trim()}`;
    });
    // Los pasos de la limpieza y del conteo, en el orden en que están escritos.
    const steps = [...flat.matchAll(/\.replace\((HIDDEN|MARKS_IN_A_ROW|MARKS_AT_START|UNREAD|\/\[\\u0000[^\n]*?\/g|\/\\s\+\/gu), '([^']*)'\)/g)].map((m) => `${m[1]} → '${m[2]}'`);
    return { constants, steps };
  };
  const gateway = rules(fileText("../../gateway/src/arbitration.ts"));
  const panel = rules(fileText("../src/lib/claim-stage.ts"));
  assert.equal(panel.steps.length, 6);
  assert.deepEqual(panel, gateway);
});
