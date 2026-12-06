import { createHmac, timingSafeEqual } from "node:crypto";
import type { AnalysisResult } from "./analyze.js";
import { catalogFingerprint, processingFailureCode, type AuditRepository, type ProcessingPhase } from "./audit.js";
import { withAiCallObserver, type AiCallEvent } from "./cache.js";
import { buildVisionDiagnostic, visionDiagnosticKeyFor } from "./vision-diagnostics.js";
import type { MessageHistory } from "./message-history.js";
import { runGuardedTurn, type Produced, type TurnContext, type TurnProducer, type TurnsConfig } from "./guarded-turn.js";
import { buildPublicQuote, type PublicQuote } from "./partial-auto.js";
import { summarizeAiFailures } from "./provider-error.js";
import { DOUBTFUL_LIMIT, doubtfulLinesFromAnalysis, formatDoctorConfirms, formatDoubtfulOptions, possibleStudiesFromAnalysis, unlistedStudiesFromAnalysis } from "./quote-options.js";
import { formatReasonedChoices, type DoubtDecision, type DoubtResolver } from "./medical-reasoning.js";
import type { CatalogStudy } from "./types.js";

// Integración mínima WhatsApp (Kapso): recibir una imagen -> motor de PlusMedik -> responder con la cotización. Esta capa NO decide nada del AUTO MATCH:
// solo traduce el webhook, llama a `analyzeImage` con las banderas ya validadas y da formato a `publicQuote`. Todo lo interno (pendientes, bloqueos,
// función del documento) se registra en el log y NUNCA viaja en el mensaje al paciente.

// ───────────────────────────── seguridad del webhook ─────────────────────────────

// Kapso firma el cuerpo CRUDO con HMAC-SHA256 (hex) usando el secreto del webhook en el encabezado `x-webhook-signature` (acepta "sha256=<hex>").
// Sin secreto configurado o sin firma válida: se rechaza (falla cerrado).
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | null | undefined, secret: string | undefined): boolean {
  if (!secret || !signatureHeader) return false;
  const received = signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(received)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  return timingSafeEqual(expected, Buffer.from(received, "hex"));
}

const digits = (value: string | null | undefined): string => (value ?? "").replace(/\D/g, "");
export const maskPhone = (phone: string | null | undefined): string => {
  const d = digits(phone);
  return d.length <= 4 ? "****" : `${d.slice(0, 3)}****${d.slice(-4)}`;
};

// Piloto opcional: si ALLOWED_PHONES está definida (dígitos separados por coma), solo esos números reciben respuesta. Sin definir: abierto.
export function isAllowedPhone(phone: string, allowed: string | undefined): boolean {
  const list = (allowed ?? "").split(",").map(digits).filter(Boolean);
  return list.length === 0 || list.includes(digits(phone));
}

// ───────────────────────────── payload de Kapso ─────────────────────────────

export interface IncomingImage {
  messageId: string;
  from: string;
  mediaUrl?: string;
  mediaId?: string;
  // Solo en memoria; no registrar el pie de foto en logs.
  caption?: string;
}

export function imageCaptionOf(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, 1024) || undefined : undefined;
}

// Solo mensajes ENTRANTES de tipo imagen. Cualquier otra cosa (texto, audio, reacciones, mensajes salientes propios) se ignora.
export function extractIncomingImages(payload: Record<string, any>, batchHeader?: string | null): IncomingImage[] {
  const isBatch = payload.batch === true || batchHeader === "true";
  const events: Record<string, any>[] = isBatch && Array.isArray(payload.data) ? payload.data : [payload];
  const out: IncomingImage[] = [];
  for (const event of events) {
    const message = event?.message;
    if (!message) continue;
    const direction = message.kapso?.direction;
    if (direction && direction !== "inbound") continue;
    if (message.type !== "image" && !message.image) continue;
    const from = String(message.from ?? event.conversation?.phone_number ?? "");
    const messageId = String(message.id ?? "");
    if (!from || !messageId) continue;
    const candidates = [message.kapso?.media_url, message.kapso?.media_data?.url, message.image?.link, message.image?.url];
    const mediaUrl = candidates.find((c): c is string => typeof c === "string" && c.trim() !== "")?.trim();
    const mediaId = typeof message.image?.id === "string" ? message.image.id : undefined;
    if (!mediaUrl && !mediaId) continue;
    const caption = imageCaptionOf(message.image?.caption);
    out.push({ messageId, from, mediaUrl, mediaId, ...(caption ? { caption } : {}) });
  }
  return out;
}

