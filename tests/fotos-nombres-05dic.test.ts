import { describe, expect, it } from "vitest";
import { assembleAnalysis, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import { possibleStudiesFromAnalysis } from "../src/quote-options.js";
import type { CatalogStudy } from "../src/types.js";

// Fotos 04/05-dic (mensajes reales «te lo confirma la doctora»): nombres que el laboratorio ya sabe cotizar pero que llegaron escritos de otra forma.
//   · «LIPIDOS (PERFIL LIPIDICO)»: el nombre conocido va entre paréntesis y aclara lo de fuera → el grupo del perfil lipídico. «LIPIDOS TOTALES» (un estudio aparte) no cambia.
//   · «Coproprarasitalogico»: errata de un nombre con elección del laboratorio → se OFRECE (nunca se cobra por una errata).

const study = (id: string, name: string, priceBs: number): CatalogStudy => ({
  id, code: null, name, normalizedName: name.toLowerCase(), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día"
});

const catalog: CatalogStudy[] = [
  study("col-total", "COLESTEROL TOTAL", 30),
  study("col-hdl", "COLESTEROL HDL", 35),
  study("col-ldl", "COLESTEROL LDL", 35),
  study("trig", "TRIGLICERIDOS", 30),
  study("lip-totales", "LIPIDOS TOTALES", 50),
  study("paras-simple", "PARASITOLOGICO SIMPLE", 30),
  study("paras-seriado", "PARASITOLOGICO SERIADO", 40),
  study("moco-paras", "MOCO FECAL + PARASITOLOGICO", 50),
  study("tsh", "TSH (ECLIA)", 90),
  study("t4l", "T4 LIBRE (ECLIA)", 90)
];

const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence: "high" });
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const noMatch: Outcome = { kind: "NO_MATCH", reason: "no hay un estudio con ese nombre" };
const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "SEMANTIC", notes: [] });
const shadow = (literalText: string, outcome: Outcome): FinalShadow => ({
  literalText, outcome, agreement: true, passes: [outcome, outcome],
  modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: ([outcome.kind, outcome.kind] as unknown as FinalShadow["modelNotes"]["rawStatuses"]) }
});
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "gpt-6.1-sol", reasoning: "medium", catalogSize: catalog.length });

function recipe(studies: SimpleStudy[], results: FinalShadow[]) {
  const reading: SimpleReading = { requestedStudies: studies, uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog, document: PRINTED,
    primary: { batch: batchOf(...results) }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
  });
}
const quotedIds = (result: ReturnType<typeof recipe>) => (result.internal?.quoted?.lines ?? []).map((line) => line.id).sort();
const offeredIds = (result: ReturnType<typeof recipe>) => possibleStudiesFromAnalysis(result, catalog).map((s) => s.id).sort();
const LIPID_PROFILE = ["col-hdl", "col-ldl", "col-total", "trig"];

describe("nombre conocido entre paréntesis", () => {
  it("EL CASO REAL: «LIPIDOS (PERFIL LIPIDICO)» → el perfil lipídico del laboratorio", () => {
    const result = recipe([visual("LIPIDOS (PERFIL LIPIDICO)")], [shadow("LIPIDOS (PERFIL LIPIDICO)", noMatch)]);
    expect(quotedIds(result)).toEqual(LIPID_PROFILE);
  });

  it.each(["Perfil lipídico (lípidos)", "LIPIDOS (PERFIL DE LIPIDOS)", "Lipidograma (perfil lipidico)"])("variación «%s» → el perfil lipídico", (text) => {
    const result = recipe([visual(text)], [shadow(text, noMatch)]);
    expect(quotedIds(result)).toEqual(LIPID_PROFILE);
  });

  it("«LIPIDOS TOTALES (PERFIL LIPIDICO)»: lo de fuera ya es OTRO estudio del catálogo → no se cambia por el perfil", () => {
    const result = recipe([visual("LIPIDOS TOTALES (PERFIL LIPIDICO)")], [shadow("LIPIDOS TOTALES (PERFIL LIPIDICO)", noMatch)]);
    expect(quotedIds(result)).not.toEqual(LIPID_PROFILE);
  });

  it("el paréntesis no es un nombre conocido («TSH (control)») → nada cambia: sigue lo que diga la búsqueda", () => {
    const result = recipe([visual("TSH (control)")], [shadow("TSH (control)", match("tsh"))]);
    expect(quotedIds(result)).toEqual(["tsh"]);
  });

  it.each(["PERFIL LIPIDICO (colesterol, trigliceridos)", "PERFIL LIPIDICO (HDL y LDL)", "Perfil lipídico (colesterol + HDL)"])("«%s»: el paréntesis es una LISTA de estudios → no se cobra el perfil entero", (text) => {
    const result = recipe([visual(text)], [shadow(text, noMatch)]);
    expect(quotedIds(result)).not.toEqual(LIPID_PROFILE);
  });

  it("dos nombres conocidos que no son lo mismo («PERFIL LIPIDICO (COPROPARASITOLOGICO)») → no elige ninguno", () => {
    const result = recipe([visual("PERFIL LIPIDICO (COPROPARASITOLOGICO)")], [shadow("PERFIL LIPIDICO (COPROPARASITOLOGICO)", noMatch)]);
    expect(quotedIds(result)).toEqual([]);
  });
});

describe("errata de un nombre con elección del laboratorio", () => {
  it("EL CASO REAL: «Coproprarasitalogico» → se OFRECE el parasitológico simple, sin cobrarlo", () => {
    const result = recipe([visual("Coproprarasitalogico")], [shadow("Coproprarasitalogico", noMatch)]);
    expect(quotedIds(result)).toEqual([]);
    expect(offeredIds(result)).toEqual(["paras-simple"]);
  });

  it("«coproparasitologico» bien escrito → se cotiza el parasitológico simple (regla del laboratorio)", () => {
    const result = recipe([visual("coproparasitologico")], [shadow("coproparasitologico", noMatch)]);
    expect(quotedIds(result)).toEqual(["paras-simple"]);
  });
});
