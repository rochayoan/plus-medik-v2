import { describe, expect, it } from "vitest";
import type { SimpleReading } from "../src/ai.js";
import { finalVisualStudiesOf } from "../src/analyze.js";
import { buildSimpleConsensus, normalizeStudyKey, type SimpleDispute } from "../src/consensus.js";
import { applyJudgeDecisions } from "../src/judge.js";
import type { CatalogStudy } from "../src/types.js";

// Un texto que es SOLO un calificador («IgG», «libre», «total») se escribe igual en varias líneas de la receta y significa un estudio distinto en cada una:
// su identidad incluye la línea. Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.

let n = 0;
const catalogStudy = (name: string): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs: 10, active: true, category: null, sampleType: null }) as unknown as CatalogStudy;
const CATALOG = ["ZETAINA IgG", "ZETAINA IgM", "GAMAINA IgG", "GAMAINA IgM", "BETAINA LIBRE", "BETAINA TOTAL", "DELTAINA LIBRE", "DELTAINA TOTAL", "UREA"].map(catalogStudy);

const row = (literalText: string, lineText?: string, confidence: "high" | "medium" | "low" = "high") => ({
  literalText,
  normalizedName: literalText,
  evidence: "explicit_text" as const,
  confidence,
  ...(lineText ? { lineText } : {})
});
const reading = (requestedStudies: ReturnType<typeof row>[]): SimpleReading => ({ requestedStudies, uncertainStudies: [], notes: "" }) as SimpleReading;
const finals = (a: SimpleReading, b: SimpleReading = a) => {
  const consensus = buildSimpleConsensus(a, b);
  return { consensus, studies: finalVisualStudiesOf(consensus, { resolvedStudies: [], unresolvedDisputes: [] }, CATALOG).map((study) => normalizeStudyKey(study.literalText)).sort() };
};

describe("calificadores repetidos en líneas distintas", () => {
  it("«X IgM / IgG» en dos líneas conserva los cuatro estudios, cada calificador con su analito", () => {
    const both = reading([
      row("ZETAINA IG M", "ZETAINA IG M / IG G"), row("IG G", "ZETAINA IG M / IG G"),
      row("GAMAINA IG M", "GAMAINA IG M / IG G"), row("IG G", "GAMAINA IG M / IG G")
    ]);
    expect(finals(both).studies).toEqual(["gamaina ig g", "gamaina ig m", "zetaina ig g", "zetaina ig m"]);
  });

  it("vale para cualquier calificador (libre / total), no solo isotipos", () => {
    const both = reading([
      row("Betaina libre", "Betaina libre / total"), row("total", "Betaina libre / total"),
      row("Deltaina libre", "Deltaina libre / total"), row("total", "Deltaina libre / total")
    ]);
    expect(finals(both).studies).toEqual(["betaina libre", "betaina total", "deltaina libre", "deltaina total"]);
  });

  it("empareja los dos lectores por la línea aunque los devuelvan en otro orden y con otra puntuación", () => {
    const a = reading([row("ZETAINA IgM", "ZETAINA IgM / IgG"), row("IgG", "ZETAINA IgM / IgG"), row("GAMAINA IgM", "GAMAINA IgM / IgG"), row("IgG", "GAMAINA IgM / IgG")]);
    const b = reading([row("IG G", "Gamaina ig m, ig g"), row("Gamaina IgM", "Gamaina ig m, ig g"), row("IG G", "Zetaina ig m, ig g"), row("Zetaina IgM", "Zetaina ig m, ig g")]);
    const result = finals(a, b);
    expect(result.consensus.disputes).toHaveLength(0);
    expect(result.studies).toEqual(["gamaina igg", "gamaina igm", "zetaina igg", "zetaina igm"]);
  });

  it("si van a disputa, cada una tiene su propia clave y el juez decide por separado", () => {
    const low = reading([row("IgG", "ZETAINA IgM / IgG", "low"), row("IgG", "GAMAINA IgM / IgG", "low")]);
    const { disputes } = buildSimpleConsensus(low, low);
    expect(disputes).toHaveLength(2);
    const keys = disputes.map((dispute: SimpleDispute) => dispute.key);
    expect(new Set(keys).size).toBe(2);
    const judged = applyJudgeDecisions(disputes, [
      { key: keys[0], verdict: "confirmed", reason: "se ve", reader: "none" },
      { key: keys[1], verdict: "rejected", reason: "tachado", reader: "none" }
    ]);
    expect(judged.resolvedStudies.map((study) => study.verdict)).toEqual(["confirmed", "rejected"]);
  });
});

describe("lo que no cambia", () => {
  it("un nombre completo repetido en dos líneas se cuenta una sola vez", () => {
    const both = reading([row("UREA", "UREA"), row("UREA", "Control: UREA")]);
    expect(finals(both).studies).toEqual(["urea"]);
  });

  it("el mismo calificador repetido en la MISMA línea se cuenta una sola vez", () => {
    const both = reading([row("ZETAINA IgM", "ZETAINA IgM / IgG"), row("IgG", "ZETAINA IgM / IgG"), row("IgG", "ZETAINA IgM / IgG")]);
    expect(finals(both).studies).toHaveLength(2);
  });

  it("sin línea no se puede saber si son dos: se conserva una, como antes", () => {
    const both = reading([row("IgG"), row("IgG")]);
    expect(buildSimpleConsensus(both, both).agreedStudies).toHaveLength(1);
  });

  it("si solo un lector da la línea, el calificador se empareja igual y no se duplica", () => {
    const a = reading([row("IgG", "ZETAINA IgM / IgG")]);
    const b = reading([row("IgG")]);
    const { agreedStudies, disputes } = buildSimpleConsensus(a, b);
    expect(agreedStudies).toHaveLength(1);
    expect(disputes).toHaveLength(0);
  });

  it("calificadores sin estudio que los nombre no heredan nada", () => {
    const both = reading([row("IgG", "ZETAINA / GAMAINA IgG"), row("ZETAINA", "ZETAINA / GAMAINA IgG"), row("GAMAINA", "ZETAINA / GAMAINA IgG")]);
    expect(finals(both).studies).toContain("igg");
  });
});

describe("misma palabra con una errata entre los dos lectores", () => {
  it("«Zetainamina» y «Zetainamia»: una sola fila para el juez, no dos estudios sueltos", () => {
    const { disputes, agreedStudies } = buildSimpleConsensus(reading([row("Zetainamina", "Zetainamina", "medium")]), reading([row("Zetainamia", "Zetainamia", "medium")]));
    expect(agreedStudies).toHaveLength(0);
    expect(disputes).toHaveLength(1);
    expect(disputes[0]).toMatchObject({ reason: "same_row_different_text" });
    expect(disputes[0]!.readerA.requested).toBeDefined();
    expect(disputes[0]!.readerB.requested).toBeDefined();
  });

  it("palabras cortas, con cifras o dos palabras distintas no se juntan", () => {
    for (const [first, second] of [["IgG", "IgM"], ["Vitamina B12", "Vitamina B10"], ["Zetaina total", "Gamaina total"], ["Hormona zetainamina", "Hormona zetainamia libre"]]) {
      const { disputes } = buildSimpleConsensus(reading([row(first!, first!, "medium")]), reading([row(second!, second!, "medium")]));
      expect(disputes.every((dispute) => dispute.reason !== "same_row_different_text")).toBe(true);
    }
  });
});
