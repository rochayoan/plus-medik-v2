import { describe, expect, it } from "vitest";
import { decideFromReading, textDecisionFor, withoutRequestNotes } from "../src/study-choice.js";
import { DOUBTFUL_LIMIT, formatDoubtfulOptions } from "../src/quote-options.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// 06-dic, foto real de una lista de órdenes («HB GLICOSILADA - NA K», «T4 LIBRE TSH VITAMINA D», «IG E - IG A», «DIMERO D (URGENTE)»): quedaron 8 opciones en «Falta confirmar» (sodio y potasio en
// sangre u orina, IgE total o RAST, IgA sérica o secretora) y el DIMERO D no apareció en ninguna parte (la lista se cortaba en 8 sin avisar).
const study = (id: string, name: string, priceBs: number): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día" });
const catalog = [
  study("na", "SODIO", 60), study("na-o", "SODIO EN ORINA OCASIONAL O 24 HORAS", 80),
  study("k", "POTASIO", 60), study("k-o", "POTASIO EN ORINA OCASIONAL O 24 HORAS", 80),
  study("cl", "CLORO", 60), study("iono", "IONOGRAMA 1 (sodio, potasio, cloro)", 180),
  study("ige", "INMUNOGLOBULINA IgE (ECLIA)", 100), study("rast", "IgE RAST EPECIFICA", 380),
  study("iga", "INMUNOGLOBULINA IgA", 100), study("iga-s", "IgA SECRETORA", 300), study("iga-sal", "IgA SALIVAL", 270),
  study("igg", "INMUNOGLOBULINA IgG", 100), study("igm", "INMUNOGLOBULINA IgM", 100),
  study("dd-eclia", "DIMERO D (ECLIA)", 160), { ...study("dd-fia", "DIMERO D (FIA Fluorescencia)", 160), turnaroundText: "1 hora" }
];
const text = (line: string) => { const d = textDecisionFor(line, catalog); return d.doubt.length === 0 ? d.sure.map((s) => s.id).sort() : ["DUDA"]; };
const photo = (line: string, candidates: string[]) => decideFromReading(line, candidates, catalog, { bloodDefault: true })?.studies.map((s) => s.id).sort() ?? ["DUDA"];

describe("lista de órdenes: cada línea decide sola, igual en foto y en texto", () => {
  it.each([
    ["NA", ["na"]], ["K", ["k"]], ["NA K", ["k", "na"]], ["NA K CL", ["iono"]],
    ["IG E", ["ige"]], ["INMUNOGLOBULINA E", ["ige"]], ["IG A", ["iga"]], ["IgA", ["iga"]],
    ["DIMERO D (URGENTE)", ["dd-fia"]], ["DIMERO D URGENTE", ["dd-fia"]]
  ])("«%s» → %j", (line, expected) => {
    expect(text(line)).toEqual(expected);
  });

  it("la foto decide lo mismo entre los candidatos que leyó", () => {
    expect(photo("NA", ["na", "na-o"])).toEqual(["na"]);
    expect(photo("K", ["k", "k-o"])).toEqual(["k"]);
    expect(photo("IG E", ["ige", "rast"])).toEqual(["ige"]);
    expect(photo("IG A", ["iga", "iga-s", "iga-sal"])).toEqual(["iga"]);
    expect(photo("DIMERO D (URGENTE)", ["dd-eclia", "dd-fia"])).toEqual(["dd-fia"]);
  });

  it("lo que nombra otra muestra o una versión sigue mandando", () => {
    expect(text("sodio en orina")).toEqual(["na-o"]);
    expect(text("iga secretora")).toEqual(["iga-s"]);
  });

  it("una nota de la orden se quita; si es lo único escrito, queda", () => {
    expect(withoutRequestNotes("DIMERO D (URGENTE)")).toBe("DIMERO D");
    expect(withoutRequestNotes("Glucosa (en ayunas)")).toBe("Glucosa");
    expect(withoutRequestNotes("URGENTE")).toBe("URGENTE");
  });
});

describe("«Falta confirmar» nunca esconde estudios", () => {
  const many = Array.from({ length: DOUBTFUL_LIMIT + 3 }, (_, index) => study(`s${index}`, `ESTUDIO ${index}`, 50));
  it("caben 16 y, si sobran, dice cuántos faltan", () => {
    const body = formatDoubtfulOptions(many, true)!;
    expect(body).toContain(`${DOUBTFUL_LIMIT}. `);
    expect(body).not.toContain(`${DOUBTFUL_LIMIT + 1}. `);
    expect(body).toContain("…y 3 estudios más de tu receta: te los confirma la doctora por este chat.");
  });
  it("nueve opciones (el caso real) salen todas", () => {
    const body = formatDoubtfulOptions(many.slice(0, 9), true)!;
    expect(body).toContain("9. ");
    expect(body).not.toContain("estudios más");
  });
});
