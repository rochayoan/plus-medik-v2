import type { MenuEventRecorder } from "./menu-events.js";
import { AuditWriteError, auditErrorFields, type AuditLease, type AuditRepository, type SendableResult, type SendConfirmation, type SendReservation, type StalePolicy, type TurnKind } from "./audit.js";
import type { AttentionConfig } from "./attention-filter.js";
import type { AudioPipeline } from "./audio/service.js";
import type { ConversationMemory } from "./conversation-memory.js";
import type { AgentPilot } from "./agent/pilot.js";
import type { TraceCollector, TraceSink } from "./trace.js";
import type { ReplyQuality } from "./conversation-state.js";
import type { ConversationRecorder } from "./conversation-state-store.js";
import type { CrmHandoff } from "./crm-outbox/types.js";
import type { QuoteSessionsConfig } from "./quote-session.js";
import type { ResultsStage } from "./results-silence.js";
import type { HomeVisitStage } from "./home-visit.js";
import type { ReplyGuardConfig } from "./reply-guard.js";
import type { TurnHandlers } from "./turns.js";
import type { QuoteDeps } from "./whatsapp-quote.js";

export type { StalePolicy, TurnKind };

// Máquina de seguridad del envío, común a cualquier mensaje entrante (imagen, texto u otro). Es la que antes vivía dentro de handleImageMessage, sin cambios de
// comportamiento (ver supabase/migrations/20261023000000_plusmedik_audit_leases.sql):
//   claim (lease) -> TRABAJO del turno -> RESERVA de envío -> comprobación final -> Kapso -> resultado.
// La llamada a Kapso solo ocurre tras una reserva concedida por la base a la ejecución que posee el lease. Cualquier otra cosa (reserva denegada, lease perdido,
// reserva de resultado desconocido, base no disponible) significa NO enviar: un mensaje no enviado se concilia después; uno duplicado no se puede deshacer.
//
// Modo turnos (deps.turns, migración 6): además, el claim numera el turno dentro de su contacto, la reserva admite un solo envío en vuelo por contacto ('busy': se
// espera y se reintenta, con tope) y descarta la respuesta si quedó obsoleta ('superseded'). Sin deps.turns el flujo es exactamente el anterior.

export const DEFAULT_BUSY_RETRIES = 8;
export const DEFAULT_BUSY_DELAY_MS = 1500;

