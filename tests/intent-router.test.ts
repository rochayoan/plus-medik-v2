import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AT_DOOR_MESSAGE } from "../src/at-door.js";
import { needOf } from "../src/study-needs.js";
import { HOME_VISIT_THANKS } from "../src/home-visit.js";
import { RESULT_CORRECTION_MESSAGE } from "../src/result-correction.js";
import { classifyIntents, mergeUnansweredTexts } from "../src/agent/intent-router.js";
import { resolveIntentRouterMode } from "../src/intent-router-config.js";
import { createIntentHandlerRegistry, executeRoutedIntents } from "../src/agent/intent-handlers.js";
import type { AgentClient } from "../src/agent/openai.js";
import { createToolRegistry } from "../src/agent/tools.js";
import { createTraceCollector } from "../src/trace.js";

function mockClient(replyText: string): AgentClient {
  return {
    async run() {
      return {
        text: replyText,
        usage: { inputTokens: 120, outputTokens: 45, reasoningTokens: 0 }
      };
    }
  };
}

describe("intent-router", () => {
  it("resolves PLUSMEDIK_INTENT_ROUTER mode safely", () => {
    expect(resolveIntentRouterMode({})).toBe("off");
    expect(resolveIntentRouterMode({ PLUSMEDIK_INTENT_ROUTER: "shadow" })).toBe("shadow");
    expect(resolveIntentRouterMode({ PLUSMEDIK_INTENT_ROUTER: " ON " })).toBe("on");
    expect(resolveIntentRouterMode({ PLUSMEDIK_INTENT_ROUTER: "typo" })).toBe("off");
  });

  it("classifies multiple intents with subAction and guesses and records trace events", async () => {
    const events: unknown[] = [];
    const trace = createTraceCollector({
      contactPhone: "59170000001",
      sink: { async write({ events: batch }) { events.push(...batch); } }
    });

    const client = mockClient(
      JSON.stringify({
        intents: [
          {
            intent: "QUOTE_STUDIES",
            subAction: "DEFAULT",
            confidence: 0.96,
            studies: ["hgc"],
            guesses: [{ written: "hgc", guess: "beta hcg" }],
            question: "cotizar hgc"
          },
          {
            intent: "BRANCH_HOURS",
            subAction: "DEFAULT",
            confidence: 0.92,
            studies: [],
            guesses: [],
            question: "si atienden hoy y horario"
          }
        ],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Pide cotizar hgc y pregunta horario de atención."
      })
    );

    const res = await classifyIntents({
      client,
      input: { texts: ["hola quiero cotizar hgc y saber si atienden hoy, pago por QR"] },
      trace
    });

    expect(res.error).toBeUndefined();
    expect(res.intents).toHaveLength(2);
    expect(res.intents.map((i) => i.intent)).toEqual(["QUOTE_STUDIES", "BRANCH_HOURS"]);
    expect(res.intents[0]?.guesses).toEqual([{ written: "hgc", guess: "beta hcg" }]);
    expect(trace.events().map((e) => e.event)).toEqual(["ROUTER_START", "ROUTER_CLASSIFIED"]);
  });

  it("reports explicit error when router returns invalid JSON", async () => {
    const res = await classifyIntents({
      client: mockClient("not-json"),
      input: { texts: ["hola"] }
    });

    expect(res.error).toBe("INVALID_JSON");
    expect(res.intents[0]?.intent).toBe("OTHER_INFO");
  });

  it("merges unanswered consecutive patient messages within 3 minutes without duplicating", () => {
    const now = new Date("2026-12-09T20:35:00Z");
    const recent = [
      { from: "PATIENT" as const, text: "Mensaje viejo", at: "2026-12-09T20:00:00Z" },
      { from: "ASSISTANT" as const, text: "Respuesta previa", at: "2026-12-09T20:01:00Z" },
      { from: "PATIENT" as const, text: "Quiero cotizar hemograma", at: "2026-12-09T20:34:45Z" },
      { from: "PATIENT" as const, text: "y también glucosa", at: "2026-12-09T20:34:52Z" }
    ];

    const merged = mergeUnansweredTexts(["y también glucosa", "y creatinina"], recent, now);
    expect(merged.mergedCount).toBe(1);
    expect(merged.texts).toEqual(["Quiero cotizar hemograma", "y también glucosa", "y creatinina"]);
  });
});

