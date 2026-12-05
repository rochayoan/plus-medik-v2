import { describe, expect, it, vi } from "vitest";
import type { AuditRepository } from "../src/audit.js";
import type { AgentModel, RecentEntry, RespondInput } from "../src/agent/contracts.js";
import { runAgentTurn } from "../src/agent/pipeline.js";
import { createToolRegistry } from "../src/agent/tools.js";
import { unansweredRecent } from "../src/agent/unanswered.js";
import { asksVisit } from "../src/agent/visit-intent.js";
import { z } from "zod";
import { createPendingInboundCheck } from "../src/kapso-pending.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { processTurns } from "../src/turns.js";
import type { QuoteDeps } from "../src/whatsapp-quote.js";

// 04-dic, chat real de una paciente: «¿Me podrían hacer todo mañana?» y, 21 s después, «Podría estar tipo 7 de la mañana» → Kapso los entregó en dos tandas → dos respuestas seguidas que se contradecían.
// Y «Debo tener los resultados para mi consulta del martes» → se le pedían los datos de un resultado.

const now = new Date("2026-12-04T21:25:30Z");
const QUOTE = "🩺 *PlusMedik* · Cotización de tu receta\n\n🍬 GLUCOSA — Bs 30 (entrega: 2 horas)\n\n💰 *Total de los estudios cotizados: Bs 30*";
const capture = (text: string) => {
  const seen: RespondInput[] = [];
  const model: AgentModel = { plan: vi.fn(async () => ({ toolCalls: [] })), respond: vi.fn(async (input: RespondInput) => { seen.push(input); return { text }; }) };
  return { model, seen };
};

describe("mensajes que quedaron sin respuesta", () => {
  it("solo los últimos del paciente, de los últimos minutos", () => {
    const recent: RecentEntry[] = [
      { from: "PATIENT", text: "viejo", at: "2026-12-04T20:00:00Z" },
      { from: "ASSISTANT", text: "respuesta", at: "2026-12-04T21:24:00Z" },
      { from: "PATIENT", text: "Me podrían hacer todo mañana?", at: "2026-12-04T21:25:02Z" }
    ];
    expect(unansweredRecent(recent, now).map((entry) => entry.text)).toEqual(["Me podrían hacer todo mañana?"]);
    expect(unansweredRecent(recent, new Date("2026-12-04T21:40:00Z"))).toEqual([]);
    expect(unansweredRecent([{ from: "PATIENT", text: "sin hora" }], now)).toEqual([]);
  });
  it("un «gracias» después de una pregunta que quedó sin respuesta NO se calla", async () => {
    const { model, seen } = capture("¡Claro que sí! Puedes venir mañana.");
    const recent: RecentEntry[] = [{ from: "ASSISTANT", text: QUOTE, at: "2026-12-04T21:23:56Z" }, { from: "PATIENT", text: "Me podrían hacer todo mañana?", at: "2026-12-04T21:25:02Z" }];
    const decision = await runAgentTurn({ model, tools: createToolRegistry([]) }, { utterances: [{ text: "gracias", topic: "OTHER" }], recent, now });
    expect(decision.status).not.toBe("SILENT");
    expect(seen).toHaveLength(1);
  });
  it("un «gracias» con la conversación al día se sigue callando", async () => {
    const { model } = capture("x");
    const decision = await runAgentTurn({ model, tools: createToolRegistry([]) }, { utterances: [{ text: "gracias", topic: "OTHER" }], recent: [{ from: "ASSISTANT", text: QUOTE, at: "2026-12-04T21:23:56Z" }], now });
    expect(decision.status).toBe("SILENT");
    expect(model.respond).not.toHaveBeenCalled();
  });
});