export interface TurnsConfig {
  // Clave estable (HMAC) del contacto; SIN ella el modo turnos no responde (falla cerrado).
  contactKeyFor(phone: string): string | undefined;
  // Se llama justo antes de reclamar el turno: si la pausa humana del contacto ya venció, la reanuda (src/pause-expiry.ts). Nunca lanza ni bloquea la atención.
  pauseExpiry?(contactKey: string): Promise<unknown>;
  // En qué paso del camino «Consultar resultados» está el contacto (pidió los datos, pidió el nombre completo o ya agradeció), según los mensajes recientes del asistente (src/results-silence.ts,
  // resultsStageOf). Nunca lanza; sin esto, cada consulta de resultados empieza de cero.
  resultsStage?(input: { from: string; messageId: string; excludeIds: readonly string[] }): Promise<ResultsStage | undefined>;
  // Igual para el camino «Estudios a domicilio» (src/home-visit.ts, homeVisitStageOf): ¿ya se le envió el texto fijo o ya se agradecieron los datos? Nunca lanza.
  homeVisitStage?(input: { from: string; messageId: string; excludeIds: readonly string[] }): Promise<HomeVisitStage | undefined>;
  // Camino «Hablar con una persona» (src/human-request.ts): ¿se le envió el texto fijo en los mensajes recientes (24 h)? Entonces el agente calla con ese contacto. Nunca lanza.
  waitingForPerson?(input: { from: string; messageId: string; excludeIds: readonly string[] }): Promise<boolean>;
  // Corrección de un dato del resultado (src/result-correction.ts): ¿se le envió el texto fijo en los mensajes recientes (24 h)? Entonces lo que manda sobre la corrección se deja a la Dra. Nunca lanza.
  correctionAcked?(input: { from: string; messageId: string; excludeIds: readonly string[] }): Promise<boolean>;
  // Espera de contexto de una foto dudosa que se atiende sola (src/photo-context-wait.ts): sin ella, la foto responde de inmediato.
  // `newerNamesStudies` (05-dic): si llegó un mensaje nuevo, ¿lo que escribió después de la foto nombra estudios? Solo entonces la respuesta de la foto se descarta (ese texto se cotiza con su contexto);
  // un «1», «¿cuánto sale?», «¿realizan?» o una pregunta sobre la foto NO la descartan. Sin esta función, cualquier mensaje nuevo la descarta (como antes).
  photoContextWait?: { waitMs: number; pollMs?: number; newerTurn(contactKey: string, seq: number): Promise<boolean>; newerNamesStudies?(from: string, afterSeconds: number): Promise<boolean>; sleep?(ms: number): Promise<void> };
  // FOTO EN CURSO (05-dic, src/photo-in-progress.ts): un texto del agente que llega mientras una foto del mismo contacto se está leyendo espera a que termine; si la foto ya respondió lo que el texto pedía,
  // no se repite. Sin esto, el texto se responde enseguida (como antes).
  photoInProgress?: import("./photo-in-progress.js").PhotoInProgressWait;
  // MENÚ del saludo: antes de enviarlo se espera hasta `waitMs` por si el paciente escribe algo más (suele hacerlo en segundos); si llega otro mensaje, el menú no sale y ese mensaje se atiende con su contexto.
  // Sin esto el menú sale de inmediato.
  // `pendingInbound`: al terminar la espera, ¿el paciente ya escribió algo más DESPUÉS del saludo que Kapso todavía no entregó? (Kapso agrupa los mensajes ~20 s antes de mandarlos al webhook: sin esta
  // consulta, un «necesito cotizar» escrito 35 s después del «buen día» llegaba con el menú ya enviado). `afterSeconds` = hora del saludo (segundos). Nunca lanza; ante duda responde false.
  greetingWait?: { waitMs: number; pollMs?: number; newerTurn(contactKey: string, seq: number): Promise<boolean>; pendingInbound?(from: string, afterSeconds: number): Promise<boolean>; sleep?(ms: number): Promise<void> };
  // Respuestas DUPLICADAS (04-dic, caso real: dos mensajes con 21 s de diferencia → Kapso los entregó en dos tandas → dos respuestas seguidas, la segunda contradiciendo a la primera). Antes de enviar una
  // respuesta del agente se pregunta a Kapso si el paciente ya escribió otro TEXTO (o audio) que todavía retiene: si es así, esta respuesta no sale y la tanda siguiente contesta todo junto (los mensajes que
  // quedaron sin respuesta van en su contexto). Una foto pendiente no frena la respuesta. Ante cualquier duda o error, la respuesta sale como siempre.
  replyDefer?: { pendingInbound(from: string, afterSeconds: number): Promise<boolean> };
  // Elección del menú por NÚMERO («2» justo después del menú): devuelve la frase canónica de esa opción para que siga su camino de siempre (resultados, derivación, agente). Nunca lanza; sin esto el número
  // llega tal cual. `sentAt` (segundos) = hora en que el paciente lo escribió: el menú cuenta si era lo último que VEÍA, aunque después saliera otra respuesta. `alreadyAnswered`: esa respuesta que se cruzó ya
  // atiende la opción elegida → no se responde de nuevo.
  menuChoice?(input: { from: string; text: string; messageId: string; excludeIds: readonly string[]; sentAt?: number }): Promise<string | { canonical: string; alreadyAnswered: true } | undefined>;
  // ¿El último mensaje del asistente a este contacto fue el menú? Solo para medir una elección con palabras que no pasa por el agente (resultados). Nunca lanza.
  afterMenu?(input: { from: string; messageId: string; excludeIds: readonly string[] }): Promise<boolean>;
  // Medición del menú (migración 26; apagada si falta). Mejor esfuerzo: nunca lanza ni retrasa la respuesta.
  menuEvents?: MenuEventRecorder;
  // Cuántas veces se reintenta una reserva 'busy' (otro envío del contacto en vuelo) y cuánto se espera entre intentos. Superado el tope no se envía.
  busyRetries?: number;
  busyDelayMs?: number;
  sleep?(ms: number): Promise<void>;
  // G3.2 (apagado si falta): tope de respuestas por contacto y señales de bucle, aplicados por la base dentro de la reserva (migración 10). Solo afecta a las respuestas
  // conversacionales (texto y otros tipos); las imágenes y sus cotizaciones nunca se limitan.
  replyGuard?: ReplyGuardConfig;
  // G4.0 (apagado si falta): sesiones de cotización. Las fotos y los estudios escritos se agregan a la sesión del contacto y solo se cotiza cuando el paciente escribe «listo».
  // Exige el manejador de texto (sin él nadie podría escribir «listo»). Con esto ausente el flujo de imágenes es exactamente el de siempre.
  quoteSessions?: QuoteSessionsConfig;
  // Opt-in para que CADA fotografía se cotice inmediatamente con el motor original, sin entrar a la sesión ni pedir LISTO.
  // Las listas escritas siguen usando quoteSessions; no cambia el comportamiento de otros contactos.
  instantPhotoQuotes?: boolean;
  // G4.1: cuánto tiempo después de una cotización entregada se considera «la última cotización» del contacto para responder por sus estudios sin que los nombre (por defecto 24 h).
  studyInfoContextSeconds?: number;
  // G5.0 (apagado si falta): derivación segura de casos al CRM (cola de salida persistente e idempotente). Sin esto la derivación a una persona sigue bloqueada.
  crmHandoff?: CrmHandoff;
  // G6.0 (apagado si falta): atención selectiva. Descarta las repeticiones literales ANTES de reclamar el turno y, con las sesiones de cotización, agrupa las confirmaciones de varios mensajes seguidos.
  // El resto del filtro (saludos, cortesías y ruido) lo aplica el manejador de texto. Ver src/attention-filter.ts.
  attention?: AttentionConfig;
  // Tope de respuestas del agente por contacto en una ventana móvil (apagado si falta; ver src/daily-reply-cap.ts). Lo aplica la base dentro de la reserva de envío y cuenta TODO lo que el agente envía
  // (texto, cotizaciones y fotos); los mensajes humanos de recepción no se cuentan.
  dailyCap?: { max: number; windowSeconds: number };
  // Memoria conversacional corta (apagada si falta; ver src/conversation-memory.ts): se guardan los mensajes de texto del paciente y las respuestas conversacionales confirmadas como enviadas.
  memory?: ConversationMemory;
  // Memoria estructurada en SOMBRA (la bandera del agente conversacional; apagada si falta; ver src/conversation-state-store.ts): solo observa y registra; nunca cambia una respuesta, un lease ni un envío.
  convState?: ConversationRecorder;
  // AGENTE CONVERSACIONAL ÚNICO (apagado si falta; ver src/agent/pilot.ts): mientras el interruptor de emergencia de la base esté encendido, decide la respuesta de un lote de
  // texto; la ENVÍA esta misma máquina (lease, reserva, pausa humana, un envío por lote, tope). Si no puede o no debe responder, responde la ruta de siempre.
  agentPilot?: AgentPilot;
  // Trazas detalladas en tiempo real por número para la web de depuración (apagado si falta).
  traceSink?: TraceSink;
  // Router de intenciones LLM-First (Fase 1, apagado si falta): shadow compara en logs; on salta las reglas por palabras clave y despacha por intent-router + intent-handlers.
  intentRouter?: {
    mode: "shadow" | "on";
    modelName: string;
    settleMs?: number;
    classifyShadow(input: {
      from: string;
      messageId: string;
      contactKey?: string;
      excludeIds: readonly string[];
      texts: readonly string[];
      trace?: TraceCollector;
    }): Promise<{ intents: string[]; needsClarification: boolean } | undefined>;
    runTurn(input: {
      from: string;
      messageId: string;
      contactKey?: string;
      excludeIds: readonly string[];
      texts: readonly string[];
      photoJustAnswered: boolean;
      handoff?: (reason: "HUMAN_REQUEST" | "MEDICAL" | "OUT_OF_SCOPE" | "ALLIED_LAB" | "HOME_VISIT" | "STUDY_TO_CONFIRM") => Promise<boolean>;
      trace?: TraceCollector;
    }): Promise<
      | { kind: "model_down"; error?: string }
      | { kind: "photo_already_answered" }
      | {
          kind: "routed";
          body: string;
          silent: boolean;
          menu: boolean;
          result: "conversation" | "quoted";
          quotedStudyIds: string[];
          signature?: string;
        }
    >;
  };
  // Métodos de pago IGNORADOS (ausente = como siempre): un mensaje que solo trata de cómo pagar no se atiende (ni se reclama), y en los demás se quitan las frases de pago antes de entenderlos. Ver src/payment-talk.ts.
  ignorePayment?: boolean;
  // Quién responde a los mensajes que no son imágenes. Sin manejador, ese tipo de mensaje ni se reclama ni se responde.
  handlers?: TurnHandlers;
  // Motor global de lotes (apagado si falta; ver src/batch-engine.ts). Solo actúa en un lote de Kapso (varios mensajes de un contacto) y exige las sesiones de cotización y el manejador de texto.
  //   shadow: la ruta de siempre responde y escribe como hoy; el motor nuevo solo decide en paralelo y deja una línea de registro con códigos para comparar (no ejecuta ni envía nada).
  //   on: el motor nuevo atiende el texto del lote; la ruta de siempre queda de respaldo si falla antes de tocar nada.
  batchEngine?: { mode: "shadow" | "on" };
  // Audios (notas de voz) de WhatsApp (apagado si falta; ver src/audio): se transcriben con OpenAI dentro del mismo procesamiento del turno y entran al agente como un texto más del paciente, en su lugar
  // del lote. Exige el manejador de texto. Sin esto, un audio se ignora como hasta ahora.
  audio?: AudioPipeline;
}

