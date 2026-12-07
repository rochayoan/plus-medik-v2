import type { AnalysisResult } from "./analyze.js";
import { withAiCallObserver, type AiCallEvent } from "./cache.js";
import { summarizeAiFailures } from "./provider-error.js";
import { doubtfulLinesFromAnalysis, unconfirmedLinesFromAnalysis } from "./quote-options.js";
import type { DoubtResolver } from "./medical-reasoning.js";
import { NO_REASONING, readPhoto, reasonAboutPhoto, type PhotoReasoning } from "./photo-reading.js";
import { askGroupsAmong } from "./study-choice.js";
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
  // El MISMO razonamiento médico que WhatsApp (apagado por defecto; en «on» elige entre las opciones dudosas y lo elegido llega en `sure` como cualquier otro estudio, sin nota aparte).
  medicalReasoning?: DoubtResolver;
  log(event: string, data: Record<string, unknown>): void;
  now?(): number;
}

export type WebPhotoStatus = "READ" | "NOTHING_RECOGNIZED" | "NOT_A_REQUEST";

export interface WebPhotoStudy {
  id: string;
  name: string;
}

// Una línea de la receta que quedó en duda, con las opciones del catálogo que le corresponden (para elegir UNA o confirmar si es una sola). Si el estudio depende de un dato de la muestra (biopsia: tamaño;
// cultivo de secreción: zona; microalbuminuria: 24 h u ocasional), `note` lo dice; en la biopsia no se listan opciones (`studies` vacío): el precio lo confirma el laboratorio.
export interface WebPhotoDoubt {
  text: string;
  studies: WebPhotoStudy[];
  note?: string;
}

export interface WebPhotoResult {
  status: WebPhotoStatus;
  // true solo si TODA la receta quedó leída y sin pendientes.
  complete: boolean;
  // Estudios leídos con certeza: la web los pone en el carrito.
  sure: WebPhotoStudy[];
  // Estudios que la receta parece pedir pero no se pudieron confirmar (lista plana, sin los que dependen de un dato de la muestra y no se listan). Se mantiene para clientes anteriores; el portal usa `doubts`.
  possible: WebPhotoStudy[];
  // Lo mismo, agrupado por línea de la receta: cada duda con sus opciones, y la nota cuando depende de un dato de la muestra.
  doubts: WebPhotoDoubt[];
  // Estudios que la receta pide con claridad y el catálogo no tiene (solo el nombre, para que el médico lo sepa).
  unlisted: string[];
  // Líneas de la receta que no se pudieron confirmar y no tienen ninguna opción que ofrecer (solo el texto de la línea): así ninguna línea se pierde en silencio.
  unresolved: string[];
  // Líneas de la receta que quedaron sin confirmar (para decir «revisa la receta»).
  pendingCount: number;
}

const publicStudy = (study: { id: string; name: string }): WebPhotoStudy => ({ id: study.id, name: study.name });
const priced = (study: CatalogStudy): boolean => study.active && Number.isFinite(study.priceBs) && study.priceBs > 0;
const MAX_UNRESOLVED = 30;
const clean = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 200);

