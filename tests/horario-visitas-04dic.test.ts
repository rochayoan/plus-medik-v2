import { describe, expect, it } from "vitest";
import { standingHoursFact } from "../src/business-answers.js";
import type { DataSection } from "../src/conversation-facts.js";
import type { AgentModel, Fact, RecentEntry, RespondInput } from "../src/agent/contracts.js";
import { PLAN_INSTRUCTIONS, RESPOND_INSTRUCTIONS } from "../src/agent/openai.js";
import { defaultStandingFacts, runAgentTurn } from "../src/agent/pipeline.js";
import { lastQuotePreparation } from "../src/agent/visit-facts.js";
import { verifyReply } from "../src/agent/verify.js";

// Revisión del 04-dic: tras cotizar, «¿me podrían hacer todo mañana?» o «¿puedo pasar a las 7 am?» recibían «no tengo confirmado el horario». El horario general solo llegaba al modelo si una regla de
// palabras reconocía la pregunta. Ahora el redactor tiene SIEMPRE el horario confirmado y la preparación ya indicada en su última cotización; qué hacer con eso lo decide el modelo.

const horario = (over: Partial<DataSection> = {}): DataSection => ({
  id: "HORARIOS", title: "Horarios de atención", status: "CONFIRMED", source: "x", validUntil: "2027-12-31",
  text: "- Atención general del laboratorio: las 24 horas, todos los días del año (lunes a domingo, los 365 días).\n- No es necesario sacar cita previa.", ...over
});

// Cotización con preparación tal como salió hoy (formato de src/quote-preparation.ts y de la cotización del agente).
const cotizacionConAyuno = [
  "🩺 *PlusMedik* · Cotización de tu receta", "",
  "🩸 HEMOGRAMA COMPLETO AUTOMATIZADO — Bs 45 (entrega: 2 horas)", "💧 EXAMEN GENERAL DE ORINA COMPLETA — Bs 35 (entrega: 2 horas)",
  "🍬 GLUCOSA — Bs 30 (entrega: 2 horas)", "🧬 INSULINA BASAL (ECLIA) — Bs 100 (entrega: en el día)", "",
  "💰 *Total de los estudios cotizados: Bs 210*", "", "",
  "🧪 *PREPARACIÓN Y AYUNO*", "",
  "▫️ *HEMOGRAMA COMPLETO AUTOMATIZADO*", "• El laboratorio indica que no requiere preparación especial.", "",
  "▫️ *EXAMEN GENERAL DE ORINA COMPLETA*", "• Colectar la 1ra orina de la mañana, previo aseo, chorro medio", "",
  "▫️ *GLUCOSA / INSULINA BASAL (ECLIA)*", "• Se requiere ayuno de 8 a 12 horas.", "",
  "🔎 *Falta confirmar* (no está sumado en el total):", "", "1. 💧 GLUCOSURIA - GLUCOSA EN ORINA 24 horas — Bs 75 (entrega: 2 horas)"
].join("\n");
const trasCotizar: RecentEntry[] = [{ from: "PATIENT", text: "Me solicitaron lo siguiente" }, { from: "ASSISTANT", text: cotizacionConAyuno }];

describe("horario general siempre a mano", () => {
  it("se entrega solo si la sección está CONFIRMADA y vigente", () => {
    const now = new Date("2026-12-04T21:25:00Z");
    expect(standingHoursFact(now, [horario()])?.text).toContain("las 24 horas, todos los días");
    expect(standingHoursFact(now, [horario()])?.text).toContain("No es necesario sacar cita previa");
    expect(standingHoursFact(new Date("2028-01-01T12:00:00Z"), [horario()])).toBeUndefined();
    expect(standingHoursFact(now, [horario({ status: "PENDING" })])).toBeUndefined();
    expect(standingHoursFact(now, [])).toBeUndefined();
  });

  it("el horario real de src/system-prompt.ts vale hasta fin de 2027", () => {
    expect(standingHoursFact(new Date("2027-12-31T15:00:00Z"))?.text).toContain("24 horas");
    expect(standingHoursFact(new Date("2028-01-02T15:00:00Z"))).toBeUndefined();
  });
});

