import { auditErrorFields, createSupabaseRpc } from "../audit.js";
import type { ObservedTurn } from "../conversation-state-store.js";
import type { ReplyQuality } from "../conversation-state.js";
import type { AgentModel, Capabilities, HandoffReason, RecentEntry } from "./contracts.js";
import { MAPS_LINK } from "../location-photo.js";
import { greetingMenu, isMenuMessage, lastAssistantMessage, MENU_CLOSING, MENU_LINES, MENU_OPTIONS, menuNumberOf, shouldShowGreetingMenu } from "../greeting-menu.js";
import { answerFingerprint } from "./answer-fingerprint.js";
import { homeVisitMessage, runAgentTurn } from "./pipeline.js";
import { asksPersonOnly, isOpeningOnly, isOpeningText, isQuoteAskOnly, isUnhelpfulReply, prepareAgentTurn, QUOTE_ASK_MESSAGE, summarizeDecision, type AgentContextOptions } from "./shadow.js";
import type { TraceCollector } from "../trace.js";

// PILOTO del nuevo agente (G7, Fase 4): el núcleo conversacional RESPONDE de verdad, pero SOLO a los números de una lista permitida y SOLO mientras el interruptor de la base diga «encendido». Para todos los demás
// contactos nada cambia: no hay llamadas al modelo, no hay lecturas nuevas y responde el agente de siempre.
//
// Cómo responde sin crear un camino de envío paralelo: este módulo NO envía. Entrega a los turnos (src/turns.ts) la respuesta ya decidida y verificada, y los turnos la mandan por la MISMA máquina de siempre
// (guarded-turn: claim con lease, reserva de envío, comprobación de pausa humana, un solo envío por lote, idempotencia, guarda de respuestas, tope diario). Si el piloto no puede o no debe responder (interruptor
// apagado o ilegible, modelo caído, verificación fallida, derivación no completada, plazo vencido, lote con fotos), devuelve `undefined` y responde la ruta de siempre COMO SI EL PILOTO NO EXISTIERA.

export { answerFingerprint } from "./answer-fingerprint.js";
export const PILOT_LIMITS = { maxPhones: 5, maxExcluded: 20, switchTtlMs: 5000, switchTimeoutMs: 2000, deadlineMs: 40_000, dailyMax: 40, recentLimit: 7, recentWindowMs: 24 * 3600 * 1000, breakerFailures: 3, breakerOpenMs: 60_000 } as const;

// ───────────────────────────── interruptor (desactivación inmediata) ─────────────────────────────

export interface PilotSwitch {
  // true SOLO si la base dice «encendido» (lectura de no más de unos segundos). Falla CERRADO: ante cualquier error, false.
  enabled(): Promise<boolean>;
}

export function createPilotSwitch(options: {
  rpc?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  ttlMs?: number;
  now?: () => number;
  log(event: string, data: Record<string, unknown>): void;
}): PilotSwitch {
  let rpc = options.rpc;
  const call = (name: string, args: Record<string, unknown>) => (rpc ??= createSupabaseRpc({ requestTimeoutMs: PILOT_LIMITS.switchTimeoutMs, retryDelayMs: 100 }))(name, args);
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? PILOT_LIMITS.switchTtlMs;
  let cached: { value: boolean; at: number } | undefined;
  let inflight: Promise<boolean> | undefined;
  let lastLogged: boolean | undefined;
  const read = async (): Promise<boolean> => {
    try {
      const result = await call("plusmedik_agent_pilot_state", {});
      const value = result.enabled === true;
      if (lastLogged !== value) { lastLogged = value; options.log("agent_pilot_switch", { enabled: value }); }
      cached = { value, at: now() };
      return value;
    } catch (error) {
      // Fail-closed: sin saber el estado, el piloto NO responde. Un valor viejo «encendido» no se reutiliza (el interruptor podría estar apagado).
      cached = undefined;
      options.log("agent_pilot_switch", { enabled: false, ...auditErrorFields(error), unreadable: true });
      lastLogged = undefined;
      return false;
    }
  };
  return {
    async enabled() {
      if (cached && now() - cached.at < ttl) return cached.value;
      inflight ??= read().finally(() => { inflight = undefined; });
      return inflight;
    }
  };
}