describe("respuestas duplicadas: si el paciente sigue escribiendo, la respuesta no sale", () => {
  const lease = { owner: "o", fence: 1 };
  const from = "59170000000";
  const build = (pending: boolean | "throws", menu = false) => {
    const audit = {
      claim: vi.fn(async () => ({ kind: "claimed" as const, runId: "run-d", lease, seq: 3 })),
      renewLease: vi.fn(async () => true),
      recordIgnored: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined),
      recordReply: vi.fn(async () => undefined),
      reserveSend: vi.fn(async () => "reserved" as const),
      confirmSend: vi.fn(async () => "proceed" as const)
    } as unknown as AuditRepository;
    const sendText = vi.fn(async () => undefined);
    const pendingInbound = vi.fn(async () => { if (pending === "throws") throw new Error("kapso"); return pending; });
    const agentPilot = { mode: "live" as const, isPilot: () => true, produce: vi.fn(async () => ({ body: menu ? "MENÚ" : "Respuesta del agente", result: "conversation" as const, processingStatus: "COMPLETED" as const, stale: "NEWER_TURN" as const, signature: "AGENT:X", quality: "ANSWER" as const, quotedStudyIds: [], ...(menu ? { menu: true as const } : {}) })) };
    const deps = {
      audit, sendText, loadCatalog: vi.fn(async () => []), analyze: vi.fn(), downloadImage: vi.fn(), log: vi.fn(),
      turns: { handlers: { text: vi.fn(async () => ({ body: "ruta de siempre" })) }, contactKeyFor: () => "a".repeat(64), agentPilot, replyDefer: { pendingInbound } }
    } as unknown as QuoteDeps;
    return { deps, sendText, pendingInbound };
  };
  it("caso real: Kapso retiene otro texto del paciente → esta respuesta NO sale", async () => {
    const { deps, sendText, pendingInbound } = build(true);
    await processTurns([{ kind: "TEXT", text: "Me podrían hacer todo mañana?", from, messageId: "d-1", timestamp: 1_796_419_502 }], deps);
    expect(pendingInbound).toHaveBeenCalledWith(from, 1_796_419_502);
    expect(sendText).not.toHaveBeenCalled();
  });
  it("no hay nada nuevo → sale una vez, como siempre", async () => {
    const { deps, sendText } = build(false);
    await processTurns([{ kind: "TEXT", text: "Me podrían hacer todo mañana?", from, messageId: "d-2", timestamp: 1_796_419_502 }], deps);
    expect(sendText).toHaveBeenCalledTimes(1);
  });
  it("Kapso falla → la respuesta sale igual (nunca se queda sin respuesta por un error)", async () => {
    const { deps, sendText } = build("throws");
    await processTurns([{ kind: "TEXT", text: "cuánto cuesta la glucosa", from, messageId: "d-3", timestamp: 1_796_419_502 }], deps);
    expect(sendText).toHaveBeenCalledTimes(1);
  });
  it("sin hora del mensaje no se consulta y sale como siempre", async () => {
    const { deps, sendText, pendingInbound } = build(true);
    await processTurns([{ kind: "TEXT", text: "cuánto cuesta la glucosa", from, messageId: "d-4" }], deps);
    expect(pendingInbound).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
  });
});

describe("Kapso: solo cuenta un TEXTO o AUDIO pendiente (una foto pendiente no frena la respuesta)", () => {
  const check = (rows: unknown[]) => createPendingInboundCheck({ query: async () => ({ data: rows }), phoneNumberId: () => "lab", kinds: ["text", "audio"] });
  const after = 1_796_419_502;
  it("texto pendiente → true", async () => expect(await check([{ from: "59170000000", timestamp: String(after + 21), type: "text", kapso: { direction: "inbound" } }])("59170000000", after)).toBe(true));
  it("audio pendiente → true", async () => expect(await check([{ from: "59170000000", timestamp: String(after + 21), type: "audio", kapso: { direction: "inbound" } }])("59170000000", after)).toBe(true));
  it("solo una foto pendiente → false", async () => expect(await check([{ from: "59170000000", timestamp: String(after + 21), type: "image", kapso: { direction: "inbound" } }])("59170000000", after)).toBe(false));
  it("texto de OTRO contacto → false", async () => expect(await check([{ from: "59171111111", timestamp: String(after + 21), type: "text", kapso: { direction: "inbound" } }])("59170000000", after)).toBe(false));
  it("mensaje anterior a la tanda → false", async () => expect(await check([{ from: "59170000000", timestamp: String(after - 5), type: "text", kapso: { direction: "inbound" } }])("59170000000", after)).toBe(false));
});

