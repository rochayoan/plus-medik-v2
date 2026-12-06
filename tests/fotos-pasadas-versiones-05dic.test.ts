import { describe, expect, it } from "vitest";
import { assembleAnalysis, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import type { CatalogStudy } from "../src/types.js";

// Fotos 04/05-dic (casos reales 0c4857a9c2 y 8b10eaa498): el estudio se leyó con certeza, pero las dos pasadas del catálogo eligieron versiones DISTINTAS del mismo análisis
// (una «IONOGRAMA 1», la otra «IONOGRAMA EN ORINA»). Antes quedaba en duda (semantic_passes_disagree) aunque el laboratorio ya decidió esa duda: ionograma → ionograma 1, sangre por defecto.
// Ahora decide la misma regla que cuando las dos pasadas dudan juntas. Estudios distintos, una pasada sin estudio u otra muestra declarada siguen en duda.

const study = (id: string, name: string, priceBs: number): CatalogStudy => ({
  id, code: null, name, normalizedName: name.toLowerCase(), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día"
});

const catalog: CatalogStudy[] = [
  study("iono1", "IONOGRAMA 1 (sodio, potasio, cloro)", 180),
  study("iono2", "IONOGRAMA 2 (sodio, potasio, cloro, calcio ionico)", 220),
  study("iono-orina", "IONOGRAMA EN ORINA (Sodio, Cloro, Potasio)", 240),
  study("sodio", "SODIO", 60),
  study("sodio-orina", "SODIO EN ORINA OCASIONAL O 24 HORAS", 80),
  study("urico", "ACIDO URICO", 30),
  study("urico-orina", "ACIDO URICO EN ORINA 24 HORAS URICOSURIA", 45),
  study("tsh-eclia", "TSH (ECLIA)", 90),
  study("tsh-fia", "TSH (FIA Fluorescencia)", 70),
  study("fsh", "FSH (ECLIA)", 90),
  study("lh", "LH (ECLIA)", 90)
];

const visual = (literalText: string, confidence: SimpleStudy["confidence"] = "high"): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence });
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const URINE_DOC: DocumentGate = { ...PRINTED, context: { muestra: "ORINA", conflicts: [], lines: [] } } as DocumentGate;

const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "SEMANTIC", notes: [] });
const ambiguous = (...studyIds: string[]): Outcome => ({ kind: "AMBIGUOUS", studyIds, reason: "el texto no especifica la variante" });
const noMatch: Outcome = { kind: "NO_MATCH", reason: "no hay un estudio con ese nombre" };

// Dos pasadas que NO coinciden: el resultado combinado es la duda entre todo lo que propusieron (como combine() en catalog-shadow.ts).
function disagree(literalText: string, a: Outcome, b: Outcome): FinalShadow {
  const ids = new Set<string>();
  for (const o of [a, b]) {
    if (o.kind === "MATCH") ids.add(o.studyId);
    else if (o.kind === "AMBIGUOUS" || o.kind === "REJECTED") o.studyIds.forEach((id) => ids.add(id));
  }
  const outcome: Outcome = { kind: "AMBIGUOUS", studyIds: [...ids], reason: "las dos pasadas independientes no coinciden" };
  return {
    literalText, outcome, agreement: false, passes: [a, b],
    modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: ([a.kind, b.kind] as unknown as FinalShadow["modelNotes"]["rawStatuses"]) }
  };
}
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "gpt-6.1-sol", reasoning: "medium", catalogSize: catalog.length });

function recipe(studies: SimpleStudy[], results: FinalShadow[], document: DocumentGate = PRINTED) {
  const reading: SimpleReading = { requestedStudies: studies, uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading),
    judgement: noJudgement,
    catalog,
    document,
    primary: { batch: batchOf(...results) },
    semanticAuto: true,
    partialAuto: true,
    handwrittenAllowed: true
  });
}
const quotedIds = (result: ReturnType<typeof recipe>) => (result.internal?.quoted?.lines ?? []).map((line) => line.id).sort();

