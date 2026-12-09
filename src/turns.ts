import { MENU_OPTIONS, menuNumberOf, menuSwitchOffer, mightBeMenuChoice } from "./greeting-menu.js";
import { repeatCandidate } from "./attention-filter.js";
import { withPhotoContextWait } from "./photo-context-wait.js";
import { waitForPhotoInProgress, type PhotoWaitOutcome } from "./photo-in-progress.js";
import { AT_DOOR_MESSAGE, isAtClosedDoor } from "./at-door.js";
import { plain as plainText } from "./text-normalize.js";
import { HUMAN_REQUEST_MESSAGE, HUMAN_REQUEST_SIGNATURE, isHumanRequest } from "./human-request.js";
import { isCorrectionFollowUp, isResultCorrection, RESULT_CORRECTION_MESSAGE, RESULT_CORRECTION_SIGNATURE } from "./result-correction.js";
import { HOME_VISIT_SIGNATURE, HOME_VISIT_THANKS, looksLikeHomeVisitData } from "./home-visit.js";
import { asksOtherPersonPickup, decideResultsAction, isCourtesy, looksLikeIdentification, mayNameAfterResult, patientDataIn, RESULTS_NAME_ASK, RESULTS_SIGNATURES, resultsReplyBody, routeResultsMessage, studyWordsOf, type ResultsAction } from "./results-silence.js";
import { audioFailureProducer, resolveAudioTurns } from "./audio-turns.js";
import type { AudioFailureCode } from "./audio/types.js";
import { engineCanDecide, engineReply, instantPhotoReply, photoOutcomeOf, shadowAfter, shadowBefore } from "./batch-engine.js";
import { AuditWriteError, processingFailureCode, type KnowledgeRefRecord } from "./audit.js";
import { beginTurn, type ClaimedTurn, type Produced, type StalePolicy, type TurnContext, type TurnKind, type TurnOutcome, type TurnProducer, type TurnRef } from "./guarded-turn.js";
import type { CaseOutcome } from "./crm-outbox/types.js";
import { isPaymentOnly, stripPaymentTalk } from "./payment-talk.js";
import { chatQuote, parseSessionCommand, parseSessionReply, summarizeSession } from "./quote-session.js";
import { sessionImageProducer, sessionTextProducer } from "./quote-session-turns.js";
import { classifyText, DRAFT_TEXTS } from "./text-handler.js";
import { joinStudyFragments } from "./text-fragments.js";
import { deferClosing, mergeContactTurns, mergeProduced, type BatchUnit } from "./turn-batch.js";
import { imageCaptionOf, imageProducer, maskPhone, TECHNICAL_ISSUE_MESSAGE, type IncomingImage, type QuoteDeps } from "./whatsapp-quote.js";
import { createTraceCollector, type TraceCollector } from "./trace.js";
import { classifyIntents, mergeUnansweredTexts } from "./agent/intent-router.js";
import { executeRoutedIntents } from "./agent/intent-handlers.js";
import { buildAgentTools } from "./agent/shadow.js";

// Turnos conversacionales (G2.0): cualquier mensaje ENTRANTE de un contacto (imagen, texto u otro) se procesa con la misma máquina de seguridad que ya protegía a las
// imágenes (guarded-turn.ts: claim con lease, reserva de envío, comprobación de pausa humana, un envío incierto jamás se reenvía) más lo que necesitan varios
// mensajes consecutivos del mismo contacto (migración 6): numeración por contacto, un solo envío en vuelo por contacto y descarte de respuestas obsoletas.
//
// Esta capa NO decide qué responder a un texto: eso lo hace un manejador inyectado (TurnHandlers). Sin manejador, un texto o un mensaje de otro tipo ni se reclama, ni
// se registra, ni se responde (el comportamiento de hoy). Las imágenes siguen yendo al motor de recetas, sin cambiar ninguna de sus reglas.

export interface IncomingTurn {
  messageId: string;
  from: string;
  // AUDIO: nota de voz aún sin escuchar (solo con el procesamiento de audios encendido). Se transcribe ANTES de atender al contacto y pasa a ser TEXT (la transcripción) o OTHER con `audioFailure`.
  kind: TurnKind | "AUDIO";
  audioFailure?: AudioFailureCode;
  // El texto es la transcripción de un audio (no lo escribió el paciente).
  fromAudio?: true;
  // Solo en memoria: el contenido de un mensaje de texto NUNCA se registra, ni en el log ni en la auditoría.
  text?: string;
  mediaUrl?: string;
  mediaId?: string;
  // Solo en memoria: texto que acompaña a la imagen.
  caption?: string;
  // Instante del mensaje (segundos desde la época) si Kapso lo informa. Ordena un lote y dice qué veía el paciente al elegir una opción del menú.
  timestamp?: number;
  // Solo en memoria: número del menú que se cruzó con una respuesta que ya atiende esa opción (no se responde otra vez).
  menuAlreadyAnswered?: true;
}

// La respuesta de un manejador. stale: NEWER_TURN (por defecto en una conversación) descarta la respuesta si un turno más nuevo del contacto ya respondió; NONE la
// envía siempre.
// Respuesta basada en conocimiento aprobado: sus referencias se registran ANTES de reservar el envío. Si no se pueden registrar, NO se envía esa respuesta y se usa `fallback` (lo
// que se habría respondido sin conocimiento).
export interface TurnKnowledge {
  refs: readonly KnowledgeRefRecord[];
  fallback(): Promise<TurnReply | undefined>;
}
export interface TurnReply {
  body: string;
  stale?: StalePolicy;
  knowledge?: TurnKnowledge;
  // Código cerrado de lo que se responde (categoría y temas; nunca texto). Con la guarda de respuestas (G3.2) permite detectar que se da la misma respuesta una y otra vez.
  signature?: string;
}

// Contexto que el productor del turno pone a disposición del manejador (G4.1). Se consulta SOLO si hace falta (p. ej. el paciente pregunta «¿cuándo estarán?» sin nombrar el estudio).
// Estado reciente de la conversación de un contacto (G6.0), derivado de la sesión de cotización y de la última cotización entregada. Solo cantidades y banderas: nunca nombres, precios ni texto de mensajes.
export interface ConversationMemory {
  openRequest: boolean;
  openStudies: number;
  openDoubt: boolean;
  recentQuoteStudies: number;
}

export interface TurnHandlerContext {
  // G6.0 (solo con la atención selectiva y las sesiones de cotización): el estado reciente de la conversación de este contacto. Se calcula SOLO si se pide (p. ej. antes de consultar al modelo) y es undefined si no se pudo.
  // wait: antes de leer, espera (acotado) a que terminen los mensajes anteriores del mismo contacto que aún se procesan (p. ej. los otros textos del lote); si siguen en proceso, devuelve undefined (no se sabe).
  memory?(options?: { wait?: boolean }): Promise<ConversationMemory | undefined>;
  // G5.0 (solo con la derivación al CRM configurada): guarda en la cola el caso de ESTE mensaje y hace el primer intento. El estado es REGISTERED solo si el CRM ya lo registró.
  registerCase?(reason: "HUMAN_REQUEST" | "MEDICAL_QUERY" | "NO_APPROVED_ANSWER"): Promise<CaseOutcome["state"]>;
  // ids de lab_tests de la ÚLTIMA cotización entregada a este contacto (vacío si no hay una reciente o no se pudo consultar; nunca precios).
  quotedStudyIds(): Promise<string[]>;
}

export interface TurnHandlers {
  text?(turn: IncomingTurn, context?: TurnHandlerContext): Promise<TurnReply | undefined>;
  other?(turn: IncomingTurn): Promise<TurnReply | undefined>;
}

// ───────────────────────────── payload de Kapso ─────────────────────────────

// Mensajes ENTRANTES del paciente. No son turnos: salientes, estados de entrega, reacciones y eventos sin mensaje. Un texto sin contenido o una imagen sin medio
// tampoco. El resultado sale ordenado por el instante del mensaje (estable si empatan; los que no lo informan, al final y en su orden), de modo que un lote se
// numere en el orden en que el paciente escribió.
// freshness (opt-in; el webhook de turnos lo usa siempre): solo para texto y otros tipos —las IMÁGENES no cambian—, descarta
//   · cualquier evento que no sea de mensaje RECIBIDO (enviado, entregado, leído, fallido, de conversación...), según la cabecera x-webhook-event;
//   · mensajes importados del historial (origin history_sync);
//   · mensajes viejos (más de maxAgeSeconds), del futuro lejano o sin instante conocido: nadie debe recibir una respuesta a un mensaje de hace horas.
export interface ExtractOptions {
  // Reconocer los audios entrantes (kind AUDIO). Apagado, un audio sigue siendo un mensaje de otro tipo y se ignora.
  audio?: boolean;
  eventName?: string | null;
  nowSeconds?: number;
  maxAgeSeconds?: number;
}
export const DEFAULT_MAX_AGE_SECONDS = 600;
const FUTURE_SKEW_SECONDS = 300;

export function extractIncomingTurns(payload: Record<string, any>, batchHeader?: string | null, options: ExtractOptions = {}): IncomingTurn[] {
  const eventName = options.eventName?.trim().toLowerCase();
  const notReceivedEvent = Boolean(eventName) && !eventName!.endsWith(".received");
  const fresh = (timestamp: number | undefined, origin: unknown): boolean => {
    if (options.nowSeconds === undefined) return true;
    if (notReceivedEvent || origin === "history_sync") return false;
    if (timestamp === undefined) return false;
    const age = options.nowSeconds - timestamp;
    return age <= (options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS) && age >= -FUTURE_SKEW_SECONDS;
  };
  const isBatch = payload.batch === true || batchHeader === "true";
  const events: Record<string, any>[] = isBatch && Array.isArray(payload.data) ? payload.data : [payload];
  const out: IncomingTurn[] = [];
  for (const event of events) {
    const message = event?.message;
    if (!message || typeof message !== "object") continue;
    const direction = message.kapso?.direction;
    if (direction && direction !== "inbound") continue;
    const from = String(message.from ?? event.conversation?.phone_number ?? "");
    const messageId = String(message.id ?? "");
    if (!from || !messageId) continue;
    const type = typeof message.type === "string" ? message.type.toLowerCase() : message.image ? "image" : "";
    const seconds = Number(message.timestamp);
    const timestamp = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    const base = { messageId, from, ...(timestamp !== undefined ? { timestamp } : {}) };

    if (type === "image" || message.image) {
      const candidates = [message.kapso?.media_url, message.kapso?.media_data?.url, message.image?.link, message.image?.url];
      const mediaUrl = candidates.find((c): c is string => typeof c === "string" && c.trim() !== "")?.trim();
      const mediaId = typeof message.image?.id === "string" ? message.image.id : undefined;
      if (!mediaUrl && !mediaId) continue;
      const caption = imageCaptionOf(message.image?.caption);
      out.push({ ...base, kind: "IMAGE", mediaUrl, mediaId, ...(caption ? { caption } : {}) });
    } else if (type === "text") {
      const body = message.text?.body;
      if (typeof body !== "string" || body.trim() === "") continue;
      if (!fresh(timestamp, message.kapso?.origin)) continue;
      out.push({ ...base, kind: "TEXT", text: body });
    } else if (options.audio && (type === "audio" || message.audio)) {
      if (!fresh(timestamp, message.kapso?.origin)) continue;
      // El medio se baja SOLO del enlace de Kapso (media_url o media_data.url), nunca de uno de Meta; sin enlace, por el id del audio con el SDK oficial.
      const candidates = [message.kapso?.media_url, message.kapso?.media_data?.url];
      const mediaUrl = candidates.find((c): c is string => typeof c === "string" && c.trim() !== "")?.trim();
      const mediaId = typeof message.audio?.id === "string" && message.audio.id.trim() !== "" ? message.audio.id : undefined;
      out.push({ ...base, kind: "AUDIO", ...(mediaUrl ? { mediaUrl } : {}), ...(mediaId ? { mediaId } : {}) });
    } else if (type && type !== "reaction") {
      if (!fresh(timestamp, message.kapso?.origin)) continue;
      out.push({ ...base, kind: "OTHER" });
    }
  }
  return out
    .map((turn, index) => ({ turn, index }))
    .sort((a, b) => (a.turn.timestamp ?? Number.POSITIVE_INFINITY) - (b.turn.timestamp ?? Number.POSITIVE_INFINITY) || a.index - b.index)
    .map(({ turn }) => turn);
}

