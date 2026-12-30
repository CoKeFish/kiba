// Los textos de las pantallas de reclamos, en los tres idiomas (src/i18n/locales/*.json).
//
// Escenarios, de lo que pasa de verdad con unos textos que se tocan a mano:
//   1. Alguien añade un texto en español y se le olvida el portugués: los tres idiomas tienen
//      las mismas claves, en todo el archivo.
//   2. Una traducción pierde un dato («{{amount}}») y la frase sale sin el monto.
//   3. Un texto queda vacío, o con la clave en vez de la frase.
//   4. El gateway responde con cada uno de sus códigos de error al reclamar, al responder y al
//      decidir: cada uno tiene su frase en los tres idiomas, y no sobra ninguna.
//   5. Un error sin código, o sin respuesta: hay una frase general y una de red.
//   6. Los cuatro motivos, con su ejemplo, dicen lo mismo que las reglas publicadas, palabra por
//      palabra, en español y en inglés.
//   7. Las tres respuestas del publicador y las tres decisiones usan las palabras de las reglas.
//   8. La confirmación del rechazo sin más trámite cita la sección 8 tal como está publicada.
//   9. Kiba se pasa de su plazo: la frase es la de la sección 4 («sigue abierto… sigue retenida»).
//  10. Cada problema que el formulario encuentra en un monto o en un porcentaje tiene su frase.
//  11. Queda una hora, o quedan cinco: cada frase con cantidad tiene singular y plural.
//  12. El registro público recibe cada valor que el gateway puede mandar (qué hizo el publicador,
//      decisión, estado del escrow) y sabe nombrarlo.
//  13. Los tres niveles de confianza y los estados de una llamada guardada tienen nombre.
//  14. Una pantalla pide un texto que no existe (una errata en la clave): se vería la clave.
//  15. Un texto que ya ninguna pantalla usa se queda en los archivos: no hay claves huérfanas.
//  16. Quien mira la cola es parte de un caso: el gateway no le dice quién es la otra parte, y la
//      pantalla dice por qué en vez de dejar un hueco.
//  17. Un reclamo sobre un servicio propio: no hay plazo del publicador ni respuesta que esperar,
//      y la cola, la bandeja y el fallo al intentar responderlo lo dicen cada uno con su frase.
//  18. Alguien escribe diez signos y ninguna palabra: el contador tiene una frase para eso.
//  19. Un rechazo sin más trámite en el registro público se llama igual que en el resto del panel.
//  20. Un reclamo sobre un servicio sin cuenta de publicador, o sobre un servicio propio: en el
//      historial y en la cola no dice que el publicador «no respondió», dice que no se le preguntó.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { CLAIM_CATEGORIES, CLAIM_ERROR_CODES } from "../src/lib/claim-stage";

type Node = { [key: string]: Node | string };

const LANGS = ["es", "en", "pt"] as const;
/** Los bloques que son de las pantallas de reclamos. */
const BLOCKS = ["claims", "publisher_claims", "admin_claims", "arbitration"] as const;

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const locale = Object.fromEntries(LANGS.map((lang) => [lang, JSON.parse(read(`../src/i18n/locales/${lang}.json`)) as Node])) as Record<
  (typeof LANGS)[number],
  Node
>;

/** Todas las frases de un bloque, por su clave completa. */
function leaves(node: Node, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === "string") out.set(prefix + key, value);
    else for (const [k, v] of leaves(value, `${prefix}${key}.`)) out.set(k, v);
  }
  return out;
}
const texts = Object.fromEntries(LANGS.map((lang) => [lang, leaves(locale[lang])])) as Record<(typeof LANGS)[number], Map<string, string>>;