export interface TurnRef {
  messageId: string;
  mediaId?: string;
  from: string;
  kind: TurnKind;
  // Teléfono enmascarado para los registros.
  who: string;
  // Hora del mensaje del paciente (segundos desde la época) si Kapso la informa: desde ahí se busca una respuesta humana que se cruzó (humanReplyCheck).
  sentAt?: number;
}

// Lo que el trabajo de un turno decide: nada que enviar (el trabajo ya cerró la corrida si hacía falta) o una respuesta.
export type Produced =
  | { kind: "none" }
  | { kind: "reply"; body: string; result: SendableResult; processingStatus: "COMPLETED" | "FAILED"; stale?: StalePolicy; signature?: string; generic?: true; quiet?: true; photo?: PhotoReport; quality?: ReplyQuality; closes?: string[]; cap?: { max: number; windowSeconds: number } };

// Lo que dejó el análisis de UNA foto en la solicitud (solo estado e ids de lab_tests; nunca precios ni texto). Lo informa el productor de las fotos para que el motor de lotes sepa qué aportó cada una sin
// tener que leerlo de la base: una foto con un número de turno posterior al del texto que anota el lote no es visible para él. No altera ningún envío.
export interface PhotoReport {
  status: "RESOLVED" | "UNCERTAIN" | "UNREADABLE";
  studyIds: readonly string[];
}

