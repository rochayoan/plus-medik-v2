import { describe, expect, it } from "vitest";
import { assembleAnalysis, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import { possibleStudiesFromAnalysis } from "../src/quote-options.js";
import type { CatalogStudy } from "../src/types.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";

// Las dudas entre opciones (semantic_ambiguous) que más se repitieron en las fotos del 1-nov al 5-dic, con los nombres y precios REALES del catálogo (consulta F6b).
// Casi todas son de antes de las reglas del 25-nov: aquí se comprueba que hoy se deciden como dice docs/coordinacion/fotos-de-recetas.md, cuando la lectura es ese texto.

const study = (code: string, name: string, priceBs: number): CatalogStudy => ({
  id: `c${code}`, code, name, normalizedName: normalizeStudyKey(name), // como lo guarda el catálogo real (supabase-catalog.ts)
  normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día"
});

const catalog: CatalogStudy[] = [
  study("343", "GALACTOMANANO Antigeno (ASPERGILOSIS) CUANTITATIVO (Elisa)", 400),
  study("342", "GALACTOMANANO antigeno (ASPERGILOSIS) Inmunocromatografia", 430),
  study("352", "GALACTOMANANO IgG", 600),
  study("370", "AMONIACO", 270),
  study("369", "AMONIO", 200),
  study("145", "BETA HCG-CUANTITATIVA - VARON (FIA Fluorescencia)", 130),
  study("144", "BETA HCG-CUANTITATIVA (FIA Fluorescencia)", 130),
  study("450", "HCG SUB UNIDAD BETA-CUALITATIVA (HCG)", 40),
  study("83", "HEMOCULTIVO ADULTO - PEDIATRICO SERIADO X 2- CONVENCIONAL", 300),
  study("84", "HEMOCULTIVO ADULTO - PEDIATRICO SERIADO X3- CONVENCIONAL", 450),
  study("82", "HEMOCULTIVO ADULTO - PEDIATRICO SIMPLE - CONVENCIONAL", 150),
  study("178", "TSH (ECLIA)", 90),
  study("179", "TSH (FIA Fluorescencia)", 100),
  study("536", "VITAMINA D 1,25 Dihidroxi Calcifidol", 350),
  study("537", "VITAMINA D 25 (OH) (ECLIA)", 200),
  study("538", "VITAMINA D 25 (OH) (FIA Fluorescencia)", 160),
  study("539", "VITAMINA D3 (Colecalciferol)", 350),
  study("231", "INMUNO TOXO IgG", 70),
  study("238", "TOXO IgG (ELISA)", 90),
  study("232", "INMUNO TOXO IgM", 70),
  study("239", "TOXO IgM (ELISA)", 90),
  study("366", "ACIDO URICO", 30),
  study("503", "ACIDO URICO EN ORINA 24 HORAS URICOSURIA", 80),
  study("413", "IONOGRAMA 1 (sodio, potasio, cloro)", 180),
  study("414", "IONOGRAMA 2 (sodio, potasio, cloro, calcio ionico)", 220),
  study("517", "IONOGRAMA EN ORINA (Sodio, Cloro, Potasio)", 240),
  study("207", "HEPATITIS B ANTIGENO DE SUP. (ECLIA)", 140),
  study("453", "HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)", 70),
  study("257", "PSA TOTAL (ECLIA)", 90),
  study("258", "PSA TOTAL (FIA Fluorescencia)", 120),
  study("195", "CITOMEGALOVIRUS IgG", 130),
  study("196", "CITOMEGALOVIRUS IgM", 130),
  study("297", "DETECCION CUANTITATIVA (CARGA VIRAL) CITOMEGALOVIRUS (CMV)", 600),
  study("209", "HEPATITIS B ANTICORE IgG", 200),
  study("210", "HEPATITIS B ANTICORE IgM", 200),
  study("208", "HEPATITIS B ANTICORE TOTAL", 150),
  study("14", "ANA (ANTICUERPOS ANTINUCLEARES) Elisa", 170),
  study("15", "ANA / FAN HEP2 IFI", 200),
  study("16", "ANCA C - PR3 Elisa", 130),
  study("17", "ANCA C - PR3 IFI", 390),
  study("172", "T4 LIBRE (ECLIA)", 90),
  study("174", "T4 TOTAL (ECLIA)", 90),
  study("23", "ANTI-CCP (FIA Fluorescencia)", 150),
  study("24", "ANTI-CCP3 (3ra. Generación) Elisa", 270),
  study("234", "RUBEOLA IgG", 170),
  study("235", "RUBEOLA IgM", 170),
  study("284", "GIARDIA (AG. EN HECES prueba rapida)", 180),
  study("487", "Giardiasis Elisa", 280),
  study("52", "ANTICUERPOS ANTI-TIROGLOBULINA a-TG (CLIA)", 160),
  study("53", "ANTICUERPOS ANTI-TIROGLOBULINA a-TG (ECLIA)", 140),
  study("79", "CULTIVO MICOLOGICO - CONVENCIONAL", 90),
  study("85", "MICOLÓGICO DIRECTO - MICROSCOPIA KOH 10 %", 50),
  study("376", "COLESTEROL HDL", 35),
  study("377", "COLESTEROL LDL", 30),
  study("378", "COLESTEROL TOTAL", 35),
  study("379", "COLESTEROL VLDL", 30)
];

const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence: "high" });
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const ambiguous = (...codes: string[]): Outcome => ({ kind: "AMBIGUOUS", studyIds: codes.map((code) => `c${code}`), reason: "el texto no especifica la variante" });
const shadow = (literalText: string, outcome: Outcome): FinalShadow => ({
  literalText, outcome, agreement: true, passes: [outcome, outcome],
  modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: ([outcome.kind, outcome.kind] as unknown as FinalShadow["modelNotes"]["rawStatuses"]) }
});
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "gpt-6.1-sol", reasoning: "medium", catalogSize: catalog.length });

