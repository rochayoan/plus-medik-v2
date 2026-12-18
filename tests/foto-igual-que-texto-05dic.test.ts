import { describe, expect, it } from "vitest";
import { assembleAnalysis, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import { textDecisionFor } from "../src/study-choice.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// FOTO = TEXTO (dueño, 05-dic; regla de siempre): una vez que la foto pasó a texto, cada línea sigue EXACTAMENTE las mismas reglas técnicas que el chat. Revisión del 05-dic con el catálogo
// real: 22 líneas se cotizaban distinto (por chat decidía la regla; por foto quedaba en duda porque una opción traía «algo más» en el nombre: VARON, NEONATAL, el combo ToRCH, «tipo 1 y 2»…).
// Cada caso compara la foto CONTRA el chat (textDecisionFor), así cualquier regla nueva del chat vale también para la foto.

const study = (id: string, name: string, priceBs: number, turnaroundText = "En el día"): CatalogStudy => ({
  id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText
});

const catalog: CatalogStudy[] = [
  study("hcg-m", "BETA HCG-CUANTITATIVA (FIA Fluorescencia)", 130),
  study("hcg-v", "BETA HCG-CUANTITATIVA - VARON (FIA Fluorescencia)", 130),
  study("hcg-cuali", "HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 40, "30 minutos"),
  study("tsh-eclia", "TSH (ECLIA)", 90),
  study("tsh-fia", "TSH (FIA Fluorescencia)", 100),
  study("tsh-neo", "TSH NEONATAL", 100),
  study("toxo-g-elisa", "TOXO IgG (ELISA)", 90),
  study("toxo-m-elisa", "TOXO IgM (ELISA)", 90),
  study("toxo-g", "INMUNO TOXO IgG", 70),
  study("toxo-m", "INMUNO TOXO IgM", 70),
  study("torch-r", "ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (PRUEBA RAPIDA)", 270, "3 horas"),
  study("torch-c", "ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (CUANTITATIVO)", 850, "24 horas"),
  study("rub-g", "RUBEOLA IgG", 170),
  study("rub-m", "RUBEOLA IgM", 170),
  study("hsv2-g", "HERPES tipo 2 IgG (Elisa)", 130),
  study("hsv2-m", "HERPES tipo 2 IgM (Elisa)", 130),
  study("hsv12-g", "HERPES tipo 1 y 2 IgG (Elisa)", 150),
  study("hsv12-m", "HERPES tipo 1 y 2 IgM (Elisa)", 150),
  study("cla-g", "CLAMIDIA IgG", 140),
  study("cla-m", "CLAMIDIA IgM", 140),
  study("cla-a", "CLAMIDIA IgA", 140),
  study("cla-pn", "Clamidia pneumoniae IgG - IgM", 350),
  study("dhea", "DHEA (Dehidroepiandrosterona)", 190),
  study("dheas", "DHEA-S (Sufato de Dehidroepiandrosterona)", 190),
  study("hiv-r", "HIV 1,2 (PRUEBA RAPIDA)", 50, "1 hora"),
  study("hiv-e", "HIV 1,2 AG-AC 4ta GENERACION (Elisa)", 150),
  study("tam-4", "Tamizaje Neonatal (4 enfermedades)", 850, "7 - 10 días"),
  study("tam-7", "Tamizaje Neonatal (7 enfermedades)", 950, "7 - 10 días"),
  study("tam-22", "Tamizaje Neonatal Beta 22 enfermedades", 2500, "15 días"),
  study("urico", "ACIDO URICO", 30),
  study("urico-orina", "ACIDO URICO EN ORINA 24 HORAS URICOSURIA", 45)
];

const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence: "high" });
const ambiguous = (...studyIds: string[]): Outcome => ({ kind: "AMBIGUOUS", studyIds, reason: "el texto no especifica la variante" });
const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "SEMANTIC", notes: [] });
const shadow = (literalText: string, outcome: Outcome, agreement = true): FinalShadow => ({
  literalText, outcome, agreement, passes: [outcome, outcome], modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: ["AMBIGUOUS", "AMBIGUOUS"] }
});
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "gpt-6.1-sol", reasoning: "medium", catalogSize: catalog.length });

function photo(text: string, outcome: Outcome, agreement = true, document: DocumentGate = PRINTED) {
  const reading: SimpleReading = { requestedStudies: [visual(text)], uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog, document,
    primary: { batch: batchOf(shadow(text, outcome, agreement)) }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
  });
}
const quoted = (result: ReturnType<typeof photo>) => (result.internal?.quoted?.lines ?? []).map((line) => line.id).sort();
const chat = (text: string) => {
  const decision = textDecisionFor(text, catalog);
  expect(decision.unresolved || decision.doubt.length > 0).toBe(false);
  return decision.sure.map((item) => item.id).sort();
};

