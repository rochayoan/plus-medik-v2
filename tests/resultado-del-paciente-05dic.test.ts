import { describe, expect, it } from "vitest";
import { decideResultsAction, patientDataIn, routeResultsMessage } from "../src/results-silence.js";

// 05-dic, caso real 3 (05-12 12:54): «el resultado del paciente Rojas Vaca Mario, ¿a qué hora saldría?» → el condicional («saldría») se tomó como preventa, el agente respondió algo genérico
// y salió el MENÚ; la persona tuvo que marcar 2 y escribir el nombre otra vez. Si el mensaje nombra al paciente del resultado, el estudio ya se hizo.

describe("consulta de un resultado que nombra al paciente, aunque diga «saldría»", () => {
  it.each([
    "el resultado del paciente Rojas Vaca Mario, ¿a qué hora saldría?",
    "El resultado del paciente Rojas Vaca Mario a qué hora saldría",
    "a qué hora saldría el resultado de Juan Pérez",
    "el resultado de la paciente Ana Gómez cuánto tardaría",
    "Resultado de la Sra. María Rojas, en cuánto tiempo estaría?"
  ])("«%s» → consulta de resultado", (text) => expect(routeResultsMessage(text)).toBe("READY_CHECK"));

  it("caso real: con el nombre completo en el mismo mensaje se agradece directo (no se pide otra vez ni sale el menú)", () => {
    const text = "el resultado del paciente Rojas Vaca Mario, ¿a qué hora saldría?";
    expect(decideResultsAction({ query: routeResultsMessage(text) === "READY_CHECK", data: patientDataIn([text], false), courtesy: false })).toBe("THANKS");
  });

  it.each([
    "¿En cuánto saldría el resultado?",
    "y el resultado de la glucosa en cuánto saldría",
    "¿el resultado de Vitamina D cuánto tardaría?",
    "El resultado de Vitamina D cuánto tardaría",
    "el resultado de Hemograma Completo en cuánto saldría",
    "el resultado del hemograma a qué hora saldría si voy mañana"
  ])("preventa (sin paciente): «%s» → la responde el agente", (text) => expect(routeResultsMessage(text)).toBe("NORMAL"));
});
