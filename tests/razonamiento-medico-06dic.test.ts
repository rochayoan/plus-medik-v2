import { describe, expect, it, vi } from "vitest";
import { buildReasoningMessage, createDoubtResolver, eligibleGroups, formatReasonedChoices, parseDecisions, REASONING_LIMITS, type DoubtGroup, type ReasoningClient } from "../src/medical-reasoning.js";
import { medicalReasoningMode, resolveMedicalReasoning } from "../src/medical-reasoning-openai.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// Razonamiento médico antes de preguntar (dueño, 04-dic y 06-dic). Sin red ni modelos: el cliente del modelo es SIMULADO en todas las pruebas.

const study = (id: string, name: string, priceBs: number, active = true): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active, turnaroundText: "En el día" });
const GLUCOSA = study("glu", "GLUCOSA", 30);
const GLUCOSURIA = study("gluu", "GLUCOSURIA - GLUCOSA EN ORINA", 75);
const HCG_M = study("hcg-m", "BETA HCG-CUANTITATIVA (FIA Fluorescencia)", 130);
const HCG_V = study("hcg-v", "BETA HCG-CUANTITATIVA - VARON (FIA Fluorescencia)", 130);
const A = study("a", "ESTUDIO A", 50);
const B = study("b", "ESTUDIO B", 60);
const C = study("c", "ESTUDIO C", 70);

const groups: DoubtGroup[] = [{ label: "glucosa", candidates: [GLUCOSA, GLUCOSURIA] }, { label: "beta hcg cuantitativa para mi esposo", candidates: [HCG_M, HCG_V] }];
const answer = (decisions: unknown[]) => JSON.stringify({ decisions });
const fakeClient = (text: string | (() => Promise<{ text: string }>)): ReasoningClient & { calls: Array<{ message: string; instructions: string }> } => {
  const calls: Array<{ message: string; instructions: string }> = [];
  return {
    calls,
    async run(input) {
      calls.push({ message: input.message, instructions: input.instructions });
      return typeof text === "string" ? { text, usage: { inputTokens: 900, outputTokens: 80 } } : text();
    }
  };
};

describe("qué le llega al modelo", () => {
  it("el pedido completo, lo ya cotizado y cada duda con sus opciones numeradas (nombre, precio, entrega)", () => {
    const message = buildReasoningMessage(["Insulina basal y glucosa", "para control"], ["INSULINA BASAL"], groups);
    expect(message).toContain("- Insulina basal y glucosa");
    expect(message).toContain("YA COTIZADO SEGURO: INSULINA BASAL");
    expect(message).toContain("Duda 1: «glucosa»");
    expect(message).toContain("  1. GLUCOSA — Bs 30 (entrega: En el día)");
    expect(message).toContain("  2. GLUCOSURIA - GLUCOSA EN ORINA — Bs 75");
    expect(message).toContain("Duda 2: «beta hcg cuantitativa para mi esposo»");
  });

  it("el texto del pedido tiene un tope (un mensaje enorme no se manda entero)", () => {
    const message = buildReasoningMessage(["x".repeat(10_000)], [], groups);
    expect(message.length).toBeLessThan(REASONING_LIMITS.maxContextChars + 1500);
  });

  it("solo dudas de 2 a 6 opciones con precio; sin repetir; las demás no se le mandan", () => {
    const many = Array.from({ length: 7 }, (_, n) => study(`m${n}`, `ESTUDIO M${n}`, 10 + n));
    const out = eligibleGroups([
      { label: "una sola", candidates: [A] },
      { label: "repetidas", candidates: [A, A] },
      { label: "inactivo", candidates: [A, study("x", "X", 40, false)] },
      { label: "sin precio", candidates: [A, study("y", "Y", 0)] },
      { label: "demasiadas", candidates: many },
      { label: "  ", candidates: [A, B] },
      { label: "buena", candidates: [A, B, A] }
    ]);
    expect(out.map((group) => group.label)).toEqual(["buena"]);
    expect(out[0]!.candidates.map((item) => item.id)).toEqual(["a", "b"]);
  });
});

