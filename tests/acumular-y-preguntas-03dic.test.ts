import { describe, expect, it } from "vitest";
import { addToPreviousQuote, applyOptionChoice, isOptionQuestion } from "../src/agent/option-choice.js";
import { isSocialChitChat, runAgentTurn } from "../src/agent/pipeline.js";
import type { AgentModel, RecentEntry, ToolCall } from "../src/agent/contracts.js";
import { directQuoteNeed } from "../src/study-needs.js";

// Pendientes que ya fallaban en main antes del PR #96 (Codex, 03-dic): acumular un estudio, otra forma de preguntar el tiempo de una opción, una necesidad dicha como pregunta y la charla fuera de tema.

const cotizacion = (lineas: string[], total: number) =>
  ["Claro, te dejo el detalle.", "", "🩺 *PlusMedik* · Tu cotización", ...lineas, `💰 *Total de los estudios cotizados: Bs ${total}*`].join("\n");
const conHemograma: RecentEntry[] = [
  { from: "PATIENT", text: "¿Me puede enviar por aquí el precio del hemograma, porfa?" },
  { from: "ASSISTANT", text: cotizacion(["🩸 HEMOGRAMA COMPLETO AUTOMATIZADO — Bs 45 (entrega: 2 horas)"], 45) }
];
const pide = (studies: string[]): ToolCall[] => [{ tool: "quote_studies", input: { studies } }];
const estudios = (calls: ToolCall[]) => (calls.find((call) => call.tool === "quote_studies")?.input as { studies: string[] } | undefined)?.studies ?? [];

describe("C19: agregar un estudio a la cotización vigente", () => {
  it("«también», «agrégame», «súmale», «además» suman lo nuevo a lo ya cotizado", () => {
    for (const texto of ["y el de glucosa también", "agrégame la glucosa", "súmale glucosa porfa", "además la glucosa", "y tb glucosa"]) {
      const out = addToPreviousQuote(pide(["glucosa"]), texto, conHemograma);
      expect(out.changed, texto).toBe(true);
      expect(estudios(out.calls), texto).toEqual(["HEMOGRAMA COMPLETO AUTOMATIZADO", "glucosa"]);
    }
  });

  it("no suma si reemplaza o quita, si no hay cotización antes, o si el modelo ya repitió lo anterior", () => {
    for (const texto of ["solo la glucosa también", "en vez del hemograma la glucosa", "cambia el hemograma por glucosa", "quita el hemograma y agrega glucosa", "mejor la glucosa"]) {
      expect(addToPreviousQuote(pide(["glucosa"]), texto, conHemograma).changed, texto).toBe(false);
    }
    expect(addToPreviousQuote(pide(["glucosa"]), "¿cuánto cuesta la glucosa?", conHemograma).changed).toBe(false);
    expect(addToPreviousQuote(pide(["glucosa"]), "y la glucosa también", []).changed).toBe(false);
    expect(addToPreviousQuote(pide(["HEMOGRAMA COMPLETO AUTOMATIZADO", "glucosa"]), "y glucosa también", conHemograma).changed).toBe(false);
    expect(addToPreviousQuote([], "también quería saber el horario", conHemograma).changed).toBe(false);
  });

  it("«tb igg» es tuberculosis, no «también»", () => {
    expect(addToPreviousQuote(pide(["tuberculosis igg"]), "tb igg", conHemograma).changed).toBe(false);
  });
});

