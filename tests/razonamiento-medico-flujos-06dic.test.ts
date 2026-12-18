import { describe, expect, it, vi } from "vitest";
import { assembleAnalysis, type AnalysisResult, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { createDoubtResolver, type ReasoningClient, type ReasoningMode } from "../src/medical-reasoning.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";
import { handleImageMessage, type IncomingImage, type QuoteDeps } from "../src/whatsapp-quote.js";

// Razonamiento médico en los DOS caminos (chat y foto transcrita), con el modelo SIMULADO: qué cambia en «on», que «shadow» no cambia nada, y que un fallo deja todo como hoy.

const study = (id: string, name: string, priceBs: number): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día" });
const catalog: CatalogStudy[] = [
  study("hav", "HEPATITIS A IgM", 120),
  study("hbs", "HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)", 90),
  study("hcv", "HEPATITIS C ANTICUERPOS", 150),
  study("hemo", "HEMOGRAMA COMPLETO", 45),
  study("fsh", "FSH", 90),
  study("lh", "LH", 90)
];

// El modelo simulado: responde siempre lo mismo y guarda lo que recibió.
function fake(answer: unknown, mode: ReasoningMode = "on") {
  const calls: string[] = [];
  const client: ReasoningClient = {
    async run(input) {
      calls.push(input.message);
      if (answer instanceof Error) throw answer;
      return { text: JSON.stringify(answer) };
    }
  };
  return { resolver: createDoubtResolver({ client, mode }), calls };
}
const choose = (option: number, reason = "") => ({ decisions: [{ doubt: 1, action: "CHOOSE", options: [option], reason }] });

// ───────────────────────────── chat ─────────────────────────────

async function chat(studies: string[], patientText: string, reasoning?: ReturnType<typeof fake>["resolver"]) {
  const tool = quoteStudiesTool({ loadCatalog: async () => catalog, ...(reasoning ? { reasoning } : {}) });
  return (await tool.run({ studies }, { now: new Date(), patientText } as never)) as { facts?: Array<{ text: string; refs: string[] }>; blocks?: string[] };
}
const refs = (result: Awaited<ReturnType<typeof chat>>) => (result.facts ?? []).flatMap((fact) => fact.refs);

describe("chat: «hepatitis» deja tres opciones; el razonamiento elige antes de preguntar", () => {
  it("sin razonamiento: las tres opciones, como hoy", async () => {
    const result = await chat(["hepatitis"], "hepatitis por favor");
    expect(refs(result).filter((ref) => ref.startsWith("option:")).sort()).toEqual(["option:hav", "option:hbs", "option:hcv"]);
    expect(refs(result).some((ref) => ref.startsWith("study:"))).toBe(false);
  });

  it("«on»: cotiza directo lo elegido, sin nota aparte, y ya no muestra esas opciones", async () => {
    const { resolver, calls } = fake(choose(3, "En el control prenatal se pide la hepatitis B"));
    const result = await chat(["hepatitis"], "hepatitis para mi control prenatal", resolver);
    expect(refs(result)).toContain("study:hbs");
    expect(refs(result).filter((ref) => ref.startsWith("option:"))).toEqual([]);
    const text = (result.blocks ?? []).join("\n");
    expect(text).toContain("HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)");
    // Sin nota aparte (dueño, 06-dic): lo elegido va en la cotización como cualquier otro estudio.
    expect(text).not.toContain("Lo elegimos");
    expect(text).not.toContain("Si tu receta dice otra cosa");
    expect(text).not.toContain("HEPATITIS A IgM");
    // El modelo vio el pedido completo y las tres opciones.
    expect(calls[0]).toContain("hepatitis para mi control prenatal");
    expect(calls[0]).toMatch(/1\. HEPATITIS A IgM[\s\S]*2\. HEPATITIS C[\s\S]*3\. HEPATITIS B/);
  });

  it("«shadow»: el modelo decide, pero el paciente ve exactamente lo de hoy", async () => {
    const { resolver, calls } = fake(choose(2), "shadow");
    expect(await chat(["hepatitis"], "hepatitis por favor", resolver)).toEqual(await chat(["hepatitis"], "hepatitis por favor"));
    expect(calls).toHaveLength(1);
  });

  it.each([["pregunta (ASK)", { decisions: [{ doubt: 1, action: "ASK", options: [], reason: "" }] }], ["falla", new Error("HTTP 500")], ["responde un número que no existe", choose(9)]])("si el modelo %s: lo de hoy", async (_name, answer) => {
    const { resolver } = fake(answer);
    expect(await chat(["hepatitis"], "hepatitis por favor", resolver)).toEqual(await chat(["hepatitis"], "hepatitis por favor"));
  });

  it("lo que las reglas ya decidieron no se le pregunta al modelo", async () => {
    const { resolver, calls } = fake(choose(1));
    const result = await chat(["hemograma completo"], "hemograma completo", resolver);
    expect(refs(result)).toContain("study:hemo");
    expect(calls).toHaveLength(0);
  });
});

// ───────────────────────────── foto ─────────────────────────────

const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence: "high" });
const ambiguous = (...studyIds: string[]): Outcome => ({ kind: "AMBIGUOUS", studyIds, reason: "no se sabe cuál" });
const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "EXACT", notes: [] });
const shadowOf = (literalText: string, outcome: Outcome): FinalShadow => ({
  literalText, outcome, agreement: true, passes: [outcome, outcome], modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: [outcome.kind, outcome.kind] as never }
});
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "simulado", reasoning: "medium", catalogSize: catalog.length });
// Una receta: «Hemograma completo» (seguro) y una línea que las reglas no deciden («Hormona»: el modelo duda entre FSH y LH).
function recipe(lines: Array<[string, Outcome]>): AnalysisResult {
  const reading: SimpleReading = { requestedStudies: lines.map(([text]) => visual(text)), uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog, document: PRINTED,
    primary: { batch: batchOf(...lines.map(([text, outcome]) => shadowOf(text, outcome))) }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
  });
}
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1)]);
const incoming: IncomingImage = { messageId: "wamid.R", from: "59171234567", mediaUrl: "https://cdn.kapso.ai/r.jpg", caption: "Para control de fertilidad" };
async function photo(analysis: AnalysisResult, reasoning?: ReturnType<typeof fake>["resolver"]) {
  const sent: string[] = [];
  const deps: QuoteDeps = {
    downloadImage: vi.fn(async () => ({ bytes: JPEG })),
    loadCatalog: vi.fn(async () => catalog),
    analyze: vi.fn(async () => analysis),
    sendText: vi.fn(async (_to: string, body: string) => { sent.push(body); }),
    log: () => undefined,
    ...(reasoning ? { medicalReasoning: reasoning } : {})
  };
  const result = await handleImageMessage(incoming, deps);
  return { result, body: sent.join("\n") };
}

