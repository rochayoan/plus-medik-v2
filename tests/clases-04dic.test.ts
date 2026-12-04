import { describe, expect, it } from "vitest";
import type { AgentModel, RecentEntry } from "../src/agent/contracts.js";
import { isAutoResponder } from "../src/agent/courtesy.js";
import { applyOptionChoice, chosenOptions } from "../src/agent/option-choice.js";
import { runAgentTurn } from "../src/agent/pipeline.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { answerFromBusinessData } from "../src/business-answers.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { needOf } from "../src/study-needs.js";
import type { CatalogStudy } from "../src/types.js";
import { isAllowedPhone, isSilencedPhone } from "../src/whatsapp-quote.js";

let id = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({
    id: `s04_${++id}`,
    code: null,
    name,
    normalizedName: normalizeStudyKey(name),
    normalizedAliases: aliases.map(normalizeStudyKey),
    priceBs,
    active: true,
    category: null,
    sampleType: null,
    turnaroundText: "En el día",
    preparationText: null
  }) as unknown as CatalogStudy;

const CATALOG = [
  study("PROCALCITONINA (FIA Fluorescencia)", 220),
  study("PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)", 40),
  study("PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)", 90),
  study("HEMOCULTIVO ADULTO - PEDIATRICO SIMPLE - CONVENCIONAL", 160),
  study("HISTOPLASMA", 180),
  study("CULTIVO DE SECRECION VAGINAL - CONVENCIONAL", 90),
  study("PSA TOTAL (ECLIA)", 110),
  study("PANEL qPCR 12 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL", 650),
  study("PANEL qPCR 17 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL", 850)
];

describe("1. Lista de números silenciados (SILENCED_PHONES)", () => {
  it("silencia números de aliados/personal sin afectar a otros contactos", () => {
    const silenced = "59170011122, +591 70033344";
    expect(isSilencedPhone("59170011122", silenced)).toBe(true);
    expect(isSilencedPhone("+591 70033344", silenced)).toBe(true);
    expect(isSilencedPhone("59170099999", silenced)).toBe(false);
    expect(isSilencedPhone("59170011122", undefined)).toBe(false);
    expect(isAllowedPhone("59170011122", undefined)).toBe(true);
  });
});

describe("2. Contestadores automáticos de otras empresas → silencio", () => {
  it("reconoce mensajes de bots/contestadores y no confunde consultas de pacientes", () => {
    expect(isAutoResponder("Gracias por comunicarte con Empresa X. Nuestro horario de atención es de 8:00 a 18:00.")).toBe(true);
    expect(isAutoResponder("Mensaje automático: en este momento no podemos atenderte, nos comunicaremos contigo a la brevedad.")).toBe(true);
    expect(isAutoResponder("Bienvenido a Clínica Y, selecciona una opción: 1. Citas 2. Resultados")).toBe(true);
    expect(isAutoResponder("Hola, ¿cuál es su horario de atención?")).toBe(false);
    expect(isAutoResponder("Gracias, ¿me cotiza un hemograma?")).toBe(false);
  });

  it("runAgentTurn calla ante contestador automático sin llamar al modelo", async () => {
    let called = false;
    const model: AgentModel = {
      async plan() { called = true; return { toolCalls: [] }; },
      async respond() { called = true; return { text: "hola" }; }
    };
    const decision = await runAgentTurn(
      { model, tools: { list: () => [], run: async () => ({}) } as never },
      { utterances: [{ topic: "OTHER_LAB", text: "Gracias por comunicarte con Farmacia Z, te responderemos a la brevedad." }] }
    );
    expect(decision.status).toBe("SILENT");
    expect(called).toBe(false);
  });
});