describe("preparación ya indicada en la última cotización", () => {
  it("copia el bloque de preparación, sin precios ni lo que va debajo", () => {
    const fact = lastQuotePreparation(trasCotizar)!;
    expect(fact.text).toContain("Se requiere ayuno de 8 a 12 horas.");
    expect(fact.text).toContain("Colectar la 1ra orina de la mañana");
    expect(fact.text).not.toMatch(/Bs \d/);
    expect(fact.text).not.toContain("Falta confirmar");
    expect(fact.text).not.toContain("*");
  });

  it("sin cotización con preparación, o con una muy vieja, no hay dato", () => {
    expect(lastQuotePreparation([])).toBeUndefined();
    expect(lastQuotePreparation([{ from: "ASSISTANT", text: "🩺 *PlusMedik* · Tu cotización\n🍬 GLUCOSA — Bs 30" }])).toBeUndefined();
    // La preparación la escribió el paciente, no el sistema: no cuenta.
    expect(lastQuotePreparation([{ from: "PATIENT", text: cotizacionConAyuno }])).toBeUndefined();
    const vieja: RecentEntry[] = [...trasCotizar, ...Array.from({ length: 4 }, (_, i) => ({ from: "ASSISTANT" as const, text: `respuesta ${i}` }))];
    expect(lastQuotePreparation(vieja)).toBeUndefined();
  });

  it("toma la cotización MÁS reciente", () => {
    const otra = cotizacionConAyuno.replace("Se requiere ayuno de 8 a 12 horas.", "Se requiere ayuno de 4 horas.");
    expect(lastQuotePreparation([...trasCotizar, { from: "PATIENT", text: "y otra" }, { from: "ASSISTANT", text: otra }])?.text).toContain("ayuno de 4 horas");
  });
});

describe("el redactor recibe el horario aunque el plan no pida herramientas", () => {
  // Modelo de prueba: no consulta nada (como hoy con «¿me podrían hacer todo mañana?») y responde con el horario si lo tiene en los datos.
  const modelo = (visto: { facts?: readonly Fact[] }): AgentModel => ({
    async plan() { return { toolCalls: [] }; },
    async respond(input: RespondInput) {
      visto.facts = input.facts;
      const sabeHorario = input.facts.some((fact) => fact.text.includes("24 horas"));
      // Sin inventar horas: solo las del horario y la preparación (una hora que el paciente no dijo, como «a las 7», el verificador la rechaza).
      return { text: sabeHorario ? "¡Claro! Puedes venir sin cita previa, atendemos las 24 horas 😊 Recuerda venir con ayuno de 8 a 12 horas." : "No tengo confirmado el horario." };
    }
  });
  const deps = (model: AgentModel, extra: object = {}) => ({ model, tools: { list: () => [], run: async () => ({}), get: () => undefined } as never, ...extra });

  for (const texto of ["Me podrían hacer todo mañana?", "Podría estar tipo 7 de la mañana en el laboratorio", "Puedo pasar a las 7 am", "O podría ser el lunes?", "voy el sábado temprano"]) {
    it(`«${texto}» tras la cotización: el horario y la preparación llegan al redactor y la respuesta pasa la verificación`, async () => {
      const visto: { facts?: readonly Fact[] } = {};
      const decision = await runAgentTurn(deps(modelo(visto)), { utterances: [{ topic: "OTHER", text: texto }], recent: trasCotizar, now: new Date("2026-12-04T21:25:00Z") });
      expect(visto.facts?.some((fact) => fact.text.includes("No es necesario sacar cita previa"))).toBe(true);
      expect(visto.facts?.some((fact) => fact.text.includes("ayuno de 8 a 12 horas"))).toBe(true);
      expect(decision.status).toBe("VERIFIED");
      expect(decision.reply).toContain("24 horas");
      // No reenvía la cotización.
      expect(decision.reply).not.toMatch(/Bs \d/);
    });
  }

  it("sin cotización previa también tiene el horario (sin preparación)", async () => {
    const visto: { facts?: readonly Fact[] } = {};
    await runAgentTurn(deps(modelo(visto)), { utterances: [{ topic: "OTHER", text: "puedo ir a medianoche?" }], now: new Date("2026-12-04T21:25:00Z") });
    expect(visto.facts?.some((fact) => fact.text.includes("24 horas"))).toBe(true);
    expect(visto.facts?.some((fact) => fact.text.includes("ayuno"))).toBe(false);
  });

  it("con el horario vencido, el redactor no lo tiene y no puede afirmar «24 horas»", async () => {
    const visto: { facts?: readonly Fact[] } = {};
    const sinHorario = { standingFacts: () => [] };
    const decision = await runAgentTurn(deps(modelo(visto), sinHorario), { utterances: [{ topic: "OTHER", text: "Puedo pasar a las 7 am" }], recent: trasCotizar });
    expect(visto.facts?.some((fact) => fact.text.includes("24 horas"))).toBe(false);
    expect(decision.reply ?? "").not.toContain("24 horas");
  });

  it("un texto que inventa otro horario sigue rechazado por el verificador", async () => {
    const inventa: AgentModel = { async plan() { return { toolCalls: [] }; }, async respond() { return { text: "Puedes venir mañana, abrimos a las 06:30." }; } };
    const decision = await runAgentTurn(deps(inventa), { utterances: [{ topic: "OTHER", text: "a qué hora abren mañana?" }], recent: trasCotizar, now: new Date("2026-12-04T21:25:00Z") });
    expect(decision.status).toBe("REJECTED");
  });

  it("los datos por defecto salen del horario real y de los mensajes recientes", () => {
    const facts = defaultStandingFacts({ now: new Date("2026-12-04T21:25:00Z"), recent: trasCotizar });
    expect(facts.map((fact) => fact.source)).toEqual(["LAB_INFO", "QUOTE_ENGINE"]);
  });
});

