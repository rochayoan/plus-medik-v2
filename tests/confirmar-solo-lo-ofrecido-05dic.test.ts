import { describe, expect, it } from "vitest";
import { applyOptionChoice, chosenOptions, isBareYesToOptions, lastOffer } from "../src/agent/option-choice.js";
import type { RecentEntry, ToolCall } from "../src/agent/contracts.js";

// 05-dic, caso real 8 (04-12 17:05): la cotización mostró «🔎 Falta confirmar: GLUCOSA Bs 30», el paciente respondió «Sí, eso me hace falta» y se cotizó GLUCOSURIA (Bs 75).
// El PR #106 no lo cubría: solo quitaba las opciones NO elegidas, y la glucosuria que agregó el modelo ni siquiera estaba en la lista.

const head = "🩺 *PlusMedik* · Cotización de tu receta\n\n🧪 UREA — Bs 30 (entrega: 2 horas)\n\n💰 *Total de los estudios cotizados: Bs 30*\n\n🔎 *Falta confirmar* (no está sumado en el total):\n";
const tail = "\n¿Es esto lo que falta? Confírmamelo, por favor.";
const only = (list: string): RecentEntry[] => [{ from: "ASSISTANT", text: head + list + tail }];
const one = only("1. 🍬 GLUCOSA — Bs 30 (entrega: 2 horas)");
const two = only("1. 🍬 GLUCOSA — Bs 30 (entrega: 2 horas)\n2. 💧 GLUCOSURIA - GLUCOSA EN ORINA 24 horas — Bs 75 (entrega: 2 horas)");
const studiesOf = (calls: ToolCall[]) => ((calls.find((call) => call.tool === "quote_studies")?.input as { studies?: string[] } | undefined)?.studies ?? []);
const modelAddsGlucosuria: ToolCall[] = [{ tool: "quote_studies", input: { studies: ["UREA", "GLUCOSURIA - GLUCOSA EN ORINA 24 horas"] } }];

describe("caso 8: confirmar la opción ofrecida cotiza ESA, no otra que agregue el modelo", () => {
  it.each(["Sí, eso me hace falta", "sí", "si eso", "sí la glucosa", "eso me falta", "si porfa", "el 1", "la glucosa por favor"])("una sola opción (GLUCOSA) + «%s» → UREA + GLUCOSA", (text) => {
    const result = applyOptionChoice(modelAddsGlucosuria, text, one);
    expect(studiesOf(result.calls)).toEqual(["UREA", "GLUCOSA"]);
    expect(result.changed).toBe(true);
  });
  it.each(["sí la glucosa", "la glucosa", "glucosa", "el 1", "solo la glucosa"])("glucosa y glucosuria + «%s» → solo GLUCOSA (la palabra compartida no empata)", (text) => {
    expect(chosenOptions(text, lastOffer(two)!)).toEqual([1]);
    expect(studiesOf(applyOptionChoice(modelAddsGlucosuria, text, two).calls)).toEqual(["UREA", "GLUCOSA"]);
  });
  it.each(["la glucosuria", "la de orina", "el 2"])("glucosa y glucosuria + «%s» → solo GLUCOSURIA", (text) => {
    expect(chosenOptions(text, lastOffer(two)!)).toEqual([2]);
  });
  it.each(["Sí, eso me hace falta", "eso es lo que falta", "si me faltan esos", "sí", "eso es"])("varias opciones + «%s» → se pregunta cuáles", (text) => {
    expect(isBareYesToOptions(text, two)).toBe(true);
  });
  it("si además nombra OTRO estudio, eso se respeta («sí la glucosa y también creatinina»)", () => {
    const fromModel: ToolCall[] = [{ tool: "quote_studies", input: { studies: ["UREA", "GLUCOSA", "CREATININA"] } }];
    expect(studiesOf(applyOptionChoice(fromModel, "sí la glucosa y también creatinina", one).calls)).toEqual(["UREA", "GLUCOSA", "CREATININA"]);
  });
  it("una pregunta sobre la opción no la suma («¿la glucosa cuánto demora?»)", () => {
    const result = applyOptionChoice([], "la glucosa cuánto demora?", one);
    expect(result.questionOnly).toBe(true);
    expect(studiesOf(result.calls)).toEqual(["GLUCOSA"]);
  });
});
