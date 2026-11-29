import { describe, expect, it } from "vitest";
import { coreOfMention } from "../src/study-choice.js";
import { splitStudyMentions } from "../src/study-mentions.js";

// Las abreviaturas con que se escriben los pedidos: «Sol.» (solicito) delante del nombre y «ác.» delante del nombre de un ácido. Los estudios sin abreviatura son inventados a propósito.
describe("abreviaturas de los pedidos", () => {
  it.each(["Sol zetaina", "Sol. zetaina", "Solicito zetaina", "Solicita zetaina", "Se solicita zetaina", "Solicitud de zetaina"])("«%s» es «zetaina»", (text) => {
    expect(coreOfMention(text)).toBe("zetaina");
    expect(splitStudyMentions(text)).toEqual(["zetaina"]);
  });

  it.each([["Ac. Úrico", "acido urico"], ["ac folico", "acido folico"], ["AC. VALPROICO", "acido valproico"], ["Sol. ac. úrico", "acido urico"]])("«%s» es «%s»", (text, expected) => {
    expect(coreOfMention(text)).toBe(expected);
    expect(splitStudyMentions(text)).toEqual([expected]);
  });

  it.each(["Ac anti zetaina", "Ac Hepatitis B"])("«%s»: «ac» es anticuerpos y no se toca", (text) => {
    expect(coreOfMention(text)).not.toContain("acido");
    expect(splitStudyMentions(text).join(" ")).not.toContain("acido");
  });

  it.each(["solucion zetaina", "zetaina sol", "sol"])("«%s» no pierde ninguna palabra", (text) => {
    expect(coreOfMention(text)).toBe(text);
  });
});