// ───────────────────────────── procesamiento ─────────────────────────────

export interface TurnReport {
  messageId: string;
  // skipped = no hay manejador para ese tipo: ni siquiera se reclamó.
  result: TurnOutcome | "skipped";
}

const imageOf = (turn: IncomingTurn): IncomingImage => ({ messageId: turn.messageId, from: turn.from, mediaUrl: turn.mediaUrl, mediaId: turn.mediaId, ...(turn.caption ? { caption: turn.caption } : {}) });
// Un audio se reclama como un mensaje de texto: su respuesta se comporta como la de un texto (guarda de respuestas, tope diario, pausa humana).
const refOf = (turn: IncomingTurn): TurnRef => ({ messageId: turn.messageId, mediaId: turn.mediaId, from: turn.from, kind: turn.kind === "AUDIO" ? "TEXT" : turn.kind, who: maskPhone(turn.from), ...(turn.timestamp !== undefined ? { sentAt: turn.timestamp } : {}) });

const DEFAULT_CONTEXT_SECONDS = 86_400;

// Respuestas fijas que solo piden al paciente que escriba sus estudios o envíe la receta (saludo, «con gusto te ayudo a cotizar», «¿sobre qué quieres saber?»). Dentro de un lote de Kapso se descartan si
// el lote ya trae algo más concreto (ver mergeProduced). Se reconocen por su texto fijo; con textos personalizados no se marca nada y se conserva todo (el caso seguro).
const GENERIC_PROMPTS: ReadonlySet<string> = new Set([DRAFT_TEXTS.greeting, DRAFT_TEXTS.send_recipe, DRAFT_TEXTS.fallback]);

export function conversationProducer(turn: IncomingTurn, handler: (turn: IncomingTurn, context?: TurnHandlerContext) => Promise<TurnReply | undefined>, deps: QuoteDeps): TurnProducer {
  return async (ctx) => {
    try {
      // Contexto perezoso: la última cotización solo se consulta si el manejador lo pide, con el lease de ESTA ejecución. Si no se puede consultar, no hay contexto (se pedirá el estudio).
      const crm = deps.turns?.crmHandoff;
      const context: TurnHandlerContext = {
        ...(crm
          ? {
              async registerCase(reason) {
                const [outcome] = await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: [reason] }]);
                return outcome?.state ?? "FAILED";
              }
            }
          : {}),
        ...(deps.turns?.quoteSessions
          ? {
              // Sin `wait` (la atención selectiva, G6.0): una sola lectura, como siempre. Con `wait` (el silencio ante lo ajeno): si hay mensajes anteriores del contacto aún en proceso —p. ej. los otros textos del
              // mismo lote— se espera, acotado, a que terminen, y si siguen en proceso NO se sabe qué hay pendiente (undefined): la lectura no los incluye todavía y creer que no hay nada sería callar a ciegas.
              async memory(options?: { wait?: boolean }): Promise<ConversationMemory | undefined> {
                const sessions = deps.turns!.quoteSessions!;
                const retries = options?.wait ? sessions.waitRetries : 0;
                for (let attempt = 0; attempt <= retries; attempt++) {
                  let memory: ConversationMemory | undefined;
                  let unsettled = false;
                  const ok = await ctx.persist("conversation_memory", async (audit, runId, lease) => {
                    const read = await audit.quoteRead?.(runId, lease);
                    if (options?.wait && (read?.state === "pending" || read?.state === "replay")) {
                      unsettled = true;
                      return;
                    }
                    const summary = read?.state === "ready" ? summarizeSession(read.items) : undefined;
                    const recent = (await audit.quoteLastStudies?.(runId, lease, deps.turns?.studyInfoContextSeconds ?? DEFAULT_CONTEXT_SECONDS)) ?? [];
                    memory = {
                      openRequest: Boolean(summary) && read?.state === "ready" && read.items.length > 0,
                      openStudies: summary?.studyIds.length ?? 0,
                      openDoubt: Boolean(summary) && (summary!.pendingGroups.length > 0 || summary!.unresolved > 0 || summary!.uncertain),
                      recentQuoteStudies: recent.length
                    };
                  });
                  if (!ok) return undefined;
                  if (!unsettled) return memory;
                  if (attempt < retries) await (sessions.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(sessions.waitDelayMs);
                }
                return undefined;
              }
            }
          : {}),
        async quotedStudyIds() {
          let ids: string[] = [];
          const ok = await ctx.persist("quote_context", async (audit, runId, lease) => {
            ids = (await audit.quoteLastStudies?.(runId, lease, deps.turns?.studyInfoContextSeconds ?? DEFAULT_CONTEXT_SECONDS)) ?? [];
          });
          return ok ? ids : [];
        }
      };
      let reply = await handler(turn, context);
      if (reply?.knowledge) {
        const { refs, fallback } = reply.knowledge;
        // Conocimiento de G3 y datos por estudio de G4.1 se rastrean por separado; las DOS escrituras deben confirmarse antes de reservar el envío.
        const factKinds = new Set<string>(["SAMPLE", "TURNAROUND"]);
        const factRefs = refs.filter((ref) => factKinds.has(ref.kind));
        const knowledgeRefs = refs.filter((ref) => !factKinds.has(ref.kind));
        const traced = await ctx.persist("knowledge", async (audit, runId, lease) => {
          if (knowledgeRefs.length > 0 && (await audit.recordKnowledgeRefs?.(runId, knowledgeRefs, lease)) !== "recorded") throw new AuditWriteError("REJECTED");
          if (factRefs.length > 0) {
            const records = factRefs.map((ref) => ({ kind: ref.kind as "SAMPLE" | "TURNAROUND", labTestId: ref.key, version: ref.version, contentHash: ref.contentHash }));
            if ((await audit.recordFactRefs?.(runId, records, lease)) !== "recorded") throw new AuditWriteError("REJECTED");
          }
        });
        if (!traced) {
          // Sin rastro de qué versiones aprobadas respaldan la respuesta, no se envía: se responde lo que correspondería sin conocimiento.
          deps.log("knowledge_trace_failed", { refs: refs.length });
          reply = await fallback();
        }
      }
      if (!reply || reply.body.trim() === "") {
        // Nada que decir: el turno se cierra sin respuesta (queda auditado), no se reserva ni se envía nada.
        await ctx.persist("close", (audit, runId, lease) => audit.recordIgnored(runId, "NO_REPLY", lease));
        return { kind: "none" };
      }
      return { kind: "reply", body: reply.body, result: "conversation", processingStatus: "COMPLETED", stale: reply.stale ?? "NEWER_TURN", ...(reply.signature ? { signature: reply.signature } : {}), ...(GENERIC_PROMPTS.has(reply.body) ? { generic: true as const } : {}) };
    } catch {
      // Nunca se registra el texto del error (puede traer el contenido del mensaje): solo el código de la etapa.
      const errorCode = processingFailureCode("OTHER");
      deps.log("processing_failed", { messageId: turn.messageId, phone: maskPhone(turn.from), errorCode });
      await ctx.persist("failure", (audit, runId, lease) => audit.recordFailure(runId, errorCode, lease));
      return { kind: "reply", body: TECHNICAL_ISSUE_MESSAGE, result: "technical_issue", processingStatus: "FAILED", stale: "NEWER_TURN" };
    }
  };
}

// Qué turnos se procesan con la configuración actual: las imágenes siempre; un texto u otro tipo solo si hay un manejador para ese tipo.
export function producerFor(turn: IncomingTurn, deps: QuoteDeps): TurnProducer | undefined {
  const handlers = deps.turns?.handlers;
  // Audios: ya transcritos son TEXT y siguen la ruta de texto; uno sin escuchar o que falló solo produce su aviso (nunca contenido inventado). Sin el procesamiento de audios no se procesa.
  if (turn.kind === "AUDIO" || turn.audioFailure) return deps.turns?.audio && handlers?.text ? audioFailureProducer(turn, deps) : undefined;
  const sessions = deps.turns?.quoteSessions;
  // Con sesiones, la foto no se cotiza sola: se agrega a la sesión del contacto (la cotización sale con «listo»). Solo si hay manejador de texto (si no, nadie podría cerrar la sesión).
  if (turn.kind === "IMAGE") return sessions && handlers?.text && !deps.turns?.instantPhotoQuotes ? sessionImageProducer(imageOf(turn), deps, sessions) : imageProducer(imageOf(turn), deps);
  const handler = turn.kind === "TEXT" ? handlers?.text : handlers?.other;
  if (!handler) return undefined;
  const conversation = () => conversationProducer(turn, (t, c) => handler.call(handlers, t, c), deps);
  // G6.0: ¿hubo una cotización entregada hace poco? Solo se consulta cuando alguien escribe «listo» sin nada abierto (para tomarlo como acuse) y reutiliza la misma memoria de la última cotización de G4.1.
  const recentQuote = async (ctx: Parameters<TurnProducer>[0]): Promise<boolean> => {
    let recent = false;
    const ok = await ctx.persist("quote_recent", async (audit, runId, lease) => {
      recent = ((await audit.quoteLastStudies?.(runId, lease, deps.turns?.studyInfoContextSeconds ?? DEFAULT_CONTEXT_SECONDS)) ?? []).length > 0;
    });
    return ok && recent;
  };
  return withPatientMemory(turn, sessions && turn.kind === "TEXT" ? sessionTextProducer(turn, deps, sessions, conversation, undefined, recentQuote) : conversation(), deps);
}

// Memoria conversacional (apagada si falta): el mensaje de texto del paciente se guarda al empezar su turno, ANTES de producir la respuesta (el filtro de contenido decide qué se guarda de verdad). Nunca lanza ni retrasa más del tope de la memoria.
function withPatientMemory(turn: IncomingTurn, producer: TurnProducer, deps: QuoteDeps): TurnProducer {
  const memory = deps.turns?.memory;
  if (!memory || turn.kind !== "TEXT" || typeof turn.text !== "string") return producer;
  const text = turn.text;
  return async (ctx) => {
    const contactKey = deps.turns!.contactKeyFor(turn.from);
    if (contactKey) await memory.rememberPatient({ contactKey, messageId: turn.messageId, text, ...(turn.timestamp ? { at: new Date(turn.timestamp * 1000) } : {}) });
    return producer(ctx);
  };
}

// G6.0: ¿es la repetición literal de un mensaje de texto recién procesado del mismo contacto? Solo con la atención selectiva. No aplica a lo médico, a pedir a una persona, a las respuestas cortas de una
// solicitud abierta («sí», «2», «listo») ni a mensajes de una palabra. La huella vive en memoria unos segundos y no contiene el texto.
function isRepeatedMessage(turn: IncomingTurn, deps: QuoteDeps): boolean {
  const attention = deps.turns?.attention;
  if (!attention || turn.kind !== "TEXT" || typeof turn.text !== "string") return false;
  const sessionShaped = Boolean(parseSessionCommand(turn.text) || parseSessionReply(turn.text));
  if (!repeatCandidate(turn.text, classifyText(turn.text), sessionShaped)) return false;
  return attention.repeats.seen(turn.from, turn.text);
}

export const hasProcessableTurns = (turns: IncomingTurn[], deps: QuoteDeps): boolean =>
  turns.some((turn) => turn.kind === "IMAGE" || (turn.kind === "AUDIO" ? deps.turns?.audio && deps.turns.handlers?.text : turn.kind === "TEXT" ? deps.turns?.handlers?.text : deps.turns?.handlers?.other));