// ───────────────────────────── mensajes recientes (desde el historial) ─────────────────────────────


// Los últimos mensajes de texto de UN contacto (migración 25: plusmedik_history_recent), listos para el modelo: quién habló, y los que tocan salud sin su contenido (nunca se envía al proveedor). El saneado final
// (enlaces, correos, teléfonos, cifras largas) lo hace el adaptador. Nunca lanza: sin historial, el agente decide con la memoria estructurada.
export function createRecentProvider(options: {
  rpc?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  now?: () => number;
  // Incluir la hora de cada mensaje (`at`). Solo para la elección del menú (qué veía el paciente al escribir); al modelo le llegan los mensajes sin hora, igual que siempre.
  withTimes?: boolean;
}): NonNullable<AgentContextOptions["recent"]> {
  let rpc = options.rpc;
  const call = (name: string, args: Record<string, unknown>) => (rpc ??= createSupabaseRpc({ requestTimeoutMs: 3000, retryDelayMs: 150 }))(name, args);
  const now = options.now ?? Date.now;
  return async ({ contactKey, excludeIds }) => {
    const result = await call("plusmedik_history_recent", { p_contact_key: contactKey, p_limit: PILOT_LIMITS.recentLimit, p_exclude: [...excludeIds].slice(0, 50), p_since: new Date(now() - PILOT_LIMITS.recentWindowMs).toISOString() });
    const rows = Array.isArray(result.messages) ? result.messages : [];
    const entries: RecentEntry[] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const { direction, actor, body, at } = row as { direction?: unknown; actor?: unknown; body?: unknown; at?: unknown };
      if (typeof body !== "string" || body.trim() === "") continue;
      const from: RecentEntry["from"] | undefined = direction === "IN" ? "PATIENT" : actor === "AGENT" ? "ASSISTANT" : actor === "HUMAN" ? "STAFF" : undefined;
      if (!from) continue;
      entries.push({ from, text: body, ...(options.withTimes && typeof at === "string" ? { at } : {}) });
    }
    return entries;
  };
}

// ───────────────────────────── el piloto ─────────────────────────────

// Lo que el piloto entrega a los turnos (que lo envían por la ruta de siempre). Misma forma que una respuesta producida, sin importar la ruta de envío.
export interface PilotReply {
  body: string;
  result: "conversation" | "quoted";
  processingStatus: "COMPLETED";
  stale: "NEWER_TURN";
  signature?: string;
  quality: ReplyQuality;
  // ids de estudios de la cotización (para la memoria): nunca precios.
  quotedStudyIds: string[];
  // true: no hay nada que enviar (mensaje claramente ajeno al laboratorio); los turnos cierran el lote sin respuesta.
  silent?: true;
  // true (junto con silent): el modelo NO respondió (sin crédito, caída, plazo vencido). Silencio sin dar el pedido por atendido (dueño, 08-dic: ante un fallo de OpenAI no sale ningún mensaje).
  modelDown?: true;
  // true: es el MENÚ del saludo (texto fijo del sistema). Los turnos esperan un poco antes de enviarlo: si el paciente escribe algo más, el menú no sale y ese mensaje se atiende con su contexto.
  menu?: true;
  // Medición del menú (códigos): eligió una opción con palabras justo después del menú, o escribió un número que no está en el menú.
  menuEvent?: { event: "INVALID_CHOICE" } | { event: "CHOSEN"; option: "QUOTE" | "RESULTS" | "LOCATION" | "HOME_VISIT" | "HUMAN" | "OTHER"; via: "WORDS" };
}