// Traduce el resultado del motor a lo que necesita la web. Lo decide src/photo-reading.ts, el MISMO código que WhatsApp (foto = texto): lo cotizado entra solo si el motor lo aceptó, lo dudoso solo si la imagen parece
// una solicitud de estudios, el razonamiento médico elige igual, y los estudios que dependen de un dato de la muestra se tratan como en WhatsApp. Nunca lanza con un análisis incompleto.
export function webPhotoResult(analysis: AnalysisResult, catalog: readonly CatalogStudy[], reasoning: PhotoReasoning = NO_REASONING): WebPhotoResult {
  const read = readPhoto(analysis, catalog, reasoning);
  const byId = new Map(catalog.map((study) => [study.id, study]));

  const sure: WebPhotoStudy[] = [];
  const seenSure = new Set<string>();
  if (read.acceptedQuote) {
    // Solo los estudios realmente MOSTRADOS en la cotización pública (el AUTO parcial puede dejar otros fuera).
    const visible = new Set(read.acceptedQuote.studies.map((item) => `${item.name}|${item.priceBs}`));
    for (const line of read.readLines) {
      const study = byId.get(line.id);
      if (!study || seenSure.has(study.id) || !visible.has(`${line.name}|${line.priceBs}`)) continue;
      seenSure.add(study.id);
      sure.push(publicStudy(study));
    }
  }
  for (const study of read.chosenQuoted) {
    if (seenSure.has(study.id)) continue;
    seenSure.add(study.id);
    sure.push(publicStudy(study));
  }

  // Lo dudoso: con las mismas reglas que WhatsApp para los estudios que piden un dato de la muestra (askGroupsAmong / hideOptions).
  const offered = read.offered.filter(priced);
  const offeredIds = new Set(offered.map((study) => study.id));
  const groups = askGroupsAmong(offered.map((study) => study.id), catalog);
  const hiddenIds = new Set(groups.filter((group) => group.hideOptions).flatMap((group) => group.studies.map((study) => study.id)));
  const label = (group: (typeof groups)[number]) => group.webLabel ?? group.studies[0]?.name ?? "Estudio";
  const noteOf = (group: (typeof groups)[number]) => group.hideOptions
    ? `El precio de «${label(group)}» depende del tamaño de la muestra y lo confirma el laboratorio.`
    : `«${label(group)}» depende de la muestra (zona o tipo): elige la que indicó el médico.`;
  const possible = offered.filter((study) => !hiddenIds.has(study.id));

  const doubts: WebPhotoDoubt[] = [];
  const covered = new Set<string>();
  const notes = new Set<string>();
  for (const line of doubtfulLinesFromAnalysis(analysis, catalog as CatalogStudy[])) {
    const own = line.studies.filter((study) => offeredIds.has(study.id) && !covered.has(study.id));
    if (own.length === 0) continue;
    const group = groups.find((item) => item.studies.some((member) => own.some((study) => study.id === member.id)));
    const listed = own.filter((study) => !hiddenIds.has(study.id));
    for (const study of own) covered.add(study.id);
    const note = group ? noteOf(group) : undefined;
    if (note) notes.add(note);
    doubts.push({ text: clean(line.text) || own[0]!.name, studies: listed.map(publicStudy), ...(note ? { note } : {}) });
  }
  // Los que no vienen de una línea (estudios por confirmar del motor): uno por uno.
  for (const study of possible) {
    if (covered.has(study.id)) continue;
    covered.add(study.id);
    const group = groups.find((item) => item.studies.some((member) => member.id === study.id));
    const note = group ? noteOf(group) : undefined;
    if (note) notes.add(note);
    doubts.push({ text: study.name, studies: [publicStudy(study)], ...(note ? { note } : {}) });
  }
  // Un estudio de «dato de la muestra» que no se lista (biopsia) y no salió de ninguna línea: se avisa igual.
  for (const group of groups) {
    const note = noteOf(group);
    if (!notes.has(note)) { notes.add(note); doubts.push({ text: label(group), studies: [], note }); }
  }

  const askable = Boolean(read.acceptedQuote) || (read.looksLikeRequest && !read.notARequest);
  const unresolved = askable ? unconfirmedLinesFromAnalysis(analysis, catalog as CatalogStudy[]).slice(0, MAX_UNRESOLVED).map(clean).filter(Boolean) : [];
  const unlisted = read.unlisted;

  const pending = analysis.internal?.pending?.length ?? 0;
  const status: WebPhotoStatus = read.notARequest
    ? "NOT_A_REQUEST"
    : sure.length + doubts.length + possible.length + unlisted.length + unresolved.length === 0 ? "NOTHING_RECOGNIZED" : "READ";
  const finished = analysis.outcome === "AUTO_COMPLETE" || (analysis.outcome === "AUTO_PARTIAL" && reasoning.allDoubtsDecided);
  return {
    status,
    complete: finished && doubts.length === 0 && possible.length === 0 && unlisted.length === 0 && unresolved.length === 0,
    sure,
    possible: possible.map(publicStudy),
    doubts,
    unlisted,
    unresolved,
    pendingCount: Math.max(0, pending - reasoning.decidedLines)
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
    // El mismo razonamiento médico que WhatsApp, si está encendido. Un fallo suyo nunca tumba la lectura: sin él, todo sigue como si no existiera.
    const reasoning = await reasonAboutPhoto(analysis, catalog, deps.medicalReasoning ? { resolver: deps.medicalReasoning } : {}).catch(() => NO_REASONING);
    const result = webPhotoResult(analysis, catalog, reasoning);
    deps.log("web_photo", {
      status: result.status,
      outcome: analysis.outcome,
      sure: result.sure.length,
      possible: result.possible.length,
      doubts: result.doubts.length,
      unlisted: result.unlisted.length,
      unresolved: result.unresolved.length,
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