// La base solo acepta firmas de la guarda con la forma ^[A-Z0-9_.:-]{1,64}$ (si no, rechaza la reserva con PT422 y la respuesta NO se envía). Cualquier productor queda a salvo: se normaliza aquí.
export const guardSignature = (signature: string): string => signature.toUpperCase().replace(/[^A-Z0-9_.:-]/g, "_").slice(0, 64);

export interface TurnContext {
  // Número del turno dentro de su contacto, en el orden de llegada a la base (solo en modo turnos).
  seq?: number;
  // true si hay corrida con lease (auditoría activa); si no, persist no hace nada.
  guarded: boolean;
  // Escribe en la auditoría con el lease de esta ejecución. Un fallo se registra (solo su código) y no interrumpe el turno; LEASE_LOST impide enviar.
  // Devuelve true solo si la escritura se confirmó (false si no hay auditoría, falló o no se supo el resultado).
  persist(stage: string, action: (audit: AuditRepository, runId: string, lease: AuditLease) => Promise<void>): Promise<boolean>;
}

export type TurnProducer = (ctx: TurnContext) => Promise<Produced>;
export type TurnOutcome = SendableResult | "ignored";

export interface ClaimedTurn {
  run(produce: TurnProducer): Promise<TurnOutcome>;
  // Lote de Kapso (buffering de 20 s): varios mensajes del MISMO contacto se atienden como una sola solicitud con UNA sola respuesta, enviada por el turno que responde (`run`).
  // `absorb` hace el trabajo de este turno (sesión de cotización, análisis de la foto, etc., con su propio lease) pero NO reserva ni envía nada: devuelve lo que habría respondido para que
  // el turno que responde lo integre, y cierra esta corrida como «sin respuesta propia». Las escrituras de las etapas `redirectStages` (rastro de las versiones aprobadas
  // usadas en la respuesta) se hacen en la corrida que SÍ envía (`into`), para que ese rastro sea el de la corrida que envió el mensaje.
  absorb(produce: TurnProducer, into: TurnContext, redirectStages: ReadonlySet<string>): Promise<Produced>;
  // Mensaje del lote cuyo contenido ya viaja dentro de otro turno (varios textos seguidos se leen como uno): se reclama (deduplicación) y se cierra sin respuesta ni trabajo.
  skip(): Promise<void>;
}