/** Lo que hay en una clave: una frase, un grupo de frases, o nada. */
function at(lang: (typeof LANGS)[number], key: string): Node | string | undefined {
  let node: Node | string | undefined = locale[lang];
  for (const part of key.split(".")) {
    if (typeof node !== "object") return undefined;
    node = node[part];
  }
  return node;
}
const text = (lang: (typeof LANGS)[number], key: string): string => {
  const value = at(lang, key);
  assert.equal(typeof value, "string", `falta «${key}» en ${lang}`);
  return value as string;
};
/** Los nombres que hay justo debajo de una clave. */
const children = (lang: (typeof LANGS)[number], key: string): string[] => {
  const value = at(lang, key);
  assert.equal(typeof value, "object", `«${key}» tenía que ser un grupo en ${lang}`);
  return Object.keys(value as Node).sort();
};
const variables = (phrase: string) => [...phrase.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();
const inBlocks = (key: string) => BLOCKS.some((block) => key.startsWith(`${block}.`));
const sameSet = (lang: (typeof LANGS)[number], key: string, expected: readonly string[]) =>
  assert.deepEqual(children(lang, key), [...expected].sort(), `«${key}» en ${lang}`);

// ─── 1 a 3: los tres archivos ───────────────────────────────────────────────

test("los tres idiomas tienen las mismas claves, en todo el archivo", () => {
  const es = [...texts.es.keys()].sort();
  for (const lang of ["en", "pt"] as const) {
    const other = new Set(texts[lang].keys());
    assert.deepEqual(es.filter((k) => !other.has(k)), [], `claves que están en es y faltan en ${lang}`);
    assert.deepEqual([...other].filter((k) => !texts.es.has(k)).sort(), [], `claves que están en ${lang} y faltan en es`);
  }
});

test("ninguna traducción de reclamos pierde un dato de la frase", () => {
  for (const [key, phrase] of texts.es) {
    if (!inBlocks(key)) continue;
    for (const lang of ["en", "pt"] as const) {
      assert.deepEqual(variables(texts[lang].get(key) ?? ""), variables(phrase), `los datos de «${key}» en ${lang}`);
    }
  }
});

test("ningún texto de reclamos está vacío ni es su propia clave", () => {
  for (const lang of LANGS) {
    for (const [key, phrase] of texts[lang]) {
      if (!inBlocks(key) && key !== "nav.publisher_claims") continue;
      assert.notEqual(phrase.trim(), "", `«${key}» en ${lang} está vacío`);
      assert.notEqual(phrase, key, `«${key}» en ${lang}`);
      assert.equal(phrase, phrase.trim(), `«${key}» en ${lang} tiene espacios en las puntas`);
    }
  }
});

test("el menú del publicador nombra la bandeja distinto de la cola de administración", () => {
  for (const lang of LANGS) {
    assert.notEqual(text(lang, "nav.publisher_claims"), text(lang, "nav.admin_claims"), lang);
    assert.equal(text(lang, "nav.publisher_claims"), text(lang, "publisher_claims.title"), lang);
  }
});

// ─── 4 y 5: los errores del gateway ─────────────────────────────────────────

test("cada código de error del gateway tiene su frase, y no sobra ninguna", () => {
  for (const lang of LANGS) {
    sameSet(lang, "claims.error", ["decide", "file", "generic", "network", "respond"]);
    for (const flow of ["file", "respond", "decide"] as const) sameSet(lang, `claims.error.${flow}`, CLAIM_ERROR_CODES[flow]);
  }
});

test("un error sin código y un fallo de red tienen su frase general", () => {
  for (const lang of LANGS) {
    assert.ok(text(lang, "claims.error.generic").length > 10, lang);
    assert.ok(text(lang, "claims.error.network").length > 10, lang);
    assert.notEqual(text(lang, "claims.error.generic"), text(lang, "claims.error.network"), lang);
  }
});

test("los errores del texto dicen el mínimo y el máximo que pide el gateway", () => {
  for (const lang of LANGS) {
    for (const flow of ["file", "respond", "decide"] as const) {
      assert.deepEqual(variables(text(lang, `claims.error.${flow}.invalid_text`)), ["max", "min"], `${flow} en ${lang}`);
    }
  }
});

// ─── 6 a 9: las palabras de las reglas publicadas ───────────────────────────

const RULES = { es: "../../../docs/reglas-de-arbitraje.md", en: "../../../docs/arbitration-rules.md" } as const;
const rulesThere = (["es", "en"] as const).every((lang) => existsSync(new URL(RULES[lang], import.meta.url)));
/** Las reglas sin negritas y en una sola línea: una frase puede venir partida en dos renglones. */
const rules = (lang: "es" | "en") => read(RULES[lang]).replace(/\*\*/g, "").replace(/\s+/g, " ");
const lower = (s: string) => s.toLowerCase();

test("los cuatro motivos están completos en los tres idiomas", () => {
  for (const lang of LANGS) {
    sameSet(lang, "claims.category", CLAIM_CATEGORIES);
    sameSet(lang, "claims.category_example", CLAIM_CATEGORIES);
    const names = CLAIM_CATEGORIES.map((c) => text(lang, `claims.category.${c}`));
    assert.equal(new Set(names).size, CLAIM_CATEGORIES.length, `motivos repetidos en ${lang}`);
  }
});

test("los motivos y sus ejemplos son los de las reglas publicadas, palabra por palabra", { skip: !rulesThere }, () => {
  for (const lang of ["es", "en"] as const) {
    const published = rules(lang);
    for (const c of CLAIM_CATEGORIES) {
      const row = `| ${text(lang, `claims.category.${c}`)} | ${text(lang, `claims.category_example.${c}`)} |`;
      assert.ok(published.includes(row), `las reglas en ${lang} no traen la fila «${row}»`);
    }
  }
});

test("las respuestas del publicador son las tres de la sección 7", { skip: !rulesThere }, () => {
  for (const lang of ["es", "en"] as const) {
    const published = lower(rules(lang));
    for (const key of ["option_accept", "option_partial", "option_reject", "reject_note_label"]) {
      const phrase = lower(text(lang, `publisher_claims.${key}`));
      assert.ok(published.includes(phrase), `las reglas en ${lang} no dicen «${phrase}»`);
    }
  }
});

test("el registro dice qué hizo el publicador con las palabras de la sección 11", { skip: !rulesThere }, () => {
  const did = (lang: "es" | "en", key: string) => lower(text(lang, `arbitration.publisher.${key}`));
  assert.ok(
    lower(rules("es")).includes(`${did("es", "accepted")}, ${did("es", "partial")}, ${did("es", "rejected")}, ${did("es", "none")} o ${did("es", "not_asked")}`),
    "las reglas en español no traen las cinco respuestas con las palabras del panel",
  );
  assert.ok(
    lower(rules("en")).includes(`${did("en", "accepted")}, ${did("en", "partial")}, ${did("en", "rejected")}, ${did("en", "none")} or ${did("en", "not_asked")}`),
    "las reglas en inglés no traen las cinco respuestas con las palabras del panel",
  );
});

test("las decisiones se llaman como en la sección 8", { skip: !rulesThere }, () => {
  for (const lang of ["es", "en"] as const) {
    const published = rules(lang);
    for (const key of ["refund_full", "refund_partial", "rejected"]) {
      const name = text(lang, `arbitration.decision.${key}`);
      assert.ok(published.includes(`| ${name} |`), `las reglas en ${lang} no traen la decisión «${name}»`);
    }
    // Las mismas palabras donde el panel cuenta cómo quedó un reclamo y donde se decide.
    assert.ok(text(lang, "claims.outcome.refund_full").startsWith(text(lang, "arbitration.decision.refund_full")), lang);
    assert.ok(text(lang, "claims.outcome.refund_partial").startsWith(text(lang, "arbitration.decision.refund_partial")), lang);
    assert.ok(text(lang, "claims.outcome.rejected").startsWith(text(lang, "arbitration.decision.rejected")), lang);
    assert.ok(text(lang, "admin_claims.choice_full").startsWith(text(lang, "arbitration.decision.refund_full")), lang);
    assert.ok(text(lang, "admin_claims.choice_reject").startsWith(text(lang, "arbitration.decision.rejected")), lang);
  }
});

test("el rechazo sin más trámite cita la sección 8 tal como está publicada", { skip: !rulesThere }, () => {
  const quoted = {
    es: "Kiba puede rechazar sin más trámite los reclamos repetidos y sin fundamento de una misma cuenta",
    en: "Kiba may reject, with no further steps, repeated and unfounded claims from the same account",
  };
  for (const lang of ["es", "en"] as const) {
    assert.ok(rules(lang).includes(quoted[lang]), `las reglas en ${lang} ya no dicen esa frase`);
    assert.ok(text(lang, "admin_claims.summary_confirm").includes(quoted[lang]), `la confirmación en ${lang} no la cita`);
    assert.match(text(lang, "admin_claims.summary_confirm"), /8/, `la confirmación en ${lang} no nombra la sección`);
  }
});

test("si Kiba se pasa de su plazo, la frase es la de la sección 4", { skip: !rulesThere }, () => {
  const published = {
    es: "el reclamo sigue abierto y la ganancia sigue retenida",
    en: "the claim stays open and the earnings stay held",
  };
  for (const lang of ["es", "en"] as const) {
    assert.ok(lower(rules(lang)).includes(published[lang]), `las reglas en ${lang} ya no dicen esa frase`);
    for (const key of ["claims.kiba_overdue", "admin_claims.overdue_note"]) {
      assert.ok(lower(text(lang, key)).includes(published[lang]), `«${key}» en ${lang}`);
    }
  }
});

test("quien es parte no decide: la frase nombra la sección 9", () => {
  for (const lang of LANGS) assert.match(text(lang, "admin_claims.party"), /9/, lang);
});

test("a quien es parte no se le muestra la otra parte, y se le dice por qué", () => {
  for (const lang of LANGS) {
    // No se confunde con «ninguna cuenta responde por esta llamada» ni con un dato vacío.
    assert.notEqual(text(lang, "admin_claims.hidden_party"), text(lang, "admin_claims.no_publisher"), lang);
    assert.ok(text(lang, "admin_claims.hidden_party").length > 10, lang);
  }
});

test("un reclamo sobre un servicio propio no se le pregunta al publicador, y se dice en cada pantalla", () => {
  for (const lang of LANGS) {
    // En la cola: por qué no hay plazo del publicador, distinto de «nadie responde por esa llamada».
    assert.notEqual(text(lang, "admin_claims.self_claim_no_deadline"), text(lang, "admin_claims.no_publisher_deadline"), lang);
    // En la bandeja: no es que no haya respondido.
    assert.notEqual(text(lang, "publisher_claims.you_did.own_claim"), text(lang, "publisher_claims.you_did.none_no_date"), lang);
    // Y si aun así intenta responderlo, el fallo tiene su frase.
    assert.ok(text(lang, "claims.error.respond.self_claim").includes("Kiba"), lang);
  }
});

// ─── 10 y 11: formularios y plazos ──────────────────────────────────────────

test("cada problema de un monto o de un porcentaje tiene su frase", () => {
  for (const lang of LANGS) {
    // Los de parseUsdcAmount y parsePercent, menos el campo vacío, que no es un error que se muestre.
    sameSet(lang, "claims.amount_problem", ["not_a_number", "negative", "too_many_decimals", "zero", "over", "not_partial"]);
    sameSet(lang, "claims.percent_problem", ["not_a_number", "out_of_range", "too_many_decimals", "not_partial"]);
    assert.deepEqual(variables(text(lang, "claims.amount_problem.over")), ["total"], lang);
    assert.deepEqual(variables(text(lang, "claims.amount_problem.not_partial")), ["total"], lang);
  }
});

test("cada frase con cantidad tiene singular y plural", () => {
  for (const lang of LANGS) {
    const keys = [...texts[lang].keys()].filter(inBlocks);
    for (const key of keys) {
      const plural = /^(.*)_(one|other)$/.exec(key);
      if (!plural) continue;
      const pair = `${plural[1]}_${plural[2] === "one" ? "other" : "one"}`;
      assert.ok(texts[lang].has(pair), `«${key}» en ${lang} no tiene su pareja «${pair}»`);
      assert.ok(variables(texts[lang].get(key) ?? "").includes("count"), `«${key}» en ${lang} no dice la cantidad`);
    }
    // Lo que falta para un plazo, para el publicador y para la cola: horas y minutos.
    for (const base of ["publisher_claims.left", "admin_claims.left"]) {
      sameSet(lang, base, ["hours_one", "hours_other", "minutes_one", "minutes_other"]);
    }
  }
});

test("el contador del texto dice cuánto falta, cuánto va y cuánto sobra", () => {
  for (const lang of LANGS) {
    sameSet(lang, "claims.text", ["count", "extra_one", "extra_other", "hint", "missing_one", "missing_other", "no_words"]);
    // Sin letras ni números: la frase no lleva datos, dice qué falta.
    assert.deepEqual(variables(text(lang, "claims.text.no_words")), [], lang);
    assert.deepEqual(variables(text(lang, "claims.text.hint")), ["max", "min"], lang);
    assert.deepEqual(variables(text(lang, "claims.text.count")), ["length", "max"], lang);
    assert.deepEqual(variables(text(lang, "claims.text.missing_other")), ["count", "min"], lang);
    assert.deepEqual(variables(text(lang, "claims.text.extra_other")), ["count", "max"], lang);
  }
});

test("aceptar la devolución total se confirma diciendo el monto y que no se deshace", () => {
  for (const lang of LANGS) {
    assert.deepEqual(variables(text(lang, "publisher_claims.accept_confirm")), ["amount"], lang);
    assert.deepEqual(variables(text(lang, "publisher_claims.accept_yes")), ["amount"], lang);
  }
  assert.match(text("es", "publisher_claims.accept_confirm"), /no se puede deshacer/);
  assert.match(text("en", "publisher_claims.accept_confirm"), /cannot be undone/);
  assert.match(text("pt", "publisher_claims.accept_confirm"), /não dá para desfazer/);
});

// ─── 12 y 13: lo que manda el gateway y hay que saber nombrar ───────────────

test("el registro público sabe nombrar cada valor que manda el gateway", () => {
  for (const lang of LANGS) {
    sameSet(lang, "arbitration.publisher", ["accepted", "partial", "rejected", "none", "not_asked"]);
    sameSet(lang, "arbitration.decision", ["rejected", "rejected_summary", "refund_full", "refund_partial"]);
    // El rechazo sin más trámite se llama igual en el registro y donde el panel cuenta cómo quedó un reclamo.
    assert.ok(text(lang, "claims.outcome.rejected_summary").startsWith(text(lang, "arbitration.decision.rejected_summary")), lang);
    assert.ok(text(lang, "arbitration.decision.rejected_summary").startsWith(text(lang, "arbitration.decision.rejected")), lang);
    // «No respondió» es una falta del publicador; cuando no se le preguntó, la frase es otra.
    assert.notEqual(text(lang, "arbitration.publisher.not_asked"), text(lang, "arbitration.publisher.none"), lang);
    sameSet(lang, "arbitration.escrow", ["held", "released", "split", "void", "pending", "none"]);
    sameSet(lang, "arbitration.col", [
      "number",
      "service",
      "filed",
      "decided",
      "category",
      "publisher",
      "decision",
      "claimed",
      "refunded",
      "rules",
      "tx",
      "escrow",
      "data",
    ]);
    // Cómo comprobar una decisión: la huella es el SHA-256 del texto y va en la transacción.
    assert.match(text(lang, "arbitration.verify_how"), /SHA-256/, lang);
    assert.match(text(lang, "arbitration.verify_how"), /memo/, lang);
  }
});

test("la transacción de una decisión tiene sus tres estados, y el reclamo sus etapas", () => {
  for (const lang of LANGS) {
    sameSet(lang, "claims.tx", ["anchored", "anchored_no_link", "label", "none", "pending"]);
    sameSet(lang, "claims.stage", ["kiba", "publisher"]);
    sameSet(lang, "claims.status", ["refunded", "rejected", "rejected_summary"]);
    sameSet(lang, "claims.outcome", ["refund_full", "refund_partial", "rejected", "rejected_summary"]);
    sameSet(lang, "claims.publisher_did", ["accepted", "none", "not_asked", "partial", "rejected"]);
    // «No respondió» es una falta del publicador; cuando no se le preguntó, la frase es otra.
    assert.notEqual(text(lang, "claims.publisher_did.not_asked"), text(lang, "claims.publisher_did.none"), lang);
    // Y se dice con las mismas palabras que en el registro público, donde la columna ya nombra al publicador.
    assert.ok(lower(text(lang, "claims.publisher_did.not_asked")).includes(lower(text(lang, "arbitration.publisher.not_asked"))), lang);
    sameSet(lang, "publisher_claims.you_did", ["accepted", "none", "none_no_date", "own_claim", "partial", "rejected"]);
  }
});

test("los niveles de confianza y los estados de una llamada guardada tienen nombre", () => {
  for (const lang of LANGS) {
    sameSet(lang, "admin_claims.trust.level", ["new", "verified", "trusted"]);
    sameSet(lang, "claims.call.status", ["done", "error", "pending"]);
  }
});

// ─── 14 y 15: lo que piden las pantallas y lo que hay en los archivos ───────

const SRC = new URL("../src/", import.meta.url);
const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => readFileSync(new URL(file.replace(/\\/g, "/"), SRC), "utf8"))
  .join("\n");