export interface AgentPilotOptions {
  model: AgentModel;
  modelName: string;
  // PILOTO: teléfonos permitidos (solo dígitos); nada más cambia de ruta. Con `everyone` (modo global) no se usa.
  phones?: ReadonlySet<string>;
  // GLOBAL (PLUSMEDIK_AGENT=live): TODOS los contactos elegibles (los que se pueden identificar), menos los números excluidos, que siguen siempre con el agente de siempre. Sin porcentajes.
  everyone?: { exclude: ReadonlySet<string>; contactKeyFor(phone: string): string | undefined };
  switch: PilotSwitch;
  context: AgentContextOptions;
  // Derivación humana: solo si está habilitada Y el turno trae un ejecutor registrado (cola al CRM). Hoy en producción no hay CRM, así que no está disponible.
  handoffEnabled?: boolean;
  deadlineMs?: number;
  log(event: string, data: Record<string, unknown>): void;
  now?: () => number;
}

export interface AgentPilot {
  readonly mode: "pilot" | "live";
  isPilot(phone: string): boolean;
  // Decide y verifica la respuesta de UN lote de texto de un contacto del piloto. `undefined`: que responda la ruta de siempre.
  produce(input: { from: string; turns: readonly ObservedTurn[]; handoff?: (reason: HandoffReason) => Promise<boolean>; trace?: TraceCollector }): Promise<PilotReply | undefined>;
}

const digits = (phone: string): string => phone.replace(/\D/g, "");

// ¿Es un contacto elegible? Debe poder identificarse (clave del contacto = HMAC del teléfono y la línea): sin clave NO entra, para no tratar a nadie sin la separación de conversaciones que exige la memoria.
const identifiable = (contactKey: string | undefined): boolean => contactKey !== undefined && /^[0-9a-f]{8,}$/.test(contactKey);

