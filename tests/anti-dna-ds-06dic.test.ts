import { describe, expect, it } from "vitest";
import { textDecisionFor } from "../src/study-choice.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// 06-dic: «anti dna ds» ofrecía la Elisa (Bs 160) y la IFI (Bs 320) en vez de cotizar la más barata: «ds» no contaba como «doble» (el nombre dice «ds (Doble Cadena)»). Regla de versiones: la más barata.
const study = (id: string, name: string, priceBs: number): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día" });
const catalog = [
  study("ss", "ANTI-DNA ss (Simple Cadena) IgG (Elisa)", 170),
  study("ds-elisa", "ANTI-DNA ds (Doble Cadena) IgG (Elisa)", 160),
  study("ds-ifi", "ANTI-DNA ds (Doble Cadena) IgG IFI", 320)
];
const sure = (text: string) => { const d = textDecisionFor(text, catalog); return d.doubt.length === 0 ? d.sure.map((s) => s.id).sort() : ["DUDA"]; };

describe("anti-DNA: «ds» = doble cadena y «ss» = simple cadena", () => {
  it.each([["anti dna ds", ["ds-elisa"]], ["anti-DNA doble cadena", ["ds-elisa"]], ["anti dna ds igg", ["ds-elisa"]], ["anti dna ss", ["ss"]], ["anti dna simple cadena", ["ss"]], ["anti dna ds ifi", ["ds-ifi"]]])("«%s» → %j", (text, expected) => {
    expect(sure(text)).toEqual(expected);
  });
});
