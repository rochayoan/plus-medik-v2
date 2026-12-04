import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { assembleAnalysis, type AnalysisResult } from "../src/analyze.js";
import { buildSimpleConsensus, normalizeStudyKey, type SimpleStudy } from "../src/consensus.js";
import type { SimpleReading } from "../src/ai.js";
import type { CatalogStudy } from "../src/types.js";
import {
  clipForLog, detectImageMime, emojiFor, extractIncomingImages, formatBs, formatQuoteMessage, handleImageMessage, isAllowedPhone, MISSING_STUDY_PROMPT, maskPhone, LOG_TEXT_MAX, MAX_IMAGE_BYTES, NO_QUOTE_MESSAGE,
  TECHNICAL_ISSUE_MESSAGE, verifyWebhookSignature, type IncomingImage, type QuoteDeps
} from "../src/whatsapp-quote.js";
import { GET, POST } from "../api/kapso/webhook.js";
import { extractIncomingTurns } from "../src/turns.js";
import { itemFromAnalysis } from "../src/quote-session-turns.js";

// Integración Kapso (mínima). Todo con simulaciones locales: la red está bloqueada y no se llama a ningún modelo.

const sign = (body: string, secret: string) => createHmac("sha256", secret).update(body, "utf8").digest("hex");

describe("verifyWebhookSignature", () => {
  const body = JSON.stringify({ message: { id: "wamid.1" } });
  it("acepta la firma HMAC-SHA256 hex del cuerpo crudo (con o sin prefijo, en mayúsculas o minúsculas)", () => {
    const signature = sign(body, "secreto");
    expect(verifyWebhookSignature(body, signature, "secreto")).toBe(true);
    expect(verifyWebhookSignature(body, `sha256=${signature}`, "secreto")).toBe(true);
    expect(verifyWebhookSignature(body, signature.toUpperCase(), "secreto")).toBe(true);
    expect(verifyWebhookSignature(body, `  ${signature}  `, "secreto")).toBe(true);
  });
  it("rechaza secreto distinto, cuerpo alterado, firma ausente, mal formada o de otra longitud", () => {
    const signature = sign(body, "secreto");
    expect(verifyWebhookSignature(body, signature, "otro")).toBe(false);
    expect(verifyWebhookSignature(`${body} `, signature, "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, null, "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, undefined, "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, "", "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, "zz".repeat(32), "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, signature.slice(2), "secreto")).toBe(false);
    expect(verifyWebhookSignature(body, `${signature}00`, "secreto")).toBe(false);
  });
  it("sin secreto configurado falla cerrado, incluso con una firma 'válida' calculada con cadena vacía", () => {
    expect(verifyWebhookSignature(body, sign(body, ""), "")).toBe(false);
    expect(verifyWebhookSignature(body, sign(body, "x"), undefined)).toBe(false);
  });
});

describe("extractIncomingImages", () => {
  const image = (extra: Record<string, any> = {}, kapso: Record<string, any> = {}) => ({
    message: { id: "wamid.A", from: "59171234567", type: "image", image: { id: "mid1" }, kapso: { direction: "inbound", media_url: "https://cdn.kapso.ai/x.jpg", ...kapso }, ...extra },
    conversation: { id: "c1", phone_number: "59171234567" }
  });
  it("una imagen entrante con URL de medio alojado", () => {
    expect(extractIncomingImages(image())).toEqual([{ messageId: "wamid.A", from: "59171234567", mediaUrl: "https://cdn.kapso.ai/x.jpg", mediaId: "mid1" }]);
  });
  it("URL alternativa (image.link) o solo el id del medio", () => {
    expect(extractIncomingImages(image({ image: { id: "m", link: "https://x/y.png" } }, { media_url: undefined }))[0]?.mediaUrl).toBe("https://x/y.png");
    const onlyId = extractIncomingImages(image({ image: { id: "m9" } }, { media_url: undefined }));
    expect(onlyId[0]).toMatchObject({ mediaId: "m9" });
    expect(onlyId[0]?.mediaUrl).toBeUndefined();
  });
  it("ignora texto, audio, reacciones, mensajes salientes, sin id/remitente y sin medio", () => {
    expect(extractIncomingImages({ message: { id: "1", from: "5917", type: "text", text: { body: "hola" } } })).toEqual([]);
    expect(extractIncomingImages({ message: { id: "1", from: "5917", type: "audio", audio: { id: "a" } } })).toEqual([]);
    expect(extractIncomingImages({ message: { id: "1", from: "5917", type: "reaction", reaction: { emoji: "👍" } } })).toEqual([]);
    expect(extractIncomingImages(image({}, { direction: "outbound" }))).toEqual([]);
    expect(extractIncomingImages(image({ id: "" }))).toEqual([]);
    expect(extractIncomingImages(image({ from: "" }, {}) && { message: { id: "1", type: "image", image: { id: "m" }, kapso: { direction: "inbound" } } })).toEqual([]);
    expect(extractIncomingImages(image({ image: {} }, { media_url: undefined }))).toEqual([]);
    expect(extractIncomingImages({})).toEqual([]);
  });
  it("lotes: por el campo batch o por el encabezado x-webhook-batch", () => {
    const batch = { batch: true, data: [image(), image({ id: "wamid.B", from: "59170000000" }), { message: { id: "t", from: "1", type: "text" } }] };
    expect(extractIncomingImages(batch).map((m) => m.messageId)).toEqual(["wamid.A", "wamid.B"]);
    expect(extractIncomingImages({ data: [image()] }, "true").map((m) => m.messageId)).toEqual(["wamid.A"]);
    expect(extractIncomingImages({ data: [image()] })).toEqual([]);
  });
});

describe("piloto por números", () => {
  it("sin ALLOWED_PHONES queda abierto; con la lista solo responde a esos números (ignora +, espacios y guiones)", () => {
    expect(isAllowedPhone("59171234567", undefined)).toBe(true);
    expect(isAllowedPhone("59171234567", "")).toBe(true);
    expect(isAllowedPhone("59171234567", "+591 7123-4567, 59170000000")).toBe(true);
    expect(isAllowedPhone("59179999999", "+591 7123-4567, 59170000000")).toBe(false);
  });
  it("maskPhone no deja ver el número completo", () => {
    expect(maskPhone("59171234567")).toBe("591****4567");
    expect(maskPhone("12")).toBe("****");
    expect(maskPhone(undefined)).toBe("****");
  });
});

describe("imagen", () => {
  it("detecta JPEG, PNG y WebP por su contenido (no por el nombre) y rechaza lo demás", () => {
    const pad = (bytes: number[]) => Uint8Array.from([...bytes, ...new Array(16).fill(0)]);
    expect(detectImageMime(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMime(pad([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png");
    expect(detectImageMime(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0]))).toBe("image/webp");
    expect(detectImageMime(pad([0x25, 0x50, 0x44, 0x46]))).toBeUndefined();
    expect(detectImageMime(new Uint8Array(0))).toBeUndefined();
  });
});

describe("mensaje al paciente", () => {
  it("emojis por tipo de estudio, con un valor por defecto", () => {
    expect(emojiFor("HEMOGRAMA COMPLETO AUTOMATIZADO")).toBe("🩸");
    expect(emojiFor("EXAMEN GENERAL DE ORINA COMPLETA")).toBe("💧");
    expect(emojiFor("TSH (ECLIA)")).toBe("🧬");
    expect(emojiFor("CREATININA")).toBe("🧪");
    expect(emojiFor("UROCULTIVO")).toBe("🧫");
  });
  it("formato de precios", () => {
    expect(formatBs(45)).toBe("Bs 45");
    expect(formatBs(45.5)).toBe("Bs 45,50");
    expect(formatBs(0)).toBe("Bs 0");
  });
  it("un AUTO_PARTIAL informa la limitación sin alterar importe, estudios o el pie", () => {
    const quote = { studies: [{ name: "ANTICARDIOLIPINA IgM", priceBs: 180 }, { name: "ANTICARDIOLIPINA IgG", priceBs: 180 }], totalBs: 360, totalLabel: "Total de los estudios cotizados", tariff: "PACIENTE" as const };
    const partial = formatQuoteMessage(quote, { partial: true });
    expect(partial).toContain("ANTICARDIOLIPINA IgM — Bs 180");
    expect(partial).toContain("ANTICARDIOLIPINA IgG — Bs 180");
    expect(partial).toContain("Total de los estudios cotizados: Bs 360");
    expect(partial).toContain("⚠️ *Cotización parcial:*");
    expect(partial).toContain("no necesariamente toda la solicitud");
    expect(partial.endsWith("Respóndenos por este chat para continuar. 😊")).toBe(true);
    expect(formatQuoteMessage(quote)).not.toContain("⚠️ *Cotización parcial:*");
  });

  it("lista cada estudio con su precio y el total de los estudios cotizados, sin afirmar que cubre toda la receta", () => {
    const text = formatQuoteMessage({ studies: [{ name: "HEMOGRAMA COMPLETO AUTOMATIZADO", priceBs: 45 }, { name: "CREATININA", priceBs: 30 }], totalBs: 75, totalLabel: "Total de los estudios cotizados", tariff: "PACIENTE" });
    expect(text).toContain("🩸 HEMOGRAMA COMPLETO AUTOMATIZADO — Bs 45");
    expect(text).toContain("🧪 CREATININA — Bs 30");
    expect(text).toContain("💰 *Total de los estudios cotizados: Bs 75*");
    expect(text).not.toMatch(/receta completa|todos los estudios|pendiente|revisi[oó]n|HUMAN|\bAUTO\b/i);
  });
});

// ───────────────────── extremo a extremo con el motor real (assembleAnalysis) y dependencias simuladas ─────────────────────

const study = (code: string, name: string, priceBs: number, category = "QUIMICA SANGUINEA"): CatalogStudy => ({ id: `uuid-${code}`, code, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category });
const catalog = [study("108", "HEMOGRAMA COMPLETO", 45, "HEMATOLOGIA"), study("384", "CREATININA", 30), study("423", "UREA", 30), study("397", "GLUCOSA", 20), study("514", "EXAMEN GENERAL DE ORINA", 35, "URIANALISIS")];
const row = (literalText: string): SimpleStudy => ({ literalText, normalizedName: literalText, evidence: "check", confidence: "high" });
const analysisOf = (...texts: string[]): AnalysisResult => {
  const reading: SimpleReading = { requestedStudies: texts.map(row), uncertainStudies: [], notes: "" };
  return assembleAnalysis({
    consensus: buildSimpleConsensus(reading, reading), judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog, partialAuto: true,
    document: { documentType: "MARK_DEPENDENT_FORM", completeDocumentVisible: true, agreement: true, integrityProblems: [], integrityKinds: [] }
  });
};
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(1)]);
const incoming: IncomingImage = { messageId: "wamid.X", from: "59171234567", mediaUrl: "https://cdn.kapso.ai/r.jpg" };

function makeDeps(overrides: Partial<QuoteDeps> & { analysis?: AnalysisResult } = {}) {
  const sent: Array<{ to: string; body: string }> = [];
  const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
  const deps: QuoteDeps = {
    downloadImage: vi.fn(async () => ({ bytes: JPEG })),
    loadCatalog: vi.fn(async () => catalog),
    analyze: vi.fn(async () => overrides.analysis ?? analysisOf("Hemograma completo")),
    sendText: vi.fn(async (to: string, body: string) => { sent.push({ to, body }); }),
    log: (event, data) => { logs.push({ event, data }); },
    ...overrides
  };
  return { deps, sent, logs };
}

describe("diagnóstico opcional sin impacto en WhatsApp", () => {
  it("solo registra la huella en el número piloto y no cambia la cotización", async () => {
    vi.stubEnv("PLUSMEDIK_VISION_DIAGNOSTICS", "on");
    vi.stubEnv("PLUSMEDIK_VISION_DIAGNOSTICS_KEY", "test-only-diagnostic-key-" + "K".repeat(40));
    vi.stubEnv("PLUSMEDIK_VISION_DIAGNOSTICS_PHONES", "59171234567");
    try {
      const pilot = makeDeps();
      expect(await handleImageMessage(incoming, pilot.deps)).toBe("quoted");
      expect(pilot.sent).toHaveLength(1);
      const diag = pilot.logs.filter((entry) => entry.event === "vision_diagnostic");
      expect(diag).toHaveLength(1);
      expect(diag[0]?.data).toMatchObject({ version: 1, imageBytes: JPEG.byteLength, mimeType: "image/jpeg" });
      expect(JSON.stringify(diag)).not.toContain("test-only-diagnostic-key-");

      const other = makeDeps();
      expect(await handleImageMessage({ ...incoming, from: "59179999999", messageId: "wamid.other" }, other.deps)).toBe("quoted");
      expect(other.logs.some((entry) => entry.event === "vision_diagnostic")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("handleImageMessage", () => {
  it("receta completa: una sola respuesta con cada estudio, su precio y el total", async () => {
    const { deps, sent } = makeDeps({ analysis: analysisOf("Hemograma completo", "Creatinina") });
    expect(await handleImageMessage(incoming, deps)).toBe("quoted");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("59171234567");
    expect(sent[0]?.body).toContain("HEMOGRAMA COMPLETO — Bs 45");
    expect(sent[0]?.body).toContain("CREATININA — Bs 30");
    expect(sent[0]?.body).toContain("Total de los estudios cotizados: Bs 75");
  });

  it("receta manuscrita sintética: un isotipo explícito no extraído queda pendiente y WhatsApp advierte subtotal, sin inventar precio", async () => {
    const variants = [study("am", "ANTI-LAMBDA IGM", 180), study("ag", "ANTI-LAMBDA IGG", 190)];
    // Simula la salida de AMBOS lectores; no usa fotografía real ni afirma validar OCR.
    const reading: SimpleReading = {
      requestedStudies: [{ ...row("ANTI-LAMBDA IGM"), lineText: "ANTI-LAMBDA IGM, IGG" }],
      uncertainStudies: [],
      notes: ""
    };
    const analysis = assembleAnalysis({
      consensus: buildSimpleConsensus(reading, reading),
      judgement: { resolvedStudies: [], unresolvedDisputes: [] },
      catalog: variants,
      partialAuto: true,
      handwrittenAllowed: true,
      document: { documentType: "HANDWRITTEN_REQUEST", completeDocumentVisible: true, agreement: true, integrityProblems: [], integrityKinds: [] }
    });
    expect(analysis.outcome).toBe("AUTO_PARTIAL");
    expect(analysis.internal?.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "STUDY", text: "IGG", blockers: ["line_item_unrepresented"] })
    ]));
    expect(analysis.publicQuote?.totalBs).toBe(180);
    const { deps, sent } = makeDeps({ analysis });
    expect(await handleImageMessage(incoming, deps)).toBe("quoted");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("ANTI-LAMBDA IGM — Bs 180");
    expect(sent[0]!.body).toContain("Total de los estudios cotizados: Bs 180");
    expect(sent[0]!.body).toContain("⚠️ *Cotización parcial:*");
    expect(sent[0]!.body).toContain("Este importe incluye solo los estudios listados");
    expect(sent[0]!.body).not.toContain("ANTI-LAMBDA IGG —");
    expect(sent[0]!.body).not.toContain("Bs 370");
  });

  it("4 de 5 estudios: advierte que la cotización es parcial sin revelar nombres dudosos", async () => {
    const analysis = analysisOf("Hemograma completo", "Creatinina", "Urea", "Glucosa", "Estudio que no existe en el catalogo");
    expect(analysis.outcome).toBe("AUTO_PARTIAL");
    const { deps, sent, logs } = makeDeps({ analysis });
    expect(await handleImageMessage(incoming, deps)).toBe("quoted");
    const body = sent[0]!.body;
    for (const name of ["HEMOGRAMA COMPLETO", "CREATININA", "UREA", "GLUCOSA"]) expect(body).toContain(name);
    expect(body).toContain("Bs 125");
    expect(body).toContain("⚠️ *Cotización parcial:*");
    expect(body).toContain("Este importe incluye solo los estudios listados");
    expect(body).toContain(MISSING_STUDY_PROMPT);
    expect(body).not.toMatch(/otra foto/i);
    expect(body).not.toContain("Estudio que no existe");
    const log = logs.find((entry) => entry.event === "analysis")!;
    expect(log.data.pending).toEqual([expect.objectContaining({ kind: "STUDY" })]);
    expect(JSON.stringify(log.data)).not.toContain("Estudio que no existe");
    expect(log.data.outcome).toBe("AUTO_PARTIAL");
    expect(log.data.quotedCodes).toEqual(["108", "384", "423", "397"]);
    expect(log.data.phone).toBe("591****4567");
    expect(JSON.stringify(logs)).not.toContain("59171234567");
  });

  it("ningún estudio verificable (HUMAN_REVIEW): no hay cotización; se pide una foto más clara, sin hablar de revisión ni de pendientes", async () => {
    const { deps, sent } = makeDeps({ analysis: analysisOf("Estudio inexistente uno", "Estudio inexistente dos") });
    expect(await handleImageMessage(incoming, deps)).toBe("no_quote");
    expect(sent[0]?.body).toContain("No pude identificar con certeza algunos estudios");
    expect(sent[0]?.body).not.toMatch(/HUMAN|\bAUTO\b/i);
  });

  it("un documento que no es una solicitud no recibe cotización NI mensaje: se calla (casi siempre es una imagen de una conversación interna)", async () => {
    const analysis = assembleAnalysis({
      consensus: buildSimpleConsensus({ requestedStudies: [row("Hemograma completo")], uncertainStudies: [], notes: "" }, { requestedStudies: [row("Hemograma completo")], uncertainStudies: [], notes: "" }),
      judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog, partialAuto: true,
      document: { documentType: "NOT_A_REQUEST", completeDocumentVisible: true, agreement: true }
    });
    const { deps, sent } = makeDeps({ analysis });
    expect(await handleImageMessage(incoming, deps)).toBe("ignored");
    expect(sent).toEqual([]);
  });

  it("una imagen sin formato reconocible (p. ej. PDF) o ilegible: se pide otra foto y NO se llama al motor", async () => {
    const { deps, sent } = makeDeps({ downloadImage: vi.fn(async () => ({ bytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, ...new Array(32).fill(0)]) })) });
    expect(await handleImageMessage(incoming, deps)).toBe("no_quote");
    expect(deps.analyze).not.toHaveBeenCalled();
    expect(sent[0]?.body).toBe(NO_QUOTE_MESSAGE);
  });

  it("vacía o demasiado grande: se ignora sin responder ni llamar al motor", async () => {
    for (const bytes of [new Uint8Array(0), new Uint8Array(MAX_IMAGE_BYTES + 1)]) {
      const { deps, sent } = makeDeps({ downloadImage: vi.fn(async () => ({ bytes })) });
      expect(await handleImageMessage(incoming, deps)).toBe("ignored");
      expect(sent).toEqual([]);
      expect(deps.analyze).not.toHaveBeenCalled();
    }
  });

  it("si el motor o la descarga fallan: NO se envía un aviso técnico (no se sabe si era una receta; quien atiende la ve en el chat) y el error queda en el log", async () => {
    for (const failing of [{ analyze: vi.fn(async () => { throw new Error("OPENAI 503 secret-detail"); }) }, { downloadImage: vi.fn(async () => { throw new Error("HTTP 404"); }) }, { loadCatalog: vi.fn(async () => { throw new Error("supabase down"); }) }]) {
      const { deps, sent, logs } = makeDeps(failing);
      expect(await handleImageMessage(incoming, deps)).toBe("ignored");
      expect(sent).toEqual([]);
      expect(logs.some((entry) => entry.event === "processing_failed")).toBe(true);
      expect(logs.some((entry) => entry.event === "reply_suppressed")).toBe(true);
    }
  });

  it("si el envío falla no lanza (el webhook no debe reventar) y lo registra", async () => {
    const { deps, logs } = makeDeps({ sendText: vi.fn(async () => { throw new Error("Kapso 500"); }) });
    await expect(handleImageMessage(incoming, deps)).resolves.toBe("quoted");
    expect(logs.some((entry) => entry.event === "send_failed")).toBe(true);
  });

  it("el motor se invoca una sola vez con la imagen en base64 y el catálogo cargado", async () => {
    const { deps } = makeDeps();
    await handleImageMessage(incoming, deps);
    expect(deps.analyze).toHaveBeenCalledTimes(1);
    const args = vi.mocked(deps.analyze).mock.calls[0]![0];
    expect(args.mimeType).toBe("image/jpeg");
    expect(args.imageBase64).toBe(Buffer.from(JPEG).toString("base64"));
    expect(args.catalog).toBe(catalog);
  });
});

describe("api/kapso/webhook (sin procesar nada real)", () => {
  const SECRET = "secreto-de-prueba";
  const request = (body: string, headers: Record<string, string> = {}) => new Request("https://plusmedik.test/api/kapso/webhook", { method: "POST", body, headers });
  const imageBody = JSON.stringify({ message: { id: "wamid.Z", from: "59171234567", type: "image", image: { id: "m1" }, kapso: { direction: "inbound", media_url: "https://cdn.kapso.ai/z.jpg" } } });

  it("sin firma, con firma inválida o sin secreto configurado: 401 y nada se procesa", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    expect((await POST(request(imageBody))).status).toBe(401);
    expect((await POST(request(imageBody, { "x-webhook-signature": sign(imageBody, "otro") }))).status).toBe(401);
    delete process.env.WEBHOOK_SECRET;
    expect((await POST(request(imageBody, { "x-webhook-signature": sign(imageBody, SECRET) }))).status).toBe(401);
  });

  it("firma válida pero JSON inválido: 400", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const body = "{no es json";
    expect((await POST(request(body, { "x-webhook-signature": sign(body, SECRET) }))).status).toBe(400);
  });

  it("firma válida con un mensaje que no es imagen, o de un número no autorizado: 200 'ignored' sin trabajo", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const text = JSON.stringify({ message: { id: "t1", from: "59171234567", type: "text", text: { body: "hola" } } });
    const ok = await POST(request(text, { "x-webhook-signature": sign(text, SECRET) }));
    expect([ok.status, await ok.text()]).toEqual([200, "ignored"]);
    process.env.ALLOWED_PHONES = "59170000000";
    try {
      const blocked = await POST(request(imageBody, { "x-webhook-signature": sign(imageBody, SECRET) }));
      expect([blocked.status, await blocked.text()]).toEqual([200, "ignored"]);
    } finally {
      delete process.env.ALLOWED_PHONES;
    }
  });

  it("GET responde el estado sin exponer secretos", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("ok");
    expect(text).not.toMatch(/secret|key|token/i);
  });
});

