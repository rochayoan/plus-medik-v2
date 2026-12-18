import { describe, expect, it } from "vitest";
import { asksStudyTurnaround, filterAdministrativeQuoteCalls } from "../src/agent/intent-guard.js";
import { mergeQuoteCalls, quoteStudiesTool } from "../src/agent/tools.js";
import type { ToolCall, Utterance } from "../src/agent/contracts.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { asksStudyForNeed, directQuoteNeed, needOf } from "../src/study-needs.js";
import { classifyText } from "../src/text-handler.js";
import type { CatalogStudy } from "../src/types.js";

// Caso real del 01-dic, simulado con el agente:
//   · «Buenos días, disculpe una consulta hacen pruebas de embarazo» → recibió el aviso médico («No puedo darte orientación médica…») y se derivó como consulta de salud.
//   · «La cuantitativa cuánto tiempo demora en salir los resultados?» → «no manejo tiempos de entrega», con el tiempo en el catálogo (1 hora): la palabra «resultados» bloqueaba la cotización.
// Dueño, 01-dic: embarazo, diabetes, alergia, infección e hipertensión tienen estudios; se recomienda el estudio directo (sin hacer elegir) y el tiempo se responde con el dato del catálogo.
// Nombres, precios y tiempos como en el catálogo real.