describe("3. Falso enrutamiento a resultados por «resultado»", () => {
  it("no pide datos del paciente en preguntas de confianza, destinatario o tiempo de entrega", () => {
    expect(routeResultsMessage("¿sus resultados son de confianza?")).toBe("NORMAL");
    expect(routeResultsMessage("gracias, los estudios son para él")).toBe("NORMAL");
    expect(routeResultsMessage("¿realizan lipoproteína A? ¿en cuánto tiempo salen los resultados?")).toBe("NORMAL");
    expect(routeResultsMessage("¿me dicen en cuánto tiempo salen los resultados de glucosa?")).toBe("NORMAL");
  });

  it("sigue pidiendo datos cuando pregunta por SU resultado ya realizado", () => {
    expect(routeResultsMessage("quiero consultar mis resultados")).toBe("READY_CHECK");
    expect(routeResultsMessage("¿ya salieron mis estudios que me hice ayer?")).toBe("READY_CHECK");
  });
});

describe("4. «sí, creo que es la última» no suma otra opción; «la cuanti» no elige semicuantitativa", () => {
  const pcrOffer = [
    "1. 🧪 PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO) — Bs 40",
    "2. 🧪 PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia) — Bs 90"
  ].join("\n");
  const recent: RecentEntry[] = [
    { from: "ASSISTANT", text: `🩺 *PlusMedik* · Tu cotización\n🧪 HEMOGRAMA — Bs 50\n💰 *Total de los estudios cotizados: Bs 50*\n\n➕ *También suelen pedirse*:\n${pcrOffer}` }
  ];

  it("«sí, creo que es la última» no elige ninguna opción; «la última porfa» sí", () => {
    const offer = { options: [{ n: 1, name: "PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)" }, { n: 2, name: "PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)" }], quoted: ["HEMOGRAMA"] };
    expect(chosenOptions("sí, creo que es la última", offer)).toEqual([]);
    expect(chosenOptions("la última porfa", offer)).toEqual([2]);

    const guarded = applyOptionChoice([], "sí, creo que es la última", recent);
    expect(guarded.picked).toEqual([]);
  });

  it("«la cuanti» elige la cuantitativa (2) y nunca la semicuantitativa (1)", () => {
    const offer = { options: [{ n: 1, name: "PROTEINA C REACTIVA (PCR SEMI CUANTITATIVO)" }, { n: 2, name: "PROTEINA C REACTIVA (PCR CUANTITATIVO) (FIA Fluorescencia)" }], quoted: [] };
    expect(chosenOptions("la cuanti", offer)).toEqual([2]);
  });
});

describe("5. Estudios: PCT, hemocultivo antibiograma, histoplasmosis, CSV, ecografía de próstata y panel 14 patógenos", () => {
  const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });

  it("cotiza PCT, histoplasmosis, CSV y hemocultivo antibiograma", async () => {
    for (const [query, expected] of [
      ["pct", "PROCALCITONINA"],
      ["histoplasmosis", "HISTOPLASMA"],
      ["csv", "CULTIVO DE SECRECION VAGINAL"],
      ["hemocultivo antibiograma", "HEMOCULTIVO ADULTO"]
    ] as const) {
      const res = (await tool.run({ studies: [query] } as never, { now: new Date(), patientText: query } as never)) as { blocks?: string[] };
      expect((res.blocks ?? []).join("\n")).toContain(expected);
    }
  });

  it("«¿hacen ecografía de próstata?» no dispara necesidad de próstata ni cotiza PSA", () => {
    expect(needOf("¿hacen ecografía de próstata?")).toBeUndefined();
  });

  it("«panel de 14 patógenos» no cotiza en silencio el de 12 patógenos", async () => {
    const res = (await tool.run({ studies: ["panel de 14 patógenos"] } as never, { now: new Date(), patientText: "panel de 14 patógenos" } as never)) as { blocks?: string[] };
    const text = (res.blocks ?? []).join("\n");
    expect(text).not.toContain("Tu cotización");
  });
});

describe("6. «¿Cuál es el horario para la toma de muestras?» responde con las 24 horas", () => {
  it("answerFromBusinessData cubre SAMPLE_COLLECTION con el horario general de 24 horas", () => {
    const answer = answerFromBusinessData("¿Cuál es el horario para la toma de muestras?", new Date("2026-12-04T12:00:00Z"));
    expect(answer?.status).toBe("ANSWERED");
    expect(answer?.body).toContain("24 horas");
  });
});
