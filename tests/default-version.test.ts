import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/agent/contracts.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { decideFromReading, textDecisionFor } from "../src/study-choice.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import type { CatalogStudy } from "../src/types.js";

// Sin decir el método, la versión más barata (laboratorio, 24-nov), también cuando lo escrito coincide justo con el nombre de otra versión sin su paréntesis (dueño, 29-nov).
// Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.
let n = 0;
const study = (name: string, priceBs: number, aliases: string[] = []): CatalogStudy =>
  ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: aliases.map(normalizeStudyKey), priceBs, active: true, category: null, sampleType: null, turnaroundText: "En el día" }) as unknown as CatalogStudy;
const ELISA = study("ZETAINA IgM (ELISA)", 90);
const INMUNO = study("INMUNO ZETAINA IgM", 70);
const OTHER_TEST = study("HAI ZETAINA IgM", 40);
const NAMED = study("GAMAINA IgM (ELISA)", 90, ["gamaina igm"]);
const NAMED_CHEAP = study("INMUNO GAMAINA IgM", 70);
const CATALOG = [ELISA, INMUNO, OTHER_TEST, NAMED, NAMED_CHEAP];
const sure = (text: string) => textDecisionFor(text, CATALOG).sure.map((item) => item.name);
const agent = async (text: string) => {
  const result = (await quoteStudiesTool({ loadCatalog: async () => CATALOG }).run({ studies: [text] }, {} as ToolContext)) as { facts?: Array<{ text: string }> };
  return result.facts?.find((fact) => fact.text.startsWith("Estudios identificados con certeza"))?.text ?? "";
};

describe("sin método, la versión más barata", () => {
  it("por texto y en el agente: «zetaina igm» es la más barata de sus versiones, no la que coincide por nombre", async () => {
    expect(sure("zetaina igm")).toEqual([INMUNO.name]);
    expect(await agent("zetaina igm")).toContain(INMUNO.name);
    expect(await agent("zetaina igm")).not.toContain(ELISA.name);
  });

  it("en la foto: entre las dos versiones elige la misma", () => {
    expect(decideFromReading("Zetaina IgM", [ELISA.id, INMUNO.id], CATALOG)?.studies.map((item) => item.name)).toEqual([INMUNO.name]);
  });

  it.each([["zetaina igm elisa", ELISA.name], ["inmuno zetaina igm", INMUNO.name]])("si nombra el método («%s»), ese", (text, expected) => {
    expect(sure(text)).toEqual([expected]);
  });

  it("otra prueba distinta, aunque sea más barata, no es una versión", () => {
    expect(sure("zetaina igm")).not.toContain(OTHER_TEST.name);
  });

  it("«Ig M» separado es «IgM»", () => {
    expect(sure("zetaina ig m")).toEqual([INMUNO.name]);
  });

  it("«toxoplasma gondii» con la clase es «toxo»; sin la clase conserva la especie", () => {
    expect(splitStudyMentions("Toxoplasma Gondi Ig M")).toEqual(["toxo igm"]);
    expect(splitStudyMentions("Deteccion de toxoplasma gondii").join(" ")).toContain("gondii");
  });

  it("un alias aprobado del catálogo fija la versión", () => {
    expect(sure("gamaina igm")).toEqual([NAMED.name]);
  });
});
