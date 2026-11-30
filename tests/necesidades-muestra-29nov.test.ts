import { describe, expect, it } from "vitest";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { asksStudyForNeed, directQuoteNeed, needOf } from "../src/study-needs.js";
import type { CatalogStudy } from "../src/types.js";

// Pruebas por WhatsApp del 29-nov (dueño):
//   · «Pcr cualtitativa» ofrecía las dos PCR: si la errata puede ser cualitativa o cuantitativa, cuenta como sin especificar → la regla del laboratorio (semicuantitativa).
//   · «X en sangre» con X que solo existe en heces u orina: se COBRABA la otra muestra. Ahora va como opción, fuera del total, con la muestra en la que se hace.
//   · El paciente cuenta una NECESIDAD sin nombrar el estudio («nivel de alcohol», «chequeo general», «diabetes»): se le ofrecen los estudios que suelen pedirse, con precio.
// Nombres y precios como en el catálogo real.

let n = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({ id: `n${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: "2 horas", preparationText: null }) as unknown as CatalogStudy;

const CATALOG = [
  study("PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)", 60, ["pcr semi cuantitativo", "pcr semicuantitativo", "pcr semicuantitativa"]),
  study("PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)", 110, ["pcr cuantitativo", "pcr cuantitativa"]),
  study("LATEX FACTOR REUMATOIDE (CUALITATIVO)", 60),
  study("LATEX FACTOR REUMATOIDE (SEMI CUANTITATIVO)", 60),
  study("LATEX FACTOR REUMATOIDE (CUANTITATIVO) FIA Fluorescencia", 100),
  study("CALPROTECTINA SEMI CUANTITATIVA (TEST RAPIDO)", 170),
  study("GIARDIA (AG. EN HECES prueba rapida)", 180),
  study("AMEBA (AG. EN HECES)", 150),
  study("OXALATO en Orina de 24 Hrs.", 270),
  study("ELASTASA FECAL", 310),
  study("INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN ORINA", 80),
  study("INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN SEMEN", 60),
  study("GLUCOSA", 30),
  study("CREATININA", 30),
  study("HEMOGRAMA COMPLETO AUTOMATIZADO", 45, ["hemograma"]),
  study("GAMA GLUTAMIL TRANSFERASA GGT", 55, ["ggt"]),
  study("TRANSAMINASA GOT", 40, ["got"]),
  study("TRANSAMINASA GPT", 40, ["gpt"]),
  study("HEMOGLOBINA GLICOSILADA (Hb A1c) (FIA Fluorescencia)", 120),
  study("INSULINA BASAL (ECLIA)", 100),
  study("COLESTEROL TOTAL", 35),
  study("TRIGLICERIDOS", 45),
  study("ACIDO URICO", 30),
  study("EXAMEN GENERAL DE ORINA COMPLETA", 35, ["examen general de orina"]),
  study("PSA TOTAL (ECLIA)", 90),
  study("PSA LIBRE (ECLIA)", 90),
  study("HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 50, ["hcg"]),
  study("HCG SUB UNIDAD BETA-CUANTITATIVA (HCG)", 120)
];

type Result = { facts?: Array<{ text: string; refs: string[] }>; blocks?: string[] };
const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });
const names = (refs: string[]) => refs.map((ref) => CATALOG.find((item) => item.id === ref.split(":")[1])!.name).sort();
const run = async (text: string) => {
  const result = (await tool.run({ studies: [text] } as never, { now: new Date(), patientText: text } as never)) as Result;
  return {
    quoted: names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []),
    offered: names((result.facts ?? []).flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("option:"))),
    text: (result.blocks ?? []).join("\n"),
    facts: (result.facts ?? []).map((fact) => fact.text).join("\n")
  };
};

describe("errata en la cuantificación = sin especificar (la regla del laboratorio)", () => {
  it.each(["pcr cualtitativa", "Pcr cualtitativa", "PCR cualtitativo"])("«%s» cotiza la PCR semicuantitativa", async (text) => {
    const result = await run(text);
    expect(result.quoted).toEqual(["PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)"]);
    expect(result.offered).toEqual([]);
  });
  it("factor reumatoide con la misma errata → semicuantitativo", async () => {
    expect((await run("factor reumatoide cualtitativo")).quoted).toEqual(["LATEX FACTOR REUMATOIDE (SEMI CUANTITATIVO)"]);
  });
  it("las reglas ya aprobadas no cambian", async () => {
    expect((await run("pcr cualitativa")).quoted).toEqual(["PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)"]);
    expect((await run("pcr cuantitativa")).quoted).toEqual(["PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)"]);
    expect((await run("pcr")).quoted).toEqual(["PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)"]);
    expect((await run("factor reumatoide en sangre")).quoted).toEqual(["LATEX FACTOR REUMATOIDE (SEMI CUANTITATIVO)"]);
  });
});

describe("«en sangre» de un estudio que se hace en otra muestra: opción con aviso, nunca cobrado", () => {
  it.each([
    ["giardia en sangre", "GIARDIA (AG. EN HECES prueba rapida)", "heces"],
    ["ameba en sangre", "AMEBA (AG. EN HECES)", "heces"],
    ["oxalato en sangre", "OXALATO en Orina de 24 Hrs.", "orina"],
    ["elastasa en sangre", "ELASTASA FECAL", "heces"]
  ])("«%s»", async (text, name, sample) => {
    const result = await run(text);
    expect(result.quoted).toEqual([]);
    expect(result.offered).toEqual([name]);
    expect(result.text).toContain(`Este estudio se hace en muestra de ${sample}, no en sangre.`);
    expect(result.facts).toContain(`se hace en muestra de ${sample}`);
  });
  it("lo que sí es de sangre se sigue cotizando directo, también junto a lo otro", async () => {
    expect((await run("glucosa en sangre")).quoted).toEqual(["GLUCOSA"]);
    expect((await run("creatinina en sangre")).quoted).toEqual(["CREATININA"]);
    const both = await run("hemograma y giardia en sangre");
    expect(both.quoted).toEqual(["HEMOGRAMA COMPLETO AUTOMATIZADO"]);
    expect(both.offered).toEqual(["GIARDIA (AG. EN HECES prueba rapida)"]);
  });
  it("sin decir «en sangre» no cambia nada", async () => {
    expect((await run("giardia")).quoted).toEqual(["GIARDIA (AG. EN HECES prueba rapida)"]);
  });
});

describe("necesidad sin nombre de estudio: se cotiza directo lo que corresponde, los complementarios van debajo", () => {
  it.each(["nivel de alcohol", "alcoholemis en sangre", "alcoholemia", "quisiera una prueba para alcoholemis en sangre", "prueba de alcohol"])("«%s»: GGT directo, el resto opcional y la alcoholemia la confirma la doctora", async (text) => {
    const result = await run(text);
    expect(result.quoted).toEqual(["GAMA GLUTAMIL TRANSFERASA GGT"]);
    expect(result.offered).toEqual(["HEMOGRAMA COMPLETO AUTOMATIZADO", "TRANSAMINASA GOT", "TRANSAMINASA GPT"]);
    expect(result.text).toContain("Alcoholemia (nivel de alcohol en sangre)");
    expect(result.facts).toContain("NO miden el nivel de alcohol del momento");
    expect(result.text).not.toContain("BAAR");
  });
  it("«bacilo ácido alcohol resistente» no es una necesidad de alcohol", async () => {
    expect(needOf("bacilo acido alcohol resistente en orina")).toBeUndefined();
    expect((await run("bacilo alcohol resistente en orina")).quoted).toEqual(["INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN ORINA"]);
  });
  it("diabetes → glucosa directo (dueño, 29-nov)", async () => {
    const result = await run("diabetes");
    expect(result.quoted).toEqual(["GLUCOSA"]);
    expect(result.offered).toEqual(["HEMOGLOBINA GLICOSILADA (Hb A1c) (FIA Fluorescencia)", "INSULINA BASAL (ECLIA)"]);
    expect((await run("estudios para ver si tengo diabetes")).quoted).toEqual(["GLUCOSA"]);
    // Los complementarios son opcionales: sin el aviso «te lo confirma la doctora».
    expect(result.text).not.toContain("te lo confirma la doctora");
    expect(result.text).toContain("También suelen pedirse");
    expect(result.text).not.toContain("Posiblemente también pediste");
  });
  it("chequeo general y próstata se cotizan directo", async () => {
    const general = await run("chequeo general");
    expect(general.quoted).toEqual(["COLESTEROL TOTAL", "CREATININA", "GLUCOSA", "HEMOGRAMA COMPLETO AUTOMATIZADO", "TRIGLICERIDOS"]);
    expect(general.offered).toEqual(["ACIDO URICO", "EXAMEN GENERAL DE ORINA COMPLETA", "TRANSAMINASA GPT"]);
    expect((await run("chequeo de prostata")).quoted).toEqual(["PSA TOTAL (ECLIA)"]);
  });
  it("si además nombra el estudio, se cotiza lo nombrado", async () => {
    expect((await run("glucosa por diabetes")).quoted).toEqual(["GLUCOSA"]);
    expect((await run("psa por prostata")).quoted).toEqual(["PSA TOTAL (ECLIA)"]);
  });
  it("un mensaje de salud que pide estudios para una necesidad llega al agente; un síntoma de alarma no", () => {
    expect(asksStudyForNeed("qué examen me hago para la diabetes")).toBe(true);
    expect(asksStudyForNeed("quiero estudios para la alergia")).toBe(true);
    expect(asksStudyForNeed("tengo diabetes")).toBe(false);
    expect(asksStudyForNeed("tengo dolor en el pecho, que estudio me hago para el corazon")).toBe(false);
    expect(asksStudyForNeed("estoy sangrando, que examen me hago por la infeccion urinaria")).toBe(false);
  });
  it("una necesidad aislada se puede cotizar directamente, pero nunca desplaza un síntoma de alarma o una consulta clínica", () => {
    expect(directQuoteNeed("diabetes")?.name).toBe("diabetes");
    expect(directQuoteNeed("tengo diabetes")?.name).toBe("diabetes");
    expect(directQuoteNeed("tengo dolor en el pecho y diabetes")).toBeUndefined();
    expect(directQuoteNeed("tengo alergia a un medicamento, qué hago")).toBeUndefined();
  });

  // Revisión del PR #91 (30-nov): el mensaje con una necesidad puede traer OTRA pregunta o un estudio ya nombrado; solo lo que es únicamente la necesidad se cotiza sin el modelo.
  it("una pregunta de preparación que solo menciona la necesidad NO es un pedido de estudios", async () => {
    for (const text of ["puedo tomar alcohol antes del examen?", "tomo alcohol, afecta el resultado?", "soy diabetica, puedo ir sin ayuno?"]) {
      expect(needOf(text)).toBeUndefined();
      expect(directQuoteNeed(text)).toBeUndefined();
    }
    expect((await run("puedo tomar alcohol antes del examen?")).quoted).toEqual([]);
    // Si además pide estudios para la necesidad, sí cuenta (y la pregunta de ayuno la responde el agente).
    expect(needOf("estudios para diabetes, cuantas horas de ayuno?")?.name).toBe("diabetes");
    expect(directQuoteNeed("estudios para diabetes, cuantas horas de ayuno?")).toBeUndefined();
  });
  it("«¿estoy embarazada?» es la PRUEBA de embarazo, no el control prenatal", async () => {
    for (const text of ["quiero saber si estoy embarazada", "creo que estoy embarazada", "tengo atraso menstrual"]) expect(needOf(text)?.name).toBe("prueba de embarazo");
    expect((await run("quiero saber si estoy embarazada")).quoted).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)"]);
    expect(needOf("estoy embarazada, que estudios me hago")?.name).toBe("embarazo en curso");
  });
  it("cotización sin el modelo solo si el mensaje es ÚNICAMENTE la necesidad; con un estudio nombrado u otro tema decide el modelo", () => {
    for (const text of ["diabetes", "soy diabetico", "qué examen me hago para la diabetes", "mi mamá tiene diabetes, qué examen le hago", "quiero saber si estoy embarazada"]) expect(directQuoteNeed(text)).toBeDefined();
    for (const text of ["tengo diabetes, cuanto cuesta la glucosa?", "hemograma y algo para la diabetes", "estudios para diabetes, cuantas horas de ayuno?"]) expect(directQuoteNeed(text)).toBeUndefined();
  });
});
