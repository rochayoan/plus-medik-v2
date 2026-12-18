import { describe, expect, it } from "vitest";
import { assembleAnalysis, type DocumentGate } from "../src/analyze.js";
import type { SimpleReading } from "../src/ai.js";
import { checkIdentity, studyQualifiers, type FinalShadow, type Outcome, type ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import { FUNCTION_DEFINITIONS } from "../src/document-function.js";
import { documentInstructions } from "../src/document-signal.js";
import type { SimpleJudgement } from "../src/judge.js";
import type { CatalogStudy } from "../src/types.js";

// Revisión de fotos del 04-dic (casos reales, sin datos del paciente).

const study = (id: string, name: string, priceBs: number, extra: Partial<CatalogStudy> = {}): CatalogStudy => ({ id, code: id, name, normalizedName: name.toLowerCase(), normalizedAliases: [], priceBs, active: true, ...extra });

describe("0b6cc4d8: una lista o cotización impresa de estudios es un pedido, no «otro documento»", () => {
  const request = FUNCTION_DEFINITIONS.find((line) => line.startsWith("- MEDICAL_REQUEST"))!;
  const other = FUNCTION_DEFINITIONS.find((line) => line.startsWith("- OTHER_NON_REQUEST"))!;

  it("la definición de solicitud incluye listas y cotizaciones de estudios por realizar, aunque no tengan firma", () => {
    expect(request).toMatch(/LISTA de estudios/);
    expect(request).toMatch(/cotizaci[oó]n o presupuesto/);
    expect(request).toMatch(/con o sin precios/);
  });

  it("lo que NO es solicitud queda explícito: resultados, comprobantes de pago, documentos de identidad (los otros casos del día siguen siendo «no es solicitud»)", () => {
    for (const kind of ["resultados", "comprobantes de pago", "documentos de identidad"]) expect(other).toContain(kind);
    expect(other).toMatch(/lista de estudios por realizar NO es OTHER_NON_REQUEST/);
  });

  it("las dos lecturas reciben la misma definición", () => {
    for (const variant of ["A", "B"] as const) {
      expect(documentInstructions(variant)).toContain("cotización o presupuesto");
      expect(documentInstructions(variant)).toContain("NOT_A_REQUEST: el documento no pide estudios por realizar");
    }
  });
});

describe("26ae4c38: «GLUCOSA» impreso es GLUCOSA aunque una pasada diga glucosuria", () => {
  const catalog = [
    study("uuid-glu", "GLUCOSA", 30, { normalizedAliases: ["glicemia"] }),
    study("uuid-gluo", "GLUCOSURIA - GLUCOSA EN ORINA 24 horas", 75),
    study("uuid-ins", "INSULINA BASAL", 100)
  ];
  const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "explicit_text", confidence: "high" });
  const reading = (...texts: string[]): SimpleReading => ({ requestedStudies: texts.map(visual), uncertainStudies: [], notes: "" });
  const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
  const DOC: DocumentGate = { documentType: "TEXT_EXPLICIT_REQUEST", completeDocumentVisible: true, agreement: true };
  const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "SEMANTIC", notes: [] });
  const shadow = (literalText: string, a: Outcome, b: Outcome): FinalShadow => ({
    literalText,
    outcome: a.kind === "MATCH" && b.kind === "MATCH" && a.studyId === b.studyId ? a : { kind: "AMBIGUOUS", studyIds: [a, b].flatMap((o) => (o.kind === "MATCH" ? [o.studyId] : [])), reason: "las pasadas no coinciden" },
    agreement: a.kind === "MATCH" && b.kind === "MATCH" && a.studyId === b.studyId,
    passes: [a, b],
    modelNotes: { reading: literalText, confidence: "high", reason: "", rawStatuses: ["MATCH", "MATCH"] }
  });
  const batch = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "modelo", reasoning: "medium", catalogSize: catalog.length });
  const assemble = (text: string, result: FinalShadow) => assembleAnalysis({ consensus: buildSimpleConsensus(reading(text), reading(text)), judgement: noJudgement, catalog, document: DOC, primary: { batch: batch(result) }, semanticAuto: true });

  it("EL CASO REAL: nombre exacto del catálogo + una pasada lo respalda → se cotiza GLUCOSA (Bs 30)", () => {
    const result = assemble("GLUCOSA", shadow("GLUCOSA", match("uuid-glu"), match("uuid-gluo")));
    expect(result.decision).toBe("AUTO_SAFE");
    expect(result.quote?.lines.map((line) => [line.id, line.priceBs])).toEqual([["uuid-glu", 30]]);
  });

  it("si NINGUNA pasada respalda el nombre exacto, sigue a revisión", () => {
    const result = assemble("GLUCOSA", shadow("GLUCOSA", match("uuid-gluo"), match("uuid-ins")));
    expect(result.decision).toBe("HUMAN_REVIEW");
    expect(result.reasons).toContain("semantic_passes_disagree");
  });

  it("por ALIAS (no por nombre) con pasadas en desacuerdo, sigue a revisión", () => {
    const result = assemble("GLICEMIA", shadow("GLICEMIA", match("uuid-glu"), match("uuid-gluo")));
    expect(result.decision).toBe("HUMAN_REVIEW");
  });
});

describe("5e49d77d: la muestra que declara el laboratorio manda sobre la que adivina la categoría", () => {
  const indican = study("uuid-ind", "TEST DE INDICAN", 250, { category: "OXIDOLOGIA", sampleType: "Orina 20 ml" });
  const glucosa = study("uuid-glu", "GLUCOSA", 30, { category: "QUIMICA SANGUINEA", sampleType: "Suero 500 ul" });
  const glucosuria = study("uuid-gluo", "GLUCOSURIA - GLUCOSA EN ORINA 24 horas", 75, { category: "URIANALISIS" });
  const catalog = [indican, glucosa, glucosuria];

  it("EL CASO REAL: «Test de Indican en orina» → TEST DE INDICAN pasa la verificación (antes: «contradicción en muestra»)", () => {
    expect([...studyQualifiers(indican).muestra]).toEqual(["orina"]);
    expect(checkIdentity("Test de Indican en orina", indican, catalog).ok).toBe(true);
  });

  it("«glucosa en orina» sigue sin poder ser GLUCOSA (suero es sangre)", () => {
    expect([...studyQualifiers(glucosa).muestra]).toEqual(["sangre"]);
    expect(checkIdentity("Glucosa en orina", glucosa, catalog).ok).toBe(false);
  });

  it("sin sample_type, o sin muestra adivinada por la categoría, nada cambia", () => {
    expect([...studyQualifiers(study("x", "ZINC", 1, { category: "OXIDOLOGIA" })).muestra]).toEqual(["sangre"]);
    expect([...studyQualifiers(study("y", "UROCULTIVO", 1, { category: "BACTERIOLOGIA - MICROBIOLOGIA", sampleType: "Orina" })).muestra]).toEqual([]);
  });
});