// Tipo, estado HTTP y código del servidor del fallo de auditoría (sin texto del servidor ni contenido): ver auditErrorFields.
const writeErrorKind = (error: unknown) => auditErrorFields(error);
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Fase 1: el claim. En un lote se llama UNO por UNO, en el orden de los mensajes, para que la numeración del contacto respete ese orden; el trabajo (fase 2) puede
// luego correr en paralelo. Si el turno no debe procesarse (duplicado, pausa humana, sin clave de contacto, base caída con la guarda obligatoria) devuelve ended.
// inFlight: el mensaje ya lo está atendiendo OTRA ejecución (lease vigente o envío en curso). Lo usa processTurns para no repartirse con ella los demás mensajes del mismo lote.
export async function beginTurn(ref: TurnRef, deps: QuoteDeps): Promise<{ claimed: ClaimedTurn } | { ended: "ignored"; inFlight?: true; paused?: true }> {
  // Atención humana / turnos: sin una clave estable del contacto, o sin la auditoría que concede los leases y las reservas, no hay forma de comprobar la pausa -> no se responde.
  // Control acotado: solo los contactos de la lista explícita se tratan como con control humano; los demás siguen el flujo de siempre (ni clave de contacto ni guarda obligatoria).
  const scoped = !deps.humanControl && !deps.turns && deps.scopedControl?.covers(ref.from) ? deps.scopedControl : undefined;
  const keySource = deps.turns ?? deps.humanControl ?? scoped;
  let contactKey: string | undefined;
  if (keySource) {
    contactKey = keySource.contactKeyFor(ref.from);
    if (!contactKey || !deps.audit) {
      deps.log("reply_withheld", { reason: contactKey ? "audit_guard_unavailable" : "contact_unidentified" });
      return { ended: "ignored" };
    }
  }

  // La pausa humana vencida se reanuda ANTES del claim (que es quien la aplica).
  const expire = deps.turns?.pauseExpiry ?? deps.humanControl?.pauseExpiry;
  if (expire && contactKey) await Promise.resolve(expire(contactKey)).catch(() => undefined);

  let auditRunId: string | undefined;
  let lease: AuditLease | undefined;
  let turnSeq: number | undefined;
  if (deps.audit) {
    try {
      const claimRef = { messageId: ref.messageId, mediaId: ref.mediaId };
      const claim = deps.turns ? await deps.audit.claim(claimRef, { contactKey: contactKey!, turnKind: ref.kind }) : contactKey ? await deps.audit.claim(claimRef, { contactKey }) : await deps.audit.claim(claimRef);
      if (claim.kind === "duplicate") {
        deps.log("duplicate_ignored", { processingStatus: claim.processingStatus, ...(claim.reason ? { reason: claim.reason } : {}) });
        // `paused`: una persona tiene la palabra; el mensaje no se atiende solo pero la memoria en sombra lo registra como pendiente.
        return { ended: "ignored", ...(claim.reason === "BUSY" || claim.reason === "IN_DOUBT" ? { inFlight: true as const } : {}), ...(claim.reason === "HUMAN_PAUSED" ? { paused: true as const } : {}) };
      }
      auditRunId = claim.runId;
      lease = claim.lease;
      turnSeq = claim.seq;
      if (claim.takeover) deps.log("lease_taken_over", { fence: claim.lease.fence });
    } catch (error) {
      deps.log("audit_unavailable", { stage: "claim", ...writeErrorKind(error) });
      // Sin claim no hay lease ni reserva: la exclusión del envío no se puede demostrar. Por defecto se responde igual (política heredada: el webhook ya
      // confirmó la recepción, así que un duplicado exigiría una segunda entrega mientras la base no responde); requireAuditGuard, el control humano y los
      // turnos lo impiden.
      if (deps.requireAuditGuard || deps.humanControl || deps.turns || scoped) {
        deps.log("reply_withheld", { reason: "audit_guard_unavailable" });
        return { ended: "ignored" };
      }
    }
  }
  const guarded = Boolean(deps.audit && auditRunId && lease);

  // Latido del lease: solo mejora la disponibilidad. La seguridad NO depende de él (la reserva de envío comprueba owner + fence bajo bloqueo de fila).
  let leaseLost = false;
  const heartbeat = guarded
    ? setInterval(() => {
        deps.audit!.renewLease(auditRunId!, lease!).then((alive) => { if (!alive) leaseLost = true; }, () => undefined);
      }, deps.leaseRenewIntervalMs ?? 40_000)
    : undefined;
  heartbeat?.unref?.();

  const context: TurnContext = {
    ...(turnSeq !== undefined ? { seq: turnSeq } : {}),
    guarded,
    async persist(stage, action) {
      if (!guarded) return false;
      try {
        await action(deps.audit!, auditRunId!, lease!);
        return true;
      } catch (error) {
        if (error instanceof AuditWriteError && error.kind === "LEASE_LOST") leaseLost = true;
        // Solo el código del fallo de escritura (nunca texto del servidor): REJECTED, CONFLICT, LEASE_LOST o UNKNOWN_OUTCOME (no se supo si se confirmó).
        deps.log("audit_unavailable", { stage, ...writeErrorKind(error) });
        return false;
      }
    }
  };

  async function deliver(produced: Extract<Produced, { kind: "reply" }>): Promise<TurnOutcome> {
    const { body: reply, result, processingStatus } = produced;
    // Respuesta «silenciosa si va sola» (un audio que no se pudo escuchar, una imagen que no es una solicitud, un fallo técnico de lectura): sola no se envía, porque un mensaje en vano confunde al paciente
    // y quien atiende ve el contenido en el chat. La corrida se cierra «sin respuesta» (con evidencia del análisis solo se permite foldTurn). En un lote con otras respuestas sí se conserva.
    // Un fallo técnico (sin crédito o caída de OpenAI, foto que no se pudo procesar) NUNCA se le cuenta al paciente (dueño, 08-dic: «debe hacer silencio, no deben enterarse los clientes»).
    // Quien atiende ve el mensaje en el chat.
    if (produced.quiet === true || result === "technical_issue") {
      if (guarded) await context.persist("fold", (audit, runId, held) => (audit.foldTurn ? audit.foldTurn(runId, held) : audit.recordIgnored(runId, "NO_REPLY", held)));
      deps.log("reply_suppressed", { messageId: ref.messageId, phone: ref.who, result, reason: result === "technical_issue" ? "TECHNICAL_SILENT" : "QUIET_ALONE" });
      return "ignored";
    }
    // RESERVA DE ENVÍO: la única autorización para llamar a Kapso. Se concede una sola vez, a la ejecución que posee el lease vigente y mientras nadie haya
    // bloqueado la respuesta. Sin reserva NO se envía (la base concilia lo pendiente; ver plusmedik_audit_recover_stale).
    if (guarded) {
      if (leaseLost) {
        deps.log("reply_withheld", { reason: "lease_lost" });
        return "ignored";
      }
      const stale: StalePolicy = produced.stale ?? "NONE";
      const maxBusy = deps.turns?.busyRetries ?? DEFAULT_BUSY_RETRIES;
      let busy = 0;
      let reservation: SendReservation | "unavailable" | "busy_timeout";
      for (;;) {
        try {
          // La guarda (G3.2) solo acompaña a lo conversacional; la base lo vuelve a comprobar (una imagen o una cotización nunca se limitan).
          const guard = deps.turns?.replyGuard && ref.kind !== "IMAGE" && result === "conversation" ? { config: deps.turns.replyGuard, ...(produced.signature ? { signature: guardSignature(produced.signature) } : {}) } : undefined;
          reservation = deps.turns ? await deps.audit!.reserveSend(auditRunId!, result, lease!, { stale, ...(guard ? { guard } : {}), ...(produced.cap ? { cap: produced.cap } : deps.turns.dailyCap ? { cap: deps.turns.dailyCap } : {}) }) : await deps.audit!.reserveSend(auditRunId!, result, lease!);
        } catch (error) {
          reservation = "unavailable";
          deps.log("audit_unavailable", { stage: "reserve", ...writeErrorKind(error) });
        }
        if (reservation !== "busy") break;
        // Otro envío del mismo contacto está en vuelo: se espera (acotado) a que termine para no cruzar ni reordenar mensajes al paciente.
        busy++;
        deps.log("turn_busy", { attempt: busy });
        if (busy > maxBusy) {
          reservation = "busy_timeout";
          break;
        }
        await (deps.turns?.sleep ?? realSleep)(deps.turns?.busyDelayMs ?? DEFAULT_BUSY_DELAY_MS);
        if (leaseLost) {
          deps.log("reply_withheld", { reason: "lease_lost" });
          return "ignored";
        }
      }
      if (reservation !== "reserved") {
        deps.log("reply_withheld", { reason: reservation });
        // El tope de respuestas (o la guarda antibucles) impidió contestar: el paciente no puede quedarse sin respuesta Y sin aviso. Se registra un caso en el CRM para que una persona lo atienda.
        // Nunca cambia el resultado del turno: si el aviso falla, se registra y sigue igual.
        if (reservation === "limited" && deps.turns?.crmHandoff) {
          try {
            const [outcome] = await deps.turns.crmHandoff.submit(context, [{ kapsoMessageId: ref.messageId, contactPhone: ref.from, kind: "CONVERSATION", reasons: ["HUMAN_REQUEST"] }]);
            deps.log("reply_withheld_handoff", { state: outcome?.state ?? "NONE" });
          } catch {
            deps.log("reply_withheld_handoff", { state: "FAILED" });
          }
        }
        // Espera agotada: el turno no se pierde. Se libera su lease (marcado BUSY_TIMEOUT) para que un reenvío del mensaje lo reclame de nuevo, o el recuperador lo
        // cierre sin responder. Liberar nunca envía ni reserva: no puede producir un envío duplicado.
        if (reservation === "busy_timeout") await context.persist("release", (audit, runId, held) => audit.releaseTurn?.(runId, "BUSY_TIMEOUT", held) ?? Promise.resolve());
        return "ignored";
      }
    }

    // Comprobación final, lo más cerca posible de la llamada a Kapso: si el contacto se pausó tras la reserva, se libera la reserva y NO se envía. Un evento humano
    // que llegue después de esta comprobación (o durante la llamada) ya no puede cancelar el envío: queda registrado como carrera, no evitado.
    if (guarded) {
      // Una persona que escribió mientras se preparaba esta respuesta y cuyo eco todavía no llegó: se le pregunta a Kapso y, si la hay, se registra la pausa AHORA, para que la comprobación de abajo la vea
      // (caso real 21-nov: la Dra escribió 2 s antes de que saliera la respuesta del agente y salieron las dos).
      if (deps.humanReplyCheck && contactKey && ref.sentAt !== undefined) {
        await deps.humanReplyCheck({ from: ref.from, contactKey, afterSeconds: ref.sentAt }).catch(() => undefined);
      }
      let confirmation: SendConfirmation | "unavailable";
      try {
        confirmation = await deps.audit!.confirmSend(auditRunId!, lease!);
      } catch (error) {
        confirmation = "unavailable";
        deps.log("audit_unavailable", { stage: "confirm", ...writeErrorKind(error) });
      }
      if (confirmation !== "proceed") {
        deps.log("reply_withheld", { reason: confirmation });
        return "ignored";
      }
    }

    let delivered: { providerMessageId?: string } | undefined;
    try {
      const sent = await deps.sendText(ref.from, reply);
      delivered = sent ?? {};
      deps.log("reply_sent", { messageId: ref.messageId, phone: ref.who, result });
      await context.persist("reply", (audit, runId, held) => audit.recordReply(runId, { state: "ACCEPTED", result, processingStatus, providerMessageId: sent?.providerMessageId }, held));
    } catch (error) {
      deps.log("send_failed", { messageId: ref.messageId, phone: ref.who, errorCode: "KAPSO_SEND_UNCERTAIN" });
      // No se reintenta: un error de transporte no demuestra que Kapso no aceptó el mensaje.
      await context.persist("reply", (audit, runId, held) => audit.recordReply(runId, { state: "UNKNOWN", result, processingStatus }, held));
    }
    // Memoria conversacional: SOLO una respuesta que Kapso aceptó (un envío incierto no se guarda) y solo lo conversacional (las cotizaciones y las fotos no). Fuera del try: una falla de la memoria nunca altera el resultado del envío.
    if (delivered && result === "conversation" && contactKey && deps.turns?.memory) {
      await deps.turns.memory.rememberReply({ contactKey, messageId: delivered.providerMessageId ?? `reply:${ref.messageId}`, text: reply });
    }
    // Historial de auditoría: la respuesta que Kapso aceptó (o cuyo envío quedó incierto). Va después del envío y de su registro: una falla del historial nunca altera el resultado.
    if (deps.history) {
      await deps.history.recordAgentReply({
        to: ref.from,
        messageId: delivered ? delivered.providerMessageId ?? `reply:${ref.messageId}` : `uncertain:${ref.messageId}`,
        replyTo: ref.messageId,
        text: reply,
        state: delivered ? "ACCEPTED" : "UNCERTAIN",
        ...(auditRunId ? { auditRunId } : {})
      });
    }
    // Memoria en sombra: solo una respuesta que Kapso ACEPTÓ (nunca un envío incierto o retenido). Mejor esfuerzo: no espera ni lanza.
    if (delivered) deps.turns?.convState?.agentReply({ from: ref.from, messageId: delivered.providerMessageId ?? `reply:${ref.messageId}`, replyTo: ref.messageId, reply: { body: reply, result, ...(produced.generic ? { generic: true } : {}), ...(produced.quality ? { quality: produced.quality } : {}), ...(produced.closes ? { closes: produced.closes } : {}) } });
    return result;
  }

  return {
    claimed: {
      async run(produce) {
        try {
          const produced = await produce(context);
          return produced.kind === "none" ? "ignored" : await deliver(produced);
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      },
      async absorb(produce, into, redirectStages) {
        // Si el trabajo dejó un fallo registrado (etapa "failure"), esa marca se conserva tal cual: es la verdad de la auditoría y no bloquea nada (no es un estado pendiente).
        let failed = false;
        const redirected: TurnContext = {
          ...context,
          persist(stage, action) {
            if (stage === "failure") failed = true;
            return redirectStages.has(stage) ? into.persist(stage, action) : context.persist(stage, action);
          }
        };
        let produced: Produced;
        let crashed = false;
        try {
          produced = await produce(redirected);
        } catch {
          // Los productores atrapan sus propios errores; esto es solo una red de seguridad. Nunca se registra el texto del error.
          deps.log("turn_failed", { stage: "batch_absorb", kind: ref.kind });
          produced = { kind: "none" };
          crashed = true;
        }
        try {
          // Todo productor que devuelve «none» ya cerró su corrida (sin respuesta, foto descartada...). Solo si devolvió una respuesta —que se enviará dentro del mensaje del lote, desde OTRA corrida— o
          // si falló a medias, esta corrida se cierra aquí como «sin respuesta propia»: así no queda «en proceso» (las sesiones de cotización esperan a los turnos anteriores en proceso) ni se
          // puede reclamar de nuevo y repetir la foto o el mensaje.
          // Con evidencia del análisis registrada (ANALYZED) la base solo permite terminar la corrida sin enviar con foldTurn; sin él (repositorio sin la migración) se intenta el cierre «sin respuesta».
          if ((produced.kind === "reply" && !failed) || crashed) await context.persist("fold", (audit, runId, held) => (audit.foldTurn ? audit.foldTurn(runId, held) : audit.recordIgnored(runId, "NO_REPLY", held)));
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
        return produced;
      },
      async skip() {
        try {
          await context.persist("close", (audit, runId, held) => audit.recordIgnored(runId, "NO_REPLY", held));
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      }
    }
  };
}

// Atajo para un solo turno: claim + trabajo + envío.
export async function runGuardedTurn(ref: TurnRef, deps: QuoteDeps, produce: TurnProducer): Promise<TurnOutcome> {
  const begun = await beginTurn(ref, deps);
  return "ended" in begun ? begun.ended : begun.claimed.run(produce);
}
