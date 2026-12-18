import { describe, expect, it } from "vitest";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { ambiguousQuantification, fixQuantificationTypos, onlyDescriptive } from "../src/mention-guards.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import type { CatalogStudy } from "../src/types.js";

// Reglas generales sobre lo escrito por el paciente (pruebas por WhatsApp del 29-nov). Los analitos son inventados salvo donde la forma del nombre es la que causaba el fallo:
// la regla no puede depender de un estudio concreto.

let n = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: "En el día", preparationText: null }) as unknown as CatalogStudy;

const CATALOG = [
  study("HEMOGRAMA COMPLETO", 45, ["hemograma"]),
  study("EXAMEN GENERAL DE ORINA COMPLETA", 35, ["examen de orina", "ego"]),
  study("UROCULTIVO", 90),
  study("MAGNESIO EN ORINA", 80),
  study("VITAMINA C EN ORINA", 180),
  study("INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN ORINA", 80),
  study("INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN SEMEN", 60),
  study("ZETAINA (CUALITATIVA)", 45, ["zetaina"]),
  study("GAMAINA (SEMI CUANTITATIVO)", 60),
  study("GAMAINA (CUANTITATIVO)", 110),
  study("PERFIL DE FOSFATOS 24 HORAS", 70)
];
const tool = quoteStudiesTool({ loadCatalog: async () => CATALOG });
const run = async (text: string) => {
  const result = (await tool.run({ studies: [text] } as never, { now: new Date(), patientText: text } as never)) as { facts?: Array<{ text: string; refs: string[] }> };
  const names = (refs: string[]) => refs.map((ref) => CATALOG.find((item) => item.id === ref.split(":")[1])!.name).sort();
  return {
    quoted: names(result.facts?.find((fact) => fact.text.startsWith("Estudios identificados"))?.refs ?? []),
    offered: names((result.facts ?? []).flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("option:")))
  };
};
const EGO = "EXAMEN GENERAL DE ORINA COMPLETA";

describe("examen de orina, dicho de cualquier forma", () => {
  for (const text of ["examen de orina", "un examen de orina", "análisis de orina", "prueba de orina", "orina"]) {
    it(`«${text}» cotiza el examen general`, async () => expect((await run(text)).quoted).toEqual([EGO]));
  }
  it("dentro de una lista y de una pregunta", async () => {
    expect((await run("hemograma y examen de orina")).quoted).toEqual([EGO, "HEMOGRAMA COMPLETO"]);
    expect((await run("¿Cuánto cuesta un hemograma y orina?")).quoted).toEqual([EGO, "HEMOGRAMA COMPLETO"]);
  });
  it("un pedido específico en orina no cambia", async () => {
    expect((await run("urocultivo")).quoted).toEqual(["UROCULTIVO"]);
    expect((await run("magnesio en orina")).quoted).toEqual(["MAGNESIO EN ORINA"]);
  });
  it("una muestra cuyo «examen de …» el catálogo no conoce sigue siendo una duda", () => {
    expect(splitStudyMentions("examen de sangre", { isKnownName: (name) => name === "examen de orina" })).toEqual(["sangre"]);
  });
});

describe("una palabra que solo describe no pide un estudio", () => {
  // (29-nov) Lo relacionado con el alcohol ahora se OFRECE por necesidad (study-needs.ts, ver necesidades-muestra-29nov.test.ts); lo que se prueba aquí es que nunca se cobra nada ni aparece el BAAR.
  for (const text of ["alcohol en sangre", "prueba de alcohol", "alcohol", "alcoholemis en sangre", "quisiera una prueba para alcoholemis en sangre", "horas"]) {
    it(`«${text}» no cotiza nada ni ofrece el BAAR`, async () => {
      const result = await run(text);
      expect(result.quoted).toEqual([]);
      expect(result.offered.filter((name) => name.includes("BAAR"))).toEqual([]);
    });
  }
  it("el estudio sigue encontrándose por las palabras que lo identifican", async () => {
    expect((await run("bacilo alcohol resistente en orina")).quoted).toEqual(["INVESTIGACION DE BACILO ACIDO ALCOHOL RESISTENTE (BAAR) EN ORINA"]);
    expect(onlyDescriptive("bacilo alcohol resistente")).toBe(false);
  });
});

describe("erratas en la cuantificación", () => {
  it("se corrige solo si apunta a una", () => {
    expect(fixQuantificationTypos("zetaina senicuantitativab")).toBe("zetaina semicuantitativa");
    expect(fixQuantificationTypos("zetaina cuantitatva")).toBe("zetaina cuantitativa");
    expect(fixQuantificationTypos("zetaina cualtitativa")).toBe("zetaina cualtitativa");
    expect(fixQuantificationTypos("zetaina cualitativa total")).toBe("zetaina cualitativa total");
  });
  it("conserva el estudio nombrado: nunca ofrece otro porque coincide la cuantificación", async () => {
    for (const text of ["zetaina semicuantitativa", "zetaina senicuantitativab"]) {
      const result = await run(text);
      expect(result.quoted).toEqual(["ZETAINA (CUALITATIVA)"]);
      expect(result.offered).toEqual([]);
    }
  });
  // Dueño, 29-nov: si no se sabe cuál quiso, es «sin especificar» → la más barata, sin preguntar (caso real «Pcr cualtitativa» → semicuantitativa).
  it("si puede ser dos, cuenta como sin especificar y cotiza la más barata", async () => {
    expect(ambiguousQuantification("gamaina cualtitativa")).toBe(true);
    const result = await run("gamaina cualtitativa");
    expect(result.quoted).toEqual(["GAMAINA (SEMI CUANTITATIVO)"]);
    expect(result.offered).toEqual([]);
  });
});
