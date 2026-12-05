import { describe, expect, it, vi } from "vitest";
import type { AgentModel, RecentEntry } from "../src/agent/contracts.js";
import { runAgentTurn } from "../src/agent/pipeline.js";
import { HOME_VISIT_THANKS, homeVisitMessage } from "../src/home-visit.js";
import { decideResultsAction, patientDataIn, routeResultsMessage } from "../src/results-silence.js";

// Revisión del 04-dic: errores de lógica de la conversación con pacientes reales (los textos son los del caso o variantes; ningún dato personal real fuera de los ya escritos por el paciente en el chat).

describe("(a) el nombre al comienzo del mensaje es el dato pedido", () => {
  it("EL CASO REAL: nombre completo, coma y el resto (estudio, hora) → datos completos: se agradece, no se vuelve a pedir el nombre", () => {
    const lote = ["Tras que este resultado enviar", "Katherine Milenka Porcel Banegas, hoy día me hice Procalcitonina me dijieron en 1 hora sale porfavor"];
    expect(patientDataIn(lote, false)).toBe("COMPLETE");
    expect(decideResultsAction({ stage: "ASKED", query: true, data: patientDataIn(lote, false), courtesy: false })).toBe("THANKS");
  });

  for (const texto of ["katherine milenka porcel, me hice procalcitonina", "Ana Rojas, ayer me hice hemograma", "Juan Carlos Pérez Mamani. Me hice el perfil lipídico", "Sra. María Quispe, le escribo por mi resultado"]) {
    it(`variante «${texto}» → COMPLETO`, () => expect(patientDataIn([texto], false)).toBe("COMPLETE"));
  }

  for (const texto of ["Muy bien, gracias", "muy bien, mañana paso", "entonces nada, gracias", "Buenas tardes, quiero mi resultado", "Hemograma completo, ayer", "Ya está listo, doctora?"]) {
    it(`negativo «${texto}» → no es un nombre`, () => expect(patientDataIn([texto], false)).toBe("NONE"));
  }

  it("dos palabras de estudio con mayúscula no pasan por nombre si el catálogo las conoce", () => {
    const words = new Set(["colesterol", "trigliceridos", "~coles", "~trigl"]);
    expect(patientDataIn(["Colesterol Triglicéridos, ayer"], false, words)).toBe("NONE");
  });
});

describe("(b) «¿lo puedo recoger mañana?» es una pregunta de horario, no un pedido de datos ni un saludo", () => {
  it("EL CASO REAL: «me dijeron que mis resultados estaría para las 7… ¿será que lo puedo recoger mañana?» → horario (antes: el condicional lo sacaba del camino y salía el menú)", () => {
    expect(routeResultsMessage("Buenas noches disculpe\nMe dijeron que mis resultados estaría para eso de las 7 de la noche será que lo puedo recoger mañana\n?")).toBe("OFFICE_HOURS");
  });

  for (const texto of ["puedo pasar a recoger mis resultados el sábado?", "mis resultados los puedo retirar hoy en la noche?", "se puede recoger el resultado el domingo?", "podría ir a buscar mi resultado a las 6?"]) {
    it(`variante «${texto}» → horario`, () => expect(routeResultsMessage(texto)).toBe("OFFICE_HOURS"));
  }

  it("si además pregunta si YA está listo, es consulta de estado (se piden los datos)", () => {
    expect(routeResultsMessage("ya están mis resultados? los puedo recoger hoy?")).toBe("READY_CHECK");
    expect(routeResultsMessage("a qué hora puedo pasar a recoger mis resultados?")).toBe("READY_CHECK");
    expect(routeResultsMessage("quiero consultar mis resultados")).toBe("READY_CHECK");
  });

  it("lo demás no cambia: cuánto tarda (para hacérselo) e interpretación", () => {
    expect(routeResultsMessage("cuando me entregarían los resultados?")).toBe("NORMAL");
    expect(routeResultsMessage("mis resultados salieron alto, es normal?")).toBe("SILENT");
  });
});

describe("(d) domicilio: el pedido de datos no se repite", () => {
  const planHome: AgentModel = { async plan() { return { toolCalls: [], handoff: "HOME_VISIT" }; }, async respond() { throw new Error("el domicilio no usa el redactor"); } };
  const tools = { list: () => [], run: async () => ({}), get: () => undefined } as never;
  const asked: RecentEntry[] = [{ from: "PATIENT", text: "Para esa dirección estos laboratorios cuánto sería el recargo ?" }, { from: "ASSISTANT", text: homeVisitMessage(false) }];

  it("primera vez: sale el texto fijo que pide ubicación, estudios y datos", async () => {
    const decision = await runAgentTurn({ model: planHome, tools }, { utterances: [{ topic: "OTHER", text: "hacen estudios a domicilio?" }], recent: [] });
    expect(decision.reply).toContain("Enseguida veremos si hay personal disponible");
  });

  it("EL CASO REAL: ya se pidieron los datos y escribe «Confirmado» + «mañana 08:30» → se agradece UNA vez y el caso va al CRM (antes: el mismo pedido otra vez)", async () => {
    const handoff = vi.fn(async () => true);
    const decision = await runAgentTurn(
      { model: planHome, tools, handoff },
      { utterances: [{ topic: "OTHER", text: "Confirmado" }, { topic: "OTHER", text: "Para el día de mañana a horas 08:30 am por favor mi estimado Dr" }], recent: asked, capabilities: { handoff: true, quote: true } }
    );
    expect(decision.reply).toBe(HOME_VISIT_THANKS);
    expect(decision.reply).not.toContain("Enseguida veremos si hay personal disponible");
    expect(handoff).toHaveBeenCalledWith("HOME_VISIT");
    expect(decision.handoffRegistered).toBe(true);
  });

  it("ya se agradeció (o la Dra escribió después): silencio, lo atiende la Dra", async () => {
    const thanked: RecentEntry[] = [...asked, { from: "PATIENT", text: "Ana Rojas 40 años" }, { from: "ASSISTANT", text: HOME_VISIT_THANKS }];
    expect((await runAgentTurn({ model: planHome, tools }, { utterances: [{ topic: "OTHER", text: "a qué hora vienen?" }], recent: thanked })).status).toBe("SILENT");
    const staff: RecentEntry[] = [...asked, { from: "STAFF", text: "Buenas tardes, verifico disponibilidad" }];
    expect((await runAgentTurn({ model: planHome, tools }, { utterances: [{ topic: "OTHER", text: "ok, mañana 8:30" }], recent: staff })).status).toBe("SILENT");
  });
});
