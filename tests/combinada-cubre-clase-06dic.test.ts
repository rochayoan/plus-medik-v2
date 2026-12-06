import { describe, expect, it } from "vitest";
import { textDecisionFor } from "../src/study-choice.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// 06-dic (dueño): si se pide UNA clase («dengue igm») o las dos («torch igg igm») y hay una prueba combinada que las cubre y es más barata, va la combinada (sin método = el más barato).
// Antes quedaba en duda entre la ELISA y el test rápido. Si se nombra el método, manda el método.
const study = (id: string, name: string, priceBs: number): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día" });
const catalog = [
  study("dengue-igm", "DENGUE IgM ELISA", 185),
  study("dengue-igg", "DENGUE IgG ELISA", 185),
  study("dengue-rapido", "DENGUE TEST RAPIDO IgG E IgM", 70),
  study("torch-rapido", "ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (PRUEBA RAPIDA)", 270),
  study("torch-cuanti", "ToRCH IgG IgM Toxo, Rubeola, CMV, HSV 1/2 COMBO (CUANTITATIVO)", 850),
  study("herpes-igg", "HERPES tipo 1 y 2 IgG (Elisa)", 150),
  study("herpes-igm", "HERPES tipo 1 y 2 IgM (Elisa)", 150),
  study("rubeola-igg", "RUBEOLA IgG", 170),
  study("rubeola-igm", "RUBEOLA IgM", 170),
  study("rubeola-combo", "RUBEOLA IgG E IgM COMBINADA", 400)
];
const decide = (text: string) => { const d = textDecisionFor(text, catalog); return d.doubt.length === 0 ? d.sure.map((s) => s.id).sort() : ["DUDA"]; };

describe("la prueba combinada más barata cubre la clase pedida", () => {
  it.each([
    ["dengue igm", ["dengue-rapido"]],
    ["dengue igg", ["dengue-rapido"]],
    ["dengue", ["dengue-rapido"]],
    ["torch igg igm", ["torch-rapido"]]
  ])("«%s» → %j", (text, expected) => {
    expect(decide(text)).toEqual(expected);
  });

  it("si se nombra el método, manda el método", () => {
    expect(decide("dengue igm elisa")).toEqual(["dengue-igm"]);
    expect(decide("dengue igg elisa")).toEqual(["dengue-igg"]);
  });

  it("sin combinada, la clase pedida por separado (como siempre)", () => {
    expect(decide("herpes igm")).toEqual(["herpes-igm"]);
  });

  it("si la combinada cuesta MÁS que lo pedido por separado, va lo pedido", () => {
    expect(decide("rubeola igm")).toEqual(["rubeola-igm"]);
    expect(decide("rubeola")).toEqual(["rubeola-igg", "rubeola-igm"]);
  });
});