function photo(text: string, ...codes: string[]) {
  const reading: SimpleReading = { requestedStudies: [visual(text)], uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog, document: PRINTED,
    primary: { batch: batchOf(shadow(text, ambiguous(...codes))) }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
  });
}
const quoted = (result: ReturnType<typeof photo>) => (result.internal?.quoted?.lines ?? []).map((line) => line.code).sort();
const offered = (result: ReturnType<typeof photo>) => possibleStudiesFromAnalysis(result, catalog).map((s) => s.code).sort();

describe("dudas reales de noviembre: hoy las decide la regla del laboratorio", () => {
  it.each<[string, string[], string[]]>([
    ["TSH", ["178", "179"], ["178"]],                                   // sin método: la más barata (ECLIA Bs 90)
    ["PSA TOTAL", ["257", "258"], ["257"]],
    ["Vitamina D", ["536", "537", "538", "539"], ["538"]],             // elección fija: 25 (OH) FIA
    ["Toxo IgG", ["231", "238"], ["231"]],                             // la más barata (dueño, 29-nov)
    ["Toxo IgM", ["232", "239"], ["232"]],
    ["Acido urico", ["366", "503"], ["366"]],                          // sangre por defecto
    ["Ionograma", ["413", "414", "517"], ["413"]],                     // elección fija: ionograma 1
    ["HBsAg", ["207", "453"], ["453"]],                                // elección fija: prueba rápida
    ["CMV", ["195", "196", "297"], ["195", "196"]],                    // IgG + IgM, sin carga viral
    ["Anticore", ["208", "209", "210"], ["208"]],                      // anticore: TOTAL
    ["ANA", ["14", "15"], ["14"]],                                     // el más barato salvo método
    ["ANCA C", ["16", "17"], ["16"]],
    ["T4", ["172", "174"], ["174"]],                                   // TOTAL por defecto
    ["Anti CCP", ["23", "24"], ["23"]],
    ["Rubeola", ["234", "235"], ["234", "235"]],                       // IgG + IgM
    ["Giardia", ["284", "487"], ["284"]],
    ["Anti tiroglobulina", ["52", "53"], ["53"]],
    ["Micologico", ["79", "85"], ["85"]],                              // elección fija: directo KOH
    ["Colesterol", ["376", "377", "378", "379"], ["378"]],             // elección fija: total
    ["Hemocultivo", ["82", "83", "84"], ["82"]]                        // simple (revisión de noviembre)
  ])("«%s» → %j", (text, codes, expected) => {
    expect(quoted(photo(text, ...codes))).toEqual(expected.sort());
  });
});

describe("las dos dudas que siguieron después del 26-nov (29-11), con su regla", () => {
  it.each(["GALACTOMANANO", "Galactomanano serico", "Antigeno galactomanano", "Galactomanano en sangre", "Galactomanano (Aspergillus)"])("«%s» → antígeno ELISA (elección fija)", (text) => {
    expect(quoted(photo(text, "343", "342", "352"))).toEqual(["343"]);
  });

  it("«Galactomanano IgG» nombra la clase → el IgG, no la elección fija del antígeno", () => {
    expect(quoted(photo("Galactomanano IgG", "343", "342", "352"))).toEqual(["352"]);
  });

  it.each(["AMONIO", "Amonio serico", "Amonio en sangre", "Amonio plasmatico"])("«%s» → AMONIO", (text) => {
    expect(quoted(photo(text, "370", "369"))).toEqual(["369"]);
  });

  it("«AMONIACO» → AMONIACO", () => {
    expect(quoted(photo("AMONIACO", "370", "369"))).toEqual(["370"]);
  });
});

describe("siglas y sinónimos aprobados (study-synonyms.ts) en la regla de versiones", () => {
  it.each<[string, string[], string[]]>([
    ["CMV IgG", ["195", "196", "297"], ["195"]],                       // la clase escrita manda
    ["CMV IgM", ["195", "196"], ["196"]],
    ["Toxoplasmosis", ["231", "238", "232", "239"], ["231", "232"]]    // sinónimo de toxo → IgG + IgM, las más baratas
  ])("«%s» → %j", (text, codes, expected) => {
    expect(quoted(photo(text, ...codes))).toEqual(expected.sort());
  });

  it("«CMV carga viral» nombra la prueba molecular → nunca IgG + IgM en su lugar", () => {
    const codes = quoted(photo("CMV carga viral", "195", "196", "297"));
    expect(codes).not.toContain("195");
    expect(codes).not.toContain("196");
  });

  // (05-dic, dueño: foto = texto) «HBV» por chat ya se cotiza con la elección del laboratorio para hepatitis B (la prueba rápida del antígeno de superficie): la foto, igual.
  it("«HBV» (hepatitis B) aunque el modelo dude entre antígeno de superficie y anticore → lo mismo que el chat: la prueba rápida del antígeno de superficie", () => {
    expect(quoted(photo("HBV", "207", "208"))).toEqual(["453"]);
  });
});

describe("foto = texto (dueño, 05-dic)", () => {
  // Antes se dejaba en duda a propósito. El dueño: la foto transcrita sigue las MISMAS reglas que el chat, y por chat «beta hcg cuantitativa» es la versión sin agregados (la «VARON» solo si se nombra).
  it("Beta HCG cuantitativa → la general, como por chat (la de varón solo si la receta lo dice)", () => {
    expect(quoted(photo("Beta HCG cuantitativa", "144", "145"))).toEqual(["144"]);
    expect(quoted(photo("Beta HCG cuantitativa varon", "144", "145"))).toEqual(["145"]);
  });
});
