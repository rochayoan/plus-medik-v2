import { describe, expect, it } from "vitest";
import type { SimpleReading } from "../src/ai.js";
import { finalVisualStudiesOf } from "../src/analyze.js";
import { buildSimpleConsensus, normalizeStudyKey } from "../src/consensus.js";
import { lineKeyOf, reliableLineText } from "../src/line-groups.js";
import { withoutListMarker } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";

// El número con que se enumeran los pedidos de una receta no es parte del nombre: con él, «IgM» no heredaba el analito de su línea.
// Los nombres son inventados a propósito: la regla no puede depender de ningún estudio.
let n = 0;
const catalogStudy = (name: string): CatalogStudy =>
  ({ id: `s${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs: 10, active: true, category: null, sampleType: null }) as unknown as CatalogStudy;
const CATALOG = ["ZETAINA IgG", "ZETAINA IgM", "GAMAINA IgG", "GAMAINA IgM", "UREA"].map(catalogStudy);

const row = (literalText: string, lineText: string) => ({ literalText, normalizedName: literalText, evidence: "explicit_text" as const, confidence: "high" as const, lineText });
const reading = (requestedStudies: ReturnType<typeof row>[]): SimpleReading => ({ requestedStudies, uncertainStudies: [], notes: "" }) as SimpleReading;
const finals = (a: SimpleReading, b: SimpleReading = a) =>
  finalVisualStudiesOf(buildSimpleConsensus(a, b), { resolvedStudies: [], unresolvedDisputes: [] }, CATALOG).map((study) => normalizeStudyKey(study.literalText)).sort();

describe("número de lista", () => {
  it.each(["1.-", "1.", "1)", "(1)", "12 -", "③", "❷"])("«%s» al comienzo se ignora", (marker) => {
    expect(withoutListMarker(`${marker} Zetaina IgG`)).toBe("Zetaina IgG");
    expect(lineKeyOf(`${marker} Zetaina IgG`)).toBe(lineKeyOf("Zetaina IgG"));
  });

  it.each(["24 horas proteinas", "17 - OH progesterona", "25 OH vitamina", "1.5 de algo", "T4 libre", "17-OH progesterona", "3."])("«%s» no se toca", (text) => {
    expect(withoutListMarker(text)).toBe(text);
  });

  it("un lector copia el número y el otro no: la línea sigue siendo la misma", () => {
    expect(reliableLineText(row("IgM", "③ Zetaina - IgG - IgM"), row("IgM", "Zetaina\n-IgG\nIgM"))).toBeDefined();
  });

  it("«3.- Zetaina IgG - IgM»: la «IgM» suelta hereda su analito", () => {
    const both = reading([row("ZETAINA IgG", "3.- ZETAINA IgG- IgM"), row("IgM", "3.- ZETAINA IgG- IgM")]);
    expect(finals(both)).toEqual(["zetaina igg", "zetaina igm"]);
  });

  it("dos líneas numeradas con «IgM» suelta: cada una con su analito, aunque solo un lector copie los números", () => {
    const numbered = reading([row("Zetaina IgG", "③ Zetaina - IgG - IgM"), row("- IgM", "③ Zetaina - IgG - IgM"), row("Gamaina IgG", "④ Gamaina IgG IgM"), row("IgM", "④ Gamaina IgG IgM")]);
    const plain = reading([row("Zetaina\n-IgG", "Zetaina\n-IgG\nIgM"), row("IgM", "Zetaina\n-IgG\nIgM"), row("Gamaina IgG", "Gamaina IgG IgM"), row("IgM", "Gamaina IgG IgM")]);
    expect(finals(plain, numbered)).toEqual(["gamaina igg", "gamaina igm", "zetaina igg", "zetaina igm"]);
  });

  it("una línea con dos analitos sigue sin heredar, con o sin número", () => {
    const both = reading([row("ZETAINA IgG", "2.- ZETAINA IgG, GAMAINA"), row("IgM", "2.- ZETAINA IgG, GAMAINA")]);
    expect(finals(both)).toContain("igm");
  });
});

describe("una palabra que no nombra un analito no se hereda", () => {
  it.each(["subclases", "serologia", "anticuerpos"])("«IgM, IgG %s»: la IgM no queda como «… IgM» de esa palabra", (word) => {
    const line = `IgM - IgG ${word}`;
    const both = reading([row("IgM", line), row(`IgG ${word}`, line)]);
    expect(finals(both)).toContain("igm");
    expect(finals(both)).not.toContain(`${word} igm`);
  });
});
