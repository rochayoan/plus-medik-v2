import type { AnalysisResult } from "./analyze.js";
import { withAiCallObserver, type AiCallEvent } from "./cache.js";
import { summarizeAiFailures } from "./provider-error.js";
import { possibleStudiesFromAnalysis, unlistedStudiesFromAnalysis } from "./quote-options.js";
import type { CatalogStudy } from "./types.js";
import { guardWebRequest, json, type WebQuoteConfig } from "./web-quote.js";
import { detectImageMime } from "./whatsapp-quote.js";

// POST /api/web/photo: el médico sube la FOTO de una receta en el cotizador web y recibe qué estudios se leyeron, para llenar su carrito.
// Es el MISMO motor de lectura que WhatsApp (analyzeImage + las reglas del laboratorio, con las mismas banderas: src/engine-flags.ts); aquí solo se traduce su resultado.
//   · Solo servidor a servidor, con el mismo token que /api/web/quote (APAGADA por defecto: sin PLUSMEDIK_WEB_API=on responde 503).
//   · La foto NO se guarda: llega, se lee en memoria y se descarta. No se escribe auditoría ni evidencia (eso es de WhatsApp).
//   · No devuelve precios: la web calcula con su propia tarifa a partir de los ids. Nada se cotiza solo: lo seguro y lo dudoso viajan por separado y el médico confirma.
//   · El límite de fotos por usuario vive en el proyecto web (por ahora sin límite).

// Tope de la imagen: por debajo del límite de cuerpo de una función de Vercel (4,5 MB), para que la web reciba un error claro y no un corte. El cotizador web debe reducir la foto del celular
// (por ejemplo, 2000 px de lado mayor en JPEG) antes de enviarla: WhatsApp ya la comprime parecido y la lectura no pierde nada con eso.
export const MAX_WEB_PHOTO_BYTES = 4 * 1024 * 1024;

export interface WebPhotoDeps {
  config: WebQuoteConfig | undefined;
  loadCatalog(): Promise<CatalogStudy[]>;
  analyze(args: { imageBase64: string; mimeType: string; catalog: CatalogStudy[] }): Promise<AnalysisResult>;
  log(event: string, data: Record<string, unknown>): void;
  now?(): number;
}

export type WebPhotoStatus = "READ" | "NOTHING_RECOGNIZED" | "NOT_A_REQUEST";

export interface WebPhotoStudy {
  id: string;
  name: string;
}

export interface WebPhotoResult {
  status: WebPhotoStatus;
  // true solo si TODA la receta quedó leída y sin pendientes.
  complete: boolean;
  // Estudios leídos con certeza: la web los pone en el carrito.
  sure: WebPhotoStudy[];
  // Estudios que la receta parece pedir pero no se pudieron confirmar: la web los muestra aparte para que el médico los acepte o descarte.
  possible: WebPhotoStudy[];
  // Estudios que la receta pide con claridad y el catálogo no tiene (solo el nombre, para que el médico lo sepa).
  unlisted: string[];
  // Líneas de la receta que quedaron sin confirmar (para decir «revisa la receta»).
  pendingCount: number;
}

const REQUEST_DOCUMENT_TYPES = new Set(["TEXT_EXPLICIT_REQUEST", "MARK_DEPENDENT_FORM", "HANDWRITTEN_REQUEST"]);

const publicStudy = (study: CatalogStudy): WebPhotoStudy => ({ id: study.id, name: study.name });