// ───────────────────────────── imagen ─────────────────────────────

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export function detectImageMime(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | undefined {
  if (bytes.length > 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 12 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return undefined;
}

// ───────────────────────────── mensaje al paciente ─────────────────────────────

const EMOJI_RULES: Array<[RegExp, string]> = [
  [/orina|urin/, "💧"],
  [/heces|parasit|copro|moco fecal/, "🧫"],
  [/cultivo|antibiograma|secrecion|hemocultivo/, "🧫"],
  [/hormon|tsh|\bt3\b|\bt4\b|fsh|\blh\b|prolactina|estradiol|progesterona|testosterona|cortisol|insulina/, "🧬"],
  [/hemograma|sangre|plaqueta|coagul|hematocrito|reticulocit|vsg|eritrosedimentacion|grupo sanguineo/, "🩸"],
  [/glucosa|glicemia|hemoglobina glicosilada|hba1c/, "🍬"],
  [/embarazo|hcg/, "🤰"]
];
export function emojiFor(name: string): string {
  const folded = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return EMOJI_RULES.find(([pattern]) => pattern.test(folded))?.[1] ?? "🧪";
}

export const formatBs = (amount: number): string => `Bs ${Number.isInteger(amount) ? amount : amount.toFixed(2).replace(".", ",")}`;

// Recibe SOLO la salida pública: estudios, precios y el subtotal cotizado.
// AUTO_PARTIAL se comunica al paciente SIN exponer textos dudosos, candidatos ni datos clínicos.
// Pie común de las cotizaciones; los apéndices (preparación, notas) se insertan ANTES de él.
export const QUOTE_FOOTER = "Respóndenos por este chat para continuar. 😊";

// Tiempo de entrega JUNTO AL PRECIO en cada estudio cotizado (dueño, 20-nov: «sí o sí en la cotización, aparte del precio, tiene que estar el tiempo de entrega»). Es el texto del laboratorio tal cual
// (lab_tests.notes, ver quote-turnaround.ts). undefined = quien arma la cotización no trae el dato (no se muestra nada); null o vacío = el catálogo no lo tiene: lo confirma la doctora.
export const TURNAROUND_UNKNOWN = "te la confirma la doctora";
// Dentro del paréntesis va en minúscula: «(entrega: en el día)», «(entrega: 3 días)».
const inParentheses = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
export const turnaroundSuffix = (value: string | null | undefined): string => (value === undefined ? "" : ` (entrega: ${inParentheses(value?.trim() || TURNAROUND_UNKNOWN)})`);

export function formatQuoteMessage(quote: PublicQuote, options: { partial?: boolean; instant?: boolean; title?: string } = {}): string {
  const lines = quote.studies.map((study) => `${emojiFor(study.name)} ${study.name} — ${formatBs(study.priceBs)}${turnaroundSuffix(study.turnaroundText)}`);
  return [
    `🩺 *PlusMedik* · ${options.title ?? "Cotización de tu receta"}`,
    "",
    ...lines,
    "",
    `💰 *${quote.totalLabel}: ${formatBs(quote.totalBs)}*`,
    ...(options.partial ? [
      "",
      "⚠️ *Cotización parcial:* hay estudios o detalles de la receta que no pudimos confirmar. Este importe incluye solo los estudios listados, no necesariamente toda la solicitud."
    ] : []),
    "",
    ...(options.instant ? [] : [QUOTE_FOOTER])
  ].join("\n");
}

// Sin cotización automática (ningún estudio verificable, documento que no es una solicitud, etc.): se piden los NOMBRES de los estudios, no otra foto (el paciente no la vuelve a mandar; dueño, 29-nov).
export const NO_QUOTE_MESSAGE = "🩺 *PlusMedik*\n\nNo pude leer bien tu receta. ¿Me escribes los nombres de los estudios, por favor? 📋";
const NO_QUOTE_MESSAGE_INSTANT = "🩺 *PlusMedik*\n\nNo pudimos identificar estudios con suficiente certeza en esta fotografía para generar una cotización. Escríbenos los nombres de los estudios, por favor. 📋";
// Cotización parcial sin nada concreto que ofrecer para confirmar.
export const MISSING_STUDY_PROMPT = "Si falta alguno, escríbeme su nombre y te lo cotizo.";
export const TECHNICAL_ISSUE_MESSAGE = "🩺 *PlusMedik*\n\nHubo un inconveniente técnico al procesar tu solicitud. Esto no significa que la fotografía sea ilegible. Puedes intentar más tarde o escribir los estudios; no es necesario reenviar la misma foto de inmediato. 🙏";
export const STUDIES_UNRESOLVED_MESSAGE = "🩺 *PlusMedik*\n\nNo pude identificar con certeza algunos estudios de la solicitud. Puedes escribir sus nombres completos para verificarlos; no te daré precios de estudios dudosos.";
export const NOT_RECIPE_MESSAGE = "🩺 *PlusMedik*\n\nLa imagen no parece ser una solicitud de estudios. Si necesitas una cotización, escribe los estudios o envía una receta.";

// ───────────────────────────── orquestación (con dependencias inyectables) ─────────────────────────────

export interface QuoteDeps {
  downloadImage(image: IncomingImage): Promise<{ bytes: Uint8Array; contentType?: string }>;
  loadCatalog(): Promise<CatalogStudy[]>;
  analyze(args: { imageBase64: string; mimeType: string; catalog: CatalogStudy[]; caption?: string }): Promise<AnalysisResult>;
  // Opt-in: solo apéndice de preparación APROBADA, con rastro antes de envío. No altera el matching ni la cotización.
  quotePreparations?: (quote: string, studyIds: readonly string[], catalog: readonly CatalogStudy[], ctx: TurnContext) => Promise<string>;
  // Razonamiento médico antes de preguntar (src/medical-reasoning.ts): decide las líneas de la receta que quedaron en duda entre opciones del catálogo. Sin él, se pregunta como siempre.
  medicalReasoning?: DoubtResolver;
  sendText(to: string, body: string): Promise<void | { providerMessageId?: string }>;
  log(event: string, data: Record<string, unknown>): void;
  audit?: AuditRepository;
  // Historial de mensajes para auditoría (apagado si falta; ver src/message-history.ts): registra la respuesta que Kapso aceptó. Nunca altera ni retrasa el envío.
  history?: MessageHistory;
  // Cada cuántos ms se renueva el lease mientras se procesa (por defecto 40 s con un lease de 120 s). Solo disponibilidad: la seguridad no depende de esto.
  leaseRenewIntervalMs?: number;
  // true: si el claim falla (la base no responde) NO se responde, porque no se puede demostrar que nadie más responderá. Por defecto false (política heredada).
  requireAuditGuard?: boolean;
  // Control de atención humana (ver human-control.ts). Si está presente: el contacto se identifica con una clave estable (HMAC) y SIN ella no se responde; un
  // contacto con la IA pausada no se procesa; la reserva y la comprobación final de envío vuelven a consultar la pausa; y el claim de la auditoría pasa a ser
  // obligatorio (como requireAuditGuard).
  humanControl?: { contactKeyFor(phone: string): string | undefined; pauseExpiry?(contactKey: string): Promise<unknown> };
  // Justo antes de la comprobación final del envío: si una persona ya le escribió al paciente desde WhatsApp Business (Kapso lo tiene aunque su eco todavía no llegó), registra la pausa para que la
  // comprobación final no envíe (src/kapso-human-reply.ts). `afterSeconds` = hora del mensaje del paciente. Nunca lanza; ante duda no registra nada. Ausente = como siempre.
  humanReplyCheck?(input: { from: string; contactKey: string; afterSeconds: number }): Promise<unknown>;
  // Control acotado a una lista explícita de contactos (sin control humano global): SOLO para los contactos que `covers` reconoce se aplica la misma exigencia que arriba (clave de contacto,
  // claim obligatorio, pausa comprobada en la reserva y antes de enviar). Para cualquier otro contacto el flujo es EXACTAMENTE el de siempre. Ignorado si humanControl está definido.
  scopedControl?: { contactKeyFor(phone: string): string | undefined; covers(phone: string): boolean };
  // Modo turnos (G2.0, ver guarded-turn.ts): numeración de turnos por contacto, un solo envío en vuelo por contacto y descarte de respuestas obsoletas. Implica la
  // misma exigencia que el control humano (clave estable del contacto y claim obligatorio). Sin esto el flujo es el de siempre.
  turns?: TurnsConfig;
}

export type QuoteResult = "quoted" | "no_quote" | "technical_issue" | "ignored";

// ───────────────────────────── registro de diagnóstico (minimizado) ─────────────────────────────
// El log del servidor explica por qué cada estudio se cotizó o quedó pendiente SIN datos personales ni clínicos innecesarios. Por defecto solo viajan códigos y
// enumeraciones: la decisión, los bloqueos, el riesgo visual, la certeza, códigos del catálogo y contadores. NUNCA se registran el teléfono completo, el
// texto de las líneas (lineText), ni texto libre de los modelos (razones del juez, notas de la verificación, evidencias de la función, avisos).
export const LOG_TEXT_MAX = 60;
export const clipForLog = (text: string): string => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, LOG_TEXT_MAX);

export function buildAnalysisLog(analysis: AnalysisResult): Record<string, unknown> {
  const internal = analysis.internal;
  const read = analysis.finalVisualStudies;
  const codeOfId = new Map((internal?.quoted.lines ?? []).map((line) => [line.id, line.code]));
  const lineGroups = new Map<string, number>();
  const groupOf = (lineText?: string): number | undefined => {
    if (!lineText) return undefined;
    const key = lineText.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!lineGroups.has(key)) lineGroups.set(key, lineGroups.size + 1);
    return lineGroups.get(key);
  };
  const studies = (internal?.studies ?? []).map((study, index) => {
    const source = read[index];
    return {
      i: index,
      decision: study.decision,
      blockers: study.blockers,
      uncertainty: study.uncertainty,
      risk: study.risk?.class,
      codes: study.lineIds.map((id) => codeOfId.get(id)).filter(Boolean),
      confidence: source?.confidence,
      readBy: source?.source,
      certaintyResolvedByJudge: Boolean(source?.confidenceNote),
      lineGroup: groupOf(source?.lineText),
      inheritedAnalyte: Boolean(source?.inheritedFrom),
      collapsedRows: source?.collapsedFrom?.length,
      lineProblem: Boolean(source?.lineProblem)
    };
  });
  return {
    outcome: analysis.outcome,
    quotedCodes: internal?.quoted.lines.map((line) => line.code),
    studies,
    pending: internal?.pending.map((p) => ({
      kind: p.kind,
      uncertainty: p.uncertainty,
      // Los bloqueos de una disputa son texto libre del juez: no se registran.
      blockers: p.kind === "DISPUTE" ? undefined : p.blockers,
      candidates: p.candidates?.map((c) => c.code)
    })),
    recipeStops: internal?.recipeStops,
    documentType: internal?.document.type,
    documentFunction: internal?.document.function?.verdict,
    zones: internal?.document.zones.map((zone) => zone.kind),
    impact: internal?.document.impact && { available: internal.document.impact.available, qualifierRisk: internal.document.impact.qualifierRisk },
    disputes: analysis.disputes.map((dispute) => dispute.reason),
    judge: { confirmed: analysis.judgeResolved.filter((j) => j.verdict === "confirmed").length, rejected: analysis.judgeResolved.filter((j) => j.verdict === "rejected").length, unresolved: analysis.unresolvedDisputes.length },
    advisoryCount: internal?.advisories.length ?? 0
  };
}

