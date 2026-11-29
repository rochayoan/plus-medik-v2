import { describe, expect, it } from "vitest";
import { checkIdentity } from "../src/catalog-shadow.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { identityTokens } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// Una receta escribe el método con su nombre completo («Electroquimioluminiscencia») y el catálogo con la sigla («ECLIA»): es el mismo método.
// Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.
let n = 0;
const catalogStudy = (name: string): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs: 10, active: true, category: null, sampleType: null }) as unknown as CatalogStudy;
const ECLIA = catalogStudy("ZETAINA (ECLIA)");
const FIA = catalogStudy("ZETAINA (FIA Fluorescencia)");
const NEONATAL = catalogStudy("ZETAINA NEONATAL");
const CATALOG = [ECLIA, FIA, NEONATAL];

describe("método escrito con su nombre completo", () => {
  it.each(["Electroquimioluminiscencia", "electroquimio luminiscencia", "ELECTRO QUIMIO LUMINISCENCIA", "electroquimioluminescencia", "electroquimioluminisencia"])("«%s» es ECLIA", (method) => {
    expect(identityTokens(`Zetaina ${method}`)).toEqual(["zetaina", "eclia"]);
  });

  it("elige la versión de ese método sin dudar entre las demás", () => {
    const check = checkIdentity("ZETAINA Electroquimioluminiscencia", ECLIA, CATALOG);
    expect(check).toMatchObject({ ok: true, plausibleSiblings: [] });
  });

  it("rechaza la versión de otro método", () => {
    expect(checkIdentity("ZETAINA Electroquimioluminiscencia", FIA, CATALOG).ok).toBe(false);
  });

  it("sin método escrito sigue habiendo duda entre versiones", () => {
    expect(checkIdentity("ZETAINA", ECLIA, CATALOG).plausibleSiblings.map((study) => study.id).sort()).toEqual([FIA.id, NEONATAL.id].sort());
  });

  it("«quimioluminiscencia» sola no se convierte en ninguna sigla", () => {
    expect(identityTokens("Zetaina quimioluminiscencia")).toEqual(["zetaina", "quimioluminiscencia"]);
  });
});
