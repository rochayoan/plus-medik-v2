import { describe, expect, it } from "vitest";
import { applyOptionChoice, isOptionQuestion } from "../src/agent/option-choice.js";
import { isAlliedLabMessage, runAgentTurn } from "../src/agent/pipeline.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import type { AgentModel, RecentEntry, ToolCall } from "../src/agent/contracts.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { combinedStudyFor } from "../src/mention-cleanup.js";
import { routeResultsMessage } from "../src/results-silence.js";
import type { CatalogStudy } from "../src/types.js";

let n = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({ id: `d${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: "2 horas", preparationText: null }) as unknown as CatalogStudy;

const CATALOG = [
  study("HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 40),
  study("BETA HCG CUANTITATIVA", 130),
  study("ANTIGENO SARS-COV-2", 90, ["covid", "covid 19"]),
  study("INFLUENZA A/B + COVID 19 + SINCITIAL", 180),
  study("PANEL RESPIRATORIO 20 PATOGENOS (INFLUENZA A/B + COVID 19 + SINCITIAL + OTROS)", 850),
  study("HEMOGRAMA COMPLETO", 50),
  study("GLUCOSA", 25),
  study("CREATININA", 30)
];

describe("C1: preguntar por una opción no la suma a la cotización", () => {
  const offerMessage = [
    "Claro, te dejo el detalle.",
    "",
    "🩺 *PlusMedik* · Tu cotización",
    "🤰 HCG SUB UNIDAD BETA-CUALITATIVA (HCG) — Bs 40 (entrega: 2 horas)",
    "💰 *Total de los estudios cotizados: Bs 40*",
    "",
    "➕ *También suelen pedirse*:",
    "1. 🧪 BETA HCG CUANTITATIVA — Bs 130 (entrega: en el día)",
    "¿Agrego alguno? Responde con el número o el nombre."
  ].join("\n");
  const recent: RecentEntry[] = [{ from: "PATIENT", text: "prueba de embarazo" }, { from: "ASSISTANT", text: offerMessage }];
  const modelAddsOption: ToolCall[] = [{ tool: "quote_studies", input: { studies: ["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", "BETA HCG CUANTITATIVA"] } }];

  it("detecta preguntas informativas y las distingue de pedidos de agregar", () => {
    expect(isOptionQuestion("La cuantitativa, ¿cuánto demora?")).toBe(true);
    expect(isOptionQuestion("¿Qué incluye la 1?")).toBe(true);
    expect(isOptionQuestion("¿Cuál es el precio de la cuantitativa?")).toBe(true);
    expect(isOptionQuestion("agrégame la cuantitativa")).toBe(false);
    expect(isOptionQuestion("quiero la 1, ¿cuánto demora?")).toBe(false);
  });

  it("«La cuantitativa, ¿cuánto demora?» consulta esa opción sola sin sumarla a la cotización previa", () => {
    const result = applyOptionChoice(modelAddsOption, "La cuantitativa, ¿cuánto demora?", recent);
    expect(result.questionOnly).toBe(true);
    expect(result.picked).toEqual(["BETA HCG CUANTITATIVA"]);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["BETA HCG CUANTITATIVA"]);
  });

  it("«agrégame la cuantitativa» sí la suma a la cotización previa", () => {
    const result = applyOptionChoice([], "agrégame la cuantitativa", recent);
    expect(result.questionOnly).toBe(false);
    expect((result.calls[0]!.input as { studies: string[] }).studies).toEqual(["HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", "BETA HCG CUANTITATIVA"]);
  });
});

describe("C2: su resultado nombrando un estudio va al camino de resultados", () => {
  it("«Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio» → READY_CHECK", () => {
    expect(routeResultsMessage("Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio")).toBe("READY_CHECK");
    expect(routeResultsMessage("mándamelo por aquí porfa")).toBe("READY_CHECK");
    expect(routeResultsMessage("envíamelo por whatsapp")).toBe("READY_CHECK");
  });

  it("pedir precios o envío de muestra por este medio sigue en flujo NORMAL", () => {
    expect(routeResultsMessage("¿me puede enviar los precios por este medio?")).toBe("NORMAL");
    expect(routeResultsMessage("¿puedo enviar mi muestra por este medio?")).toBe("NORMAL");
  });
});

describe("C3: formatos de derivación y laboratorios aliados → ALLIED_LAB (silencio)", () => {
  it("detecta fichas de derivación de muestras y pedidos de tarifa/ciudad aliada", () => {
    expect(isAlliedLabMessage("Le voy a enviar una muestra\nFECHA DE RECEPCIÓN: 02/12\nCÓDIGO: 123\nANÁLISIS: TSH")).toBe(true);
    expect(isAlliedLabMessage("Precio Madrid porfa")).toBe(true);
    expect(isAlliedLabMessage("¿Cuánto cuesta una glucosa?")).toBe(false);
    expect(isAlliedLabMessage("¿Puedo enviar mi muestra de orina?")).toBe(false);
  });

  it("runAgentTurn calla siempre y registra ALLIED_LAB sin llamar al modelo", async () => {
    let modelCalled = false;
    let handoffReason: string | undefined;
    const model: AgentModel = {
      async plan() { modelCalled = true; return { toolCalls: [] }; },
      async respond() { modelCalled = true; return { text: "hola" }; }
    };
    const decision = await runAgentTurn(
      {
        model,
        tools: { list: () => [], run: async () => ({}) } as never,
        handoff: async (reason) => { handoffReason = reason; return true; }
      },
      {
        utterances: [{ topic: "OTHER_LAB", text: "Le voy a enviar una muestra\nFECHA DE RECEPCIÓN: 02/12\nCÓDIGO: 123\nANÁLISIS: TSH" }],
        capabilities: { handoff: true, quote: true }
      }
    );
    expect(decision.status).toBe("SILENT");
    expect(decision.handoffRequested).toBe(true);
    expect(decision.handoffRegistered).toBe(true);
    expect(handoffReason).toBe("ALLIED_LAB");
    expect(modelCalled).toBe(false);
  });
});

describe("C5: prueba combinada que cubre todos los componentes nombrados (la más barata)", () => {
  const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });
  const names = (refs: string[]) => refs.map((ref) => CATALOG.find((item) => item.id === ref.split(":")[1])!.name).sort();

  it("«Panel respiratorio para influenza, covid y sincitial» → INFLUENZA A/B + COVID 19 + SINCITIAL (Bs 180)", async () => {
    const match = combinedStudyFor("Panel respiratorio para influenza, covid y sincitial", CATALOG);
    expect(match?.name).toBe("INFLUENZA A/B + COVID 19 + SINCITIAL");

    const result = (await tool.run({ studies: ["Panel respiratorio para influenza, covid y sincitial"] } as never, { now: new Date(), patientText: "Panel respiratorio para influenza, covid y sincitial" } as never)) as { facts?: Array<{ text: string; refs: string[] }>; blocks?: string[] };
    const quoted = names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []);
    expect(quoted).toEqual(["INFLUENZA A/B + COVID 19 + SINCITIAL"]);
    expect((result.blocks ?? []).join("\n")).toContain("Bs 180");
  });

  it("estudios independientes («hemograma, glucosa y creatinina») no se fusionan", async () => {
    expect(combinedStudyFor("hemograma, glucosa y creatinina", CATALOG)).toBeUndefined();
    const result = (await tool.run({ studies: ["hemograma, glucosa y creatinina"] } as never, { now: new Date(), patientText: "hemograma, glucosa y creatinina" } as never)) as { facts?: Array<{ text: string; refs: string[] }> };
    const quoted = names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []);
    expect(quoted).toEqual(["CREATININA", "GLUCOSA", "HEMOGRAMA COMPLETO"]);
  });
});

import { filterAdministrativeQuoteCalls } from "../src/agent/intent-guard.js";
import { isOnlyMethod, withoutSampleSite } from "../src/mention-cleanup.js";
import { resultsStageOf } from "../src/results-silence.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import { needOf } from "../src/study-needs.js";
import { synonymsOf } from "../src/study-synonyms.js";

describe("C4: mensajes partidos con método/clase suelta + estudio en líneas separadas", () => {
  it("«Eliza igg y Igm me dice su costo» es solo método/clase y completa «Hepatitis» + «B»", () => {
    expect(isOnlyMethod("Eliza igg y Igm me dice su costo")).toBe(true);
    expect(splitStudyMentions("Eliza igg y Igm me dice su costo\nHepatitis\nB")).toEqual(["hepatitis b igg elisa", "hepatitis b igm elisa"]);
    expect(splitStudyMentions("Hepatitis\nB")).toEqual(["hepatitis b"]);
  });
});

describe("C6: abreviaturas con clase («solo la tb IgG y IgM»)", () => {
  it("expande tb → tuberculosis y conserva las clases", () => {
    expect(synonymsOf("tb")).toContain("tuberculosis");
    expect(splitStudyMentions("solo la tb IgG y IgM")).toEqual(["tuberculosis igg", "tuberculosis igm"]);
  });
});

describe("C7: tolera erratas en sitio («del área ungeal») y disparadores de necesidades («helicobacter pilori»)", () => {
  it("limpia «del área ungeal» y detecta «helicobacter pilori» como necesidad", () => {
    expect(withoutSampleSite("cultivo micologico del area ungeal", CATALOG)).toBe("cultivo micologico");
    expect(needOf("helicobacter pilori")?.quote).toContain("HELICOBACTER PYLORI (prueba rapida en heces)");
  });
});

describe("C8: «¿Puedo pasar hoy a recoger?» tras el aviso de listo", () => {
  it("reconoce variaciones de aviso de listo del personal y enruta «puedo pasar hoy a recoger» a OFFICE_HOURS", () => {
    expect(resultsStageOf([{ from: "STAFF", text: "Buenas tardes, su resultado ya está listo, puede pasar a recoger" }])).toBe("THANKED");
    expect(routeResultsMessage("¿Puedo pasar hoy a recoger?")).toBe("OFFICE_HOURS");
  });
});

describe("C9: preparación del catálogo siempre adjunta en la cotización del agente", () => {
  it("adjunta preparationText en blocks y facts cuando el estudio cotizado la tiene", async () => {
    const prepStudy = { ...study("CURVA DE TOLERANCIA A LA GLUCOSA", 120), preparationText: "Ayuno de 8 a 12 horas; traer 3 horas disponibles." };
    const tool = quoteStudiesTool({ loadCatalog: async () => [prepStudy] });
    const result = (await tool.run({ studies: ["curva de tolerancia a la glucosa"] } as never, { now: new Date(), patientText: "curva de tolerancia a la glucosa" } as never)) as { blocks?: string[]; facts?: Array<{ text: string; refs: string[] }> };
    expect((result.blocks ?? []).join("\n")).toContain("Ayuno de 8 a 12 horas");
    expect(result.facts?.some((fact) => fact.refs.some((ref) => ref.startsWith("preparation:")))).toBe(true);
  });
});

describe("C10: envío de muestra con número de orden no cotiza", () => {
  it("suprime quote_studies si ya tiene orden con número y pregunta por enviar muestra", () => {
    const guarded = filterAdministrativeQuoteCalls(
      [{ tool: "quote_studies", input: { studies: ["urocultivo"] } }],
      [{ topic: "OTHER_LAB", text: "Puedo enviar mi muestra con moto? orden 12345, urocultivo" }]
    );
    expect(guarded.suppressed).toBe(true);
    expect(guarded.calls).toEqual([]);
  });
});

describe("C11: un panel nunca por parecido si existe un estudio suelto con esa palabra", () => {
  it("«¿Cuánto me sale la toxina?» excluye paneles cuando hay estudio suelto de toxina", async () => {
    const cat = [
      study("CLOSTRIDIUM DIFFICILE TOXINA A Y B", 180),
      study("PANEL GASTROINTESTINAL TOXINA VIRAL", 1300)
    ];
    const tool = quoteStudiesTool({ loadCatalog: async () => cat });
    const result = (await tool.run({ studies: ["toxina"] } as never, { now: new Date(), patientText: "¿Cuánto me sale la toxina?" } as never)) as { blocks?: string[] };
    const text = (result.blocks ?? []).join("\n");
    expect(text).toContain("CLOSTRIDIUM DIFFICILE TOXINA A Y B");
    expect(text).not.toContain("PANEL GASTROINTESTINAL");
  });
});

describe("C14: silencio fuera de tema aun con historial si no hay nada pendiente", () => {
  it("calla con plan.silent=true y topic=OTHER cuando el historial ya quedó cerrado", async () => {
    const model: AgentModel = {
      async plan() { return { toolCalls: [], silent: true }; },
      async respond() { return { text: "hola" }; }
    };
    const decision = await runAgentTurn(
      { model, tools: { list: () => [], run: async () => ({}) } as never },
      {
        utterances: [{ topic: "OTHER", text: "No me gusta mi cara 😂" }],
        recent: [{ from: "PATIENT", text: "gracias" }, { from: "ASSISTANT", text: "Con gusto, estamos para ayudarte." }]
      }
    );
    expect(decision.status).toBe("SILENT");
  });
});
