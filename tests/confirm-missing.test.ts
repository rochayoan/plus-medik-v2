import { describe, expect, it } from "vitest";
import { AGENT_LIMITS, planMessage } from "../src/agent/openai.js";
import type { AnalysisResult } from "../src/analyze.js";
import { formatDoctorConfirms, unlistedStudiesFromAnalysis } from "../src/quote-options.js";
import { formatQuoteMessage, NO_QUOTE_MESSAGE } from "../src/whatsapp-quote.js";

// Dueño, 29-nov: ante una foto incompleta no se pide otra foto; se muestra lo que falta y se pide confirmarlo. Para que el «sí» se entienda, el agente tiene que ver el FINAL de su propio mensaje.
describe("confirmar lo que falta", () => {
  const QUESTION = "¿Es esto lo que falta? Confírmamelo, por favor.";
  const long = `Cotización de tu receta ${"x".repeat(2000)} 1. ZETAINA — Bs 90 ${QUESTION}`;
  const message = (from: "ASSISTANT" | "PATIENT", text: string) =>
    planMessage({ utterances: [{ topic: "OTHER", text: "sí" }], recent: [{ from, text }], tools: [], capabilities: { handoff: false, quote: true } });

  it("un mensaje largo del asistente conserva el comienzo y la pregunta del final", () => {
    const seen = message("ASSISTANT", long);
    expect(seen).toContain("Cotización de tu receta");
    expect(seen).toContain("1. ZETAINA — Bs 90");
    expect(seen).toContain(QUESTION);
    expect(seen).not.toContain("x".repeat(AGENT_LIMITS.maxRecentChars + 1));
  });

  it("un mensaje largo del paciente se recorta como siempre", () => {
    expect(message("PATIENT", long)).not.toContain(QUESTION);
  });

  it("ni la cotización parcial ni el aviso sin cotización piden otra foto", () => {
    const quote = { studies: [{ name: "ZETAINA", priceBs: 90 }], totalBs: 90, totalLabel: "Total", tariff: "PACIENTE" as const };
    for (const text of [formatQuoteMessage(quote, { partial: true }), NO_QUOTE_MESSAGE]) expect(text).not.toMatch(/foto/i);
  });
});

describe("estudios que el catálogo no tiene", () => {
  const analysis = (pending: Array<{ text: string; blockers: string[]; uncertainty: string[]; candidates?: unknown[]; kind?: string }>, recipeStops: string[] = []) =>
    ({ internal: { recipeStops, pending: pending.map((item, index) => ({ key: `k${index}`, kind: "STUDY", ...item })) } }) as unknown as AnalysisResult;

  it("se nombran los leídos sin ningún candidato; no las lecturas dudosas ni las zonas que no se ven", () => {
    const result = unlistedStudiesFromAnalysis(analysis([
      { text: "Zetaina  fecal", blockers: ["semantic_no_match"], uncertainty: ["IDENTITY"] },
      { text: "Gamaina", blockers: ["semantic_no_match", "non_high_certainty_study"], uncertainty: ["READING", "IDENTITY"] },
      { text: "Betaina", blockers: ["semantic_no_match"], uncertainty: ["IDENTITY"], candidates: [{ id: "x" }] },
      { text: "Deltaina", blockers: ["document_study_not_fully_visible"], uncertainty: ["DOCUMENT"] }
    ]));
    expect(result).toEqual(["Zetaina fecal"]);
  });

  it("si algo invalida toda la lectura no se nombra nada", () => {
    expect(unlistedStudiesFromAnalysis(analysis([{ text: "Zetaina", blockers: ["semantic_no_match"], uncertainty: ["IDENTITY"] }], ["not_a_request"]))).toEqual([]);
  });

  it("el aviso dice que lo confirma la doctora, sin decir que no se realiza", () => {
    const text = formatDoctorConfirms(["Zetaina fecal", "Gamaina"])!;
    expect(text).toContain("te los confirma la doctora");
    expect(text).not.toMatch(/no (lo |los )?(tenemos|realizamos|hacemos)/i);
  });
});