describe("foto: la línea que quedó en duda entre opciones del catálogo", () => {
  const withQuote = () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]);

  it("sin razonamiento: hemograma cotizado y la hormona como «Falta confirmar», como hoy", async () => {
    const { result, body } = await photo(withQuote());
    expect(result).toBe("quoted");
    expect(body).toContain("HEMOGRAMA COMPLETO — Bs 45");
    expect(body).toContain("Falta confirmar");
    expect(body).toContain("Bs 45*");
  });

  it("«on»: lo elegido suma al total, sin nota aparte, y ya no hay «Falta confirmar» ni «parcial»", async () => {
    const { resolver, calls } = fake(choose(1, "Para fertilidad se pide la FSH"));
    const { result, body } = await photo(withQuote(), resolver);
    expect(result).toBe("quoted");
    expect(body).toContain("FSH — Bs 90");
    expect(body).toContain("Bs 135*");
    expect(body).not.toContain("Lo elegimos");
    expect(body).not.toContain("Para fertilidad se pide la FSH");
    expect(body).not.toContain("Falta confirmar");
    expect(body).not.toContain("Cotización parcial");
    // Vio el pie de foto y las líneas de la receta.
    expect(calls[0]).toContain("Pie de foto: Para control de fertilidad");
    expect(calls[0]).toContain("Línea de la receta: Hemograma completo");
  });

  it("«on» sin nada seguro en la receta: cotiza lo elegido en vez de solo preguntar", async () => {
    const { resolver } = fake(choose(2, "Es la que corresponde"));
    const { result, body } = await photo(recipe([["Hormona", ambiguous("fsh", "lh")]]), resolver);
    expect(result).toBe("quoted");
    expect(body).toContain("LH — Bs 90");
    expect(body).not.toContain("Lo elegimos");
    expect(body).not.toContain("FSH — Bs 90");
  });

  it("«shadow» o un fallo del modelo: el paciente ve exactamente lo de hoy", async () => {
    const today = await photo(withQuote());
    expect(await photo(withQuote(), fake(choose(1), "shadow").resolver)).toEqual(today);
    expect(await photo(withQuote(), fake(new Error("timeout")).resolver)).toEqual(today);
    expect(await photo(withQuote(), fake({ decisions: [{ doubt: 1, action: "ASK", options: [], reason: "" }] }).resolver)).toEqual(today);
  });
});