// El TRABAJO de un turno de imagen: descargar, analizar, registrar la evidencia y decidir qué responder. No reclama ni reserva ni envía: eso lo hace la máquina
// común de guarded-turn.ts (claim -> trabajo -> reserva -> comprobación final -> Kapso -> resultado), que es la que garantiza que nunca se responda dos veces.
export function imageProducer(image: IncomingImage, deps: QuoteDeps): TurnProducer {
  const who = maskPhone(image.from);
  const instant = deps.turns?.instantPhotoQuotes === true;
  return async (ctx): Promise<Produced> => {
    let reply: string;
    let result: "quoted" | "no_quote" | "technical_issue";
    let processingStatus: "COMPLETED" | "FAILED" = "COMPLETED";
    let quiet = false;
    const aiCalls: AiCallEvent[] = [];
    // Etapa en curso: el código de fallo de la auditoría sale de DÓNDE falló el flujo, no del texto del error.
    let phase: ProcessingPhase = "MEDIA_DOWNLOAD";
    let evidenceAttempted = false;
    try {
      const { bytes } = await deps.downloadImage(image);
      phase = "OTHER";
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
        deps.log("image_rejected_size", { messageId: image.messageId, phone: who, bytes: bytes.length });
        await ctx.persist("image", (audit, runId, lease) => audit.recordIgnored(runId, "IMAGE_SIZE", lease));
        return { kind: "none" };
      }
      const mimeType = detectImageMime(bytes);
      if (!mimeType) {
        deps.log("image_rejected_type", { messageId: image.messageId, phone: who });
        await ctx.persist("image", (audit, runId, lease) => audit.recordIgnored(runId, "IMAGE_TYPE", lease));
        reply = instant ? NO_QUOTE_MESSAGE_INSTANT : NO_QUOTE_MESSAGE;
        result = "no_quote";
      } else {
        phase = "CATALOG_LOAD";
        const catalog = await deps.loadCatalog();
        phase = "AI_ANALYSIS";
        const analysis = await withAiCallObserver(
          (event) => aiCalls.push(event),
          () => deps.analyze({ imageBase64: Buffer.from(bytes).toString("base64"), mimeType, catalog, ...(image.caption ? { caption: image.caption } : {}) })
        );
        phase = "OTHER";
        // Diagnóstico opt-in, solo para números de prueba. Usa HMAC con secreto
        // independiente: ninguna imagen ni transcripción se copia al log.
        // Una falla de diagnóstico no debe alterar el resultado del paciente.
        const diagnosticKey = visionDiagnosticKeyFor(process.env, image.from);
        if (diagnosticKey) {
          try {
            deps.log("vision_diagnostic", buildVisionDiagnostic(bytes, mimeType, aiCalls, diagnosticKey));
          } catch {
            // Observabilidad de mejor esfuerzo, nunca parte de la decisión clínica.
          }
        }
        // Registro INTERNO (solo en el log del servidor, minimizado): lo pendiente y por qué. Nunca va al paciente.
        deps.log("analysis", { messageId: image.messageId, phone: who, ...buildAnalysisLog(analysis) });
        // Todas las evidencias del análisis se confirman juntas o ninguna (una transacción en la base). Si falla, el envío al paciente sigue igual.
        evidenceAttempted = true;
        await ctx.persist("evidence", (audit, runId, lease) => audit.recordEvidence(runId, { analysis, aiCalls, catalog: catalogFingerprint(catalog) }, lease));
        // Memoria en sombra (memoria del agente): la receta leída, solo con ids de estudios y cuántos puntos quedaron pendientes (nunca precios ni texto). Mejor esfuerzo: no espera ni lanza.
        const effectiveLines = analysis.captionQuote?.lines ?? analysis.internal?.quoted.lines ?? analysis.quote?.lines ?? [];
        const effectiveQuote = analysis.captionQuote ? buildPublicQuote(effectiveLines) : analysis.publicQuote;
        const readIds = effectiveLines.map((line) => line.id);
        deps.turns?.convState?.artifact({ from: image.from, key: image.messageId, kind: "RECIPE", studyIds: readIds, unrecognized: analysis.internal?.pending.length ?? 0 });
        // RAZONAMIENTO MÉDICO antes de preguntar (dueño, 06-dic; src/medical-reasoning.ts): las líneas de la receta que quedaron en duda ENTRE opciones del catálogo (no las que dependen de un dato del
        // paciente) se le pasan con toda la receta y el pie de foto. En «on», lo que elige se cotiza (suma al total) con una nota de qué se eligió; en «shadow» solo se registra. Si no decide, sigue como hoy.
        const docTypeEarly = analysis.internal?.document.type;
        const requestLike = (docTypeEarly === "TEXT_EXPLICIT_REQUEST" || docTypeEarly === "MARK_DEPENDENT_FORM" || docTypeEarly === "HANDWRITTEN_REQUEST") && !analysis.reasons.includes("not_a_request");
        let reasoned: DoubtDecision[] = [];
        const decidedIds = new Set<string>();
        let allDoubtsDecided = false;
        if (deps.medicalReasoning && requestLike) {
          const doubtfulLines = doubtfulLinesFromAnalysis(analysis, catalog).filter((line) => !line.asksPatient);
          const groups = doubtfulLines.map((line) => ({ label: line.text, candidates: line.studies.filter((study) => !readIds.includes(study.id)) }));
          if (groups.length > 0) {
            const context = [...(image.caption ? [`Pie de foto: ${image.caption}`] : []), ...analysis.matches.map((match) => `Línea de la receta: ${match.matchedText}`)];
            const decisions = await deps.medicalReasoning.resolve({ context, quoted: effectiveLines.map((line) => line.name), groups, source: "PHOTO" });
            if (deps.medicalReasoning.mode === "on") reasoned = decisions;
            let decidedLines = 0;
            for (const group of groups) {
              if (!reasoned.some((decision) => decision.chosen.length > 0 && decision.chosen.every((study) => group.candidates.some((candidate) => candidate.id === study.id)))) continue;
              decidedLines++;
              for (const study of group.candidates) decidedIds.add(study.id);
            }
            allDoubtsDecided = decidedLines > 0 && decidedLines === (analysis.internal?.pending.length ?? 0);
          }
        }
        const chosenStudies = [...new Map(reasoned.flatMap((decision) => decision.chosen).filter((study) => !readIds.includes(study.id)).map((study) => [study.id, study])).values()];
        const reasonedBlock = formatReasonedChoices(reasoned);
        if (effectiveQuote && (analysis.captionQuote || analysis.outcome !== "HUMAN_REVIEW")) {
          // Lo elegido por el razonamiento se suma a las líneas cotizadas (precio del catálogo).
          const quoteLines = chosenStudies.length > 0 ? [...effectiveLines, ...chosenStudies.map((study) => ({ id: study.id, code: study.code, name: study.name, priceBs: study.priceBs }))] : effectiveLines;
          const quoteShown = chosenStudies.length > 0 ? buildPublicQuote(quoteLines) : effectiveQuote;
          // Tiempo de entrega de cada estudio mostrado, junto a su precio (del catálogo, por el id de la línea cotizada).
          const turnaroundById = new Map(catalog.map((study) => [study.id, study.turnaroundText ?? null]));
          const idByLine = new Map(quoteLines.map((line) => [`${line.name}|${line.priceBs}`, line.id]));
          const shown = { ...quoteShown, studies: quoteShown.studies.map((study) => {
            const id = idByLine.get(`${study.name}|${study.priceBs}`);
            return id && turnaroundById.has(id) ? { ...study, turnaroundText: turnaroundById.get(id) } : study;
          }) };
          // Si el razonamiento decidió TODO lo que quedaba pendiente, ya no es una cotización parcial.
          const partial = (analysis.outcome === "AUTO_PARTIAL" && !allDoubtsDecided) || Boolean(analysis.captionQuote);
          reply = formatQuoteMessage(shown, { partial, instant, ...(analysis.captionQuote ? { title: "Cotización de tu solicitud" } : {}) });
          if (deps.quotePreparations) {
            // Solo los estudios realmente MOSTRADOS al paciente (AUTO parcial puede excluir otros).
            const visible = new Set(quoteShown.studies.map((item) => `${item.name}|${item.priceBs}`));
            const ids = [...new Set(quoteLines
              .filter((item) => visible.has(`${item.name}|${item.priceBs}`))
              .map((item) => item.id))];
            try {
              reply = await deps.quotePreparations(reply, ids, catalog, ctx);
            } catch {
              deps.log("quote_preparation_skipped", { reason: "APPEND_FAILED" });
            }
          }
          // Lo que la receta pide y no se pudo confirmar, pero el catálogo tiene: debajo, con su precio y fuera del total, para que el paciente confirme (no se rechaza en silencio).
          const confirmationIds = new Set(analysis.confirmationStudyIds ?? []);
          if (reasonedBlock) reply = `${reply}\n\n${reasonedBlock}`;
          const possible = [...new Map([...possibleStudiesFromAnalysis(analysis, catalog), ...catalog.filter((study) => study.active && confirmationIds.has(study.id))].filter((study) => !readIds.includes(study.id) && !decidedIds.has(study.id)).map((study) => [study.id, study])).values()];
          const options = formatDoubtfulOptions(possible, true, catalog);
          if (options) {
            reply = `${reply}\n\n${options}`;
            deps.log("quote_possible_studies", { messageId: image.messageId, count: Math.min(possible.length, DOUBTFUL_LIMIT) });
          }
          // Lo que se leyó con claridad y el catálogo no tiene se nombra: lo confirma la doctora (antes desaparecía de la respuesta).
          const unlisted = formatDoctorConfirms(unlistedStudiesFromAnalysis(analysis));
          if (unlisted) reply = `${reply}\n\n${unlisted}`;
          else if (!options && partial) reply = `${reply}\n\n${MISSING_STUDY_PROMPT}`;
          result = "quoted";
          deps.turns?.convState?.artifact({ from: image.from, key: image.messageId, kind: "QUOTE", studyIds: [...readIds, ...chosenStudies.map((study) => study.id)] });
        } else {
          // Solo una imagen que SÍ parece una solicitud de estudios (receta, formulario o manuscrito) merece pedir una mejor foto. Si no es una solicitud, o no se sabe qué es (documento sin clasificar), se calla: casi siempre es una
          // imagen de una conversación interna (comprobantes, muestras, fotos de otros laboratorios) y el mensaje solo confunde. Un humano la ve en el chat.
          const docType = analysis.internal?.document.type;
          const looksLikeRequest = docType === "TEXT_EXPLICIT_REQUEST" || docType === "MARK_DEPENDENT_FORM" || docType === "HANDWRITTEN_REQUEST";
          // Una receta sin ningún estudio seguro pero con estudios POSIBLES del catálogo: se le ofrecen con su precio para que elija, en vez de «no pude identificar».
          const possible = looksLikeRequest && !analysis.reasons.includes("not_a_request") ? possibleStudiesFromAnalysis(analysis, catalog) : [];
          // El bloqueo por cero estudios confirmados sigue impidiendo AUTO, pero no una pregunta de confirmación.
          const canClarify = looksLikeRequest && !analysis.reasons.includes("not_a_request") &&
            !analysis.reasons.includes("handwritten_out_of_scope") && !analysis.reasons.includes("document_type_uncertain") &&
            (analysis.internal?.recipeStops ?? []).every((stop) => stop === "no_requested_studies");
          const ids = new Set(canClarify ? analysis.confirmationStudyIds ?? [] : []);
          const confirmation = catalog.filter((study) => study.active && ids.has(study.id));
          if (chosenStudies.length > 0 && canClarify) {
            const lines = chosenStudies.map((study) => ({ id: study.id, code: study.code, name: study.name, priceBs: study.priceBs }));
            const chosenQuote = buildPublicQuote(lines);
            const turnaroundById = new Map(catalog.map((study) => [study.id, study.turnaroundText ?? null]));
            const withTurnaround = { ...chosenQuote, studies: chosenQuote.studies.map((study, index) => ({ ...study, turnaroundText: turnaroundById.get(lines[index]!.id) ?? null })) };
            const remaining = possible.filter((study) => !decidedIds.has(study.id));
            reply = formatQuoteMessage(withTurnaround, { partial: !allDoubtsDecided, instant });
            if (deps.quotePreparations) {
              try {
                reply = await deps.quotePreparations(reply, lines.map((line) => line.id), catalog, ctx);
              } catch {
                deps.log("quote_preparation_skipped", { reason: "APPEND_FAILED" });
              }
            }
            if (reasonedBlock) reply = `${reply}\n\n${reasonedBlock}`;
            const rest = formatDoubtfulOptions(remaining, true, catalog);
            if (rest) reply = `${reply}\n\n${rest}`;
            result = "quoted";
            deps.turns?.convState?.artifact({ from: image.from, key: image.messageId, kind: "QUOTE", studyIds: lines.map((line) => line.id) });
            deps.log("quote_reasoned_without_sure", { messageId: image.messageId, chosen: lines.length, remaining: remaining.length });
          } else {
            const options = formatDoubtfulOptions(possible.length > 0 ? possible : confirmation, false, catalog);
            const clarification = canClarify && (analysis.unresolvedDisputes?.length > 0 || ids.size > 0)
              ? "🩺 *PlusMedik*\n\nHay estudios de tu solicitud que necesito confirmar. ¿Me indicas sus nombres completos para cotizarlos, por favor?" : undefined;
            reply = options ?? clarification ?? (analysis.reasons.includes("not_a_request")
              ? NOT_RECIPE_MESSAGE
              : analysis.reasons.some((reason) => reason.startsWith("catalog_") || reason.startsWith("semantic_") || reason === "package_alternative_unresolved")
                ? STUDIES_UNRESOLVED_MESSAGE
                : instant ? NO_QUOTE_MESSAGE_INSTANT : NO_QUOTE_MESSAGE);
            if (options) deps.log("quote_possible_studies", { messageId: image.messageId, count: Math.min(possible.length || confirmation.length, DOUBTFUL_LIMIT), withoutQuote: true });
            result = "no_quote";
            quiet = analysis.reasons.includes("not_a_request") || !looksLikeRequest;
          }
        }
      }
    } catch (error) {
      const errorCode = processingFailureCode(phase);
      // Qué llamada a qué modelo falló y por qué (cuota/tasa/tiempo…), solo con códigos de lista blanca: sin esto un fallo de IA era indistinguible de otro.
      const aiFailures = summarizeAiFailures(aiCalls);
      deps.log("processing_failed", { messageId: image.messageId, phone: who, errorCode, ...(aiFailures.length > 0 ? { aiFailures } : {}) });
      if (!evidenceAttempted) await ctx.persist("evidence", (audit, runId, lease) => audit.recordEvidence(runId, { aiCalls }, lease));
      await ctx.persist("failure", (audit, runId, lease) => audit.recordFailure(runId, errorCode, lease));
      reply = TECHNICAL_ISSUE_MESSAGE;
      result = "technical_issue";
      processingStatus = "FAILED";
      // No se sabe si era una receta: el aviso técnico no se envía solo (si era una receta, quien atiende la ve en el chat).
      quiet = true;
    }
    // En modo turnos: una cotización o su pedido de otra foto NUNCA se descartan en silencio; solo el aviso técnico puede quedar obsoleto si el paciente ya escribió de nuevo.
    return { kind: "reply", body: reply, result, processingStatus, stale: result === "technical_issue" ? "NEWER_TURN" : "NONE", ...(quiet ? { quiet: true as const } : {}) };
  };
}

export const imageTurnRef = (image: IncomingImage) => ({ messageId: image.messageId, mediaId: image.mediaId, from: image.from, kind: "IMAGE" as const, who: maskPhone(image.from) });

export async function handleImageMessage(image: IncomingImage, deps: QuoteDeps): Promise<QuoteResult> {
  return (await runGuardedTurn(imageTurnRef(image), deps, imageProducer(image, deps))) as QuoteResult;
}