describe("C1: otras formas de preguntar el tiempo de una opción no la suman", () => {
  const oferta = [
    "Claro, te dejo el detalle.", "", "🩺 *PlusMedik* · Tu cotización",
    "🤰 HCG SUB UNIDAD BETA-CUALITATIVA (HCG) — Bs 40 (entrega: 30 minutos)",
    "💰 *Total de los estudios cotizados: Bs 40*", "", "➕ *También suelen pedirse*:",
    "1. 🧪 BETA HCG-CUANTITATIVA (FIA Fluorescencia) — Bs 130 (entrega: 1 hora)",
    "¿Agrego alguno? Responde con el número o el nombre."
  ].join("\n");
  const recent: RecentEntry[] = [{ from: "PATIENT", text: "prueba de embarazo" }, { from: "ASSISTANT", text: oferta }];

  it("es solo pregunta", () => {
    for (const texto of ["y la cuantitativa, ¿sale el mismo día?", "la cuantitativa sale hoy?", "¿y la 1 para cuándo está?", "la cuantitativa ¿cuántas horas?", "¿la cuantitativa tarda mucho?"]) expect(isOptionQuestion(texto), texto).toBe(true);
    const out = applyOptionChoice(pide(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", "BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]), "y la cuantitativa, ¿sale el mismo día?", recent);
    expect(out.questionOnly).toBe(true);
    expect(estudios(out.calls)).toEqual(["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]);
  });

  it("después de preguntar por la opción, «ok agrégala» la suma a lo YA cotizado (no la deja sola)", () => {
    // Respuesta real del simulador (03-dic): muestra solo la opción por la que preguntó, con su total.
    const vista = ["La cuantitativa demora una hora en entregarse. ¿Quieres que la agregue a la cotización?", "", "🤰 BETA HCG-CUANTITATIVA (FIA Fluorescencia) — Bs 130 (entrega: 1 hora)", "💰 *Total de los estudios cotizados: Bs 130*"].join("\n");
    const conPregunta: RecentEntry[] = [...recent, { from: "PATIENT", text: "la cuantitativa, ¿cuánto demora?" }, { from: "ASSISTANT", text: vista }];
    const out = applyOptionChoice(pide(["BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]), "ok agrégala", conPregunta);
    expect(estudios(out.calls)).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", "BETA HCG-CUANTITATIVA (FIA Fluorescencia)"]);
    // Y si en vez de elegir suma otro estudio, se suma a la cotización vigente (la prueba rápida), no a la vista de la opción.
    const otro = addToPreviousQuote(pide(["glucosa"]), "y la glucosa también", conPregunta);
    expect(estudios(otro.calls)).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", "glucosa"]);
  });

  it("si además pide agregarla, se suma", () => {
    for (const texto of ["sí, agrégala también, ¿sale el mismo día?", "la cuantitativa también, ¿cuánto sale en total?"]) expect(isOptionQuestion(texto), texto).toBe(false);
  });
});

describe("C18: una necesidad dicha como pregunta se cotiza directo", () => {
  it("con «me corresponde», «me conviene», «debo hacerme», «qué examen»", () => {
    for (const texto of ["tengo diabetes, qué estudio me corresponde", "qué estudio me corresponde para la diabetes", "tengo diabetes, qué examen me conviene", "qué prueba debo hacerme para la tiroides", "tengo diabetes"]) {
      expect(directQuoteNeed(texto), texto).toBeDefined();
    }
  });

  it("si nombra otro estudio o hace otra pregunta, decide el modelo", () => {
    expect(directQuoteNeed("tengo diabetes, cuánto cuesta la hemoglobina glicosilada")).toBeUndefined();
    expect(directQuoteNeed("tengo diabetes, puedo tomar mi pastilla antes del examen")).toBeUndefined();
    expect(directQuoteNeed("tengo diabetes y me duele el pecho")).toBeUndefined();
  });
});

describe("C14: charla con risa o emojis y la conversación cerrada no se contesta", () => {
  it("reconoce la charla social", () => {
    expect(isSocialChitChat("No me gusta mi cara 😂")).toBe(true);
    expect(isSocialChitChat("jajaja que lindo")).toBe(true);
    expect(isSocialChitChat("😂😂")).toBe(true);
  });

  it("no es charla: preguntas, mensajes largos o sin risa", () => {
    expect(isSocialChitChat("jaja ¿y cuánto cuesta?")).toBe(false);
    expect(isSocialChitChat("No me gusta mi cara")).toBe(false);
    expect(isSocialChitChat("jaja " + "palabra ".repeat(12))).toBe(false);
  });

  const modelo = (llamado: { plan: boolean }): AgentModel => ({
    async plan() { llamado.plan = true; return { toolCalls: [] }; },
    async respond() { return { text: "¡Jaja! ¿Quieres que te cotice algo?" }; }
  });
  const deps = (model: AgentModel) => ({ model, tools: { list: () => [], run: async () => ({}) } as never });

  it("con la conversación cerrada, calla", async () => {
    const decision = await runAgentTurn(deps(modelo({ plan: false })), {
      utterances: [{ topic: "OTHER", text: "No me gusta mi cara 😂" }],
      recent: [{ from: "PATIENT", text: "gracias" }, { from: "ASSISTANT", text: "Con gusto, estamos para ayudarte." }]
    });
    expect(decision.status).toBe("SILENT");
  });

  it("calla aunque el modelo quiera derivarla a una persona; pedir una persona sí se respeta", async () => {
    const derivador: AgentModel = { async plan() { return { toolCalls: [], handoff: "OUT_OF_SCOPE" }; }, async respond() { return { text: "Una persona te atenderá." }; } };
    const cerrada: RecentEntry[] = [{ from: "PATIENT", text: "gracias" }, { from: "ASSISTANT", text: "Con gusto, estamos para ayudarte." }];
    expect((await runAgentTurn(deps(derivador), { utterances: [{ topic: "OTHER", text: "No me gusta mi cara 😂" }], recent: cerrada })).status).toBe("SILENT");
    expect(isSocialChitChat("jaja quiero hablar con una persona")).toBe(false);
    expect(isSocialChitChat("jaja me duele mucho")).toBe(false);
  });

  it("un «gracias» después de una cotización con opciones la cierra: el chiste siguiente no se contesta", async () => {
    const conOpciones = [
      "Claro, te dejo el detalle.", "", "🩺 *PlusMedik* · Tu cotización", "🍬 GLUCOSA — Bs 30 (entrega: 2 horas)", "💰 *Total de los estudios cotizados: Bs 30*", "",
      "➕ *También suelen pedirse*:", "1. 🧪 HEMOGLOBINA GLICOSILADA — Bs 90 (entrega: 1 día)", "¿Agrego alguno? Responde con el número o el nombre."
    ].join("\n");
    const recent: RecentEntry[] = [{ from: "PATIENT", text: "cotízame la glucosa" }, { from: "ASSISTANT", text: conOpciones }, { from: "PATIENT", text: "gracias" }];
    expect((await runAgentTurn(deps(modelo({ plan: false })), { utterances: [{ topic: "OTHER", text: "No me gusta mi cara 😂" }], recent })).status).toBe("SILENT");
    // Sin el «gracias», las opciones siguen pendientes y se responde.
    expect((await runAgentTurn(deps(modelo({ plan: false })), { utterances: [{ topic: "OTHER", text: "No me gusta mi cara 😂" }], recent: recent.slice(0, 2) })).status).not.toBe("SILENT");
  });

  it("con algo pendiente (el agente acaba de preguntar), responde", async () => {
    const decision = await runAgentTurn(deps(modelo({ plan: false })), {
      utterances: [{ topic: "OTHER", text: "jajaja no sé 😂" }],
      recent: [{ from: "PATIENT", text: "prueba de embarazo" }, { from: "ASSISTANT", text: "¿Quieres que te agregue la cuantitativa?" }]
    });
    expect(decision.status).not.toBe("SILENT");
  });
});