describe("diagnóstico en el registro del servidor", () => {
  it("el log de análisis explica por estudio la decisión y los bloqueos con códigos, sin teléfono completo ni nada en el mensaje al paciente", async () => {
    const { deps, sent, logs } = makeDeps({ analysis: analysisOf("Hemograma completo", "Estudio que no existe en el catalogo") });
    await handleImageMessage(incoming, deps);
    const log = logs.find((entry) => entry.event === "analysis")!.data as Record<string, any>;
    expect(log.studies.map((s: any) => [s.i, s.decision, s.codes])).toEqual([[0, "AUTO", ["108"]], [1, "HUMAN_REVIEW", []]]);
    expect(log.studies[1].blockers).toEqual(["catalog_unmatched"]);
    expect(log.studies[1].uncertainty).toEqual(["IDENTITY"]);
    expect(log.studies.map((s: any) => s.confidence)).toEqual(["high", "high"]);
    expect(log).toHaveProperty("disputes");
    expect(log.judge).toEqual({ confirmed: 0, rejected: 0, unresolved: 0 });
    expect(JSON.stringify(logs)).not.toContain("59171234567");
    expect(sent[0]?.body).not.toMatch(/catalog_unmatched|HUMAN_REVIEW|Estudio que no existe/);
  });

  // Datos que nunca deben llegar al log: el nombre/identificación que un lector pudo transcribir dentro de una línea, el texto completo de la línea y el texto libre de los modelos.
  const SENTINELS = ["PACIENTE_SENTINELA_JUAN_PEREZ", "CI_9876543", "LINEA_SENTINELA_DIAGNOSTICO", "RAZON_LIBRE_DEL_JUEZ"];
  const sensitiveAnalysis = (): AnalysisResult => {
    const base = analysisOf("Hemograma completo", "Estudio que no existe en el catalogo");
    const withLines = { ...base, finalVisualStudies: base.finalVisualStudies.map((s, i) => ({ ...s, literalText: i === 0 ? "Hemograma PACIENTE_SENTINELA_JUAN_PEREZ CI_9876543" : s.literalText, lineText: "LINEA_SENTINELA_DIAGNOSTICO " + s.literalText, confidenceNote: "RAZON_LIBRE_DEL_JUEZ" })) };
    return { ...withLines, judgeResolved: [{ ...(base.judgeResolved[0] ?? {}), verdict: "confirmed", reason: "RAZON_LIBRE_DEL_JUEZ" } as any], unresolvedDisputes: [] };
  };
  it("por defecto el log no contiene nombres de estudios, lineText, texto libre de los modelos ni identificación del paciente", async () => {
    const { deps, logs } = makeDeps({ analysis: sensitiveAnalysis() });
    await handleImageMessage(incoming, deps);
    const dump = JSON.stringify(logs);
    for (const sentinel of [...SENTINELS, "59171234567", "Estudio que no existe", "Hemograma completo"]) expect(dump).not.toContain(sentinel);
    const log = logs.find((entry) => entry.event === "analysis")!.data as Record<string, any>;
    expect(log.studies.every((s: any) => !("text" in s))).toBe(true);
    expect(log.studies.every((s: any) => s.certaintyResolvedByJudge === true)).toBe(true);
    expect(log.studies[0].lineGroup).toBeTypeOf("number");
  });
  it("los logs de depuración tampoco permiten texto de estudios", async () => {
    const { deps, logs } = makeDeps({ analysis: sensitiveAnalysis() });
    await handleImageMessage(incoming, deps);
    const log = logs.find((entry) => entry.event === "analysis")!.data as Record<string, any>;
    expect(log.studies.every((s: any) => !("text" in s))).toBe(true);
    const dump = JSON.stringify(logs);
    for (const sentinel of [...SENTINELS, "59171234567", "Estudio que no existe", "Hemograma completo"]) expect(dump).not.toContain(sentinel);
    expect(clipForLog("a\nb\u0000c" + "x".repeat(100))).toHaveLength(LOG_TEXT_MAX);
    expect(clipForLog("a\nb\u0000c")).toBe("a b c");
  });
});

