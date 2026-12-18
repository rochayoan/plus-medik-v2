import { describe, expect, it } from "vitest";
import type { SimpleReading } from "../src/ai.js";
import { finalVisualStudiesOf } from "../src/analyze.js";
import { buildSimpleConsensus, normalizeStudyKey } from "../src/consensus.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import type { CatalogStudy } from "../src/types.js";

// Un guion delante de una variante («X - IgM») la une a su estudio: no son dos pedidos («X», que cotiza IgG + IgM, y además «X IgM»).
// Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.
const split = (text: string) => splitStudyMentions(text);

describe("guion hacia una variante", () => {
  it.each(["zetaina - IgM", "zetaina -IgM", "zetaina – ig m", "Zetaina\n-IgM", "zetaina-IgM"])("«%s» es una sola mención", (text) => {
    expect(split(text).map((mention) => mention.replace(/ig m/, "igm"))).toEqual(["zetaina igm"]);
  });

  it.each(["zetaina - IgG - IgM", "zetaina\n-IgG\n-IgM", "zetaina - IgG y IgM", "zetaina -IgG/IgM"])("«%s» son sus dos variantes y nada más", (text) => {
    expect(split(text)).toEqual(["zetaina igg", "zetaina igm"]);
  });

  it("un guion entre dos estudios sigue separando", () => {
    expect(split("zetaina - gamaina")).toEqual(["zetaina", "gamaina"]);
  });

  it("una viñeta delante de un nombre que empieza por la variante no se une a la línea anterior", () => {
    expect(split("- IgG zetaina\n- IgM gamaina")).toEqual(["igg zetaina", "igm gamaina"]);
  });

  it("las inmunoglobulinas que suelen pedirse solas no se unen", () => {
    expect(split("zetaina - IgE")[0]).toBe("zetaina");
  });
});

describe("la variante heredada no arrastra el guion", () => {
  let n = 0;
  const catalogStudy = (name: string): CatalogStudy =>
    ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs: 10, active: true, category: null, sampleType: null }) as unknown as CatalogStudy;
  const row = (literalText: string, normalizedName: string) => ({ literalText, normalizedName, evidence: "explicit_text" as const, confidence: "high" as const, lineText: "Zetaina - IgG - IgM" });

  it("«Zetaina - IgG - IgM»: la segunda queda «zetaina IgM», sin repetir el analito", () => {
    const reading = { requestedStudies: [row("Zetaina - IgG", "Zetaina IgG"), row("- IgM", "Zetaina IgM")], uncertainStudies: [], notes: "" } as SimpleReading;
    const studies = finalVisualStudiesOf(buildSimpleConsensus(reading, reading), { resolvedStudies: [], unresolvedDisputes: [] }, ["ZETAINA IgG", "ZETAINA IgM"].map(catalogStudy));
    expect(studies.map((study) => [study.literalText, study.normalizedName])).toContainEqual(["zetaina IgM", "Zetaina IgM"]);
  });
});