describe("intent-handlers", () => {
  it("extracts quotedStudyIds, passes guesses, triggers STUDY_TO_CONFIRM, and composes BRANCH_HOURS", async () => {
    const seenQuoteInput = vi.fn();
    const handoff = vi.fn(async () => true);
    const tools = createToolRegistry([
      {
        name: "quote_studies",
        description: "Cotiza estudios",
        readOnly: true,
        input: z.object({
          studies: z.array(z.string()),
          guesses: z.array(z.object({ written: z.string(), guess: z.string() })).optional()
        }),
        async run(input) {
          seenQuoteInput(input);
          return {
            facts: [{ source: "QUOTE_ENGINE", text: "Hemograma completo", refs: ["study:st-101"] }],
            blocks: ["• Hemograma completo: Bs 80", "👩‍⚕️ Un estudio lo confirma la doctora."]
          };
        }
      },
      {
        name: "lab_info",
        description: "Info del laboratorio",
        readOnly: true,
        input: z.object({ question: z.string() }),
        async run() {
          return {
            facts: [
              {
                source: "LAB_INFO",
                text: "Atendemos las 24 horas. Mapa: https://maps.app.goo.gl/DU3r4eedeEWKHHZ2A",
                refs: ["kb:1"]
              }
            ]
          };
        }
      }
    ]);

    const routed = await executeRoutedIntents(
      {
        intents: [
          {
            intent: "QUOTE_STUDIES",
            subAction: "DEFAULT",
            confidence: 0.95,
            studies: ["hemograma"],
            guesses: [{ written: "hemograma", guess: "hemograma completo" }],
            question: "cotizar hemograma"
          },
          {
            intent: "BRANCH_HOURS",
            subAction: "DEFAULT",
            confidence: 0.91,
            studies: [],
            guesses: [],
            question: "horario de hoy"
          }
        ],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Cotización + horario"
      },
      {
        texts: ["quiero cotizar hemograma y saber si atienden hoy"],
        recent: [],
        now: new Date("2026-12-09T12:00:00Z"),
        tools,
        capabilities: { handoff: true, quote: true },
        handoff
      }
    );

    expect(seenQuoteInput).toHaveBeenCalledWith({
      studies: ["hemograma"],
      guesses: [{ written: "hemograma", guess: "hemograma completo" }]
    });
    expect(handoff).toHaveBeenCalledWith("STUDY_TO_CONFIRM");
    expect(routed.result).toBe("quoted");
    expect(routed.quotedStudyIds).toEqual(["st-101"]);
    expect(routed.signature).toBeTruthy();
    expect(routed.body).toContain("Hemograma completo: Bs 80");
    expect(routed.body).toContain("https://maps.app.goo.gl/DU3r4eedeEWKHHZ2A");
  });

  it("never invents unapproved payment methods when PAYMENT_INFO comes alongside QUOTE_STUDIES", async () => {
    const tools = createToolRegistry([
      {
        name: "quote_studies",
        description: "Cotiza estudios",
        readOnly: true,
        input: z.object({ studies: z.array(z.string()) }),
        async run() {
          return {
            facts: [{ source: "QUOTE_ENGINE", text: "Glucosa", refs: ["study:st-202"] }],
            blocks: ["• Glucosa: Bs 25"]
          };
        }
      },
      {
        name: "lab_info",
        description: "Info del laboratorio",
        readOnly: true,
        input: z.object({ question: z.string() }),
        async run() {
          return { noData: "NO_APPROVED_DATA" };
        }
      }
    ]);

    const routed = await executeRoutedIntents(
      {
        intents: [
          { intent: "QUOTE_STUDIES", subAction: "DEFAULT", confidence: 0.95, studies: ["glucosa"], guesses: [], question: "glucosa" },
          { intent: "PAYMENT_INFO", subAction: "DEFAULT", confidence: 0.85, studies: [], guesses: [], question: "pago con QR" }
        ],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Glucosa y pago"
      },
      {
        texts: ["quiero glucosa y voy a pagar con QR"],
        recent: [],
        now: new Date(),
        tools,
        capabilities: { handoff: false, quote: true }
      }
    );

    expect(routed.result).toBe("quoted");
    expect(routed.quotedStudyIds).toEqual(["st-202"]);
    expect(routed.body).toContain("Glucosa: Bs 25");
    expect(routed.body).not.toContain("Aceptamos pagos");
  });

  it("handles subActions: RESULTS_STATUS CORRECTION, HOME_VISIT SEND_DATA, and HUMAN_HANDOFF AT_DOOR", async () => {
    const handoff = vi.fn(async () => true);
    const tools = createToolRegistry([]);

    const corr = await executeRoutedIntents(
      {
        intents: [{ intent: "RESULTS_STATUS", subAction: "CORRECTION", confidence: 0.96, studies: [], guesses: [], question: "corregir nombre" }],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Corrección de nombre"
      },
      { texts: ["me pueden corregir mi nombre en el resultado"], recent: [], now: new Date(), tools, capabilities: { handoff: true, quote: true }, handoff }
    );
    expect(corr.body).toBe(RESULT_CORRECTION_MESSAGE);

    const homeData = await executeRoutedIntents(
      {
        intents: [{ intent: "HOME_VISIT", subAction: "SEND_DATA", confidence: 0.94, studies: [], guesses: [], question: "datos domicilio" }],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Datos domicilio"
      },
      { texts: ["Juan Perez, Av Banzer 4to anillo"], recent: [], now: new Date(), tools, capabilities: { handoff: true, quote: true }, handoff }
    );
    expect(homeData.body).toBe(HOME_VISIT_THANKS);
    expect(handoff).toHaveBeenCalledWith("HOME_VISIT");

    const door = await executeRoutedIntents(
      {
        intents: [{ intent: "HUMAN_HANDOFF", subAction: "AT_DOOR", confidence: 0.99, studies: [], guesses: [], question: "puerta cerrada" }],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Afuera en la puerta"
      },
      { texts: ["estoy afuera y la puerta está cerrada"], recent: [], now: new Date(), tools, capabilities: { handoff: true, quote: true }, handoff }
    );
    expect(door.body).toBe(AT_DOOR_MESSAGE);
    expect(handoff).toHaveBeenCalledWith("HUMAN_REQUEST");
  });

  it("handles ALLIED_LAB with handoff and silent turn", async () => {
    const handoff = vi.fn(async () => true);
    const tools = createToolRegistry([]);

    const routed = await executeRoutedIntents(
      {
        intents: [{ intent: "ALLIED_LAB", subAction: "DEFAULT", confidence: 0.98, studies: [], guesses: [], question: "derivación de muestras" }],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Laboratorio aliado"
      },
      {
        texts: ["somos laboratorio externo para derivar muestras"],
        recent: [],
        now: new Date(),
        tools,
        capabilities: { handoff: true, quote: true },
        handoff
      }
    );

    expect(handoff).toHaveBeenCalledWith("ALLIED_LAB");
    expect(routed.silent).toBe(true);
    expect(routed.body).toBe("");
  });

  it("supports extensible handler registry overrides", async () => {
    const tools = createToolRegistry([]);
    const customRegistry = createIntentHandlerRegistry({
      COURTESY_ACK: async () => ({ reply: "Respuesta personalizada de cortesía.", result: "conversation" })
    });

    const routed = await executeRoutedIntents(
      {
        intents: [{ intent: "COURTESY_ACK", subAction: "DEFAULT", confidence: 0.95, studies: [], guesses: [], question: "gracias" }],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Cortesía"
      },
      { texts: ["gracias"], recent: [], now: new Date(), tools, capabilities: { handoff: false, quote: true } },
      customRegistry
    );

    expect(routed.body).toBe("Respuesta personalizada de cortesía.");
  });

  it("accumulates previous quoted studies in ADD_TO_QUOTE using conversation_state", async () => {
    const seenQuoteInput = vi.fn();
    const tools = createToolRegistry([
      {
        name: "conversation_state",
        description: "Estado previo",
        readOnly: true,
        input: z.object({}).strict(),
        async run() {
          return {
            facts: [
              {
                source: "CONVERSATION_STATE",
                text: "Última cotización entregada en esta conversación: Hemograma completo; Glucosa",
                refs: ["study:st-1", "study:st-2"]
              }
            ]
          };
        }
      },
      {
        name: "quote_studies",
        description: "Cotiza estudios",
        readOnly: true,
        input: z.object({ studies: z.array(z.string()) }),
        async run(input) {
          seenQuoteInput(input);
          return {
            facts: [
              { source: "QUOTE_ENGINE", text: "Hemograma, Glucosa y Creatinina", refs: ["study:st-1", "study:st-2", "study:st-3"] }
            ],
            blocks: ["• Total: Bs 130"]
          };
        }
      }
    ]);

    const routed = await executeRoutedIntents(
      {
        intents: [
          {
            intent: "QUOTE_STUDIES",
            subAction: "ADD_TO_QUOTE",
            confidence: 0.94,
            studies: ["Creatinina"],
            guesses: [],
            question: "agregale creatinina"
          }
        ],
        needsClarification: false,
        clarificationQuestion: null,
        reasoning: "Agrega creatinina a la cotización previa"
      },
      {
        texts: ["agregale creatinina por favor"],
        recent: [],
        now: new Date(),
        tools,
        capabilities: { handoff: false, quote: true }
      }
    );

    expect(seenQuoteInput).toHaveBeenCalledWith({
      studies: ["Hemograma completo", "Glucosa", "Creatinina"]
    });
    expect(routed.quotedStudyIds).toEqual(["st-1", "st-2", "st-3"]);
  });

  it("does not hijack explicit wound/culture orders with gastritis keyword trigger", () => {
    expect(needOf("Cultivo de secreción de úlcera de pie derecho")).toBeUndefined();
    expect(needOf("tengo gastritis o ulcera gastrica")?.name).toBe("gastritis");
  });
});
