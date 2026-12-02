import { describe, expect, it } from "vitest";
import { applyOptionChoice, chosenOptions, keepPreviousQuote, lastOffer } from "../src/agent/option-choice.js";
import { namesRuledStudy } from "../src/agent/shadow.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import type { RecentEntry, ToolCall } from "../src/agent/contracts.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { isExactCatalogName, isOnlyMethod, truncatedCatalogName, withoutDiseaseWords, withoutSampleSite, withoutUnavailableMethod } from "../src/mention-cleanup.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { hasRedFlag, needOf } from "../src/study-needs.js";
import type { CatalogStudy } from "../src/types.js";

// Dueño, 01-dic: «cubrir por CLASES para no estar metiendo parches uno por uno». Casos de las conversaciones del 30-nov/01-dic y de la revisión de ~170 términos contra el catálogo real.
// Nombres y precios como en el catálogo real.

let n = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({ id: `c${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: "2 horas", preparationText: null }) as unknown as CatalogStudy;

const CATALOG = [
  study("TEST VDRL ( Semi Cuantitativo)", 60),
  study("TEST DE RPR (Semi Cuantitativo)", 65),
  study("SIFILIS - IgG", 200),
  study("SIFILIS - IgM", 200),
  study("FTA-ABS PARA Treponema Pallidum - Sifilis Confirmatorio", 250),
  study("HIV 1,2 (PRUEBA RAPIDA)", 50, ["hiv", "vih"]),
  study("HIV 1,2 AG-AC 4ta GENERACION (Elisa)", 150),
  study("HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)", 70),
  study("HEPATITIS B ANTIGENO DE SUP. (ECLIA)", 140),
  study("HEPATITIS B ANTICORE TOTAL", 150),
  study("HEPATITIS B ANTICUERPO DE SUP. PRUEBA RAPIDA", 60),
  study("HEPATITIS C (PRUEBA RAPIDA)", 70),
  study("HEPATITIS A (PRUEBA RAPIDA)", 90),
  study("CULTIVO MICOLOGICO - CONVENCIONAL", 90),
  study("MICOLÓGICO DIRECTO - MICROSCOPIA KOH 10 %", 50),
  study("TSH (ECLIA)", 90),
  study("T4 LIBRE (ECLIA)", 90, ["t4l"]),
  study("T3 TOTAL (ECLIA)", 90),
  study("ANTICUERPOS ANTI-TPO (ECLIA)", 140),
  study("ACIDO URICO", 30),
  study("INVESTIGACION DE PLASMODIUM (GOTA GRUESA)", 45),
  study("MALARIA IgM", 120),
  study("HELICOBACTER PYLORI (prueba rapida en heces)", 100),
  study("HELICOBACTER PYLORI IgG (Clia)", 100),
  study("PARASITOLOGICO SIMPLE", 30),
  study("COPROCULTIVO", 120),
  study("PANEL INTIMA PLUS 34 PATOGENOS – INFECCIONES DE TRANSMISION SEXUAL + HPV + VIH 4ta Generacion (Elisa) VIRUS: Virus del Herpes simple 1", 1250)
];
type Result = { facts?: Array<{ text: string; refs: string[] }>; blocks?: string[] };
const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });
const names = (refs: string[]) => refs.map((ref) => CATALOG.find((item) => item.id === ref.split(":")[1])!.name).sort();
const run = async (text: string) => {
  const result = (await tool.run({ studies: [text] } as never, { now: new Date(), patientText: text } as never)) as Result;
  return {
    quoted: names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []),
    offered: names((result.facts ?? []).flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("option:"))),
    text: (result.blocks ?? []).join("\n")
  };
};

describe("enfermedad → su estudio directo (la regla de siempre: el de base, el más barato), los demás como opción", () => {
  it.each(["sifilis", "elisa para sifilis", "elisas para sifilis", "pcr para sifilis", "examen de sifilis"])("«%s» → VDRL directo; RPR, IgG, IgM y FTA-ABS como opción", async (text) => {
    const result = await run(text);
    expect(result.quoted).toEqual(["TEST VDRL ( Semi Cuantitativo)"]);
    expect(result.offered).toEqual(["FTA-ABS PARA Treponema Pallidum - Sifilis Confirmatorio", "SIFILIS - IgG", "SIFILIS - IgM", "TEST DE RPR (Semi Cuantitativo)"]);
    expect(result.text).not.toMatch(/confirma la doctora:/);
  });
  it("un nombre exacto del catálogo manda: «sifilis igg» es ese estudio", async () => {
    expect(isExactCatalogName("sifilis igg", CATALOG)).toBe(true);
    expect((await run("sifilis igg")).quoted).toEqual(["SIFILIS - IgG"]);
  });
  it("hepatitis: a secas B y C; «hepatitis b» el antígeno de superficie con los otros marcadores como opción; con letra, la de esa letra", async () => {
    expect((await run("hepatitis")).quoted).toEqual(["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)", "HEPATITIS C (PRUEBA RAPIDA)"]);
    const b = await run("hepatitis b");
    expect(b.quoted).toEqual(["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"]);
    expect(b.offered).toContain("HEPATITIS B ANTICORE TOTAL");
    expect((await run("hepatitis a")).quoted).toEqual(["HEPATITIS A (PRUEBA RAPIDA)"]);
  });
  it.each([
    ["sida", ["HIV 1,2 (PRUEBA RAPIDA)"]],
    ["tiroides", ["TSH (ECLIA)"]],
    ["hipotiroidismo", ["TSH (ECLIA)"]],
    ["perfil tiroideo", ["T3 TOTAL (ECLIA)", "T4 LIBRE (ECLIA)", "TSH (ECLIA)"]],
    ["gota", ["ACIDO URICO"]],
    ["paludismo", ["INVESTIGACION DE PLASMODIUM (GOTA GRUESA)"]],
    ["gastritis", ["HELICOBACTER PYLORI (prueba rapida en heces)"]],
    ["heces", ["PARASITOLOGICO SIMPLE"]],
    ["coproparasitologico", ["PARASITOLOGICO SIMPLE"]],
    ["hongos en las uñas", ["MICOLÓGICO DIRECTO - MICROSCOPIA KOH 10 %"]]
  ])("«%s» → %j", async (text, expected) => {
    expect((await run(text)).quoted).toEqual([...expected].sort());
  });
  it("«gota gruesa» sigue siendo la de la malaria", async () => {
    expect(needOf("gota gruesa")?.name).not.toBe("gota");
  });
  it("un síntoma de alarma sigue yendo a una persona", () => {
    expect(hasRedFlag("tengo fiebre y creo que es tifoidea")).toBe(true);
    expect(hasRedFlag("hacen examen de tifoidea")).toBe(false);
  });
  it("un estudio con regla del laboratorio dicho con palabras de salud llega al agente («examen de la enfermedad de chagas»)", () => {
    expect(namesRuledStudy("hacen examen de la enfermedad de chagas?")).toBe(true);
    expect(namesRuledStudy("me duele la cabeza")).toBe(false);
  });
});

describe("palabras que no cambian QUÉ estudio es: método que no existe y sitio de la muestra", () => {
  it("«hbsag elisa» / «elisa para hbsag»: no hay HBsAg por ELISA → la regla de siempre, la prueba rápida (dueño, 01-dic)", async () => {
    expect(withoutUnavailableMethod("hbsag elisa", CATALOG)).toBe("hbsag");
    expect(withoutUnavailableMethod("elisa para hbsag", CATALOG)).toBe("hbsag");
    expect((await run("hbsag elisa")).quoted).toEqual(["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"]);
    expect((await run("elisa para hbsag")).quoted).toEqual(["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"]);
  });
  it("si el catálogo SÍ tiene ese método, no se quita: «hiv elisa» existe (la 4ta generación)", () => {
    expect(withoutUnavailableMethod("hiv elisa", CATALOG)).toBeUndefined();
  });
  it("«pcr» solo cuenta como método pegado a otro estudio; sola es la proteína C reactiva", () => {
    expect(withoutUnavailableMethod("pcr", CATALOG)).toBeUndefined();
    expect(withoutUnavailableMethod("pcr para hbsag", CATALOG)).toBe("hbsag");
  });
  it("cultivo de uñas (caso real 01-dic): el cultivo micológico directo, sin «¿Cuál te cotizo?»", async () => {
    for (const text of ["cultivo micologico de lamina ungueal", "cultivo de uñas", "cultivo micológico de uñas"]) expect((await run(text)).quoted, text).toEqual(["CULTIVO MICOLOGICO - CONVENCIONAL"]);
    expect(withoutSampleSite("cultivo micologico de lamina ungueal", CATALOG)).toBe("cultivo micologico");
  });
  it("un nombre que la lista mostró recortado («…») es el estudio que empieza así", async () => {
    const shown = "PANEL INTIMA PLUS 34 PATOGENOS – INFECCIONES DE TRANSMISION SEXUAL + HPV + VIH 4ta Genera…";
    expect(truncatedCatalogName(shown, CATALOG)?.name).toMatch(/^PANEL INTIMA PLUS 34/);
    expect((await run(shown)).quoted[0]).toMatch(/^PANEL INTIMA PLUS 34/);
  });
});

describe("opciones mostradas: solo entra lo que el paciente ELIGIÓ, aunque lo escriba mal", () => {
  const offerMessage = [
    "Claro, te dejo el detalle.",
    "",
    "🩺 *PlusMedik* · Tu cotización",
    "🧪 HIV 1,2 AG-AC 4ta GENERACION (Elisa) — Bs 150 (entrega: en el día)",
    "💰 *Total de los estudios cotizados: Bs 150*",
    "",
    "🔎 *Posiblemente también pediste alguno de estos* (no están sumados en el total):",
    "*Para «hbsag antigeno de superficie hepatitis b»:*",
    "1. 🧪 HEPATITIS B ANTIGENO E (ELISA) — Bs 200 (entrega: 2 días)",
    "2. 🧪 HEPATITIS B ANTIGENO DE SUP. (ECLIA) — Bs 140 (entrega: en el día)",
    "3. 🧪 HEPATITIS B ANTICUERPO DE SUP. (ELISA) — Bs 200 (entrega: 2 días)",
    "4. 🧪 HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA) — Bs 70 (entrega: 1 hora)",
    "¿Agrego alguno? Responde con el número o el nombre."
  ].join("\n");
  const recent: RecentEntry[] = [{ from: "PATIENT", text: "hacen elisa para vih y hbsag?" }, { from: "ASSISTANT", text: offerMessage }];
  const offer = lastOffer(recent)!;
  const allOptions = offer.options.map((option) => option.name);
  // Lo que hizo el modelo en la simulación: sumar TODO.
  const modelAddsAll: ToolCall[] = [{ tool: "quote_studies", input: { studies: ["HIV 1,2 AG-AC 4ta GENERACION (Elisa)", ...allOptions] } }];

  it("lee la lista y lo ya cotizado del último mensaje", () => {
    expect(offer.quoted).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)"]);
    expect(offer.options.map((option) => option.n)).toEqual([1, 2, 3, 4]);
    expect(offer.options[3]!.name).toBe("HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)");
  });
  it("caso real: «precio xfavor / en q tiempo sale» NO elige nada → no se suma ninguna opción", () => {
    const result = applyOptionChoice(modelAddsAll, "Precio xfavor\nEn q tiempo sale el resultado", recent);
    expect(result.picked).toEqual([]);
    expect(result.removedUnchosen).toBe(true);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)"]);
  });
  it.each([
    ["la 2", [2]],
    ["el 4 porfa", [4]],
    ["la segunda", [2]],
    ["1 y 3", [1, 3]],
    ["la ultima", [4]],
    ["todas", [1, 2, 3, 4]],
    ["la rapida", [4]],
    ["la rapída porfa", [4]],
    ["la rapdia", [4]],
    ["eclia", [2]],
    ["el de la prueba rapida", [4]],
    ["el antigeno e", [1]]
  ])("«%s» → opción %j", (text, expected) => {
    expect(chosenOptions(text, offer)).toEqual(expected);
  });
  it.each(["precio xfavor", "en q tiempo sale", "gracias", "cuanto es", "hepatitis b"])("«%s» no elige ninguna", (text) => {
    expect(chosenOptions(text, offer)).toEqual([]);
  });
  it("al elegir, la cotización queda con lo de antes MÁS lo elegido (aunque el modelo no haya llamado a cotizar)", () => {
    const result = applyOptionChoice([], "la rapida", recent);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)", "HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"]);
    const fromModel = applyOptionChoice(modelAddsAll, "quiero la 4", recent);
    expect((fromModel.calls[0]!.input as { studies: string[] }).studies).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)", "HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"]);
  });
  it("«¿Con X quisiste decir Y?» + «sí» → se agrega Y", () => {
    const typo: RecentEntry[] = [{ from: "ASSISTANT", text: "🔎 ¿Con «hgc» quisiste decir *HCG SUB UNIDAD BETA-CUALITATIVA (HCG)*? 🤰 — Bs 40\nSi es así, respóndeme «sí» y te armo la cotización 😊" }];
    const result = applyOptionChoice([], "si", typo);
    expect(result.picked).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)"]);
  });
  it("sin lista en el último mensaje no se toca nada; estudios nuevos se conservan", () => {
    const calls: ToolCall[] = [{ tool: "quote_studies", input: { studies: ["glucosa"] } }];
    expect(applyOptionChoice(calls, "y glucosa", [{ from: "ASSISTANT", text: "Atendemos 24 horas." }]).changed).toBe(false);
    const withNew = applyOptionChoice([{ tool: "quote_studies", input: { studies: ["glucosa", ...allOptions] } }], "agrega glucosa", recent);
    expect((withNew.calls[0]!.input as { studies: string[] }).studies).toEqual(["glucosa"]);
  });
});

describe("la lista sigue valiendo aunque el agente haya reenviado la cotización sin ella", () => {
  const options = "🩺 *PlusMedik* · Tu cotización\n🧪 HIV 1,2 AG-AC 4ta GENERACION (Elisa) — Bs 150\n💰 *Total de los estudios cotizados: Bs 150*\n\n➕ *También suelen pedirse*:\n1. 🧪 HEPATITIS B ANTIGENO DE SUP. (ECLIA) — Bs 140\n2. 🧪 HEPATITIS B ANTICORE TOTAL — Bs 150\n3. 🧪 HEPATITIS B ANTICUERPO DE SUP. PRUEBA RAPIDA — Bs 60";
  const requote = "Claro, te dejo el precio.\n🧪 HIV 1,2 AG-AC 4ta GENERACION (Elisa) — Bs 150\n🧪 HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA) — Bs 70\n💰 *Total de los estudios cotizados: Bs 220*";
  const recent: RecentEntry[] = [{ from: "ASSISTANT", text: options }, { from: "PATIENT", text: "precio xfavor" }, { from: "ASSISTANT", text: requote }];
  it("«agrégame la de prueba rápida» suma esa opción a la cotización MÁS reciente (no la deja sola)", () => {
    const result = applyOptionChoice([{ tool: "quote_studies", input: { studies: ["HEPATITIS B ANTICUERPO DE SUP. PRUEBA RAPIDA"] } }], "agregame la de prueba rapdia", recent);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)", "HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)", "HEPATITIS B ANTICUERPO DE SUP. PRUEBA RAPIDA"]);
  });
  it("el menú o una persona de recepción en medio cortan la lista vieja", () => {
    expect(lastOffer([...recent, { from: "ASSISTANT", text: "1️⃣ Cotizar estudios\n2️⃣ Consultar resultados" }])).toBeUndefined();
    expect(lastOffer([...recent, { from: "STAFF", text: "buenas, le atiendo" }])).toBeUndefined();
  });
});

describe("«¿y cuánto cuesta?» sin nombrar nada, tras una cotización, es sobre esa cotización", () => {
  const recent: RecentEntry[] = [{ from: "ASSISTANT", text: "Claro.\n🧫 CULTIVO MICOLOGICO - CONVENCIONAL — Bs 90 (entrega: 10 a 15 días)\n💰 *Total de los estudios cotizados: Bs 90*\n\n👩‍⚕️ *Este estudio te lo confirma la doctora:*\n▫️ Antifungigrama" }];
  it("se vuelve a cotizar lo mismo, junto a lo que pidió el modelo", () => {
    const result = keepPreviousQuote([{ tool: "quote_studies", input: { studies: ["antifungigrama"] } }], "y cuánto cuesta?", recent);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["CULTIVO MICOLOGICO - CONVENCIONAL", "antifungigrama"]);
    expect((keepPreviousQuote([], "precio xfavor", recent).calls[0]!.input as { studies: string[] }).studies).toEqual(["CULTIVO MICOLOGICO - CONVENCIONAL"]);
  });
  it("si nombra algo, no se toca", () => {
    expect(keepPreviousQuote([], "cuanto cuesta la glucosa", recent).changed).toBe(false);
  });
});

describe("un método solo («la elisa») no es un pedido de estudio", () => {
  it.each(["elisa", "la elisa", "es la elisa", "por elisa"])("«%s»", (text) => expect(isOnlyMethod(text)).toBe(true));
  it.each(["vih elisa", "elisa para sifilis", "hemograma"])("«%s» sí nombra algo", (text) => expect(isOnlyMethod(text)).toBe(false));
});

describe("«la enfermedad de chagas», «el virus del dengue»: solo lo que nombra", () => {
  it.each([["hacen examen de la enfermedad de chagas", "chagas"], ["el virus del dengue", "dengue"], ["mal de chagas", "chagas"]])("«%s» → «%s»", (text, expected) => {
    expect(withoutDiseaseWords(text)).toBe(expected);
  });
});

describe("pedir que SU resultado salga antes es de resultados", () => {
  it("caso real 30-nov: «El panel mixto viral y Bacterio? Será que no puede salir lo más antes posible»", () => {
    expect(routeResultsMessage("Buenas tardes\nEl panel mixto viral y Bacterio\n?\nSerá que no puede salir lo más antes posible")).toBe("READY_CHECK");
    expect(routeResultsMessage("pueden apurar mi cultivo?")).toBe("READY_CHECK");
  });
  it("pedir algo rápido para hacérselo no es una consulta de resultados", () => {
    expect(routeResultsMessage("pueden venir lo antes posible a tomar la muestra")).toBe("NORMAL");
    expect(routeResultsMessage("necesito un hemograma, cuanto cuesta? que salga lo mas rapido posible")).toBe("NORMAL");
    expect(routeResultsMessage("quiero hacerme un hemograma")).toBe("NORMAL");
  });
});
