import { describe, expect, it, vi } from "vitest";
import { assembleAnalysis, type AnalysisResult, type DocumentGate } from "../src/analyze.js";
import type { FinalShadow, Outcome, ShadowBatch } from "../src/catalog-shadow.js";
import { buildSimpleConsensus, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { SimpleJudgement } from "../src/judge.js";
import { createDoubtResolver, type ReasoningClient, type ReasoningMode } from "../src/medical-reasoning.js";
import { reasonAboutPhoto } from "../src/photo-reading.js";
import { normalizeStudyKey } from "../src/study-vocabulary.js";
import type { CatalogStudy } from "../src/types.js";
import { webPhotoResult, type WebPhotoResult } from "../src/web-photo.js";
import { handleImageMessage, type IncomingImage, type QuoteDeps } from "../src/whatsapp-quote.js";

// Cotizador web de los médicos = WhatsApp (dueño, 06-dic): la foto se traduce con el MISMO código (src/photo-reading.ts). Estas pruebas corren la MISMA receta por los dos caminos con el modelo SIMULADO
// y comparan: qué estudios se cotizan, cuáles se ofrecen para confirmar y cuáles NO se listan (biopsia). Datos inventados.

const study = (id: string, name: string, priceBs: number): CatalogStudy => ({ id, code: id, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, turnaroundText: "En el día" });
const BIOPSY = ["BIOPSIAS PEQUEÑAS (ENDOSCOPICAS O PUNCION)", "MUESTRA PEQUEÑA (1 FRASCO 100 ML)", "MUESTRA MEDIANA (1 FRASCO 500 ML)", "MUESTRA GRANDE (1 FRASCO 1000 ML)", "MUESTRA FRASCO (1 LITRO A 5 LITROS)", "MUESTRA FRASCO (MAYOR A 5 LITROS)"];
const CULTURE = ["CULTIVO DE SECRECION FARINGEA - CONVENCIONAL", "CULTIVO DE SECRECION NASAL - CONVENCIONAL", "CULTIVO DE SECRECION URETRAL - CONVENCIONAL"];
const catalog: CatalogStudy[] = [
  study("hemo", "HEMOGRAMA COMPLETO", 45),
  study("fsh", "FSH", 90),
  study("lh", "LH", 90),
  study("hav", "HEPATITIS A IgM", 120),
  study("hbs", "HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)", 90),
  study("hcv", "HEPATITIS C ANTICUERPOS", 150),
  ...BIOPSY.map((name, index) => study(`bio${index}`, name, 200 + index * 50)),
  ...CULTURE.map((name, index) => study(`cul${index}`, name, 80)),
  study("glu", "GLUCOSA", 20),
  study("tsh", "TSH (ECLIA)", 90)
];

function fake(answer: unknown, mode: ReasoningMode = "on") {
  const client: ReasoningClient = {
    async run() {
      if (answer instanceof Error) throw answer;
      return { text: JSON.stringify(answer) };
    }
  };
  return createDoubtResolver({ client, mode });
}
const choose = (option: number, reason = "") => ({ decisions: [{ doubt: 1, action: "CHOOSE", options: [option], reason }] });

const PRINTED: DocumentGate = { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true };
const noJudgement: SimpleJudgement = { resolvedStudies: [], unresolvedDisputes: [] };
const visual = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "circle", confidence: "high" });
const ambiguous = (...studyIds: string[]): Outcome => ({ kind: "AMBIGUOUS", studyIds, reason: "no se sabe cuál" });
const match = (studyId: string): Outcome => ({ kind: "MATCH", studyId, support: "EXACT", notes: [] });
const shadowOf = (literalText: string, outcome: Outcome): FinalShadow => ({
  literalText, outcome, agreement: true, passes: [outcome, outcome], modelNotes: { reading: "lectura", confidence: "high", reason: "", rawStatuses: [outcome.kind, outcome.kind] as never }
});
const batchOf = (...results: FinalShadow[]): ShadowBatch => ({ results, usage: [], calls: 2, cacheHits: 0, model: "simulado", reasoning: "medium", catalogSize: catalog.length });
function recipe(lines: Array<[string, Outcome]>): AnalysisResult {
  const reading: SimpleReading = { requestedStudies: lines.map(([text]) => visual(text)), uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog, document: PRINTED,
    primary: { batch: batchOf(...lines.map(([text, outcome]) => shadowOf(text, outcome))) }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
  });
}

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1)]);
const incoming: IncomingImage = { messageId: "wamid.W", from: "59170000000", mediaUrl: "https://cdn.kapso.ai/r.jpg" };