// Procesa los turnos recibidos EN EL ORDEN DADO (extractIncomingTurns ya los ordena por el instante del mensaje):
//   1. los claims se hacen UNO por UNO, en ese orden, así la numeración del contacto respeta el orden en que el paciente escribió;
//   2. el trabajo de los turnos reclamados corre después en paralelo; la reserva de envío de la base impide que dos respuestas al mismo contacto se crucen y
//      descarta las que quedaron obsoletas.
// Lote de Kapso (buffering de 20 s, ver turn-batch.ts): si un contacto trae VARIOS mensajes en el mismo envío, todos se reclaman igual (deduplicación por mensaje), pero se atienden como UNA
// solicitud con UNA respuesta: los textos seguidos se leen como uno, cada foto conserva su análisis y todo sale en un solo mensaje, con una sola reserva de envío (cuenta una vez para el
// tope de respuestas, y la pausa humana se comprueba una vez). Un contacto con un solo mensaje sigue exactamente la ruta de siempre.
// Un fallo en un turno no impide los demás. Nunca se registra el contenido de un mensaje.
export async function processTurns(input: IncomingTurn[], deps: QuoteDeps): Promise<TurnReport[]> {
  // Copia local: los audios se sustituyen en su lugar por su transcripción (o su aviso) sin tocar lo que recibió quien llama.
  const turns = input.map((turn) => ({ ...turn }));
  const traceSink = deps.turns?.traceSink;
  const tracesByPhone = new Map<string, TraceCollector>();
  const traceFor = (from: string): TraceCollector | undefined => {
    if (!traceSink) return undefined;
    let collector = tracesByPhone.get(from);
    if (!collector) {
      collector = createTraceCollector({
        contactPhone: from,
        contactKey: deps.turns?.contactKeyFor?.(from),
        sink: traceSink
      });
      tracesByPhone.set(from, collector);
    }
    return collector;
  };
  for (const turn of turns) {
    traceFor(turn.from)?.add("INGEST", "TURN_RECEIVED", "INFO", `Mensaje entrante (${turn.kind}): ${turn.kind === "TEXT" ? (turn.text ?? "").slice(0, 120) : turn.kind}`, {
      messageId: turn.messageId,
      kind: turn.kind,
      text: turn.text ?? null,
      timestamp: turn.timestamp ?? null
    });
  }
  const routerConfig = deps.turns?.intentRouter;
  const routerOn = routerConfig?.mode === "on";
  // Métodos de pago IGNORADOS (no bloqueados): del texto se quitan las frases que tratan de cómo pagar y se atiende lo demás; un mensaje que es solo de pagos no se atiende (como una repetición, ni se reclama).
  // «hola» + «quiero cotizar hemograma» + «voy a pagar por QR» → se cotiza el hemograma y del QR no se dice nada. Una frase de salud o de pedir a una persona se conserva aunque nombre un pago.
  const paymentOnly = new Set<number>();
  if (deps.turns?.ignorePayment && !routerOn) {
    const options = { keep: (clause: string) => { const category = classifyText(clause); return category === "MEDICAL" || category === "HUMAN_REQUEST"; } };
    for (const [index, turn] of turns.entries()) {
      if (turn.kind !== "TEXT" || typeof turn.text !== "string") continue;
      if (isPaymentOnly(turn.text, options)) {
        paymentOnly.add(index);
        traceFor(turn.from)?.add("INGEST", "PAYMENT_IGNORED", "DROP", "Mensaje descartado por tratar solo de métodos de pago.", { text: turn.text });
      } else {
        const stripped = stripPaymentTalk(turn.text, options);
        if (stripped !== turn.text) {
          traceFor(turn.from)?.add("INGEST", "PAYMENT_STRIPPED", "WARN", "Se recortaron frases de pago del mensaje antes de clasificar.", { before: turn.text, after: stripped });
          turn.text = stripped;
        }
      }
    }
  }
  const audio = deps.turns?.audio;
  const resolveFor = async (indices: readonly number[]): Promise<void> => {
    if (audio) await resolveAudioTurns({ indices, turns, claims, audio, deps });
  };
  const reports: TurnReport[] = turns.map((turn) => ({ messageId: turn.messageId, result: "skipped" }));
  const live: number[] = [];
  for (const [index, turn] of turns.entries()) {
    if (!producerFor(turn, deps)) continue;
    if (paymentOnly.has(index)) {
      deps.log("payment_ignored", {});
      continue;
    }
    if (isRepeatedMessage(turn, deps)) {
      // Ni se reclama ni se responde: es el mismo mensaje que ya se está atendiendo. Solo un código en el registro.
      deps.log("attention_filter", { action: "IGNORE", reason: "REPEAT" });
      continue;
    }
    live.push(index);
  }
  const perContact = new Map<string, number[]>();
  for (const index of live) {
    const from = turns[index]!.from;
    perContact.set(from, [...(perContact.get(from) ?? []), index]);
  }
  // Elección del MENÚ por número («2» justo después del menú del saludo): se traduce a la frase de esa opción ANTES de las demás reglas, para que siga su camino (resultados → recepción, persona → derivación…).
  // Solo un texto que es apenas un número; el historial se lee solo en ese caso.
  const menuChoice = deps.turns?.menuChoice;
  const chosenByNumber = new Set<string>();
  if (menuChoice && !routerOn) {
    for (const [from, indices] of perContact) {
      for (const index of indices) {
        const turn = turns[index]!;
        if (turn.kind !== "TEXT" || typeof turn.text !== "string" || !mightBeMenuChoice(turn.text)) continue;
        const choice = await menuChoice({ from, text: turn.text, messageId: turn.messageId, excludeIds: indices.map((other) => turns[other]!.messageId), ...(turn.timestamp !== undefined ? { sentAt: turn.timestamp } : {}) }).catch(() => undefined);
        const canonical = typeof choice === "string" ? choice : choice?.canonical;
        // Se cruzó con una respuesta que ya atiende esa opción (ver menuChoiceDecision): solo si el número es lo único que escribió en este lote.
        if (typeof choice === "object" && choice.alreadyAnswered && indices.length === 1) turn.menuAlreadyAnswered = true;
        if (canonical) {
          // «sí» a la pregunta de cambio de opción (greeting-menu.ts, menuSwitchOffer) cuenta como elegir con palabras.
          const via = menuNumberOf(turn.text) !== undefined ? "NUMBER" : "WORDS";
          const originalText = turn.text;
          turn.text = canonical;
          const option = MENU_OPTIONS.find((candidate) => candidate.canonical === canonical)?.code ?? "OTHER";
          traceFor(from)?.add("INGEST", "MENU_NUMBER_TRANSLATED", "INFO", `Opción de menú (${via} -> ${option}): «${originalText}» sobrescrito por «${canonical}».`, { originalText, canonical, option, via, alreadyAnswered: Boolean(turn.menuAlreadyAnswered) });
          deps.log("agent_menu", { event: "CHOSEN", via, option, ...(turn.menuAlreadyAnswered ? { crossed: "ALREADY_ANSWERED" } : {}) });
          chosenByNumber.add(from);
          const key = deps.turns!.contactKeyFor(from);
          if (key) void deps.turns?.menuEvents?.(key, { event: "CHOSEN", option, via });
        }
      }
    }
  }
  // Silencio SOLO si TODOS los turnos del contacto en este lote son texto y
  // la solicitud completa se refiere únicamente al estado/acceso a resultados.
  // Se evalúa ANTES de consultar modelos o catálogos y sin reservar envíos.
  const resultsRouting = routerOn
    ? new Map<string, ReturnType<typeof routeResultsMessage>>()
    : new Map([...perContact.entries()].flatMap(([from, indices]) => {
    // Excepción: «¿ya está mi resultado?» (READY_CHECK) también se reconoce con fotos adjuntas (comprobante, orden, papel del resultado): las fotos no se analizan y una persona verifica.
    const textIndices = indices.filter((index) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string");
    if (textIndices.length === 0) return [];
    const routing = routeResultsMessage(textIndices.map((index) => turns[index]!.text!).join("\n"));
    if (routing === "NORMAL") return [];
    if (textIndices.length !== indices.length && routing !== "READY_CHECK") return [];
    return [[from, routing] as const];
  }));
  // Consultas por un resultado ya realizado (READY_CHECK): las atiende el camino 2 de más abajo; aquí solo se mide si vienen del menú.
  const readyCheck = new Set([...resultsRouting.entries()].filter(([, action]) => action === "READY_CHECK").map(([from]) => from));
  // Medición: «resultados» escrito con palabras justo después del menú también es elegir esa opción (solo se lee el historial para estos contactos y si la medición está activa).
  const menuEvents = deps.turns?.menuEvents;
  const afterMenu = deps.turns?.afterMenu;
  if (menuEvents && afterMenu) {
    for (const from of readyCheck) {
      if (chosenByNumber.has(from)) continue;
      const key = deps.turns!.contactKeyFor(from);
      const indices = perContact.get(from) ?? [];
      if (key && (await afterMenu({ from, messageId: turns[indices[0]!]!.messageId, excludeIds: indices.map((index) => turns[index]!.messageId) }).catch(() => false))) void menuEvents(key, { event: "CHOSEN", option: "RESULTS", via: "WORDS" });
    }
  }
  // Camino 3: alguien ya está en el laboratorio y encuentra la puerta cerrada (src/at-door.ts). Es lo más urgente del lote: sale el texto fijo del dueño en el último mensaje que lo dice; el resto del lote
  // se cierra sin respuesta (también lo de resultados que venga junto).
  const atDoor = new Map<string, number>();
  if (!routerOn) {
    for (const [from, indices] of perContact) {
      const doorIndices = indices.filter((index) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string" && isAtClosedDoor(turns[index]!.text!));
      if (doorIndices.length === 0) continue;
      atDoor.set(from, doorIndices[doorIndices.length - 1]!);
      deps.log("at_door", {});
    }
  }
  const isGreetingOnly = (text: string) => /^(hola|holi|buen(os|as)? (dias|tardes|noches)|buenas|buen dia|que tal|saludos)( \w+)?$/.test(plainText(text));
  // CAMINO 5 «Hablar con una persona» (src/human-request.ts, dueño 21-nov): el pedido recibe el texto fijo en el último mensaje que lo dice; si ya se le envió en las últimas 24 h, el agente calla con
  // ese contacto (la persona lo atiende). Solo la persona en la puerta va antes.
  const personReply = new Map<string, number>();
  const personSilent = new Set<string>();
  if (!routerOn) {
    for (const [from, indices] of perContact) {
      // Solo para los contactos del agente conversacional (en producción, todos cuando el interruptor está encendido). La ruta de respaldo ya responde «Un asesor la revisará y te atenderá…».
      if (atDoor.has(from) || !deps.turns?.agentPilot?.isPilot(from)) continue;
      const asks = indices.filter((index) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string" && isHumanRequest(turns[index]!.text!));
      const waiting = deps.turns?.waitingForPerson ? await deps.turns.waitingForPerson({ from, messageId: turns[indices[0]!]!.messageId, excludeIds: indices.map((index) => turns[index]!.messageId) }).catch(() => false) : false;
      if (waiting) {
        personSilent.add(from);
        deps.log("human_request_path", { action: "SILENT" });
      } else if (asks.length > 0 && indices.every((index) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string" && (isHumanRequest(turns[index]!.text!) || isCourtesy(turns[index]!.text!) || isGreetingOnly(turns[index]!.text!)))) {
        // Solo si el lote es el pedido (y cortesía o saludo): mezclado con otra cosa (p. ej. una urgencia médica) sigue el camino de siempre, que conserva sus avisos de seguridad.
        personReply.set(from, asks[asks.length - 1]!);
        deps.log("human_request_path", { action: "ACK" });
      }
    }
  }
  // CORREGIR UN DATO DEL RESULTADO (src/result-correction.ts, revisión del 21-nov): «me lo pueden corregir el nombre» (con o sin la foto del resultado) recibe un texto fijo cálido UNA vez y el caso va al
  // CRM; lo que mande después sobre la corrección («Es Yuselin», «con U») se deja a la Dra. Solo la persona en la puerta y el pedido de una persona van antes.
  const correctionReply = new Map<string, number>();
  const correctionSilent = new Set<string>();
  if (!routerOn) {
    for (const [from, indices] of perContact) {
      if (atDoor.has(from) || personReply.has(from) || personSilent.has(from) || !deps.turns?.agentPilot?.isPilot(from)) continue;
      const textIndices = indices.filter((index) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string");
      const asks = textIndices.filter((index) => isResultCorrection(turns[index]!.text!));
      if (asks.length > 0) {
        correctionReply.set(from, asks[asks.length - 1]!);
        deps.log("result_correction_path", { action: "ACK" });
        continue;
      }
      if (!deps.turns?.correctionAcked || !indices.every((index) => turns[index]!.kind === "IMAGE" || (textIndices.includes(index) && (isCorrectionFollowUp(turns[index]!.text!) || isCourtesy(turns[index]!.text!))))) continue;
      if (await deps.turns.correctionAcked({ from, messageId: turns[indices[0]!]!.messageId, excludeIds: indices.map((index) => turns[index]!.messageId) }).catch(() => false)) {
        correctionSilent.add(from);
        deps.log("result_correction_path", { action: "SILENT" });
      }
    }
  }
  const resultsOnly = new Set([...resultsRouting.entries()].filter(([from, action]) => action === "SILENT" && !atDoor.has(from) && !personReply.has(from) && !personSilent.has(from) && !correctionReply.has(from)).map(([from]) => from));
  for (const from of personSilent) resultsOnly.add(from);
  for (const from of correctionSilent) resultsOnly.add(from);
  // CAMINO 2 «Consultar resultados» (src/results-silence.ts, decisión del dueño 21-nov): pedir los datos, pedir el nombre completo UNA vez si falta, agradecer y desde ahí silencio (lo atiende la Dra). El paso
  // del contacto se lee de los mensajes recientes solo si el lote es una consulta de resultados o parece el dato pedido (un nombre, una foto, «gracias»). Responde UNA vez por lote (en el último texto); el
  // resto del lote se cierra sin respuesta. Las fotos no se analizan.
  const resultsStage = deps.turns?.resultsStage;
  const resultsReply = new Map<string, { action: Exclude<ResultsAction, "SILENT">; responder: number; option?: number }>();
  if (!routerOn) {
    for (const [from, indices] of perContact) {
      const routing = resultsRouting.get(from);
      if (atDoor.has(from) || personReply.has(from) || personSilent.has(from) || correctionReply.has(from) || routing === "SILENT" || routing === "OFFICE_HOURS") continue;
      const textOf = (index: number): string | undefined => (turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string" ? turns[index]!.text! : undefined);
      const texts = indices.flatMap((index) => textOf(index) ?? []);
      const hasImage = indices.some((index) => turns[index]!.kind === "IMAGE");
      const query = routing === "READY_CHECK";
      const dataLike = indices.every((index) => turns[index]!.kind === "IMAGE" || (textOf(index) !== undefined && (looksLikeIdentification(textOf(index)!) || isCourtesy(textOf(index)!))));
      if (!query && !dataLike) continue;
      const stage = resultsStage ? await resultsStage({ from, messageId: turns[indices[0]!]!.messageId, excludeIds: indices.map((index) => turns[index]!.messageId) }).catch(() => undefined) : undefined;
      // Un lote que es SOLO un número del menú («3»): mientras se esperan los datos se ofrece cambiar a esa opción (revisión del 23-nov).
      const menuNumber = indices.length === 1 && texts.length === 1 ? menuNumberOf(texts[0]!) : undefined;
      // El nombre en la misma pregunta («resultados de Jeremías Gonzales», 04-dic) se distingue de un estudio con las palabras del catálogo; si el catálogo no carga, se piden los datos como antes.
      const studyWords = query && !hasImage && texts.some(mayNameAfterResult) ? await Promise.resolve().then(() => deps.loadCatalog()).then(studyWordsOf, () => undefined) : undefined;
      const action = decideResultsAction({ stage, query, data: patientDataIn(texts, hasImage, studyWords), courtesy: !hasImage && texts.length > 0 && texts.every(isCourtesy), pickup: texts.some(asksOtherPersonPickup), ...(menuNumber !== undefined ? { menuNumber } : {}) });
      if (!action) continue;
      deps.log("results_path", { action, stage: stage ?? "NONE" });
      if (action === "SILENT") {
        resultsOnly.add(from);
        continue;
      }
      const textIndices = indices.filter((index) => textOf(index) !== undefined);
      resultsReply.set(from, { action, responder: textIndices.length > 0 ? textIndices[textIndices.length - 1]! : indices[indices.length - 1]!, ...(action === "SWITCH_OFFER" && menuNumber !== undefined ? { option: menuNumber } : {}) });
    }
  }
  // CAMINO 4 «Estudios a domicilio» (src/home-visit.ts, dueño 21-nov): después del texto fijo, los datos del paciente (nombre, edad, servicio, piso, cama, dirección) se agradecen UNA vez y desde ahí
  // silencio en todo lo del domicilio (lo confirma la Dra). Estudios, la foto de la receta o una pregunta siguen el flujo normal (se cotizan o se responden).
  const homeVisitStage = deps.turns?.homeVisitStage;
  const homeThanks = new Map<string, number>();
  const homeSilent = new Set<string>();
  if (homeVisitStage && !routerOn) {
    for (const [from, indices] of perContact) {
      if (atDoor.has(from) || personReply.has(from) || correctionReply.has(from) || resultsReply.has(from) || resultsOnly.has(from) || resultsRouting.has(from)) continue;
      const isText = (index: number) => turns[index]!.kind === "TEXT" && typeof turns[index]!.text === "string";
      const textIndices = indices.filter(isText);
      const homeData = textIndices.filter((index) => looksLikeHomeVisitData(turns[index]!.text!));
      const allText = textIndices.length === indices.length;
      const courtesyOnly = allText && textIndices.length > 0 && textIndices.every((index) => isCourtesy(turns[index]!.text!));
      // Solo interesa un lote hecho de datos del paciente, cortesía o fotos; cualquier pedido propio sigue el flujo normal.
      if (!textIndices.every((index) => looksLikeHomeVisitData(turns[index]!.text!) || isCourtesy(turns[index]!.text!))) continue;
      if (allText && homeData.length === 0 && !courtesyOnly) continue;
      const stage = await homeVisitStage({ from, messageId: turns[indices[0]!]!.messageId, excludeIds: indices.map((index) => turns[index]!.messageId) }).catch(() => undefined);
      if (!stage) continue;
      // Antes de agradecer, una foto sigue su flujo (puede ser la receta: se cotiza).
      if (stage === "ASKED" && !allText) continue;
      if (stage === "THANKED" || courtesyOnly) {
        homeSilent.add(from);
        deps.log("home_visit_path", { action: "SILENT", stage });
        continue;
      }
      homeThanks.set(from, homeData[homeData.length - 1]!);
      deps.log("home_visit_path", { action: "THANKS", stage });
    }
  }
  // Si también pregunta por el HORARIO GENERAL, procesar exclusivamente
  // esa consulta. Nunca entregar al modelo ni al conocimiento el texto privado
  // sobre resultados. Se conserva claim/lease y un solo envío por lote.
  for (const [from, action] of resultsRouting) {
    if (action !== "OFFICE_HOURS") continue;
    const indices = perContact.get(from)!;
    const originalTexts = indices.map((index) => turns[index]!.text ?? "");
    for (const index of indices) turns[index]!.text = index === indices[indices.length - 1] ? "¿Cuál es el horario de atención?" : "";
    traceFor(from)?.add("PRE_LLM", "RESULTS_OFFICE_HOURS_REWRITE", "WARN", "routeResultsMessage detectó OFFICE_HOURS: sobrescribió el texto original por «¿Cuál es el horario de atención?».", { originalTexts });
    deps.log("results_query_filtered", { action: "OFFICE_HOURS" });
  }
  const silenceProducer: TurnProducer = async (ctx) => {
    const done = await ctx.persist("close", (audit, runId, lease) => audit.recordIgnored(runId, "NO_REPLY", lease));
    return done ? { kind: "none" } : { kind: "none" };
  };
  // Los textos del camino 2 salen siempre (ya no dependen del CRM). Con los datos reunidos (THANKS), el caso va además a la cola del CRM si existe: mejor esfuerzo, la respuesta no depende de eso.
  const resultsProducer = (turn: IncomingTurn, action: Exclude<ResultsAction, "SILENT">, option?: number): TurnProducer => async (ctx) => {
    const crm = deps.turns?.crmHandoff;
    if (action === "THANKS" && crm) {
      try {
        await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: ["HUMAN_REQUEST"], label: "RESULTS_READY" }]);
      } catch {
        deps.log("results_crm_submit_failed", {});
      }
    }
    const body = action === "SWITCH_OFFER" ? (option !== undefined ? menuSwitchOffer(option) : undefined) ?? RESULTS_NAME_ASK : resultsReplyBody(action, new Date());
    return { kind: "reply", body, result: "conversation", processingStatus: "COMPLETED", stale: "NONE", signature: RESULTS_SIGNATURES[action] };
  };
  // La persona en la puerta: el texto fijo sale siempre; el aviso al personal va a la cola del CRM si existe (mejor esfuerzo; cuando se conecte el CRM, es una alerta urgente).
  const doorProducer = (turn: IncomingTurn): TurnProducer => async (ctx) => {
    const crm = deps.turns?.crmHandoff;
    if (crm) {
      try {
        await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: ["HUMAN_REQUEST"], label: "AT_DOOR" }]);
      } catch {
        deps.log("at_door_crm_submit_failed", {});
      }
    }
    return { kind: "reply", body: AT_DOOR_MESSAGE, result: "conversation", processingStatus: "COMPLETED", stale: "NONE", signature: "AT_DOOR" };
  };
  const personProducer = (turn: IncomingTurn): TurnProducer => async (ctx) => {
    const crm = deps.turns?.crmHandoff;
    if (crm) {
      try {
        await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: ["HUMAN_REQUEST"] }]);
      } catch {
        deps.log("human_request_crm_submit_failed", {});
      }
    }
    return { kind: "reply", body: HUMAN_REQUEST_MESSAGE, result: "conversation", processingStatus: "COMPLETED", stale: "NONE", signature: HUMAN_REQUEST_SIGNATURE };
  };
  // Corrección de un dato del resultado: el aviso a la Dra va al CRM con la etiqueta de resultados (mejor esfuerzo; el texto fijo sale igual).
  const correctionProducer = (turn: IncomingTurn): TurnProducer => async (ctx) => {
    const crm = deps.turns?.crmHandoff;
    if (crm) {
      try {
        await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: ["HUMAN_REQUEST"], label: "RESULTS_READY" }]);
      } catch {
        deps.log("result_correction_crm_submit_failed", {});
      }
    }
    return { kind: "reply", body: RESULT_CORRECTION_MESSAGE, result: "conversation", processingStatus: "COMPLETED", stale: "NONE", signature: RESULT_CORRECTION_SIGNATURE };
  };
  // Domicilio: el aviso al CRM va AQUÍ, con los datos ya reunidos (dueño, 21-nov: la alarma llega cuando ya mandó sus datos). Mejor esfuerzo.
  const homeThanksProducer = (turn: IncomingTurn): TurnProducer => async (ctx) => {
    const crm = deps.turns?.crmHandoff;
    if (crm) {
      try {
        await crm.submit(ctx, [{ kapsoMessageId: turn.messageId, contactPhone: turn.from, kind: "CONVERSATION", reasons: ["NO_APPROVED_ANSWER"], label: "HOME_VISIT" }]);
      } catch {
        deps.log("home_visit_crm_submit_failed", {});
      }
    }
    return { kind: "reply", body: HOME_VISIT_THANKS, result: "conversation", processingStatus: "COMPLETED", stale: "NONE", signature: HOME_VISIT_SIGNATURE };
  };
  // Un contacto del PILOTO (solo mensajes de texto o audio) también se atiende como lote, aunque traiga un solo mensaje: así su respuesta sale por la misma ruta de un solo envío por lote.
  const pilot = deps.turns?.agentPilot;
  const isPilotBatch = (from: string, indices: readonly number[]) => Boolean(pilot?.isPilot(from) || routerOn) && indices.every((index) => turns[index]!.kind === "TEXT" || turns[index]!.kind === "AUDIO");
  const batched = new Set([...perContact.entries()].filter(([from, indices]) => !resultsOnly.has(from) && !resultsReply.has(from) && !atDoor.has(from) && !personReply.has(from) && !correctionReply.has(from) && !homeThanks.has(from) && !homeSilent.has(from) && (indices.length > 1 || isPilotBatch(from, indices))).map(([from]) => from));

  const claims = new Map<number, ClaimedTurn>();
  // Mensajes que no se reclamaron porque una persona tiene la palabra (pausa humana): no se atienden solos, pero la memoria en sombra los registra como pendientes.
  const pausedIndices = new Set<number>();
  // Exclusión del MISMO lote entregado a la vez (reintento de Kapso, doble entrega): las ejecuciones reclaman en el mismo orden, así que solo UNA gana el primer mensaje de un contacto. La que
  // encuentra un mensaje ya EN CURSO en otra ejecución (no uno terminado) cede el resto de ese contacto: la otra lo atiende todo y responde una sola vez. Sin esto, cada una se llevaría una parte de
  // los mensajes y el paciente recibiría dos respuestas. Un mensaje ya terminado (duplicado de una entrega anterior) NO cede el grupo: los nuevos del mismo lote se siguen atendiendo.
  const yielded = new Map<string, number>();
  for (const index of live) {
    const turn = turns[index]!;
    if (yielded.has(turn.from)) {
      yielded.set(turn.from, yielded.get(turn.from)! + 1);
      reports[index] = { messageId: turn.messageId, result: "ignored" };
      continue;
    }
    try {
      const begun = await beginTurn(refOf(turn), deps);
      if ("ended" in begun) {
        reports[index] = { messageId: turn.messageId, result: begun.ended };
        if (begun.inFlight) yielded.set(turn.from, 0);
        if (begun.paused) pausedIndices.add(index);
      } else claims.set(index, begun.claimed);
    } catch {
      deps.log("turn_failed", { stage: "claim", kind: turn.kind });
      reports[index] = { messageId: turn.messageId, result: "ignored" };
    }
  }

  for (const [from, skipped] of yielded) if (skipped > 0) deps.log("turn_batch_yield", { phone: maskPhone(from), skipped });

  // Memoria estructurada en SOMBRA (memoria del agente): por contacto, las peticiones de los mensajes que ESTA ejecución reclamó y, aparte, las de los que esperan por la pausa humana. Solo observa: no espera,
  // no toma leases y no cambia nada de lo que sigue. El texto solo se usa para clasificar y no se guarda.
  const convState = deps.turns?.convState;
  if (convState) {
    for (const [from, indices] of perContact) {
      const observe = (selected: number[]) => selected.map((index) => ({ messageId: turns[index]!.messageId, kind: turns[index]!.kind === "AUDIO" || turns[index]!.kind === "IMAGE" || turns[index]!.kind === "OTHER" ? turns[index]!.kind as "AUDIO" | "IMAGE" | "OTHER" : "TEXT" as const, ...(turns[index]!.text !== undefined ? { text: turns[index]!.text } : {}), ...(turns[index]!.timestamp !== undefined ? { timestamp: turns[index]!.timestamp } : {}) }));
      const claimed = indices.filter((index) => claims.has(index));
      const waiting = indices.filter((index) => pausedIndices.has(index));
      if (claimed.length > 0) convState?.patientBatch({ from, turns: observe(claimed) });
      if (waiting.length > 0) convState?.patientBatch({ from, turns: observe(waiting), paused: true });
    }
  }

  const forget = (source: IncomingTurn) => {
    if (deps.turns?.attention && source.kind === "TEXT" && source.text) deps.turns.attention.repeats.forget(source.from, source.text);
  };
  const work: Promise<void>[] = [];
  for (const index of live) {
    const claimed = claims.get(index);
    if (!claimed || batched.has(turns[index]!.from)) continue;
    work.push((async () => {
      // Un audio se escucha (transcribe) antes de atender el mensaje.
      await resolveFor([index]);
      const turn = turns[index]!;
      try {
        const results = resultsReply.get(turn.from);
        const door = atDoor.get(turn.from);
        const home = homeThanks.get(turn.from);
        const person = personReply.get(turn.from);
        const correction = correctionReply.get(turn.from);
        const base = door !== undefined ? (door === index ? doorProducer(turn) : silenceProducer) : person !== undefined ? (person === index ? personProducer(turn) : silenceProducer) : correction !== undefined ? (correction === index ? correctionProducer(turn) : silenceProducer) : home !== undefined ? (home === index ? homeThanksProducer(turn) : silenceProducer) : homeSilent.has(turn.from) ? silenceProducer : results ? (results.responder === index ? resultsProducer(turn, results.action, results.option) : silenceProducer) : resultsOnly.has(turn.from) ? silenceProducer : producerFor(turn, deps)!;
        // Una foto que se atiende SOLA y que no se pudo cotizar espera un rato a que llegue el texto del paciente (ver src/photo-context-wait.ts); sin la configuración, responde de inmediato.
        const photoWait = deps.turns?.photoContextWait;
        const producer = turn.kind === "IMAGE" && !atDoor.has(turn.from) && !personReply.has(turn.from) && !correctionReply.has(turn.from) && !homeSilent.has(turn.from) && !resultsReply.has(turn.from) && !resultsOnly.has(turn.from) && photoWait ? withPhotoContextWait(base, turn.from, { ...photoWait, contactKeyFor: deps.turns!.contactKeyFor, log: deps.log, ...(turn.timestamp !== undefined ? { writtenAt: turn.timestamp } : {}) }) : base;
        const result = await claimed.run(producer);
        reports[index] = { messageId: turn.messageId, result };
        if (resultsOnly.has(turn.from)) deps.log("results_query_silenced", { kind: "RESULTS_ONLY", sent: false });
        // Un mensaje que no llegó a buen término (falla técnica, respuesta retenida) se puede repetir y debe procesarse.
        if (result === "ignored" || result === "technical_issue") forget(turn);
      } catch {
        forget(turn);
        deps.log("turn_failed", { stage: "run", kind: turn.kind });
        reports[index] = { messageId: turn.messageId, result: "ignored" };
      }
    })());
  }
  // Un contacto con varios mensajes espera a que TODOS sus audios estén escuchados antes de que el agente le responda (una sola respuesta coherente, en el orden en que escribió).
  for (const from of batched) {
    work.push((async () => {
      await resolveFor(perContact.get(from)!);
      await processContactBatch(perContact.get(from)!, turns, claims, reports, deps, forget, traceFor(from));
    })());
  }
  await Promise.all(work);
  // Las escrituras de la memoria en sombra terminan (acotadas, nunca lanzan) antes de que la función termine.
  await convState?.flush();
  if (tracesByPhone.size > 0) {
    for (const [from, indices] of perContact) {
      if (atDoor.has(from)) traceFor(from)?.add("PRE_LLM", "AT_DOOR_INTERCEPTED", "INFO", "Interceptado por regla at_door (puerta cerrada) antes del LLM.");
      if (personReply.has(from)) traceFor(from)?.add("PRE_LLM", "HUMAN_REQUEST_ACK", "INFO", "Interceptado por regla human-request (texto fijo) antes del LLM.");
      if (personSilent.has(from)) traceFor(from)?.add("PRE_LLM", "HUMAN_REQUEST_SILENT", "DROP", "Silenciado por waitingForPerson antes del LLM.");
      if (correctionReply.has(from)) traceFor(from)?.add("PRE_LLM", "RESULT_CORRECTION_ACK", "INFO", "Interceptado por regla result-correction antes del LLM.");
      if (correctionSilent.has(from)) traceFor(from)?.add("PRE_LLM", "RESULT_CORRECTION_SILENT", "DROP", "Silenciado por correctionAcked antes del LLM.");
      if (resultsReply.has(from)) traceFor(from)?.add("PRE_LLM", "RESULTS_PATH_INTERCEPTED", "INFO", `Interceptado por results-silence (${resultsReply.get(from)!.action}) antes del LLM.`);
      if (resultsOnly.has(from) && !personSilent.has(from) && !correctionSilent.has(from)) traceFor(from)?.add("PRE_LLM", "RESULTS_SILENCED", "DROP", "Silenciado por results-silence antes del LLM.");
      if (homeThanks.has(from)) traceFor(from)?.add("PRE_LLM", "HOME_VISIT_THANKS", "INFO", "Interceptado por home-visit (gracias) antes del LLM.");
      if (homeSilent.has(from)) traceFor(from)?.add("PRE_LLM", "HOME_VISIT_SILENT", "DROP", "Silenciado por home-visit (ya agradecido) antes del LLM.");
      if (indices.some((index) => pausedIndices.has(index))) traceFor(from)?.add("PRE_LLM", "HUMAN_PAUSED", "DROP", "Contacto en pausa humana (recepción atiende); el agente no responde.");
    }
    await Promise.all([...tracesByPhone.values()].map((t) => t.flush())).catch(() => undefined);
  }
  return reports;
}

