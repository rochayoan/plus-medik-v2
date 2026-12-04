import { describe, expect, it, vi } from "vitest";
import type { AuditRepository } from "../src/audit.js";
import { normalizeStudyKey } from "../src/consensus.js";
import { patientDataIn, RESULTS_THANKS, resultsAskMessage, studyWordsOf } from "../src/results-silence.js";
import { processTurns, type IncomingTurn } from "../src/turns.js";
import type { CatalogStudy } from "../src/types.js";
import type { QuoteDeps } from "../src/whatsapp-quote.js";

// Caso real 04-dic: «Buenas tardes» + «Ya salieron los resultados de Jeremías Gonzales?» → se le volvían a pedir los datos (nombre completo del paciente…).
// El nombre viene en la MISMA pregunta, tras «resultado(s) de». Para no tomar un estudio por un nombre se usan las palabras del catálogo (nombres reales del catálogo).
let id = 0;
const study = (name: string): CatalogStudy =>
  ({ id: `r04_${++id}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs: 50, active: true, category: null, sampleType: null, turnaroundText: null, preparationText: null }) as unknown as CatalogStudy;
const CATALOG = [
  "COLESTEROL TOTAL", "TRIGLICERIDOS", "HAI CHAGAS", "HEPATITIS B ANTIGENO DE SUP. (ECLIA)", "HEMOGLOBINA GLICOSILADA (Hb A1c) (FIA Fluorescencia)",
  "HELICOBACTER PYLORI IgM (Clia)", "PSA TOTAL (ECLIA)", "FERRITINA (CLIA)", "TRANSFERRINA", "GLUCOSA", "CREATININA"
].map(study);
const words = studyWordsOf(CATALOG);

describe("el nombre del paciente en la misma pregunta de resultados", () => {
  it("SÍ: «resultados de <nombre y apellido>» trae los datos", () => {
    for (const text of [
      "Ya salieron los resultados de Jeremías Gonzales?",
      "¿ya está el resultado de Juan Pérez?",
      "resultados de jeremias gonzales porfa",
      "quiero los resultados de mi esposa Ana Rojas",
      "resultado del Sr. Carlos Vargas",
      "el análisis de Luis Alberto Choque ya está listo?"
    ]) expect(patientDataIn([text], false, words), text).toBe("COMPLETE");
  });

  it("NO: parentesco sin nombre, estudios, fechas", () => {
    for (const text of [
      "Ya salieron los resultados de mi hijo?",
      "resultados de hemograma de ayer",
      "ya salieron los resultados de colesterol y triglicéridos?",
      "resultados de glucosa y creatinina ya están?",
      "ya están los resultados de helicobacter pylori?",
      "resultado de hemoglobina glicosilada ya salió?",
      "ya salieron los resultados de ferritina y transferrina?",
      "ya salió el resultado de chagas y hepatitis b?",
      "resultados de antígeno prostático",
      "ya salieron los resultados de tiroides de mi mamá?",
      "ya salieron los resultados de hoy en la mañana?"
    ]) expect(patientDataIn([text], false, words), text).toBe("NONE");
  });

  it("sin las palabras del catálogo la regla no se usa (queda como antes)", () => {
    expect(patientDataIn(["Ya salieron los resultados de Jeremías Gonzales?"], false)).toBe("NONE");
  });
});

describe("de punta a punta: el agente agradece en vez de volver a pedir los datos", () => {
  const from = "59170000004";
  const lease = { owner: "owner", fence: 1 };
  const turn = (text: string, messageId: string): IncomingTurn => ({ kind: "TEXT", text, from, messageId });
  const build = (loadCatalog: () => Promise<CatalogStudy[]>) => {
    const audit = {
      claim: vi.fn(async () => ({ kind: "claimed" as const, runId: "run-n", lease })),
      renewLease: vi.fn(async () => true),
      recordIgnored: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined),
      recordReply: vi.fn(async () => undefined),
      reserveSend: vi.fn(async () => "reserved" as const),
      confirmSend: vi.fn(async () => "proceed" as const)
    } as unknown as AuditRepository;
    const sendText = vi.fn(async () => undefined);
    const handler = vi.fn(async () => ({ body: "Respuesta del manejador" }));
    const deps = {
      audit, sendText, loadCatalog: vi.fn(loadCatalog), analyze: vi.fn(async () => { throw new Error("NO DEBE EJECUTARSE"); }),
      downloadImage: vi.fn(async () => ({ bytes: new Uint8Array() })),
      log: vi.fn(),
      turns: { handlers: { text: handler }, contactKeyFor: () => "b".repeat(64), resultsStage: vi.fn(async () => undefined) } as unknown as NonNullable<QuoteDeps["turns"]>
    } as unknown as QuoteDeps;
    const sent = () => sendText.mock.calls.map((call) => (call as unknown as [string, string])[1]);
    return { deps, sent, handler };
  };

  it("caso real: saludo + «Ya salieron los resultados de Jeremías Gonzales?» → agradece", async () => {
    const { deps, sent, handler } = build(async () => CATALOG);
    await processTurns([turn("Buenas tardes", "j-1"), turn("Ya salieron los resultados de Jeremías Gonzales?", "j-2")], deps);
    expect(sent()).toEqual([RESULTS_THANKS]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("«resultados de colesterol y triglicéridos» → sigue pidiendo los datos", async () => {
    const { deps, sent } = build(async () => CATALOG);
    await processTurns([turn("ya salieron los resultados de colesterol y triglicéridos?", "c-1")], deps);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain(resultsAskMessage(new Date()).split("\n")[1]);
  });

  it("si el catálogo no carga, pide los datos como antes (nunca falla el camino)", async () => {
    const { deps, sent } = build(async () => { throw new Error("catálogo caído"); });
    await processTurns([turn("Ya salieron los resultados de Jeremías Gonzales?", "f-1")], deps);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain(resultsAskMessage(new Date()).split("\n")[1]);
  });
});