// El camino de WhatsApp: el mensaje que recibiría el paciente.
async function whatsapp(analysis: AnalysisResult, resolver?: ReturnType<typeof fake>) {
  const sent: string[] = [];
  const deps: QuoteDeps = {
    downloadImage: vi.fn(async () => ({ bytes: JPEG })),
    loadCatalog: vi.fn(async () => catalog),
    analyze: vi.fn(async () => analysis),
    sendText: vi.fn(async (_to: string, body: string) => { sent.push(body); }),
    log: () => undefined,
    ...(resolver ? { medicalReasoning: resolver } : {})
  };
  await handleImageMessage(incoming, deps);
  return sent.join("\n");
}
// El camino de la web: lo que recibiría el cotizador del médico.
async function web(analysis: AnalysisResult, resolver?: ReturnType<typeof fake>): Promise<WebPhotoResult> {
  const reasoning = await reasonAboutPhoto(analysis, catalog, resolver ? { resolver } : {});
  return webPhotoResult(analysis, catalog, reasoning);
}

// Estudios del catálogo que el mensaje de WhatsApp LISTA (con su precio), separados entre cotizados (antes de «Falta confirmar») y por confirmar.
function listedInChat(body: string) {
  const [quotedPart, doubtPart = ""] = body.split("Falta confirmar");
  const names = (text: string) => catalog.filter((item) => text.includes(`${item.name} — Bs`)).map((item) => item.id).sort();
  return { quoted: names(quotedPart!), doubtful: names(doubtPart) };
}
const ids = (list: Array<{ id: string }>) => list.map((item) => item.id).sort();

describe("la misma receta por WhatsApp y por la web ofrece lo mismo", () => {
  const scenarios: Array<[string, () => AnalysisResult, () => ReturnType<typeof fake> | undefined]> = [
    ["cotizado + una duda, sin razonamiento", () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]), () => undefined],
    ["cotizado + una duda, razonamiento «on» elige la FSH", () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]), () => fake(choose(1, "Para fertilidad"))],
    ["cotizado + una duda, razonamiento «shadow»", () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]), () => fake(choose(1), "shadow")],
    ["solo una duda (nada seguro), sin razonamiento", () => recipe([["Hormona", ambiguous("fsh", "lh")]]), () => undefined],
    ["solo una duda (nada seguro), razonamiento «on» elige la LH", () => recipe([["Hormona", ambiguous("fsh", "lh")]]), () => fake(choose(2, "La que corresponde"))],
    ["el razonamiento falla: todo como sin razonamiento", () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]), () => fake(new Error("HTTP 500"))],
    ["biopsia: las opciones no se listan", () => recipe([["Hemograma completo", match("hemo")], ["Biopsia", ambiguous(...BIOPSY.map((_, index) => `bio${index}`))]]), () => undefined],
    ["cultivo de secreción: se listan las zonas", () => recipe([["Hemograma completo", match("hemo")], ["Cultivo de secreción", ambiguous("cul0", "cul1", "cul2")]]), () => undefined]
  ];

  it.each(scenarios)("%s", async (_name, build, makeResolver) => {
    const resolver = makeResolver();
    const analysis = build();
    const chat = listedInChat(await whatsapp(analysis, resolver));
    const result = await web(analysis, resolver);
    // Lo cotizado en el chat es lo que entra al carrito en la web (incluido lo que eligió el razonamiento).
    expect(ids(result.sure)).toEqual(chat.quoted);
    // Lo que el chat pide confirmar es lo que la web deja por revisar (sin repetir lo cotizado).
    expect(ids(result.possible)).toEqual(chat.doubtful);
    expect(ids(result.doubts.flatMap((doubt) => doubt.studies))).toEqual(chat.doubtful);
    for (const id of ids(result.possible)) expect(ids(result.sure)).not.toContain(id);
  });
});