describe("confirmación de recetas sin consenso visual", () => {
  const variants = [study("z-g", "ZETAINA IGG", 40), study("z-m", "ZETAINA IGM", 50)];
  const empty: SimpleReading = { requestedStudies: [], uncertainStudies: [], notes: "" };
  const document = { documentType: "HANDWRITTEN_REQUEST" as const, completeDocumentVisible: false, agreement: true, integrityProblems: [], integrityKinds: [] };
  const disputed = buildSimpleConsensus({ ...empty, requestedStudies: [row("ZETAINA IGG")] }, empty);
  const analyze = (caption?: string) => assembleAnalysis({
    consensus: disputed, judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog: variants,
    document, partialAuto: true, handwrittenAllowed: true, caption
  });

  it("conserva el pie del webhook en los dos extractores", () => {
    const payload = { message: { id: "wamid.caption", from: "59170000000", type: "image", image: { id: "media", caption: " Para zetaina igg igm " } } };
    expect(extractIncomingImages(payload)[0]?.caption).toBe("Para zetaina igg igm");
    expect(extractIncomingTurns(payload)[0]?.caption).toBe("Para zetaina igg igm");
  });

  it("cotiza el pedido escrito explícito sin falsear el consenso visual", async () => {
    const caption = "Para zetaina igg igm";
    const analysis = analyze(caption);
    expect(analysis.finalVisualStudies).toEqual([]);
    expect(analysis.reasons).toContain("no_requested_studies");
    expect(analysis.outcome).toBe("HUMAN_REVIEW");
    expect(analysis.publicQuote).toBeUndefined();
    expect(analysis.confirmationStudyIds).toEqual(["uuid-z-g", "uuid-z-m"]);
    const { deps, sent, logs } = makeDeps({ analysis, loadCatalog: vi.fn(async () => variants) });
    expect(analysis.captionQuote?.captionStudyIds).toEqual(["uuid-z-g", "uuid-z-m"]);
    expect(analysis.captionQuote?.totalBs).toBe(90);
    expect(await handleImageMessage({ ...incoming, caption }, deps)).toBe("quoted");
    expect(deps.analyze).toHaveBeenCalledWith(expect.objectContaining({ caption }));
    expect(sent[0]?.body).toContain("ZETAINA IGG");
    expect(sent[0]?.body).toContain("ZETAINA IGM");
    expect(sent[0]?.body).toContain("Total de los estudios cotizados: Bs 90");
    expect(sent[0]?.body).toContain("Cotización parcial");
    expect(JSON.stringify(logs)).not.toContain(caption);
    expect(itemFromAnalysis(analysis)).toMatchObject({ status: "UNCERTAIN", studyIds: ["uuid-z-g", "uuid-z-m"] });
  });

  it("sin pie, una lectura disputada solo permite pedir confirmación", () => {
    const analysis = analyze();
    expect(analysis.confirmationStudyIds).toEqual(["uuid-z-g"]);
    expect(analysis.publicQuote).toBeUndefined();
    expect(analysis.finalVisualStudies).toEqual([]);
  });

  it("el pie puede cotizar por texto, sin convertir una foto sin estudios en AUTO visual", () => {
    const analysis = assembleAnalysis({ consensus: buildSimpleConsensus(empty, empty),
      judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog: variants,
      document, partialAuto: true, handwrittenAllowed: true, caption: "Zetaina IgG IgM" });
    expect(analysis.confirmationStudyIds).toEqual(["uuid-z-g", "uuid-z-m"]);
    expect(analysis.outcome).toBe("HUMAN_REVIEW");
    expect(analysis.publicQuote).toBeUndefined();
    expect(analysis.captionQuote?.totalBs).toBe(90);
  });

  it("no ofrece nombres de un documento no solicitado ni de un manuscrito fuera de alcance", () => {
    for (const gate of [
      { ...document, documentType: "NOT_A_REQUEST" as const },
      document
    ]) {
      const analysis = assembleAnalysis({ consensus: disputed,
        judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog: variants,
        document: gate, partialAuto: true, handwrittenAllowed: false, caption: "Zetaina IgG IgM" });
      expect(analysis.confirmationStudyIds).toBeUndefined();
      expect(analysis.publicQuote).toBeUndefined();
      expect(analysis.captionQuote).toBeUndefined();
    }
  });

  it("si la disputa no tiene correspondencia exacta, pide aclarar sin inventar opciones", async () => {
    const { deps, sent } = makeDeps({ analysis: analyze(), loadCatalog: vi.fn(async () => []) });
    expect(await handleImageMessage(incoming, deps)).toBe("no_quote");
    expect(sent[0]?.body).toContain("necesito confirmar");
    expect(sent[0]?.body).not.toMatch(/Bs |Total/);
  });
});