export function createAgentPilot(options: AgentPilotOptions): AgentPilot {
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? PILOT_LIMITS.deadlineMs;
  const fallback = (reason: string, extra: Record<string, unknown> = {}): undefined => { options.log("agent_pilot", { status: "FALLBACK", reason, ...extra }); return undefined; };
  // Fallo del MODELO (sin crédito, 429, caída, plazo): silencio. Antes caía a la ruta de siempre, que sin modelo respondía textos genéricos o cotizaba palabras sueltas (07-dic, OpenAI sin crédito).
  const modelDown = (reason: string, extra: Record<string, unknown> = {}): PilotReply => {
    options.log("agent_pilot", { status: "SILENT_MODEL_DOWN", reason, ...extra });
    return { body: "", result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", quality: "ANSWER", quotedStudyIds: [], silent: true, modelDown: true };
  };
  const isPilot = (phone: string): boolean => {
    const own = digits(phone);
    if (options.everyone) return !options.everyone.exclude.has(own) && identifiable(options.everyone.contactKeyFor(phone));
    return options.phones?.has(own) ?? false;
  };
  // Corta-circuito (por instancia): si el modelo falla seguido (cuota, caída, plazo), durante un minuto NO se le espera: todos responden por la ruta de siempre al instante. Así una caída de OpenAI no retrasa a nadie.
  let failures = 0;
  let openUntil = 0;
  const noteOutcome = (modelWorked: boolean): void => {
    if (modelWorked) { failures = 0; return; }
    failures += 1;
    if (failures >= PILOT_LIMITS.breakerFailures) {
      openUntil = now() + PILOT_LIMITS.breakerOpenMs;
      failures = 0;
      options.log("agent_pilot_breaker", { open: true, forMs: PILOT_LIMITS.breakerOpenMs });
    }
  };

  return {
    mode: options.everyone ? "live" : "pilot",
    isPilot,
    async produce({ from, turns, handoff, trace }) {
      if (!isPilot(from) || turns.length === 0) return undefined;
      const started = now();
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // 1. Interruptor: apagado o ilegible → ruta de siempre, sin tocar el modelo.
        if (!(await options.switch.enabled())) {
          trace?.add("PRE_LLM", "PILOT_SWITCH_OFF", "FALLBACK" === "FALLBACK" ? "WARN" : "INFO", "Interruptor del agente apagado o ilegible; cae a modo esencial.");
          return fallback("SWITCH_OFF");
        }
        if (now() < openUntil) {
          trace?.add("PRE_LLM", "BREAKER_OPEN", "ERROR", "Corta-circuito abierto por fallos previos del LLM; silencio sin llamar al modelo.");
          return modelDown("BREAKER_OPEN");
        }
        const run = (async (): Promise<PilotReply | undefined> => {
          // 2. Mensajes del lote, mensajes recientes y herramientas.
          const prepared = await prepareAgentTurn(options.context, from, turns);
          if (prepared.kind === "skip") {
            trace?.add("PRE_LLM", `PREPARE_SKIP_${prepared.reason}`, "DROP", `prepareAgentTurn saltó el LLM (${prepared.reason}); cae a modo esencial.`, { reason: prepared.reason, mediaSkipped: prepared.mediaSkipped });
            return fallback(prepared.reason);
          }
          // Solo un saludo y nadie le respondió en las últimas 24 h (saludos previos sin respuesta no cuentan): el menú de intención, texto fijo del sistema (sin modelo).
          // Igual con una apertura sin intención concreta («Dra», «?», «¿con quién deseaba hablar?»): revisión del 21-nov.
          if (shouldShowGreetingMenu(isOpeningOnly(prepared.utterances), prepared.recent, isOpeningText)) {
            trace?.add("PRE_LLM", "MENU_SHOWN", "INFO", "Solo saludo/apertura sin conversación previa; muestra menú fijo sin llamar al LLM.");
            options.log("agent_pilot", { status: "MENU", utterances: prepared.utterances.length, latencyMs: now() - started, model: options.modelName });
            options.log("agent_menu", { event: "SHOWN" });
            return { body: greetingMenu(new Date(now())), result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", signature: "AGENT:MENU", quality: "ANSWER", quotedStudyIds: [], menu: true };
          }
          // Un número que NO está en el menú, justo después del menú («7»): texto fijo que vuelve a mostrar las opciones (sin modelo). Los números válidos ya llegaron traducidos a su opción.
          const lone = prepared.utterances.length === 1 ? menuNumberOf(prepared.utterances[0]!.text) : undefined;
          const lastAssistant = lastAssistantMessage(prepared.recent);
          if (lone !== undefined && lastAssistant && isMenuMessage(lastAssistant)) {
            trace?.add("PRE_LLM", "MENU_INVALID_CHOICE", "WARN", `Número fuera del menú (${lone}); reenvía opciones sin llamar al LLM.`, { number: lone });
            options.log("agent_menu", { event: "INVALID_CHOICE" });
            return { body: ["Esa opción no está en el menú 😊 Elige una de estas:", "", ...MENU_LINES, "", MENU_CLOSING].join("\n"), result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", signature: "AGENT:MENU", quality: "ANSWER", quotedStudyIds: [], menuEvent: { event: "INVALID_CHOICE" } };
          }
          // Camino 1 sin estudios todavía («¿cuánto me sale?», «quiero cotizar», o el «1» del menú): su texto fijo, sin modelo. Solo sin conversación previa (o justo después del menú): con una cotización a
          // la vista, «¿cuánto me sale?» es una pregunta sobre ella y la atiende el agente.
          const afterMenu = lastAssistant !== undefined && isMenuMessage(lastAssistant);
          const quoteAskByNumber = prepared.utterances.some((utterance) => utterance.text === MENU_OPTIONS[0]!.canonical);
          if (isQuoteAskOnly(prepared.utterances) && (afterMenu || prepared.recent.every((entry) => entry.from === "PATIENT" && isOpeningText(entry.text)))) {
            trace?.add("PRE_LLM", "QUOTE_ASK_SHORTCIRCUIT", "INFO", "Pedido de cotización sin estudios nombrados; responde texto fijo sin llamar al LLM.");
            options.log("agent_pilot", { status: "QUOTE_ASK", utterances: prepared.utterances.length, latencyMs: now() - started, model: options.modelName });
            const reply: PilotReply = { body: QUOTE_ASK_MESSAGE, result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", signature: "AGENT:QUOTE_ASK", quality: "ANSWER", quotedStudyIds: [] };
            return afterMenu && !quoteAskByNumber ? { ...reply, menuEvent: { event: "CHOSEN", option: "QUOTE", via: "WORDS" } } : reply;
          }
          const capabilities: Capabilities = { handoff: Boolean(options.handoffEnabled && handoff), quote: options.context.capabilities?.quote ?? true };
          // Pide una persona y aquí NO se puede registrar la derivación (sin cola al CRM): el modelo no responde «no puedo pasarle con alguien» (suena a sistema roto); lo atiende el modo esencial, que da el texto fijo de derivación.
          // Si en el mismo mensaje piden precios, el agente los atiende.
          if (!capabilities.handoff && asksPersonOnly(prepared.utterances)) {
            trace?.add("PRE_LLM", "HUMAN_NO_HANDOFF_FALLBACK", "WARN", "Pide una persona y handoff=false; cae al modo esencial sin llamar al LLM.");
            return fallback("HUMAN_NO_HANDOFF");
          }
          // 3. Decide (plan → herramientas → texto libre → verificación por procedencia → derivación registrada si hace falta).
          const decision = await runAgentTurn(
            { model: options.model, tools: prepared.tools, ...(capabilities.handoff && handoff ? { handoff } : {}), cancelled: () => cancelled, ...(trace ? { trace } : {}) },
            { utterances: prepared.utterances, recent: prepared.recent, capabilities, now: new Date(now()) }
          );
          options.log("agent_pilot", { ...summarizeDecision(decision, { utterances: prepared.utterances.length, mediaSkipped: prepared.mediaSkipped, latencyMs: now() - started, model: options.modelName }), ...(decision.handoffRegistered ? { handoff: "REGISTERED" } : {}) });
          // El modelo «funcionó» si respondió (aunque el verificador lo rechazara); falló si hubo error del proveedor.
          noteOutcome(decision.status !== "MODEL_ERROR");
          if (decision.status === "MODEL_ERROR") return modelDown("MODEL_ERROR");
          // Claramente ajeno al laboratorio y nada pendiente: no se responde (el turno se cierra sin respuesta, sin caer al modo esencial).
          if (decision.status === "SILENT" && !cancelled) return { body: "", result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", quality: "ANSWER", quotedStudyIds: [], silent: true };
          // Un texto rechazado con la cotización del sistema ya armada trae una respuesta de respaldo (frase fija + cotización): se envía esa, no el modo esencial (01-dic).
          const usable = decision.status === "VERIFIED" || (decision.status === "REJECTED" && decision.quoted === true);
          if (!usable || !decision.reply || cancelled) {
            trace?.add("FALLBACK", "PILOT_FALLBACK_TO_ESSENTIAL", "DROP", `Decisión no usable (status=${decision.status}, cancelled=${cancelled}); cae al modo esencial.`);
            return undefined;
          }
          // El redactor solo saludó («Hola, buenos días.») o preguntó en general qué necesita, sin ningún dato: sale el menú, que ofrece todos los caminos (revisión del 21-nov).
          if (decision.toolRuns.length === 0 && !decision.quoted && !decision.handoffRequested && isUnhelpfulReply(decision.reply)) {
            trace?.add("POST_PLAN", "UNHELPFUL_REPLY_REPLACED", "WARN", "Respuesta del redactor detectada como genérica/inútil; reemplazada por menú.", { originalReply: decision.reply });
            options.log("agent_menu", { event: "SHOWN", reason: "UNHELPFUL_REPLY" });
            return { body: greetingMenu(new Date(now())), result: "conversation", processingStatus: "COMPLETED", stale: "NEWER_TURN", signature: "AGENT:MENU", quality: "ANSWER", quotedStudyIds: [], menu: true };
          }
          const reply = replyOf(decision);
          // Respondió al menú con palabras: qué camino tomó el agente (cotizar, ubicación, domicilio, persona u otro).
          // (Un número ya traducido a su opción llega como la frase canónica: ya se contó como NUMBER.)
          const byNumber = prepared.utterances.some((utterance) => MENU_OPTIONS.some((option) => option.canonical === utterance.text));
          return lastAssistant && isMenuMessage(lastAssistant) && !byNumber ? { ...reply, menuEvent: { event: "CHOSEN", option: chosenPath(decision), via: "WORDS" } } : reply;
        })();
        const limit = new Promise<"TIMEOUT">((resolve) => { timer = setTimeout(() => resolve("TIMEOUT"), deadlineMs); timer.unref?.(); });
        const winner = await Promise.race([run, limit]);
        if (winner === "TIMEOUT") {
          cancelled = true;
          noteOutcome(false);
          trace?.add("ERROR", "PILOT_DEADLINE_TIMEOUT", "ERROR", `Plazo máximo del piloto vencido (${deadlineMs} ms); silencio.`, { latencyMs: now() - started });
          return modelDown("DEADLINE", { latencyMs: now() - started });
        }
        return winner;
      } catch {
        cancelled = true;
        trace?.add("ERROR", "PILOT_UNHANDLED_ERROR", "ERROR", "Error inesperado en createAgentPilot; silencio.");
        return modelDown("ERROR");
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  };
}

// El camino que tomó el agente ante una respuesta al menú con palabras (solo para medir).
function chosenPath(decision: Awaited<ReturnType<typeof runAgentTurn>>): "QUOTE" | "LOCATION" | "HOME_VISIT" | "HUMAN" | "OTHER" {
  if (decision.reply?.startsWith(homeVisitMessage(false).slice(0, 40))) return "HOME_VISIT";
  if (decision.handoffRequested) return "HUMAN";
  if (decision.toolRuns.some((run) => run.tool === "quote_studies" || run.tool === "find_studies")) return "QUOTE";
  if (decision.toolRuns.some((run) => run.tool === "lab_info")) return "LOCATION";
  return "OTHER";
}

// Si el agente dio la ubicación sin el enlace del mapa (a veces lo omite), se agrega el enlace APROBADO que trajo lab_info: con él sale también la foto del laboratorio.
export function withMapLink(body: string, facts: Awaited<ReturnType<typeof runAgentTurn>>["facts"]): string {
  if (MAPS_LINK.test(body)) return body;
  const link = facts.filter((fact) => fact.source === "LAB_INFO").map((fact) => MAPS_LINK.exec(fact.text)?.[0]).find((found): found is string => found !== undefined);
  return link ? `${body}\n\n📍 Mapa: ${link}` : body;
}

function replyOf(decision: Awaited<ReturnType<typeof runAgentTurn>>): PilotReply {
  const quoted = decision.quoted === true;
  // Qué le pasa a lo que el paciente pidió, para la memoria: cotizado (completo o PARCIAL: lo que falta sigue a la vista) o atendido.
  const quality: ReplyQuality = quoted ? (decision.quotePartial ? "UNRESOLVED" : "QUOTE") : "ANSWER";
  const quotedStudyIds = quoted ? [...new Set(decision.facts.filter((fact) => fact.source === "QUOTE_ENGINE").flatMap((fact) => fact.refs).filter((ref) => ref.startsWith("study:")).map((ref) => ref.slice(6)))] : [];
  return {
    body: withMapLink(decision.reply!, decision.facts),
    result: quoted ? "quoted" : "conversation",
    processingStatus: "COMPLETED",
    stale: "NEWER_TURN",
    // Firma de la respuesta para la guarda de repeticiones: QUÉ se respondió (huella del texto), no solo el tipo (04-dic, ver answerFingerprint).
    signature: answerFingerprint(quoted ? "QUOTE" : decision.handoffRegistered ? "HANDOFF" : "ANSWER", decision.reply!),
    quality,
    quotedStudyIds
  };
}