describe("razonamiento médico en la web (igual que WhatsApp)", () => {
  const withDoubt = () => recipe([["Hemograma completo", match("hemo")], ["Hormona", ambiguous("fsh", "lh")]]);

  it("«on»: lo elegido entra al carrito como cualquier otro estudio (sin nota aparte) y la línea ya no queda pendiente", async () => {
    const result = await web(withDoubt(), fake(choose(1, "Para fertilidad se pide la FSH")));
    expect(ids(result.sure)).toEqual(["fsh", "hemo"]);
    expect(result.possible).toEqual([]);
    expect(result.doubts).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/elegimos|reasoned/i);
    expect(result.pendingCount).toBe(0);
    expect(result.complete).toBe(true);
  });

  it("«shadow», sin razonamiento o con un modelo que falla: la web ve lo de siempre", async () => {
    const today = await web(withDoubt());
    expect(today.sure.map((item) => item.id)).toEqual(["hemo"]);
    expect(ids(today.possible)).toEqual(["fsh", "lh"]);
    expect(today.complete).toBe(false);
    expect(await web(withDoubt(), fake(choose(1), "shadow"))).toEqual(today);
    expect(await web(withDoubt(), fake(new Error("timeout")))).toEqual(today);
  });
});

describe("estudios que dependen de un dato de la muestra (como en WhatsApp)", () => {
  it("biopsia: no se listan las opciones; se avisa que el laboratorio confirma el precio", async () => {
    const result = await web(recipe([["Hemograma completo", match("hemo")], ["Biopsia", ambiguous(...BIOPSY.map((_, index) => `bio${index}`))]]));
    expect(result.sure.map((item) => item.id)).toEqual(["hemo"]);
    expect(result.possible).toEqual([]);
    expect(result.doubts).toHaveLength(1);
    expect(result.doubts[0]).toMatchObject({ studies: [], note: expect.stringContaining("Biopsia") });
    expect(result.doubts[0]!.note).toContain("lo confirma el laboratorio");
    expect(result.status).toBe("READ");
    expect(result.complete).toBe(false);
  });

  it("cultivo de secreción: las zonas van juntas en UNA duda, con la nota de elegir según la muestra", async () => {
    const result = await web(recipe([["Cultivo de secreción", ambiguous("cul0", "cul1", "cul2")]]));
    expect(result.doubts).toHaveLength(1);
    expect(ids(result.doubts[0]!.studies)).toEqual(["cul0", "cul1", "cul2"]);
    expect(result.doubts[0]!.note).toContain("Cultivo de secreción");
  });
});