describe("las dos pasadas eligen versiones distintas del mismo análisis: decide la regla del laboratorio", () => {
  it("EL CASO REAL: «IONOGRAMA», una pasada ionograma 1 y la otra ionograma en orina → IONOGRAMA 1 (elección fija y sangre por defecto)", () => {
    const result = recipe([visual("IONOGRAMA")], [disagree("IONOGRAMA", match("iono1"), match("iono-orina"))]);
    expect(result.matches[0]!.semanticPrimary?.contrast).toBe("LAB_RULE");
    expect(quotedIds(result)).toEqual(["iono1"]);
  });

  it.each(["Electrolitos", "IONOGRAMA SERICO", "ionograma"])("variación «%s» → IONOGRAMA 1", (text) => {
    const result = recipe([visual(text)], [disagree(text, match("iono1"), match("iono-orina"))]);
    expect(quotedIds(result)).toEqual(["iono1"]);
  });

  it("«ÁCIDO ÚRICO»: una pasada el de sangre y la otra el de orina 24 h → el de sangre", () => {
    const result = recipe([visual("ACIDO URICO SERICO")], [disagree("ACIDO URICO SERICO", match("urico"), match("urico-orina"))]);
    expect(quotedIds(result)).toEqual(["urico"]);
  });

  it("«SODIO SÉRICO»: una pasada sodio y la otra sodio en orina → SODIO", () => {
    const result = recipe([visual("SODIO SERICO")], [disagree("SODIO SERICO", match("sodio"), ambiguous("sodio", "sodio-orina"))]);
    expect(quotedIds(result)).toEqual(["sodio"]);
  });

  it("«TSH»: una pasada ECLIA y la otra FIA (mismo estudio, otro método) → la más barata, como cuando las dos dudan juntas", () => {
    const result = recipe([visual("TSH")], [disagree("TSH", match("tsh-eclia"), match("tsh-fia"))]);
    expect(quotedIds(result)).toEqual(["tsh-fia"]);
  });
});

describe("lo que sigue en duda", () => {
  it("estudios distintos: una pasada FSH y la otra LH → no elige", () => {
    const result = recipe([visual("FSH LH")], [disagree("FSH LH", match("fsh"), match("lh"))]);
    expect(result.matches[0]!.semanticPrimary?.contrast).not.toBe("LAB_RULE");
    expect(quotedIds(result)).toEqual([]);
  });

  // (05-dic, dueño: foto = texto) «IONOGRAMA» por chat es IONOGRAMA 1 (elección del laboratorio): aunque una pasada diga que no existe, la línea leída ya lo dice.
  it("una pasada dice que no hay estudio con ese nombre, pero la línea es un nombre que el chat cotiza → lo mismo que el chat", () => {
    const result = recipe([visual("IONOGRAMA")], [disagree("IONOGRAMA", match("iono1"), noMatch)]);
    expect(quotedIds(result)).toEqual(["iono1"]);
  });

  it("una pasada dice que no hay estudio y la línea tampoco la resuelve el chat → no elige", () => {
    const result = recipe([visual("ESTUDIO RARO")], [disagree("ESTUDIO RARO", match("iono1"), noMatch)]);
    expect(quotedIds(result)).toEqual([]);
  });

  it("el documento declara «MUESTRA: ORINA» y una pasada propuso la de orina → no asume sangre", () => {
    const result = recipe([visual("IONOGRAMA")], [disagree("IONOGRAMA", match("iono1"), match("iono-orina"))], URINE_DOC);
    expect(quotedIds(result)).toEqual([]);
  });

  // 06-dic (foto real «NA K»): «Na» es el símbolo del sodio → SODIO (regla del laboratorio, igual que en el chat). El ionograma 2 agrega cloro y calcio, que nadie pidió. Antes: no elegía.
  it("«NA SERICO»: una pasada sodio y la otra el ionograma 2 → SODIO (lo escrito, sin agregar lo no pedido)", () => {
    const result = recipe([visual("NA SERICO")], [disagree("NA SERICO", match("sodio"), match("iono2"))]);
    expect(quotedIds(result)).toEqual(["sodio"]);
  });

  it("lectura dudosa de la receta: aunque la regla decidiría, no se cotiza (la regla no salta los bloqueos de lectura)", () => {
    const result = recipe([visual("IONOGRAMA", "medium")], [disagree("IONOGRAMA", match("iono1"), match("iono-orina"))]);
    expect(quotedIds(result)).toEqual([]);
  });
});