// Etapas de `persist` que dejan el rastro de las versiones aprobadas usadas en una respuesta (conocimiento, preparación y datos por estudio de la cotización): en un lote se escriben en la
// corrida que envía el mensaje combinado.
const BATCH_TRACE_STAGES: ReadonlySet<string> = new Set(["knowledge", "quote_preparation", "quote_study_details"]);

// Atiende los mensajes de UN contacto que llegaron juntos (ya reclamados) como una sola solicitud con una sola respuesta.
async function processContactBatch(
  indices: number[],
  turns: IncomingTurn[],
  claims: Map<number, ClaimedTurn>,
  reports: TurnReport[],
  deps: QuoteDeps,
  forget: (source: IncomingTurn) => void,
  contactTrace?: TraceCollector
): Promise<void> {
  // Solo participan los mensajes que ESTA ejecución reclamó: un duplicado (ya atendido) o un claim fallido no se vuelve a leer ni se une a nada. Así un texto no se pierde ni se repite
  // aunque el último mensaje del lote no se haya podido reclamar.
  const mine = indices.filter((index) => claims.has(index));
  const contactTurns = mine.map((index) => turns[index]!);
  const indexOf = new Map(contactTurns.map((turn, position) => [turn, mine[position]!] as const));
  // Con sesiones de cotización cada texto conserva su clasificación (un texto médico o de información no debe tragarse los estudios que se escribieron al lado) y todos alimentan la MISMA
  // sesión; sin sesiones, los textos seguidos se leen como uno solo.
  const sessions = Boolean(deps.turns?.quoteSessions && deps.turns.handlers?.text);
  let units = mergeContactTurns(contactTurns, () => sessions);
  // Nombres de estudios partidos entre mensajes contiguos («hemograma» + «completo»): se reconstruyen ANTES de interpretar, con la regla estricta de text-fragments.ts (nunca se unen intenciones distintas).
  // Se usa el mismo catálogo con el que se interpretan los textos; si no se puede leer, no se une nada.
  const textUnits = units.length;
  if (sessions && units.length > 1) {
    const quoteSessions = deps.turns!.quoteSessions!;
    units = await joinStudyFragments(units, () => (quoteSessions.catalogForText ?? deps.loadCatalog)());
  }
  // Motor global de lotes (PLUSMEDIK_BATCH_ENGINE, apagado por defecto): solo con sesiones de cotización y al menos un texto en el lote. Apagado, nada de lo que sigue cambia.
  const engine = sessions && contactTurns.some((turn) => turn.kind === "TEXT" && typeof turn.text === "string") ? deps.turns?.batchEngine?.mode : undefined;
  deps.log("turn_batch", { phone: maskPhone(turns[indices[0]!]!.from), messages: indices.length, claimed: mine.length, requests: units.length, textsMerged: contactTurns.length - textUnits, ...(textUnits !== units.length ? { fragmentsJoined: textUnits - units.length } : {}), ...(engine ? { engine } : {}) });

  const runnable: Array<{ unit: BatchUnit; index: number; claimed: ClaimedTurn; produce: TurnProducer }> = [];
  const quiet: Promise<void>[] = [];
  for (const unit of units) {
    const lead = unit.members[unit.members.length - 1]!;
    for (const member of unit.members) {
      if (member === lead) continue;
      // Su contenido ya viaja dentro del texto unido: solo se deja constancia (deduplicación) y se cierra sin respuesta.
      const index = indexOf.get(member)!;
      reports[index] = { messageId: member.messageId, result: "ignored" };
      quiet.push(claims.get(index)!.skip().catch(() => undefined));
    }
    const index = indexOf.get(lead)!;
    const produce = producerFor(unit.turn, deps);
    if (produce) runnable.push({ unit, index, claimed: claims.get(index)!, produce });
  }

  if (runnable.length > 0) {
    const responder = runnable[runnable.length - 1]!;
    const drafts = runnable.slice(0, -1);
    let included: boolean[] = [];
    // Modo sombra: el motor nuevo necesita leer la solicitud abierta TAL COMO ESTABA antes de este lote. La base cuenta como «pendientes» los turnos anteriores aún en proceso, así que la lectura se hace al
    // empezar el PRIMER turno del lote (el de menor número; los demás esperan a que termine la lectura) y después de que los miembros ya unidos hayan cerrado. De paso se anota lo que produjo cada foto.
    // Ninguno de los dos pasos cambia lo que el turno produce.
    const photoResults: Produced[] = [];
    let shadowRead: Awaited<ReturnType<typeof shadowBefore>> = { state: "skipped", reason: "UNAVAILABLE" };
    if (engine === "shadow") {
      let release!: () => void;
      const read = new Promise<void>((resolve) => (release = resolve));
      runnable.forEach((item, position) => {
        const inner = item.produce;
        item.produce = async (ctx) => {
          if (position === 0) {
            try {
              await Promise.all(quiet);
              shadowRead = await shadowBefore({ ctx, deps, config: deps.turns!.quoteSessions!, contactTurns });
            } finally {
              release();
            }
          } else {
            await read;
          }
          const result = await inner(ctx);
          if (item.unit.turn.kind === "IMAGE") photoResults.push(result);
          return result;
        };
      });
    }
    // El último turno es el que responde: hace su trabajo y, además, integra lo que produjeron los anteriores (que no reservan ni envían nada por su cuenta).
    const legacy: TurnProducer = drafts.length === 0
      ? responder.produce
      : async (ctx) => {
          const own = deferClosing(ctx);
          contactTrace?.add("PRE_LLM", "MIXED_BATCH_START", "INFO", `Lote mixto (${contactTurns.map((t) => t.kind).join(" + ")}); absorbiendo ${drafts.length} turno(s) previo(s) antes de responder.`, {
            kinds: contactTurns.map((t) => t.kind),
            draftsCount: drafts.length,
            responderKind: responder.unit.turn.kind
          });
          // Primero los demás mensajes del lote (en paralelo entre sí) y DESPUÉS el que responde: con sesiones de cotización, «listo» debe encontrar la solicitud ya abierta y sin turnos anteriores en proceso.
          // Si empezara a la vez, podría leer la sesión antes de que la primera foto la abra y contestar «todavía no tengo estudios anotados».
          const absorbed = await Promise.all(drafts.map((draft) => draft.claimed.absorb(draft.produce, ctx, BATCH_TRACE_STAGES)));
          contactTrace?.add("TOOLS", "MIXED_BATCH_DRAFTS_DONE", "INFO", `Turno(s) previo(s) completados (${absorbed.map((a) => a.kind).join(", ")}).`, {
            absorbed: absorbed.map((a) => ({ kind: a.kind, ...(a.kind === "reply" ? { result: a.result, bodyLength: a.body.length } : {}) }))
          });
          // Red de seguridad: si el trabajo del último turno se rompe, lo de los demás no se pierde.
          const last = await responder.produce(own.ctx).catch((err): Produced => {
            contactTrace?.add("ERROR", "MIXED_BATCH_RESPONDER_ERROR", "ERROR", `Error en último turno del lote mixto: ${err instanceof Error ? err.message : String(err)}`);
            deps.log("turn_failed", { stage: "batch_responder", kind: responder.unit.turn.kind });
            return { kind: "none" };
          });
          const settled = [...absorbed, last];
          const merged = mergeProduced(settled);
          included = merged.included;
          contactTrace?.add("DELIVERY", "MIXED_BATCH_MERGED", "INFO", `Lote mixto resuelto (kind=${merged.produced.kind}).`, {
            kind: merged.produced.kind,
            ...(merged.produced.kind === "reply" ? { result: merged.produced.result, bodyLength: merged.produced.body.length } : {})
          });
          // Nada que enviar: la corrida del último turno se cierra como habría hecho por su cuenta. Si hay algo que enviar, ese cierre se omite (la corrida termina con el envío).
          if (merged.produced.kind === "none") await own.flush();
          return merged.produced;
        };
    let produce: TurnProducer = legacy;
    const from = contactTurns[0]!.from;
    if (engine === "shadow") {
      // La ruta de siempre responde y escribe EXACTAMENTE como hoy. El motor nuevo solo decide en paralelo (sin ejecutar ni enviar nada) y deja una línea de registro con códigos.
      const quoteSessions = deps.turns!.quoteSessions!;
      produce = async (ctx) => {
        const produced = await legacy(ctx);
        shadowAfter({ before: shadowRead, deps, config: quoteSessions, from, messages: contactTurns.length, photos: photoResults.map((result) => photoOutcomeOf(result)), current: produced });
        return produced;
      };
    } else if (engine === "on") {
      const quoteSessions = deps.turns!.quoteSessions!;
      const handlers = deps.turns!.handlers!;
      type Item = (typeof runnable)[number];
      const isText = (item: Item) => item.unit.turn.kind === "TEXT";
      const textTurns = contactTurns.filter((turn) => turn.kind === "TEXT" && typeof turn.text === "string");
      const textItems = runnable.filter(isText);
      const hasPhotos = runnable.some((item) => item.unit.turn.kind === "IMAGE");
      const instantPhotos = deps.turns?.instantPhotoQuotes === true;
      const technicalFailure: Produced = { kind: "reply", body: TECHNICAL_ISSUE_MESSAGE, result: "technical_issue", processingStatus: "FAILED", stale: "NEWER_TURN" };
      produce = async (ctx) => {
        // 0. Respaldo: si el motor ni siquiera puede entender y decidir este lote (catálogo, comprensión o política), el lote sigue COMPLETO por la ruta de siempre, que todavía no ha tocado nada.
        const verdict = await engineCanDecide({ deps, config: quoteSessions, contactTurns });
        if (!verdict.ok) {
          deps.log("batch_engine_fallback_used", { messages: contactTurns.length });
          return legacy(ctx);
        }
        // Una cancelación junto con fotos: de la posición de cada foto respecto a la cancelación depende cuáles sobreviven, y las fotos ya están anotadas antes de que el motor lea. Ese orden no se puede
        // reconstruir con seguridad desde aquí, así que el lote sigue por la ruta de siempre (no se descarta ni se conserva nada por suposición).
        if (verdict.cancelled && hasPhotos) {
          deps.log("batch_engine_skipped", { reason: "CANCEL_WITH_PHOTOS", messages: contactTurns.length });
          return legacy(ctx);
        }
        const own = deferClosing(ctx);
        const results = new Map<Item, Produced>();
        // 1. Fotos y otros tipos de mensaje: el trabajo de siempre (cada uno con su propio lease: análisis, evidencia, deduplicación, sesión; no reservan ni envían). Si el último mensaje no es texto, ese turno
        //    hace aquí su propio trabajo y es el que luego responde.
        const otherDrafts = runnable.filter((item) => !isText(item) && item !== responder);
        const absorbedOthers = await Promise.all(otherDrafts.map((item) => item.claimed.absorb(item.produce, ctx, BATCH_TRACE_STAGES)));
        otherDrafts.forEach((item, position) => results.set(item, absorbedOthers[position]!));
        if (!isText(responder)) {
          results.set(responder, await responder.produce(own.ctx).catch((): Produced => {
            deps.log("turn_failed", { stage: "batch_responder", kind: responder.unit.turn.kind });
            return { kind: "none" };
          }));
        }
        await Promise.all(quiet);

        // 2. Memoria conversacional: los textos del paciente se guardan antes de responder, como siempre (idempotente por mensaje).
        const memory = deps.turns?.memory;
        if (memory) {
          await Promise.all(textTurns.map(async (turn) => {
            const contactKey = deps.turns!.contactKeyFor(turn.from);
            if (contactKey) await memory.rememberPatient({ contactKey, messageId: turn.messageId, text: turn.text!, ...(turn.timestamp ? { at: new Date(turn.timestamp * 1000) } : {}) });
          }));
        }

        // 3. El texto del lote se anota desde el turno de texto MÁS RECIENTE (`host`) y los demás textos se reclaman y se cierran sin respuesta: la base cuenta como «pendientes» los turnos anteriores aún en
        //    proceso. Si el último mensaje del lote es ese texto, el mismo turno lo hace todo. Si es una foto (u otro tipo), el texto lo anota el `host` —que ya no tiene otro ítem— y el turno que responde,
        //    el último, que sí ve todo lo anotado (fotos incluidas), cierra la solicitud y cotiza.
        const host = textItems[textItems.length - 1]!;
        await Promise.all(textItems.filter((item) => item !== host).map((item) => item.claimed.skip().catch(() => undefined)));
        const photos = runnable.filter((item) => item.unit.turn.kind === "IMAGE").map((item) => photoOutcomeOf(results.get(item)!));
        const handle = (turn: IncomingTurn) => conversationProducer(turn, (t, c) => handlers.text!.call(handlers, t, c), deps)(own.ctx);
        const run = (extra: { recordCtx?: TurnContext; beforeClose?: () => Promise<void> }) =>
          engineReply({ ctx: own.ctx, deps, config: quoteSessions, from, texts: textTurns, contactTurns, photos, handle, ...extra }).catch((): Produced => technicalFailure);
        const engineProduced = host === responder
          ? await run({})
          : await host.claimed.absorb(async (hostCtx) => {
              // El turno del `host` termina (queda cerrado sin envío propio) en cuanto anotó, o al terminar si el motor no llegó a anotar.
              let settled: Promise<void> | undefined;
              const settle = () => (settled ??= hostCtx.persist("fold", (audit, runId, lease) => (audit.foldTurn ? audit.foldTurn(runId, lease) : audit.recordIgnored(runId, "NO_REPLY", lease))).then(() => undefined));
              try {
                return await run({ recordCtx: hostCtx, beforeClose: settle });
              } finally {
                await settle();
              }
            }, ctx, BATCH_TRACE_STAGES);

        // 4. Lo que dejaron las fotos ya está en la sesión y en los avisos del motor; los otros tipos de mensaje (audios, documentos...) se integran con su aviso de siempre.
        const rest = runnable.map((item, position) => ({ item, position })).filter(({ item }) => item.unit.turn.kind === "OTHER");
        // D1: con las fotos instantáneas, la respuesta de cada foto (cotización o aviso de que no se pudo cotizar) también va en el mensaje del lote, antes de la respuesta al texto. Se unen con la misma
        //     regla de siempre (mergeProduced: una cotización jamás se recorta ni se descarta por obsoleta). El «¿en qué puedo ayudarte? / envía tu receta» genérico del texto se descarta si hay algo concreto.
        const photoReplies = runnable
          .filter((item) => item.unit.turn.kind === "IMAGE")
          .flatMap((item) => { const reply = instantPhotoReply(results.get(item), instantPhotos); return reply ? [reply] : []; });
        const engineMessage: Produced = engineProduced.kind === "reply" && GENERIC_PROMPTS.has(engineProduced.body) ? { ...engineProduced, generic: true } : engineProduced;
        const merged = mergeProduced([...rest.map(({ item }) => results.get(item)!), ...photoReplies, engineMessage]);
        included = runnable.map((item) => item.unit.turn.kind !== "OTHER");
        rest.forEach(({ position }, index) => { if (merged.included[index]) included[position] = true; });
        if (merged.produced.kind === "none") await own.flush();
        return merged.produced;
      };
    }

    // ROUTER LLM-FIRST (Fase 1, PLUSMEDIK_INTENT_ROUTER=on): sin filtros ni atajos por palabras clave; todo texto pasa directo por el modelo router y sus ramas modulares.
    const routerConfig = deps.turns?.intentRouter;
    if (routerConfig?.mode === "on" && contactTurns.length > 0 && contactTurns.every((turn) => turn.kind === "TEXT" && typeof turn.text === "string")) {
      const crm = deps.turns?.crmHandoff;
      const leadId = responder.unit.turn.messageId;
      const REASONS = { HUMAN_REQUEST: "HUMAN_REQUEST", MEDICAL: "MEDICAL_QUERY", OUT_OF_SCOPE: "NO_APPROVED_ANSWER", ALLIED_LAB: "HUMAN_REQUEST", HOME_VISIT: "NO_APPROVED_ANSWER", STUDY_TO_CONFIRM: "UNRESOLVED_TEXT" } as const;
      const LABELS: Partial<Record<keyof typeof REASONS, "ALLIED_LAB" | "HOME_VISIT" | "STUDY_TO_CONFIRM">> = { ALLIED_LAB: "ALLIED_LAB", HOME_VISIT: "HOME_VISIT", STUDY_TO_CONFIRM: "STUDY_TO_CONFIRM" };
      produce = async (ctx) => {
        const closeSilent = async (): Promise<Produced> => {
          await ctx.persist("close", (audit, runId, lease) => audit.recordIgnored(runId, "NO_REPLY", lease)).catch(() => undefined);
          return { kind: "none" };
        };
        const contactKey = deps.turns?.contactKeyFor(from);
        // FOTO EN CURSO: si una foto del mismo contacto se está leyendo, el texto espera para no responder duplicado.
        const photoInProgress = deps.turns?.photoInProgress;
        const firstWrittenAt = contactTurns.reduce<number | undefined>((earliest, turn) => (turn.timestamp !== undefined && (earliest === undefined || turn.timestamp < earliest) ? turn.timestamp : earliest), undefined);
        let photoJustAnswered = false;
        if (photoInProgress && contactKey && firstWrittenAt !== undefined) {
          const outcome = await waitForPhotoInProgress(photoInProgress, contactKey, firstWrittenAt * 1000).catch((): PhotoWaitOutcome => ({ kind: "NO_PHOTO" }));
          if (outcome.kind !== "NO_PHOTO") deps.log("photo_in_progress", { outcome: outcome.kind, waitedMs: outcome.waitedMs, ...(outcome.kind === "PHOTO_DONE" ? { answered: outcome.answered } : {}) });
          if (outcome.kind === "PHOTO_DONE" && outcome.answered) {
            photoJustAnswered = true;
            if (photoInProgress.onlyAsksWhatThePhotoAnswers && contactTurns.every((turn) => photoInProgress.onlyAsksWhatThePhotoAnswers!(turn.text!))) {
              await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
              included = runnable.map(() => true);
              contactTrace?.add("DELIVERY", "PHOTO_IN_PROGRESS_SILENT", "DROP", "Foto en curso ya respondió lo que preguntaba el texto; se cierra en silencio.", { waitedMs: outcome.waitedMs });
              deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
              return closeSilent();
            }
          }
        }
        const rawTexts = contactTurns.map((t) => t.text!);
        const greetingWait = deps.turns?.greetingWait;
        const replyDefer = deps.turns?.replyDefer;
        const lastWrittenAt = contactTurns.reduce<number | undefined>((latest, turn) => (turn.timestamp !== undefined && (latest === undefined || turn.timestamp > latest) ? turn.timestamp : latest), undefined);

        // VENTANA DE ASENTAMIENTO (debounce): si el cliente está mandando 2+ mensajes seguidos con pocos segundos de diferencia,
        // esperamos brevemente antes de gastar LLM y cedemos en silencio si ya entró un turno más nuevo (Supabase o Kapso).
        const settleMs = routerConfig.settleMs ?? 0;
        if (settleMs > 0 && ((greetingWait && ctx.seq !== undefined && contactKey) || (replyDefer && lastWrittenAt !== undefined))) {
          const sleep = greetingWait?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
          const pollMs = Math.min(1000, settleMs);
          let waited = 0;
          while (waited < settleMs) {
            const step = Math.min(pollMs, settleMs - waited);
            await sleep(step);
            waited += step;
            if (greetingWait && ctx.seq !== undefined && contactKey && (await greetingWait.newerTurn(contactKey, ctx.seq).catch(() => false))) {
              await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
              included = runnable.map(() => true);
              contactTrace?.add("PRE_LLM", "ROUTER_SETTLE_SUPERSEDED", "DROP", `Llegó un mensaje más nuevo durante la espera (${waited} ms); este turno cede para responder todo junto.`, { waitedMs: waited });
              return closeSilent();
            }
          }
          if (replyDefer && lastWrittenAt !== undefined && (await replyDefer.pendingInbound(from, lastWrittenAt).catch(() => false))) {
            await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
            included = runnable.map(() => true);
            contactTrace?.add("PRE_LLM", "ROUTER_SETTLE_KAPSO_PENDING", "DROP", "Kapso retiene un mensaje más nuevo del paciente; este turno cede para responder todo junto.", { waitedMs: waited });
            return closeSilent();
          }
        }

        const recent = routerConfig.context.recent && contactKey
          ? await routerConfig.context.recent({ from, messageId: leadId, contactKey, excludeIds: contactTurns.map((t) => t.messageId) }).catch(() => [])
          : [];
        const now = new Date();
        const mergedInput = mergeUnansweredTexts(rawTexts, recent, now);
        const texts = mergedInput.texts;
        if (mergedInput.mergedCount > 0) {
          contactTrace?.add("PRE_LLM", "ROUTER_MERGED_UNANSWERED", "INFO", `Se fusionaron ${mergedInput.mergedCount} mensaje(s) previos sin respuesta con el turno actual.`, {
            mergedCount: mergedInput.mergedCount,
            texts
          });
        }
        const routing = await classifyIntents({
          client: routerConfig.client,
          input: { texts, recent },
          ...(contactTrace ? { trace: contactTrace } : {})
        });
        // Blindaje ante caída/timeout/JSON roto del modelo: cerramos en silencio sin marcar como atendido para que recepción lo vea y nunca mandemos una respuesta rota.
        if (routing.modelDown) {
          await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
          included = runnable.map(() => true);
          contactTrace?.add("ERROR", "ROUTER_MODEL_DOWN_SILENT", "ERROR", `Fallo técnico del router (${routing.error ?? "UNKNOWN"}); se cierra en silencio sin marcar atendido.`);
          return closeSilent();
        }
        // Si la foto recién terminó de responder y el texto que llegó mientras tanto solo pedía cotizar la receta (sin estudios nuevos ni otra pregunta), no pedimos otra vez la foto.
        if (
          photoJustAnswered &&
          routing.intents.every(
            (i) =>
              (i.intent === "QUOTE_STUDIES" && i.subAction === "ASK_HOW_TO_QUOTE" && i.studies.length === 0) ||
              i.intent === "COURTESY_ACK" ||
              i.intent === "GREETING_MENU"
          )
        ) {
          await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
          included = runnable.map(() => true);
          contactTrace?.add("POST_PLAN", "ROUTER_PHOTO_ALREADY_ANSWERED", "DROP", "La foto recién cotizó la receta; el texto que pedía cotizarla se cierra en silencio sin pedir foto de nuevo.", {
            intents: routing.intents.map((i) => `${i.intent}:${i.subAction}`)
          });
          deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
          return closeSilent();
        }
        const tools = buildAgentTools(routerConfig.context, contactKey);
        const routed = await executeRoutedIntents(routing, {
          texts,
          recent,
          now,
          tools,
          capabilities: { handoff: crm !== undefined, quote: routerConfig.context.capabilities?.quote ?? true },
          client: routerConfig.client,
          ...(crm ? { handoff: async (reason: keyof typeof REASONS) => (await crm.submit(ctx, [{ kapsoMessageId: leadId, contactPhone: from, kind: "CONVERSATION", reasons: [REASONS[reason]], ...(LABELS[reason] ? { label: LABELS[reason] } : {}) }]))[0]?.state === "REGISTERED" } : {}),
          ...(contactTrace ? { trace: contactTrace } : {})
        });
        await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
        included = runnable.map(() => true);
        if (routed.silent) {
          contactTrace?.add("DELIVERY", "ROUTER_SILENT", "INFO", "Turno cerrado en silencio por el router.");
          deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
          return closeSilent();
        }
        // MENÚ del saludo: espera breve por si el paciente sigue escribiendo su pedido justo después de decir «hola».
        if (routed.menu && greetingWait && greetingWait.waitMs > 0 && ctx.seq !== undefined && contactKey) {
          const sleep = greetingWait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
          const pollMs = greetingWait.pollMs ?? 3000;
          let waited = 0;
          while (waited < greetingWait.waitMs) {
            const step = Math.min(pollMs, greetingWait.waitMs - waited);
            await sleep(step);
            waited += step;
            if (await greetingWait.newerTurn(contactKey, ctx.seq).catch(() => false)) {
              contactTrace?.add("DELIVERY", "ROUTER_MENU_SKIPPED", "DROP", "Paciente siguió escribiendo tras el saludo; menú cancelado.", { waitedMs: waited });
              deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
              return closeSilent();
            }
          }
          const greetedAt = contactTurns.at(-1)?.timestamp;
          if (greetingWait.pendingInbound && greetedAt !== undefined && (await greetingWait.pendingInbound(from, greetedAt).catch(() => false))) {
            contactTrace?.add("DELIVERY", "ROUTER_MENU_SKIPPED_KAPSO", "DROP", "Kapso retiene mensaje nuevo tras el saludo; menú cancelado.", { waitedMs: waited });
            deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
            return closeSilent();
          }
        }
        // Si mientras el modelo pensaba llegó otro mensaje del paciente (Supabase o Kapso), no respondemos a medias: el turno más nuevo responderá todo junto.
        if (!routed.menu && greetingWait && ctx.seq !== undefined && contactKey && (await greetingWait.newerTurn(contactKey, ctx.seq).catch(() => false))) {
          contactTrace?.add("DELIVERY", "ROUTER_SUPERSEDED_AFTER_LLM", "DROP", "Llegó un mensaje más nuevo mientras el router respondía; se cede al siguiente turno.");
          return closeSilent();
        }
        if (!routed.menu && replyDefer && lastWrittenAt !== undefined && (await replyDefer.pendingInbound(from, lastWrittenAt).catch(() => false))) {
          contactTrace?.add("DELIVERY", "REPLY_DEFERRED_KAPSO", "DROP", "Respuesta descartada porque Kapso tiene mensajes nuevos retenidos.", { lastWrittenAt });
          return closeSilent();
        }
        if (routed.quotedStudyIds.length > 0) {
          deps.turns?.convState?.artifact({ from, key: leadId, kind: "QUOTE", studyIds: routed.quotedStudyIds });
        }
        let body = routed.body;
        if (routed.result === "quoted" && routed.quotedStudyIds.length > 0 && deps.quotePreparations) {
          try {
            body = await deps.quotePreparations(body, routed.quotedStudyIds, await deps.loadCatalog(), ctx);
          } catch {
            deps.log("quote_preparation_skipped", { reason: "APPEND_FAILED" });
          }
        }
        if (routed.result === "quoted") body = chatQuote(body);
        contactTrace?.add("DELIVERY", "ROUTER_REPLY_READY", "INFO", `Respuesta del router lista (${routed.result}, ${body.length} chars).`, { result: routed.result, body, quotedStudyIds: routed.quotedStudyIds });
        return {
          kind: "reply",
          body,
          result: routed.result,
          processingStatus: "COMPLETED",
          stale: "NONE",
          ...(routed.signature ? { signature: routed.signature } : {}),
          quality: routed.result === "quoted" ? "QUOTE" : "ANSWER"
        };
      };
    }

    // PILOTO del nuevo agente: solo para un contacto de su lista y un lote de TEXTO. Intenta producir la respuesta con el núcleo conversacional; si no puede o no debe (interruptor apagado o ilegible, modelo caído,
    // verificación fallida, derivación no completada, plazo vencido), el lote sigue COMPLETO por la ruta de siempre, que todavía no ha tocado nada. Si responde, los demás mensajes del lote se cierran sin
    // respuesta y el envío lo hace la misma reserva de siempre (un solo envío por lote).
    const pilot = deps.turns?.agentPilot;
    if (routerConfig?.mode !== "on" && pilot?.isPilot(from) && contactTurns.length > 0 && contactTurns.every((turn) => turn.kind === "TEXT" && typeof turn.text === "string")) {
      // Respaldo EXACTO de siempre: un contacto con UN solo mensaje seguía la ruta individual (no la del lote ni la del motor de lotes); con varios, la del lote, que es la que ya seguía.
      const routine = contactTurns.length === 1 && drafts.length === 0 ? responder.produce : produce;
      const crm = deps.turns?.crmHandoff;
      const leadId = responder.unit.turn.messageId;
      const REASONS = { HUMAN_REQUEST: "HUMAN_REQUEST", MEDICAL: "MEDICAL_QUERY", OUT_OF_SCOPE: "NO_APPROVED_ANSWER", ALLIED_LAB: "HUMAN_REQUEST", HOME_VISIT: "NO_APPROVED_ANSWER", STUDY_TO_CONFIRM: "UNRESOLVED_TEXT" } as const;
      // Convenio/aliado y domicilio se guardan con un motivo ya permitido de la cola, pero viajan al CRM con su propia etiqueta (encabeza failureReason).
      const LABELS: Partial<Record<keyof typeof REASONS, "ALLIED_LAB" | "HOME_VISIT" | "STUDY_TO_CONFIRM">> = { ALLIED_LAB: "ALLIED_LAB", HOME_VISIT: "HOME_VISIT", STUDY_TO_CONFIRM: "STUDY_TO_CONFIRM" };
      produce = async (ctx) => {
        // Un silencio del agente CIERRA su corrida («sin respuesta»), como todo productor que devuelve «none»: antes quedaba «en proceso» para siempre (revisión 21-nov: menú saltado, convenio).
        const closeSilent = async (): Promise<Produced> => {
          await ctx.persist("close", (audit, runId, lease) => audit.recordIgnored(runId, "NO_REPLY", lease)).catch(() => undefined);
          return { kind: "none" };
        };
        // El número del menú se cruzó con una respuesta que ya lo atiende (el paciente la recibió justo después de escribirlo): no se repite. Se cierra como un silencio atendido.
        if (contactTurns.length === 1 && contactTurns[0]!.menuAlreadyAnswered) {
          await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
          included = runnable.map(() => true);
          contactTrace?.add("DELIVERY", "MENU_CROSSED_SILENT", "DROP", "El número del menú ya fue atendido por una respuesta reciente; se cierra en silencio.");
          deps.log("agent_menu", { event: "CROSSED_SILENT" });
          deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
          return closeSilent();
        }
        // FOTO EN CURSO (05-dic, src/photo-in-progress.ts): si una foto de este contacto todavía se está leyendo, el texto la espera. Si la foto ya respondió y el texto solo pedía eso («1», «¿cuánto sale?»,
        // «¿realizan?», «gracias»), no se repite; si pregunta otra cosa, el agente responde con la respuesta de la foto ya en el historial.
        const photoInProgress = deps.turns?.photoInProgress;
        const ownKey = deps.turns?.contactKeyFor(from);
        const firstWrittenAt = contactTurns.reduce<number | undefined>((earliest, turn) => (turn.timestamp !== undefined && (earliest === undefined || turn.timestamp < earliest) ? turn.timestamp : earliest), undefined);
        if (photoInProgress && ownKey && firstWrittenAt !== undefined) {
          const outcome = await waitForPhotoInProgress(photoInProgress, ownKey, firstWrittenAt * 1000).catch((): PhotoWaitOutcome => ({ kind: "NO_PHOTO" }));
          if (outcome.kind !== "NO_PHOTO") deps.log("photo_in_progress", { outcome: outcome.kind, waitedMs: outcome.waitedMs, ...(outcome.kind === "PHOTO_DONE" ? { answered: outcome.answered } : {}) });
          if (outcome.kind === "PHOTO_DONE" && outcome.answered && photoInProgress.onlyAsksWhatThePhotoAnswers && contactTurns.every((turn) => photoInProgress.onlyAsksWhatThePhotoAnswers!(turn.text!))) {
            await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
            included = runnable.map(() => true);
            contactTrace?.add("DELIVERY", "PHOTO_IN_PROGRESS_SILENT", "DROP", "Foto en curso ya respondió lo que preguntaba el texto; se cierra en silencio.", { waitedMs: outcome.waitedMs });
            deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
            return closeSilent();
          }
        }
        if (routerConfig?.mode === "shadow") {
          const shadowKey = deps.turns?.contactKeyFor(from);
          const shadowRecent = routerConfig.context.recent && shadowKey
            ? await routerConfig.context.recent({ from, messageId: leadId, contactKey: shadowKey, excludeIds: contactTurns.map((t) => t.messageId) }).catch(() => [])
            : [];
          const shadowRouting = await classifyIntents({
            client: routerConfig.client,
            input: { texts: contactTurns.map((t) => t.text!), recent: shadowRecent },
            ...(contactTrace ? { trace: contactTrace } : {})
          }).catch(() => undefined);
          if (shadowRouting) {
            deps.log("intent_router_shadow", { intents: shadowRouting.intents.map((i) => i.intent), needsClarification: shadowRouting.needsClarification });
          }
        }
        const piloted = await pilot.produce({
          from,
          turns: contactTurns.map((turn) => ({ messageId: turn.messageId, kind: "TEXT" as const, text: turn.text!, ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}) })),
          ...(contactTrace ? { trace: contactTrace } : {}),
          // La derivación REAL: el caso entra a la cola del CRM con el lease de ESTA ejecución; solo cuenta si el CRM ya lo registró.
          ...(crm ? { handoff: async (reason: keyof typeof REASONS) => (await crm.submit(ctx, [{ kapsoMessageId: leadId, contactPhone: from, kind: "CONVERSATION", reasons: [REASONS[reason]], ...(LABELS[reason] ? { label: LABELS[reason] } : {}) }]))[0]?.state === "REGISTERED" } : {})
        });
        if (!piloted) return routine(ctx);
        await Promise.all(drafts.map((draft) => draft.claimed.skip().catch(() => undefined)));
        included = runnable.map(() => true);
        // Fallo del modelo (sin crédito, caída): silencio y la petición NO se da por atendida (la ve quien atiende en el chat).
        if (piloted.modelDown) {
          contactTrace?.add("DELIVERY", "PILOT_MODEL_DOWN_SILENT", "ERROR", "Fallo del modelo (modelDown=true); se cierra en silencio sin marcar atendido.");
          return closeSilent();
        }
        // Silencio ante lo claramente ajeno al laboratorio: no se envía nada; la memoria da por atendida la petición para que no quede como pendiente.
        if (piloted.silent) {
          contactTrace?.add("DELIVERY", "PILOT_SILENT", "INFO", "Turno cerrado en silencio (silent=true).");
          deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
          return closeSilent();
        }
        // MENÚ del saludo: se espera un poco por si el paciente sigue escribiendo; si escribe, el menú no sale (su mensaje nuevo se atiende con el saludo en el contexto).
        const greetingWait = deps.turns?.greetingWait;
        const contactKey = deps.turns?.contactKeyFor(from);
        if (piloted.menu && greetingWait && greetingWait.waitMs > 0 && ctx.seq !== undefined && contactKey) {
          const sleep = greetingWait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
          const pollMs = greetingWait.pollMs ?? 3000;
          let waited = 0;
          while (waited < greetingWait.waitMs) {
            const step = Math.min(pollMs, greetingWait.waitMs - waited);
            await sleep(step);
            waited += step;
            if (await greetingWait.newerTurn(contactKey, ctx.seq).catch(() => false)) {
              deps.log("agent_menu", { event: "SKIPPED", reason: "PATIENT_KEPT_WRITING", waitedMs: waited });
              void deps.turns?.menuEvents?.(contactKey, { event: "SKIPPED" });
              deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
              return closeSilent();
            }
          }
          // Lo que Kapso todavía retiene (agrupa ~20 s antes de entregar): si el paciente ya escribió algo después del saludo, el menú no sale; ese mensaje llega enseguida y se atiende con el saludo en el contexto.
          const greetedAt = contactTurns.at(-1)?.timestamp;
          if (greetingWait.pendingInbound && greetedAt !== undefined && (await greetingWait.pendingInbound(from, greetedAt).catch(() => false))) {
            deps.log("agent_menu", { event: "SKIPPED", reason: "PATIENT_KEPT_WRITING_KAPSO", waitedMs: waited });
            void deps.turns?.menuEvents?.(contactKey, { event: "SKIPPED" });
            deps.turns?.convState?.agentReply({ from, messageId: `silent:${leadId}`, replyTo: leadId, reply: { body: "", result: "silent", quality: "ANSWER" } });
            return closeSilent();
          }
        }
        // Respuestas DUPLICADAS (04-dic): si el paciente ya escribió otro texto que Kapso todavía retiene (agrupa ~20 s), esta respuesta no sale; la tanda siguiente lo contesta todo junto con estos
        // mensajes en su contexto (src/agent/pipeline.ts, mensajes sin respuesta). El menú tiene su propia espera (arriba).
        const replyDefer = deps.turns?.replyDefer;
        const lastWrittenAt = contactTurns.reduce<number | undefined>((latest, turn) => (turn.timestamp !== undefined && (latest === undefined || turn.timestamp > latest) ? turn.timestamp : latest), undefined);
        if (!piloted.menu && replyDefer && lastWrittenAt !== undefined && (await replyDefer.pendingInbound(from, lastWrittenAt).catch(() => false))) {
          contactTrace?.add("DELIVERY", "REPLY_DEFERRED_KAPSO", "DROP", "Respuesta descartada porque Kapso tiene mensajes nuevos del paciente aún retenidos.", { lastWrittenAt });
          deps.log("agent_reply_deferred", { reason: "PATIENT_KEPT_WRITING_KAPSO", messages: contactTurns.length });
          return closeSilent();
        }
        // Medición del menú: salió el menú, eligió una opción con palabras, o escribió un número que no está en el menú.
        if (contactKey && deps.turns?.menuEvents) {
          if (piloted.menu) void deps.turns.menuEvents(contactKey, { event: "SHOWN" });
          if (piloted.menuEvent) void deps.turns.menuEvents(contactKey, piloted.menuEvent);
        }
        if (piloted.quotedStudyIds.length > 0) deps.turns?.convState?.artifact({ from, key: leadId, kind: "QUOTE", studyIds: piloted.quotedStudyIds });
        // Una cotización del agente por texto lleva las mismas indicaciones que la de una foto (preparación y tiempo de entrega); si no se pueden añadir, sale tal cual.
        let body = piloted.body;
        if (piloted.result === "quoted" && piloted.quotedStudyIds.length > 0 && deps.quotePreparations) {
          try {
            body = await deps.quotePreparations(body, piloted.quotedStudyIds, await deps.loadCatalog(), ctx);
          } catch {
            deps.log("quote_preparation_skipped", { reason: "APPEND_FAILED" });
          }
        }
        if (piloted.result === "quoted") body = chatQuote(body);
        contactTrace?.add("DELIVERY", "REPLY_READY", "INFO", `Respuesta lista para enviar (${piloted.result}, ${body.length} chars).`, { result: piloted.result, body, quotedStudyIds: piloted.quotedStudyIds });
        return { kind: "reply", body, result: piloted.result, processingStatus: piloted.processingStatus, stale: piloted.stale, ...(piloted.signature ? { signature: piloted.signature } : {}), quality: piloted.quality };
      };
    }

    let outcome: TurnReport["result"];
    try {
      outcome = await responder.claimed.run(produce);
    } catch {
      deps.log("turn_failed", { stage: "run", kind: responder.unit.turn.kind });
      outcome = "ignored";
    }
    for (const [position, item] of runnable.entries()) {
      // el turno que responde es quien envía el mensaje del lote, aunque su propia respuesta estuviera vacía
      const delivered = drafts.length === 0 || position === runnable.length - 1 || included[position] === true;
      reports[item.index] = { messageId: item.unit.turn.messageId, result: delivered ? outcome : "ignored" };
    }
    if (outcome === "ignored" || outcome === "technical_issue") for (const item of runnable) for (const member of item.unit.members) forget(member);
  }
  await Promise.all(quiet);
}