/**
 * Las claves de reclamos que el código nombra. Una que termina en punto es el comienzo de una
 * familia que se completa al vuelo (`claims.category.${motivo}`).
 */
const asked = new Set([...sources.matchAll(/["'`]((?:claims|publisher_claims|admin_claims|arbitration)\.[a-z0-9_.]*[a-z0-9_.])(?=["'`$])/g)].map((m) => m[1]));
const families = [...asked].filter((key) => key.endsWith(".") || typeof at("es", key) === "object").map((key) => (key.endsWith(".") ? key : `${key}.`));

test("el código nombra claves de reclamos: la búsqueda encuentra las que tiene que encontrar", () => {
  for (const key of ["claims.claim", "claims.category.", "claims.error.", "publisher_claims.left", "admin_claims.trust.level.", "arbitration.escrow."]) {
    assert.ok(asked.has(key), `no se encontró «${key}» en el código`);
  }
});

test("ninguna pantalla pide un texto de reclamos que no existe", () => {
  for (const key of asked) {
    if (key.endsWith(".")) {
      assert.equal(typeof at("es", key.slice(0, -1)), "object", `la familia «${key}» no existe`);
      continue;
    }
    const there = at("es", key) !== undefined || (texts.es.has(`${key}_one`) && texts.es.has(`${key}_other`));
    assert.ok(there, `el código pide «${key}» y no está en los archivos de idioma`);
  }
  assert.match(sources, /"nav\.publisher_claims"/);
});

test("no quedan textos de reclamos que ninguna pantalla use", () => {
  const orphans = [...texts.es.keys()].filter(inBlocks).filter((key) => {
    const base = key.replace(/_(one|other)$/, "");
    return !asked.has(key) && !asked.has(base) && !families.some((family) => key.startsWith(family));
  });
  assert.deepEqual(orphans, []);
});