describe("nada se pierde en silencio", () => {
  it("más de 8 dudas: la web las recibe todas, agrupadas por línea", async () => {
    const many = Array.from({ length: 12 }, (_, index) => study(`x${index}`, `ESTUDIO DE PRUEBA ${index}`, 10 + index));
    const big = [...catalog, ...many];
    const lines: Array<[string, Outcome]> = many.map((item, index) => [`Línea ${index}`, ambiguous(item.id, index % 2 ? "glu" : "tsh")]);
    const reading: SimpleReading = { requestedStudies: lines.map(([text]) => visual(text)), uncertainStudies: [], notes: "" };
    const analysis = assembleAnalysis({
      consensus: buildSimpleConsensus(reading, reading), judgement: noJudgement, catalog: big, document: PRINTED,
      primary: { batch: { ...batchOf(...lines.map(([text, outcome]) => shadowOf(text, outcome))), catalogSize: big.length } }, semanticAuto: true, partialAuto: true, handwrittenAllowed: true
    });
    const result = webPhotoResult(analysis, big);
    expect(result.doubts.length).toBe(12);
    expect(result.possible.length).toBeGreaterThan(8);
    expect(ids(result.possible)).toEqual(expect.arrayContaining(many.map((item) => item.id).sort()));
  });

  const manual = (over: Record<string, unknown> & { pending: unknown[] }, outcome = "HUMAN_REVIEW") => ({
    outcome,
    reasons: [],
    internal: { recipeStops: [], quoted: { lines: [], subtotalBs: 0 }, document: { type: "TEXT_EXPLICIT_REQUEST" }, ...over }
  }) as unknown as AnalysisResult;
  const line = (text: string, over: Record<string, unknown> = {}) => ({ key: text, kind: "STUDY", text, blockers: [], uncertainty: ["IDENTITY"], ...over });
  const candidates = (...list: string[]) => list.map((id) => ({ id, code: null, name: id, priceBs: 10 }));

  it("una línea sin candidatos o con demasiadas opciones llega como texto en `unresolved`", async () => {
    const analysis = manual({ pending: [
      line("Estudio raro uno"),
      line("Panel enorme", { candidates: candidates("hemo", "fsh", "lh", "glu", "tsh") }),
      line("Hormona", { candidates: candidates("fsh", "lh") })
    ] });
    const result = webPhotoResult(analysis, catalog);
    expect(result.unresolved).toEqual(["Estudio raro uno", "Panel enorme"]);
    expect(result.doubts.map((item) => item.text)).toEqual(["Hormona"]);
    expect(result.status).toBe("READ");
    expect(result.pendingCount).toBe(3);
  });

  it("una línea cuyos candidatos ya están cotizados no se repite como pendiente", () => {
    const analysis = manual({ quoted: { lines: [{ id: "hemo", code: null, name: "HEMOGRAMA COMPLETO", priceBs: 45 }], subtotalBs: 45 }, pending: [line("hemograma", { candidates: candidates("hemo", "fsh") })] });
    expect(webPhotoResult(analysis, catalog).unresolved).toEqual([]);
  });

  it("una imagen que no es una solicitud no ofrece líneas pendientes", () => {
    const analysis = manual({ pending: [line("Algo")], document: { type: "OTHER" } as never });
    (analysis as { reasons: string[] }).reasons = ["not_a_request"];
    const result = webPhotoResult(analysis, catalog);
    expect(result).toMatchObject({ status: "NOT_A_REQUEST", unresolved: [], doubts: [], possible: [] });
  });

  it("estudios por confirmar del motor (desacuerdo entre lectores sin resolver) también llegan, como en WhatsApp", async () => {
    const analysis = { ...manual({ pending: [] }), confirmationStudyIds: ["hbs"] } as AnalysisResult;
    const result = webPhotoResult(analysis, catalog);
    // Con cotización aceptada pasa lo mismo que en WhatsApp: «Falta confirmar» trae el estudio.
    const accepted = { ...recipe([["Hemograma completo", match("hemo")]]), confirmationStudyIds: ["hbs"] };
    expect(ids((await web(accepted)).possible)).toEqual(listedInChat(await whatsapp(accepted)).doubtful);
    expect(ids((await web(accepted)).possible)).toEqual(["hbs"]);
    expect(result.possible).toEqual([{ id: "hbs", name: "HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)" }]);
    expect(result.doubts).toEqual([{ text: "HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)", studies: [{ id: "hbs", name: "HEPATITIS B ANTIGENO DE SUPERFICIE (HBsAg)" }] }]);
    expect(result.status).toBe("READ");
  });
});
