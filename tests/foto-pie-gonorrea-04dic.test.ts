import { describe, expect, it } from "vitest";
import type { SimpleReading } from "../src/ai.js";
import { assembleAnalysis } from "../src/analyze.js";
import { buildSimpleConsensus, normalizeStudyKey } from "../src/consensus.js";
import type { CatalogStudy } from "../src/types.js";
import { handleImageMessage, type QuoteDeps } from "../src/whatsapp-quote.js";

// Caso real 04-dic: orden de PlusMedik sin casillas marcadas, «Gonorrea IgG IgM» escrito a mano en «Otros», hoja doblada, y el pie de foto «Para gonorrea igg igm».
// Producción registró: lector A 2 estudios, lector B 1 seguro + 1 dudoso, juez sin resolver → 0 estudios → «No pudimos identificar estudios». Nombres y precios reales del catálogo.
const study = (id: string, name: string, priceBs: number): CatalogStudy =>
  ({ id: `uuid-${id}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category: null, sampleType: null, turnaroundText: "3 días", preparationText: null }) as unknown as CatalogStudy;
const catalog = [study("gon-g", "GONORREA IgG", 190), study("gon-m", "GONORREA IgM", 190), study("hcg", "HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 40)];
const row = (literalText: string) => ({ literalText, normalizedName: literalText, evidence: "explicit_text" as const, confidence: "high" as const, lineText: "Gonorrea IgG IgM" });
const readerA: SimpleReading = { requestedStudies: [row("Gonorrea IgG"), row("Gonorrea IgM")], uncertainStudies: [], notes: "" };
const readerB: SimpleReading = { requestedStudies: [row("Gonorrea IgG IgM")], uncertainStudies: ["IgM"], notes: "" };
const document = { documentType: "HANDWRITTEN_REQUEST" as const, completeDocumentVisible: false, agreement: true, integrityProblems: [], integrityKinds: ["HIDDEN", "ERASED"] };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

const replyFor = async (caption?: string) => {
  const consensus = buildSimpleConsensus(readerB, readerA);
  const judgement = { resolvedStudies: [], unresolvedDisputes: consensus.disputes.map((dispute) => ({ dispute, reason: "no se distingue" })) };
  const analysis = assembleAnalysis({ consensus, judgement, catalog, document, partialAuto: true, handwrittenAllowed: true, semanticAuto: true, ...(caption ? { caption } : {}) } as never);
  const sent: string[] = [];
  const lease = { owner: "o", fence: 1 };
  const deps = {
    audit: { claim: async () => ({ kind: "claimed", runId: "r", lease }), renewLease: async () => true, recordIgnored: async () => undefined, recordFailure: async () => undefined, recordReply: async () => undefined, recordEvidence: async () => undefined, reserveSend: async () => "reserved", confirmSend: async () => "proceed" },
    sendText: async (_to: string, body: string) => { sent.push(body); },
    loadCatalog: async () => catalog, analyze: async () => analysis,
    downloadImage: async () => ({ bytes: JPEG, contentType: "image/jpeg" }),
    log: () => undefined
  } as unknown as QuoteDeps;
  const result = await handleImageMessage({ messageId: `m-${caption ?? "sin"}`, from: "59170000000", mediaId: "x", ...(caption ? { caption } : {}) }, deps);
  return { result, body: sent[0] ?? "", analysis };
};

describe("caso real 04-dic: «Gonorrea IgG IgM» a mano y pie de foto", () => {
  it("con el pie «Para gonorrea igg igm»: cotiza GONORREA IgG + IgM (Bs 380) sin volver AUTO la lectura visual", async () => {
    const { result, body, analysis } = await replyFor("Para gonorrea igg igm");
    expect(result).toBe("quoted");
    expect(analysis.outcome).toBe("HUMAN_REVIEW");
    expect(analysis.finalVisualStudies).toEqual([]);
    expect(body).toContain("GONORREA IgG — Bs 190");
    expect(body).toContain("GONORREA IgM — Bs 190");
    expect(body).toContain("Total de los estudios cotizados: Bs 380");
    expect(body).not.toContain("No pudimos identificar");
  });

  it("sin pie: ya no dice «No pudimos identificar»; ofrece las dos para confirmar, fuera de total", async () => {
    const { result, body } = await replyFor();
    expect(result).toBe("no_quote");
    expect(body).toContain("GONORREA IgG");
    expect(body).toContain("GONORREA IgM");
    expect(body).not.toContain("Total de los estudios cotizados");
    expect(body).not.toContain("No pudimos identificar");
  });

  it("un pie que es indicación o pregunta no cotiza nada por sí mismo", async () => {
    for (const caption of ["es para mañana por favor", "¿cuánto cuesta esto?", "orden de la Dra. Pérez"]) {
      const { body, analysis } = await replyFor(caption);
      expect(analysis.captionQuote, caption).toBeUndefined();
      expect(body, caption).not.toContain("Total de los estudios cotizados");
    }
  });
});
