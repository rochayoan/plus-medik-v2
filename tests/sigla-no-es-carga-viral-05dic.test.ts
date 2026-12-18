import { describe, expect, it } from "vitest";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { textDecisionFor } from "../src/study-choice.js";
import type { CatalogStudy } from "../src/types.js";

// 05-dic (pendiente que dejó el PR #109 de fotos): por TEXTO, «CMV» se cotizaba como la carga viral de Bs 600 (la sigla solo está en ese nombre del catálogo) y «CMV IgG» ofrecía el ToRCH.
// Regla por clase: sin pedir una prueba molecular, una sigla que solo da la carga viral (o nada seguro) se resuelve con su sinónimo aprobado (cmv = citomegalovirus). Nombres y precios reales.
let n = 0;
const study = (name: string, priceBs: number): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category: null, sampleType: null, turnaroundText: null, preparationText: null }) as unknown as CatalogStudy;
const CATALOG = [
  study("CITOMEGALOVIRUS IgG", 90),
  study("CITOMEGALOVIRUS IgM", 90),
  study("DETECCION CUANTITATIVA (CARGA VIRAL) CITOMEGALOVIRUS (CMV)", 600),
  study("ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (PRUEBA RAPIDA)", 250),
  study("ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (CUANTITATIVO)", 900),
  study("INMUNO TOXO IgG", 70),
  study("INMUNO TOXO IgM", 70),
  study("HEPATITIS C (PRUEBA RAPIDA)", 60)
];
const sure = (text: string) => textDecisionFor(text, CATALOG).sure.map((item) => item.name).sort();

describe("una sigla no es la carga viral si no se pidió", () => {
  it.each([
    ["cmv", ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]],
    ["CMV", ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]],
    ["CMV IgG", ["CITOMEGALOVIRUS IgG"]],
    ["cmv igm", ["CITOMEGALOVIRUS IgM"]],
    ["cmv igg igm", ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]],
    ["examen de cmv", ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]],
    ["citomegalovirus", ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]]
  ])("«%s» → %j", (text, expected) => expect(sure(text)).toEqual(expected));

  it.each([
    "carga viral cmv",
    "cmv carga viral",
    "deteccion de cmv"
  ])("si pide la prueba molecular («%s»), sigue siendo la carga viral", (text) => expect(sure(text)).toEqual(["DETECCION CUANTITATIVA (CARGA VIRAL) CITOMEGALOVIRUS (CMV)"]));

  it("lo que ya salía bien no cambia («toxo», «hcv», «torch»)", () => {
    expect(sure("toxo")).toEqual(["INMUNO TOXO IgG", "INMUNO TOXO IgM"]);
    expect(sure("hcv")).toEqual(["HEPATITIS C (PRUEBA RAPIDA)"]);
    expect(sure("torch")).not.toContain("CITOMEGALOVIRUS IgG");
  });
});

// La herramienta del agente (quote_studies) tiene su propia búsqueda: la misma regla, con el mismo catálogo.
const TOOL_CATALOG = [
  ...CATALOG,
  study("TUBERCULOSIS IgG Elisa", 120),
  study("TUBERCULOSIS IgM Elisa", 120),
  study("MYCOBACTERIUM TUBERCULOSIS (MTB) qPCR", 450),
  study("GIARDIA (AG. EN HECES prueba rapida)", 60),
  study("PANEL GASTROINTESTINAL qPCR (24 PATOGENOS) VIRUS: Sapovirus, Astrovirus, Rotavirus A, Norovirus BACTERIAS: Campylobacter, Salmonella PARASITOS: Giardia lamblia, Cryptosporidium", 1500)
];
type ToolResult = { facts?: Array<{ text: string; refs: string[] }>; noData?: string };
const tool = quoteStudiesTool({ loadCatalog: async () => TOOL_CATALOG });
const toolNames = (refs: string[]) => refs.map((ref) => TOOL_CATALOG.find((item) => item.id === ref.split(":")[1])?.name).filter(Boolean).sort();
const quoted = async (studies: string[]) => {
  const result = (await tool.run({ studies } as never, { now: new Date(), patientText: studies.join(" ") } as never)) as ToolResult;
  return {
    sure: toolNames(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []),
    offered: toolNames((result.facts ?? []).flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("option:")))
  };
};

describe("herramienta del agente: la sigla y la carga viral", () => {
  it.each([
    [["cmv"], ["CITOMEGALOVIRUS IgG", "CITOMEGALOVIRUS IgM"]],
    [["CMV IgG"], ["CITOMEGALOVIRUS IgG"]],
    [["cmv igm"], ["CITOMEGALOVIRUS IgM"]],
    [["carga viral cmv"], ["DETECCION CUANTITATIVA (CARGA VIRAL) CITOMEGALOVIRUS (CMV)"]],
    [["tuberculosis"], ["TUBERCULOSIS IgG Elisa", "TUBERCULOSIS IgM Elisa"]],
    [["giardia"], ["GIARDIA (AG. EN HECES prueba rapida)"]]
  ])("%j → cotiza %j sin opciones", async (studies, expected) => {
    const result = await quoted(studies);
    expect(result.sure).toEqual(expected);
    expect(result.offered).toEqual([]);
  });
});