describe("validación de la respuesta: el modelo SOLO puede elegir números de las opciones", () => {
  it("CHOOSE válido → el estudio de esa opción, con la razón en una línea", () => {
    const out = parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "La glucosa\nse mide en sangre." }, { doubt: 2, action: "CHOOSE", options: [2], reason: "es para un varón" }]), groups);
    expect(out.map((decision) => [decision.label, decision.chosen.map((item) => item.id)])).toEqual([["glucosa", ["glu"]], ["beta hcg cuantitativa para mi esposo", ["hcg-v"]]]);
    expect(out[0]!.reason).toBe("La glucosa se mide en sangre.");
  });

  it("ASK → esa duda no se decide (se pregunta como hoy)", () => {
    expect(parseDecisions(answer([{ doubt: 1, action: "ASK", options: [], reason: "" }]), groups)).toEqual([]);
  });

  it.each([
    ["número fuera de rango", { doubt: 1, action: "CHOOSE", options: [3], reason: "" }],
    ["opción 0", { doubt: 1, action: "CHOOSE", options: [0], reason: "" }],
    ["duda inexistente", { doubt: 5, action: "CHOOSE", options: [1], reason: "" }],
    ["sin opciones", { doubt: 1, action: "CHOOSE", options: [], reason: "" }],
    ["opción repetida", { doubt: 1, action: "CHOOSE", options: [1, 1], reason: "" }],
    ["no entero", { doubt: 1, action: "CHOOSE", options: [1.5], reason: "" }],
    ["texto en vez de número", { doubt: 1, action: "CHOOSE", options: ["1"], reason: "" }],
    ["acción desconocida", { doubt: 1, action: "ADD", options: [1], reason: "" }]
  ])("%s → nada", (_name, item) => {
    expect(parseDecisions(answer([item]), groups)).toEqual([]);
  });

  it("nunca más de dos, ni TODAS las opciones de una duda de tres o más", () => {
    const three: DoubtGroup[] = [{ label: "x", candidates: [A, B, C] }];
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1, 2, 3], reason: "" }]), three)).toEqual([]);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1, 2], reason: "IgG e IgM" }]), three)[0]!.chosen.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("candado fijo: nunca un panel ni una prueba molecular/genética que el pedido no nombra, aunque el modelo la elija", () => {
    const panel = study("p", "PANEL qPCR 12 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL", 900);
    const panel2 = study("p2", "PANEL INTIMA PLUS 34 PATOGENOS – INFECCIONES DE TRANSMISION SEXUAL", 1500);
    const genetic = study("g", "TEST GENETICO DE INTOLERANCIA A LA LACTOSA qPCR Polimorfismo", 700);
    const curve = study("cv", "CURVA DE TOLERANCIA A LA GLUCOSA", 120);
    const viral = study("cmv-cv", "CITOMEGALOVIRUS CARGA VIRAL", 600);
    const cmv = study("cmv-g", "CITOMEGALOVIRUS IgG", 120);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }]), [{ label: "tricomonas", candidates: [panel, panel2] }])).toEqual([]);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }]), [{ label: "intolerancia a la lactosa", candidates: [genetic, curve] }])).toEqual([]);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }]), [{ label: "citomegalovirus", candidates: [viral, cmv] }])).toEqual([]);
    // Si el pedido SÍ lo nombra, puede elegirse.
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }]), [{ label: "panel de its", candidates: [panel, panel2] }])).toHaveLength(1);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }]), [{ label: "citomegalovirus carga viral", candidates: [viral, cmv] }])).toHaveLength(1);
    expect(parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [2], reason: "" }]), [{ label: "citomegalovirus", candidates: [viral, cmv] }])).toHaveLength(1);
  });

  it("la misma duda dos veces: vale solo la primera", () => {
    const out = parseDecisions(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "" }, { doubt: 1, action: "CHOOSE", options: [2], reason: "" }]), groups);
    expect(out.map((decision) => decision.chosen[0]!.id)).toEqual(["glu"]);
  });

  it("JSON roto o sin «decisions» → nada", () => {
    expect(parseDecisions("no es json", groups)).toEqual([]);
    expect(parseDecisions(JSON.stringify({ otra: 1 }), groups)).toEqual([]);
  });
});

