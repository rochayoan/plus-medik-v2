import { describe, expect, it } from "vitest";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { antibodyClassClash, isOnlyMethod } from "../src/mention-cleanup.js";
import type { CatalogStudy } from "../src/types.js";

// 05-dic, caso real 4 (05-12 13:13): «proceder por IFI ELISA CHAGAS IgG y IgM». El modelo separó «IFI» como si fuera un estudio: se ofrecieron ANA, ANCA y Anti-DNA «para ifi» (nada que ver), y para
// el IgM se ofrecía también CHAGAS IgG ELISA. Reglas por clase: un MÉTODO solo no es un estudio; la CLASE de anticuerpo pedida (IgG/IgM/IgA/IgE) no se cambia por otra. Nombres y precios del catálogo real.

let n = 0;
const study = (name: string, priceBs: number): CatalogStudy =>
  ({ id: `m${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category: null, sampleType: null, turnaroundText: "3 días", preparationText: null }) as unknown as CatalogStudy;
const CATALOG = [
  study("HAI CHAGAS", 60),
  study("INMUNO CHAGAS IgM", 70),
  study("INMUNO CHAGAS IgG", 70),
  study("CHAGAS IgG ELISA", 70),
  study("ANA / FAN HEP2 IFI", 200),
  study("ANCA C - PR3 IFI", 390),
  study("ANCA P - MPO IFI", 390),
  study("ANTI-DNA ds (Doble Cadena) IgG IFI", 320),
  study("HIV 1,2 AG-AC 4ta GENERACION (Elisa)", 150)
];
type Result = { facts?: Array<{ text: string; refs: string[] }>; noData?: string };
const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });
const names = (refs: string[]) => refs.map((ref) => CATALOG.find((item) => item.id === ref.split(":")[1])?.name).filter(Boolean).sort();
const run = async (studies: string[]) => {
  const result = (await tool.run({ studies } as never, { now: new Date(), patientText: studies.join(" ") } as never)) as Result;
  return {
    quoted: names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []),
    offered: names((result.facts ?? []).flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("option:"))),
    noData: result.noData
  };
};
const UNRELATED = ["ANA / FAN HEP2 IFI", "ANCA C - PR3 IFI", "ANCA P - MPO IFI", "ANTI-DNA ds (Doble Cadena) IgG IFI"];

describe("caso 4: «IFI» suelto no es un estudio", () => {
  it("caso real tal como lo separó el modelo: [«IFI», «ELISA CHAGAS IgG», «IgM»] → nada de ANA/ANCA/Anti-DNA", async () => {
    const result = await run(["IFI", "ELISA CHAGAS IgG", "IgM"]);
    expect(result.quoted).toEqual(["CHAGAS IgG ELISA"]);
    expect(result.offered).toEqual(["INMUNO CHAGAS IgM"]);
    for (const name of UNRELATED) expect([...result.quoted, ...result.offered]).not.toContain(name);
  });
  it("la frase entera («proceder por IFI ELISA CHAGAS IgG y IgM») tampoco", async () => {
    const result = await run(["proceder por IFI ELISA CHAGAS IgG y IgM"]);
    for (const name of UNRELATED) expect([...result.quoted, ...result.offered]).not.toContain(name);
    expect(result.offered).not.toContain("CHAGAS IgG ELISA");
  });
  it.each([["IFI"], ["ELISA"], ["por IFI"], ["proceder por IFI"], ["inmunofluorescencia"]])("solo el método %j → no se cotiza nada", async (...studies) => {
    expect(isOnlyMethod(studies.join(" "))).toBe(true);
    expect((await run(studies)).noData).toBe("NOT_QUOTABLE");
  });
  it("un método que va CON su estudio sigue funcionando («HIV ELISA», «chagas por elisa»)", async () => {
    expect((await run(["HIV ELISA"])).quoted).toEqual(["HIV 1,2 AG-AC 4ta GENERACION (Elisa)"]);
    expect((await run(["chagas por elisa"])).quoted).toEqual(["CHAGAS IgG ELISA"]);
  });
});

describe("la clase de anticuerpo pedida manda", () => {
  it.each([
    ["chagas igm", "CHAGAS IgG ELISA", true],
    ["chagas igg", "INMUNO CHAGAS IgM", true],
    ["chagas igg", "CHAGAS IgG ELISA", false],
    ["chagas", "CHAGAS IgG ELISA", false],
    ["hai chagas", "HAI CHAGAS", false],
    ["toxo igg igm", "INMUNO TOXO IgM", false]
  ])("«%s» contra %s → choca: %s", (mention, name, clash) => expect(antibodyClassClash(mention, name)).toBe(clash));
  it("«Chagas IgM IFI» ya no ofrece la IgG ELISA", async () => {
    const result = await run(["Chagas IgM IFI"]);
    expect([...result.quoted, ...result.offered]).toEqual(["INMUNO CHAGAS IgM"]);
  });
});