describe("foto = texto: lo que el chat cotiza directo, la foto también (aunque el modelo dude entre versiones)", () => {
  it.each<[string, string[], string[]]>([
    ["BETA HCG CUANTITATIVA", ["hcg-m", "hcg-v"], ["hcg-m"]],
    ["HCG cuantitativa", ["hcg-m", "hcg-v"], ["hcg-m"]],
    ["Beta HCG cuantitativa en sangre", ["hcg-m", "hcg-v"], ["hcg-m"]],
    ["TSH", ["tsh-eclia", "tsh-fia", "tsh-neo"], ["tsh-eclia"]],
    ["Toxo IgG", ["toxo-g", "toxo-g-elisa", "torch-r", "torch-c"], ["toxo-g"]],
    ["Toxo IgM", ["toxo-m", "toxo-m-elisa", "torch-r", "torch-c"], ["toxo-m"]],
    ["Rubeola", ["rub-g", "rub-m", "torch-r", "torch-c"], ["rub-g", "rub-m"]],
    ["Herpes tipo 2", ["hsv2-g", "hsv2-m", "hsv12-g", "hsv12-m"], ["hsv2-g", "hsv2-m"]],
    ["Herpes tipo 2 IgG", ["hsv2-g", "hsv12-g"], ["hsv2-g"]],
    ["Clamidia", ["cla-g", "cla-m", "cla-a", "cla-pn"], ["cla-g", "cla-m"]],
    ["DHEA", ["dhea", "dheas"], ["dhea"]],
    ["HIV 1 2", ["hiv-r", "hiv-e"], ["hiv-r"]],
    ["Tamizaje neonatal", ["tam-4", "tam-7", "tam-22"], ["tam-4"]]
  ])("«%s» (el modelo duda entre %j) → %j, lo mismo que el chat", (text, options, expected) => {
    expect(chat(text)).toEqual(expected);
    expect(quoted(photo(text, ambiguous(...options)))).toEqual(expected);
  });

  it("las dos pasadas no coinciden en la versión → igual decide lo que cotiza el chat", () => {
    expect(quoted(photo("BETA HCG CUANTITATIVA", ambiguous("hcg-m", "hcg-v"), false))).toEqual(chat("BETA HCG CUANTITATIVA"));
  });

  it("el modelo eligió con certeza una versión que la línea no dice (la de VARÓN, la NEONATAL) → la del chat", () => {
    expect(quoted(photo("BETA HCG CUANTITATIVA", match("hcg-v")))).toEqual(["hcg-m"]);
    expect(quoted(photo("TSH", match("tsh-neo")))).toEqual(["tsh-eclia"]);
  });

  it("si la línea SÍ dice la versión, es esa (como por chat)", () => {
    expect(quoted(photo("Beta HCG cuantitativa varon", ambiguous("hcg-m", "hcg-v")))).toEqual(["hcg-v"]);
    expect(quoted(photo("TSH neonatal", ambiguous("tsh-eclia", "tsh-neo")))).toEqual(["tsh-neo"]);
    expect(quoted(photo("Toxo IgG ELISA", ambiguous("toxo-g", "toxo-g-elisa")))).toEqual(["toxo-g-elisa"]);
  });
});

describe("las protecciones de LECTURA no cambian", () => {
  it("una línea que el chat tampoco resuelve sigue en duda", () => {
    expect(quoted(photo("Estudio ilegible", ambiguous("tsh-eclia", "dhea")))).toEqual([]);
  });

  it("el verificador rechazó lo que propuso el modelo → revisión, aunque la línea sea clara", () => {
    expect(quoted(photo("TSH", { kind: "REJECTED", studyIds: ["tsh-neo"], reason: "variante" }))).toEqual([]);
  });

  it("el documento declara otra muestra («MUESTRA: ORINA») y la línea no la nombra → no se asume lo del chat", () => {
    const urine = { ...PRINTED, context: { muestra: "ORINA", conflicts: [], lines: [] } } as DocumentGate;
    expect(chat("ACIDO URICO")).toEqual(["urico"]);
    expect(quoted(photo("ACIDO URICO", ambiguous("urico", "urico-orina"), true, urine))).toEqual([]);
    expect(quoted(photo("ACIDO URICO", ambiguous("urico", "urico-orina")))).toEqual(["urico"]);
  });
});