describe("arregla su visita después de cotizar: se le indica invitarlo y recordarle la preparación", () => {
  it("¿pregunta cuándo venir? SÍ / NO", () => {
    for (const text of ["Me podrían hacer todo mañana?", "Podría estar tipo 7 de la mañana en el laboratorio", "Puedo pasar a las 7 am", "A qué hora podría pasar mañana", "O podría ser el lunes?", "ok, voy mañana en la mañana", "Debo tener los resultados para mi consulta del martes", "¿necesito cita?", "puedo ir hoy en la noche?"]) expect(asksVisit(text), text).toBe(true);
    for (const text of ["¿cuánto cuesta la glucosa?", "gracias", "hemograma y glucosa", "¿la glucosa necesita ayuno?", "hoy no puedo pagar todo", "puedo pagar con qr?", "el lunes me dijo el doctor que me haga hemograma"]) expect(asksVisit(text), text).toBe(false);
  });
  const PRODUCTION_QUOTE = `${QUOTE}\n\n🧪 *PREPARACIÓN Y AYUNO*\n\n▫️ *GLUCOSA*\n• Se requiere ayuno de 8 a 12 horas.`;
  it("con el bloque de preparación de la cotización (producción): recibe la indicación y la respuesta con «8 a 12 horas» pasa el verificador", async () => {
    const { model, seen } = capture("¡Claro que sí! Puedes pasar a las 7. Recuerda venir con 8 a 12 horas de ayuno.");
    const decision = await runAgentTurn({ model, tools: createToolRegistry([]) }, { utterances: [{ text: "Puedo pasar a las 7 am", topic: "OTHER" }], recent: [{ from: "ASSISTANT", text: PRODUCTION_QUOTE, at: "2026-12-04T21:23:56Z" }], now });
    expect(seen[0]!.facts.map((fact) => fact.id)).toContain("visit:guide");
    expect(decision.violations).toEqual([]);
  });
  it("sin el bloque: busca la preparación aprobada de esos estudios y da la indicación", async () => {
    const preparation = { name: "study_preparation", description: "p", readOnly: true as const, input: z.object({ text: z.string() }).strict(), run: vi.fn(async () => ({ facts: [{ source: "CATALOG" as const, text: "GLUCOSA: se requiere ayuno de 8 a 12 horas.", refs: ["preparation:glucosa"] }] })) };
    const { model, seen } = capture("¡Claro que sí! Puedes pasar a las 7. Recuerda venir con 8 a 12 horas de ayuno.");
    const decision = await runAgentTurn({ model, tools: createToolRegistry([preparation]) }, { utterances: [{ text: "Puedo pasar a las 7 am", topic: "OTHER" }], recent: [{ from: "ASSISTANT", text: QUOTE, at: "2026-12-04T21:23:56Z" }], now });
    expect(preparation.run).toHaveBeenCalledTimes(1);
    expect(seen[0]!.facts.map((fact) => fact.id)).toContain("visit:guide");
    expect(decision.violations).toEqual([]);
  });
  it("si no arregla una visita, no hay indicación ni búsqueda", async () => {
    const preparation = { name: "study_preparation", description: "p", readOnly: true as const, input: z.object({ text: z.string() }).strict(), run: vi.fn(async () => ({ facts: [] })) };
    const { model, seen } = capture("Claro, te dejo el precio:");
    await runAgentTurn({ model, tools: createToolRegistry([preparation]) }, { utterances: [{ text: "¿cuánto cuesta el hemograma?", topic: "QUOTE" }], recent: [{ from: "ASSISTANT", text: PRODUCTION_QUOTE, at: "2026-12-04T21:23:56Z" }], now });
    expect(preparation.run).not.toHaveBeenCalled();
    expect(seen[0]!.facts.map((fact) => fact.id)).not.toContain("visit:guide");
  });
});

describe("«debo tener los resultados para el martes» es preventa (no pide datos de un resultado)", () => {
  it("va al agente", () => {
    for (const text of ["Debo tener los resultados para mi consulta del martes", "necesito los resultados para el lunes", "los necesito para mi control del jueves", "tengo que tener los resultados para mi cita del viernes"]) expect(routeResultsMessage(text), text).toBe("NORMAL");
  });
  it("si el estudio ya se hizo, sigue pidiendo los datos", () => {
    for (const text of ["me hice el examen ayer, necesito los resultados para mi consulta del martes", "dejé la muestra hoy, necesito el resultado para el lunes", "necesito mis resultados", "ya salieron mis resultados?", "me quedé esperando y no me mandaron el resultado"]) expect(routeResultsMessage(text), text).toBe("READY_CHECK");
  });
});