// Traduce el resultado del motor a lo que necesita la web. Mismas reglas que la respuesta de WhatsApp (src/whatsapp-quote.ts, imageProducer): lo cotizado entra solo si el motor
// lo aceptó (hay cotización pública y no es revisión humana) y lo dudoso solo si la imagen parece una solicitud de estudios. Nunca lanza con un análisis incompleto.
export function webPhotoResult(analysis: AnalysisResult, catalog: readonly CatalogStudy[]): WebPhotoResult {
  const byId = new Map(catalog.map((study) => [study.id, study]));
  const accepted = Boolean(analysis.publicQuote) && analysis.outcome !== "HUMAN_REVIEW";
  const notARequest = analysis.reasons?.includes("not_a_request") ?? false;
  const docType = analysis.internal?.document?.type;
  const looksLikeRequest = docType !== undefined && REQUEST_DOCUMENT_TYPES.has(docType);

  const sure: WebPhotoStudy[] = [];
  if (accepted && analysis.publicQuote) {
    // Solo los estudios realmente MOSTRADOS en la cotización pública (el AUTO parcial puede dejar otros fuera).
    const visible = new Set(analysis.publicQuote.studies.map((item) => `${item.name}|${item.priceBs}`));
    const lines = analysis.internal?.quoted.lines ?? analysis.quote?.lines ?? [];
    const seen = new Set<string>();
    for (const line of lines) {
      const study = byId.get(line.id);
      if (!study || seen.has(study.id) || !visible.has(`${line.name}|${line.priceBs}`)) continue;
      seen.add(study.id);
      sure.push(publicStudy(study));
    }
  }

  const sureIds = new Set(sure.map((study) => study.id));
  const possible = accepted || (looksLikeRequest && !notARequest)
    ? possibleStudiesFromAnalysis(analysis, catalog as CatalogStudy[]).filter((study) => !sureIds.has(study.id)).map(publicStudy)
    : [];
  const unlisted = accepted ? unlistedStudiesFromAnalysis(analysis) : [];

  const status: WebPhotoStatus = notARequest ? "NOT_A_REQUEST" : sure.length + possible.length + unlisted.length === 0 ? "NOTHING_RECOGNIZED" : "READ";
  return {
    status,
    complete: analysis.outcome === "AUTO_COMPLETE" && possible.length === 0 && unlisted.length === 0,
    sure,
    possible,
    unlisted,
    pendingCount: analysis.internal?.pending?.length ?? 0
  };
}

// Consumo de IA de esta foto (solo números, para medir el costo por foto después). Nunca texto ni imagen.
function usageOf(calls: readonly AiCallEvent[]) {
  const sum = (pick: (call: AiCallEvent) => number | undefined) => calls.reduce((total, call) => total + (pick(call) ?? 0), 0);
  return {
    calls: calls.length,
    cacheHits: calls.filter((call) => call.cacheHit).length,
    inputTokens: sum((call) => call.usage?.inputTokens),
    outputTokens: sum((call) => call.usage?.outputTokens),
    reasoningTokens: sum((call) => call.usage?.reasoningTokens)
  };
}

export async function handleWebPhoto(request: Request, deps: WebPhotoDeps): Promise<Response> {
  const denied = guardWebRequest(request, deps.config, "POST");
  if (denied) return denied;
  const now = deps.now ?? Date.now;
  const startedAt = now();

  // El cuerpo es la imagen tal cual (image/jpeg, image/png o image/webp). Se mira el tamaño ANTES de leerla para no cargar en memoria algo enorme.
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("image/")) return json(415, { ok: false, error: "unsupported_media_type" });
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_WEB_PHOTO_BYTES) return json(413, { ok: false, error: "payload_too_large" });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0) return json(400, { ok: false, error: "invalid_request" });
  if (bytes.length > MAX_WEB_PHOTO_BYTES) return json(413, { ok: false, error: "payload_too_large" });
  const mimeType = detectImageMime(bytes);
  if (!mimeType) return json(415, { ok: false, error: "unsupported_image" });

  const aiCalls: AiCallEvent[] = [];
  // Etapa en curso: el registro dice DÓNDE falló (catálogo o lectura), sin el mensaje del proveedor.
  let stage: "catalog" | "analysis" = "catalog";
  try {
    const catalog = (await deps.loadCatalog()).filter((item) => item.active);
    stage = "analysis";
    const analysis = await withAiCallObserver((event) => aiCalls.push(event), () => deps.analyze({ imageBase64: Buffer.from(bytes).toString("base64"), mimeType, catalog }));
    const result = webPhotoResult(analysis, catalog);
    deps.log("web_photo", {
      status: result.status,
      outcome: analysis.outcome,
      sure: result.sure.length,
      possible: result.possible.length,
      unlisted: result.unlisted.length,
      pending: result.pendingCount,
      bytes: bytes.length,
      durationMs: now() - startedAt,
      ai: usageOf(aiCalls)
    });
    return json(200, { ok: true, ...result });
  } catch (error) {
    // Solo al registro del servidor y con códigos de lista blanca (cuota, tasa, tiempo): nunca el mensaje del proveedor ni nada de la imagen.
    const aiFailures = summarizeAiFailures(aiCalls);
    deps.log("web_photo_failed", { stage, error: error instanceof Error ? error.name : "unknown", durationMs: now() - startedAt, ai: usageOf(aiCalls), ...(aiFailures.length > 0 ? { aiFailures } : {}) });
    return json(502, { ok: false, error: "analysis_failed" });
  }
}