describe("el horario siempre a mano no respalda plazos inventados", () => {
  const hours = { id: "standing:1", ...standingHoursFact(new Date("2026-12-04T21:25:00Z"))! };
  const codes = (text: string, extra: Fact[] = []) => verifyReply({ text, facts: [hours, ...extra] }).map((problem) => problem.code);

  it("sobre la atención, «24 horas» y «365 días» pasan", () => {
    expect(codes("¡Claro! Atendemos las 24 horas, todos los días del año (los 365 días), sin cita previa 😊")).toEqual([]);
    expect(codes("Sí, puedes venir de lunes a domingo, atendemos las 24 horas.")).toEqual([]);
  });

  it("sobre resultados, entregas o respuestas, la misma cifra sigue rechazada", () => {
    for (const text of ["Tus resultados estarán listos en 24 horas.", "Te respondemos en 24 horas sin falta.", "La entrega es en 24 horas.", "Atendemos las 24 horas. El hemograma sale en 24 horas."]) {
      expect(codes(text), text).toContain("UNGROUNDED_FIGURE");
    }
  });

  it("una cifra de plazo que trae otro dato (la cotización) sigue valiendo", () => {
    const quote: Fact = { id: "quote_studies:1", source: "QUOTE_ENGINE", text: "HEMOGRAMA: entrega en 24 horas", refs: [] };
    expect(codes("El hemograma sale en 24 horas.", [quote])).toEqual([]);
  });

  it("un enlace o una hora con punto no se rompe al separar oraciones", () => {
    const map: Fact = { id: "lab_info:1", source: "LAB_INFO", text: "Mapa: https://maps.app.goo.gl/DU3r4eedeEWKHHZ2A", refs: [] };
    expect(codes("Te dejo el mapa: https://maps.app.goo.gl/DU3r4eedeEWKHHZ2A. Atendemos las 24 horas.", [map])).toEqual([]);
  });
});

describe("instrucciones: criterio general, no una lista de frases", () => {
  it("el redactor confirma la visita, recuerda la preparación en una línea y no reenvía la cotización", () => {
    expect(RESPOND_INSTRUCTIONS).toContain("Cuando el paciente quiera venir al laboratorio");
    expect(RESPOND_INSTRUCTIONS).toContain("no digas que no puedes confirmar el horario");
    expect(RESPOND_INSTRUCTIONS).toContain("No repitas la cotización");
  });

  it("el plan no vuelve a cotizar por una pregunta de cuándo venir", () => {
    expect(PLAN_INSTRUCTIONS).toContain("no vuelvas a llamar a quote_studies por eso");
  });
});

describe("guarda de repeticiones: la firma de una respuesta del agente depende de su contenido", () => {
  it("respuestas distintas tienen firmas distintas; la misma respuesta con otro emoji, mayúsculas o signos, la misma firma", async () => {
    const { answerFingerprint } = await import("../src/agent/pilot.js");
    const { guardSignature } = await import("../src/guarded-turn.js");
    const a = answerFingerprint("ANSWER", "Atendemos las 24 horas 😊");
    const b = answerFingerprint("ANSWER", "Sí, puedes venir mañana sin cita previa.");
    expect(a).not.toBe(b);
    expect(answerFingerprint("ANSWER", "¡ATENDEMOS las 24 horas!")).toBe(a);
    expect(answerFingerprint("QUOTE", "Atendemos las 24 horas")).not.toBe(a);
    // Formato que acepta la base (^[A-Z0-9_.:-]{1,64}$) y que la guarda no altera.
    expect(a).toMatch(/^AGENT:ANSWER:[0-9A-F]{12}$/);
    expect(guardSignature(a)).toBe(a);
  });
});