describe("el resolvedor nunca rompe la cotización", () => {
  it("decide, y en el registro solo hay códigos, cantidades e ids (nunca el texto del paciente)", async () => {
    const client = fakeClient(answer([{ doubt: 1, action: "CHOOSE", options: [1], reason: "en sangre" }, { doubt: 2, action: "ASK", options: [], reason: "" }]));
    const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
    const resolver = createDoubtResolver({ client, mode: "on", log: (event, data) => logs.push({ event, data }) });
    const out = await resolver.resolve({ context: ["Paciente Juan, insulina basal y glucosa"], quoted: [], groups, source: "TEXT" });
    expect(out.map((decision) => decision.chosen[0]!.id)).toEqual(["glu"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.data).toMatchObject({ mode: "on", source: "TEXT", outcome: "OK", groups: 2, chosen: 1, asked: 1, chosenIds: ["glu"] });
    expect(JSON.stringify(logs)).not.toMatch(/Juan|insulina|glucosa/i);
  });

  it("si el modelo falla o tarda demasiado: no decide nada y lo registra", async () => {
    const logs: string[] = [];
    const failing = createDoubtResolver({ client: fakeClient(async () => { throw new Error("HTTP 500"); }), mode: "on", log: (_e, data) => logs.push(String(data.outcome)) });
    expect(await failing.resolve({ context: [], quoted: [], groups, source: "PHOTO" })).toEqual([]);
    vi.useFakeTimers();
    try {
      const slow = createDoubtResolver({ client: fakeClient(() => new Promise(() => undefined)), mode: "on", timeoutMs: 2000, log: (_e, data) => logs.push(String(data.outcome)) });
      const pending = slow.resolve({ context: [], quoted: [], groups, source: "PHOTO" });
      await vi.advanceTimersByTimeAsync(2100);
      expect(await pending).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(logs).toEqual(["ERROR", "TIMEOUT"]);
  });

  it("sin dudas que pueda decidir, ni siquiera llama al modelo", async () => {
    const client = fakeClient(answer([]));
    const resolver = createDoubtResolver({ client, mode: "on" });
    expect(await resolver.resolve({ context: ["x"], quoted: [], groups: [{ label: "una", candidates: [A] }], source: "TEXT" })).toEqual([]);
    expect(client.calls).toHaveLength(0);
  });

  it("las instrucciones traen las reglas fijas: sangre por defecto, sin paneles ni moleculares no pedidos, la más barata si da igual, ante la duda preguntar", async () => {
    const client = fakeClient(answer([]));
    await createDoubtResolver({ client, mode: "shadow" }).resolve({ context: [], quoted: [], groups, source: "TEXT" });
    const instructions = client.calls[0]!.instructions;
    expect(instructions).toMatch(/SANGRE salvo/);
    expect(instructions).toMatch(/panel, combo o perfil/);
    expect(instructions).toMatch(/PCR, carga viral/);
    expect(instructions).toMatch(/la más barata/);
    expect(instructions).toMatch(/Ante la duda real, ASK/);
  });
});

describe("lo que ve el paciente (modo «on»)", () => {
  it("qué se eligió, por qué, y que avise si su receta dice otra cosa", () => {
    const block = formatReasonedChoices([{ label: "glucosa", chosen: [GLUCOSA], reason: "Se mide en sangre junto con la insulina." }])!;
    expect(block).toBe(["ℹ️ *Lo elegimos por ti:*", "▫️ «glucosa» → GLUCOSA (Se mide en sangre junto con la insulina)", "Si tu receta dice otra cosa, avísame y lo cambio."].join("\n"));
    expect(formatReasonedChoices([])).toBeUndefined();
  });
});

describe("configuración: APAGADO por defecto", () => {
  const log = () => undefined;
  const client = fakeClient(answer([]));
  it("sin bandera, «off» o un valor raro: no hay resolvedor", () => {
    expect(resolveMedicalReasoning({}, log)).toBeUndefined();
    expect(resolveMedicalReasoning({ PLUSMEDIK_MEDICAL_REASONING: "off" }, log)).toBeUndefined();
    expect(medicalReasoningMode({ PLUSMEDIK_MEDICAL_REASONING: "si" })).toBe("invalid");
    const logs: unknown[] = [];
    expect(resolveMedicalReasoning({ PLUSMEDIK_MEDICAL_REASONING: "si", OPENAI_API_KEY: "k", OPENAI_MEDICAL_MODEL: "m" }, (_e, data) => logs.push(data))).toBeUndefined();
    expect(logs).toEqual([{ error: "INVALID_MODE" }]);
  });

  it("shadow y on con la configuración completa (el modelo se elige con OPENAI_MEDICAL_MODEL)", () => {
    expect(resolveMedicalReasoning({ PLUSMEDIK_MEDICAL_REASONING: "shadow", OPENAI_MEDICAL_MODEL: "gpt-x" }, log, { client })?.mode).toBe("shadow");
    expect(resolveMedicalReasoning({ PLUSMEDIK_MEDICAL_REASONING: "ON", OPENAI_MEDICAL_MODEL: "gpt-y" }, log, { client })?.mode).toBe("on");
  });

  it.each([
    [{ PLUSMEDIK_MEDICAL_REASONING: "on" }, "MISSING_MODEL"],
    [{ PLUSMEDIK_MEDICAL_REASONING: "on", OPENAI_MEDICAL_MODEL: "modelo con espacios" }, "INVALID_MODEL"],
    [{ PLUSMEDIK_MEDICAL_REASONING: "on", OPENAI_MEDICAL_MODEL: "gpt-y" }, "MISSING_API_KEY"],
    [{ PLUSMEDIK_MEDICAL_REASONING: "on", OPENAI_MEDICAL_MODEL: "gpt-y", OPENAI_API_KEY: "k", OPENAI_MEDICAL_REASONING: "turbo" }, "INVALID_REASONING"],
    [{ PLUSMEDIK_MEDICAL_REASONING: "on", OPENAI_MEDICAL_MODEL: "gpt-y", OPENAI_API_KEY: "k", PLUSMEDIK_MEDICAL_REASONING_TIMEOUT_MS: "100" }, "INVALID_TIMEOUT"]
  ])("configuración incompleta o inválida → apagado (%j → %s)", (env, error) => {
    const logs: unknown[] = [];
    expect(resolveMedicalReasoning(env as Record<string, string>, (_e, data) => logs.push(data))).toBeUndefined();
    expect(logs).toEqual([{ error }]);
  });
});
