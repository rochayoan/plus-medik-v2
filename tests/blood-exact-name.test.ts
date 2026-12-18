import { describe, expect, it } from "vitest";
import { normalizeStudyKey } from "../src/consensus.js";
import { decideFromReading } from "../src/study-choice.js";
import type { CatalogStudy } from "../src/types.js";

// Una receta que escribe «<estudio> sérico» pide el estudio que se llama así: la sangre es la muestra por defecto.
// Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.
let n = 0;
const catalogStudy = (name: string, priceBs = 10): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category: null, sampleType: null }) as unknown as CatalogStudy;
const PLAIN = catalogStudy("ZETAINA", 200);
const OTHER = catalogStudy("ZETAINACO", 270);
const URINE = catalogStudy("ZETAINA EN ORINA", 90);
const SERIC = catalogStudy("GAMAINA SERICA", 30);
const BARE = catalogStudy("GAMAINA", 40);
const CATALOG = [PLAIN, OTHER, URINE, SERIC, BARE];
const choose = (text: string, studies: CatalogStudy[], bloodDefault = true) => decideFromReading(text, studies.map((study) => study.id), CATALOG, { bloodDefault });

describe("nombre exacto con la muestra en sangre escrita", () => {
  it.each(["Zetaina serico", "ZETAINA SÉRICA", "zetaina en sangre", "Zetaina plasmatica"])("«%s» es el estudio de ese nombre", (text) => {
    expect(choose(text, [PLAIN, OTHER])).toMatchObject({ rule: "EXACT_NAME", studies: [{ id: PLAIN.id }] });
  });

  it("si el catálogo tiene el nombre con la palabra, ese manda", () => {
    expect(choose("gamaina serica", [SERIC, BARE])).toMatchObject({ rule: "EXACT_NAME", studies: [{ id: SERIC.id }] });
  });

  it("si el documento declara otra muestra, no se asume sangre", () => {
    expect(choose("zetaina serica", [PLAIN, URINE], false)?.rule).not.toBe("EXACT_NAME");
  });

  it("otra muestra escrita no se quita", () => {
    expect(choose("zetaina en orina", [PLAIN, URINE])).toMatchObject({ studies: [{ id: URINE.id }] });
  });
});