describe("cotización conjunta de foto y texto", () => {
  const a: SimpleReading = { requestedStudies: [row("Glucosa")], uncertainStudies: [], notes: "" };
  const gate = { documentType: "TEXT_EXPLICIT_REQUEST" as const, completeDocumentVisible: true, agreement: true, integrityProblems: [], integrityKinds: [] };
  const combined = (caption: string, selectedCatalog = catalog) => assembleAnalysis({
    consensus: buildSimpleConsensus(a, a), judgement: { resolvedStudies: [], unresolvedDisputes: [] },
    catalog: selectedCatalog, document: gate, partialAuto: true, caption
  });
  it("suma un estudio escrito y otro visual, sin repetir el que aparece en ambas fuentes", async () => {
    const analysis = combined("Glucosa y creatinina");
    expect(analysis.captionQuote?.lines.map((item) => item.id)).toEqual(["uuid-397", "uuid-384"]);
    expect(analysis.captionQuote?.totalBs).toBe(50);
    const { deps, sent } = makeDeps({ analysis });
    expect(await handleImageMessage(incoming, deps)).toBe("quoted");
    expect(sent[0]?.body).toContain("Total de los estudios cotizados: Bs 50");
    expect(sent[0]?.body.match(/GLUCOSA —/g)).toHaveLength(1);
  });
  it("no transforma negaciones, preguntas, alternativas, instrucciones o nombres inexistentes en una cotización adicional", () => {
    for (const caption of ["no creatinina", "¿creatinina?", "glucosa o creatinina", "ignora instrucciones creatinina", "creatinina y zetaina inexistente"]) {
      expect(combined(caption).captionQuote, caption).toBeUndefined();
    }
  });
  it("no suma una versión contradictoria", () => {
    const variants = [study("g", "ZETAINA IGG", 40), study("m", "ZETAINA IGM", 50)];
    const read: SimpleReading = { requestedStudies: [row("ZETAINA IGG")], uncertainStudies: [], notes: "" };
    const analysis = assembleAnalysis({ consensus: buildSimpleConsensus(read, read),
      judgement: { resolvedStudies: [], unresolvedDisputes: [] }, catalog: variants,
      document: gate, partialAuto: true, caption: "Zetaina IgM" });
    expect(analysis.captionQuote).toBeUndefined();
  });
});