let n = 0;
const study = (name: string, priceBs: number, turnaround: string, aliases: string[] = []): CatalogStudy =>
  ({ id: `d${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: turnaround, preparationText: null }) as unknown as CatalogStudy;

const CATALOG = [
  study("HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 40, "30 minutos", ["hcg"]),
  study("BETA HCG-CUANTITATIVA (FIA Fluorescencia)", 130, "1 hora", ["hcg", "beta hcg"]),
  study("BETA HCG-CUANTITATIVA - VARON (FIA Fluorescencia)", 130, "1 hora"),
  study("GLUCOSA", 30, "2 horas"),
  study("CREATININA", 30, "2 horas"),
  study("COLESTEROL TOTAL", 35, "2 horas"),
  study("TRIGLICERIDOS", 45, "2 horas"),
  study("ACIDO URICO", 30, "2 horas"),
  study("IONOGRAMA 1 (sodio, potasio, cloro)", 180, "1 hora"),
  study("IONOGRAMA 2 (sodio, potasio, cloro, calcio ionico)", 220, "1 hora"),
  study("EXAMEN GENERAL DE ORINA COMPLETA", 35, "2 horas", ["examen general de orina"]),
  study("HEMOGRAMA COMPLETO AUTOMATIZADO", 45, "2 horas", ["hemograma"]),
  study("PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)", 60, "2 horas"),
  study("PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)", 110, "1 hora"),
  study("IgE TOTAL (ECLIA)", 120, "En el día", ["ige total"]),
  study("UROCULTIVO", 120, "3 días"),
  study("TIEMPO DE PROTROMBINA + INR", 50, "2 horas"),
  study("Factor II (protrombina)", 350, "7 días")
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

const REAL_MESSAGE = "Buenos días, disculpe una consulta hacen pruebas de embarazo";

describe("«¿hacen pruebas de embarazo?» es un pedido de estudio, no una consulta médica", () => {
  it("el mensaje real llega al agente y se cotiza sin pasar por el modelo", () => {
    // La lista de palabras de salud lo sigue marcando (es el modo esencial), pero el agente ya no lo salta: pide un estudio para una necesidad conocida.
    expect(classifyText(REAL_MESSAGE)).toBe("MEDICAL");
    expect(asksStudyForNeed(REAL_MESSAGE)).toBe(true);
    expect(directQuoteNeed(REAL_MESSAGE)?.name).toBe("prueba de embarazo");
  });
  it.each(["hacen pruebas de embarazo?", "realizan test de embarazo", "tienen prueba de embarazo?", "embarazo", "examen de embarazo"])("«%s» → la prueba de embarazo", (text) => {
    expect(needOf(text)?.name).toBe("prueba de embarazo");
  });
  it("cotiza la rápida (elección del laboratorio) y deja la cuantitativa como opción, fuera del total", async () => {
    for (const text of [REAL_MESSAGE, "prueba de embarazo", "embarazo"]) {
      const result = await run(text);
      expect(result.quoted, text).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)"]);
      expect(result.offered, text).toEqual(["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]);
      expect(result.text, text).toContain("Bs 40");
      expect(result.text, text).toContain("Bs 130");
      expect(result.text, text).not.toContain("VARON");
    }
  });
  it("las opciones van bajo el nombre de la necesidad, no bajo la frase entera, y la cuantitativa se explica como la otra versión", async () => {
    const result = await run(REAL_MESSAGE);
    expect(result.text).toContain("*Para «prueba de embarazo»:*");
    expect(result.text).not.toContain("disculpe una consulta");
    expect(result.facts).toContain("es la otra versión de la misma prueba");
  });
  it("lo que ya funcionaba no cambia: control prenatal, fertilidad, y quien pide la cuantitativa recibe la cuantitativa", async () => {
    expect(needOf("control de embarazo")?.name).toBe("embarazo en curso");
    expect(needOf("estoy embarazada, que estudios me hago")?.name).toBe("embarazo en curso");
    expect(needOf("quiero quedar embarazada")?.name).toBe("fertilidad y hormonas femeninas");
    const quanti = await run("beta hcg cuantitativa");
    expect(quanti.quoted).toEqual(["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]);
    expect(quanti.offered).toEqual([]);
  });
});

describe("diabetes, alergia, infección e hipertensión: el estudio directo, no la doctora", () => {
  it.each([
    ["hacen examen de diabetes?", "diabetes"],
    ["tienen algo para la alergia?", "alergias"],
    ["soy hipertenso, que estudios me hago", "presión alta"],
    ["tengo presion alta", "presión alta"],
    ["hacen estudios de hipertension?", "presión alta"],
    ["tengo una infeccion", "infección"],
    ["que examen me hago para una infeccion", "infección"]
  ])("«%s» → %s, atendido por el agente", (text, need) => {
    expect(needOf(text)?.name).toBe(need);
    expect(asksStudyForNeed(text) || directQuoteNeed(text) !== undefined).toBe(true);
  });
  it("hipertensión: riñón, azúcar y grasas directo; electrolitos, orina y ácido úrico como opción", async () => {
    const result = await run("hipertension");
    expect(result.quoted).toEqual(["COLESTEROL TOTAL", "CREATININA", "GLUCOSA", "TRIGLICERIDOS"]);
    expect(result.offered).toEqual(["ACIDO URICO", "EXAMEN GENERAL DE ORINA COMPLETA", "IONOGRAMA 1 (sodio, potasio, cloro)"]);
  });
  it("«soy hipertenso, qué estudios me puedo hacer»: la pregunta tras la coma no va a la doctora como si fuera un estudio", async () => {
    const result = await run("soy hipertenso, que estudios me puedo hacer");
    expect(result.quoted).toEqual(["COLESTEROL TOTAL", "CREATININA", "GLUCOSA", "TRIGLICERIDOS"]);
    expect(result.text).not.toMatch(/confirma la doctora/i);
    expect(result.text).toContain("*Para «presión alta»:*");
  });
  it("infección sin decir dónde: el hemograma directo; PCR y orina como opción", async () => {
    const result = await run("infeccion");
    expect(result.quoted).toEqual(["HEMOGRAMA COMPLETO AUTOMATIZADO"]);
    expect(result.offered).toEqual(["EXAMEN GENERAL DE ORINA COMPLETA", "PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)"]);
  });
  it("la infección con lugar conserva su fila (la frase más larga gana)", () => {
    expect(needOf("infeccion urinaria")?.name).toBe("infección urinaria");
    expect(needOf("infeccion de transmision sexual")?.name).toBe("infecciones de transmisión sexual");
  });
  it("los síntomas de alarma y las preguntas de medicamentos siguen yendo a una persona", () => {
    for (const text of ["tengo infeccion y fiebre", "hipertension y dolor en el pecho", "tengo alergia a un medicamento, qué hago", "estoy sangrando, hacen prueba de embarazo?"]) {
      expect(directQuoteNeed(text), text).toBeUndefined();
      expect(asksStudyForNeed(text), text).toBe(false);
    }
    expect(needOf("tomo pastillas para la hipertension, puedo ir sin ayuno?")).toBeUndefined();
    expect(needOf("me tomaron la presion arterial")).toBeUndefined();
  });
});

describe("conversaciones del 30-nov y 01-dic", () => {
  it.each(["tp", "TP", "precio de la TP", "protrombina", "tp e inr"])("«%s» → el tiempo de protrombina, sin ofrecer el Factor II", async (text) => {
    const result = await run(text);
    expect(result.quoted).toEqual(["TIEMPO DE PROTROMBINA + INR"]);
    expect(result.offered).toEqual([]);
  });
  it("quien pide el Factor II lo recibe", async () => {
    expect((await run("factor ii protrombina")).quoted).toEqual(["Factor II (protrombina)"]);
  });
  it("varias llamadas a quote_studies en un turno se unen en una (un solo total, un solo aviso de la doctora)", () => {
    const calls = [
      { tool: "lab_info", input: { text: "horario" } },
      { tool: "quote_studies", input: { studies: ["pcr para sifilis"], guesses: [{ written: "elisas", guess: "sifilis igg" }] } },
      { tool: "quote_studies", input: { studies: ["elisas para sifilis"] } }
    ] as ToolCall[];
    expect(mergeQuoteCalls(calls)).toEqual([
      { tool: "lab_info", input: { text: "horario" } },
      { tool: "quote_studies", input: { studies: ["pcr para sifilis", "elisas para sifilis"], guesses: [{ written: "elisas", guess: "sifilis igg" }] } }
    ]);
    const single = [{ tool: "quote_studies", input: { studies: ["tp"] } }] as ToolCall[];
    expect(mergeQuoteCalls(single)).toEqual(single);
  });
});

describe("«¿cuánto demora en salir los resultados?» de un estudio se responde con el tiempo del catálogo", () => {
  const utter = (text: string): Utterance[] => [{ text, topic: "INFO_REQUEST" } as Utterance];
  const quoteCall: ToolCall = { tool: "quote_studies", input: { studies: ["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"] } } as ToolCall;
  it.each([
    "La cuantitativa cuánto tiempo demora en salir los resultados?",
    "en cuanto tiempo salen los resultados del hemograma",
    "cuanto tarda el resultado de la glucosa?",
    "que tiempo demora la cuantitativa"
  ])("«%s»: no se bloquea la cotización", (text) => {
    expect(asksStudyTurnaround(text)).toBe(true);
    expect(filterAdministrativeQuoteCalls([quoteCall], utter(text))).toEqual({ calls: [quoteCall], suppressed: false });
  });
  it.each([
    "ya salieron mis resultados?",
    "cuanto demora mi resultado? me hice ayer la glucosa",
    "todavia no estan listos los resultados, cuanto tarda?",
    "pasame el enlace de los resultados"
  ])("«%s»: son SUS resultados, sigue sin cotizar", (text) => {
    expect(filterAdministrativeQuoteCalls([quoteCall], utter(text)).suppressed).toBe(true);
  });
  it("la cotización trae el tiempo de entrega para que el agente lo diga en una frase", async () => {
    const result = await run("BETA HCG-CUANTITATIVA (FIA Fluorescencia)");
    expect(result.quoted).toEqual(["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]);
    expect(result.facts).toContain("BETA HCG-CUANTITATIVA (FIA Fluorescencia): 1 hora");
    expect(result.facts).toContain("nunca digas que no tienes el tiempo de entrega");
  });
});
