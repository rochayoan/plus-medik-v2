import { HOME_VISIT_THANKS, homeVisitMessage, homeVisitStageOf } from "../home-visit.js";
import { asksPreparation, guidanceFacts, guidanceFor, withPreparationNote } from "./clinical-guidance.js";
import { isCourtesyOnly } from "./courtesy.js";
import { stripPaymentTalk } from "../payment-talk.js";
import { plain } from "../text-normalize.js";
import { describeProviderError } from "../provider-error.js";
import type { AgentDecision, AgentModel, Capabilities, Fact, HandoffReason, ModelUsage, RecentEntry, Utterance, Violation } from "./contracts.js";
import { runToolCalls, type ToolRegistry } from "./tools.js";
import { filterAdministrativeQuoteCalls } from "./intent-guard.js";
import { addToPreviousQuote, applyOptionChoice, ASK_WHICH_OPTIONS, isBareYesToOptions, keepPreviousQuote, lastOffer } from "./option-choice.js";
import { resultsStageOf } from "../results-silence.js";
import { verifyReply } from "./verify.js";
import { directQuoteNeed } from "../study-needs.js";
import { unansweredRecent } from "./unanswered.js";
import { asksVisit, VISIT_GUIDE } from "./visit-intent.js";
import { postQuoteConfirmMessage, standingHoursFact } from "../business-answers.js";
import { isStrictYesAfterQuote } from "../quote-confirm.js";
import { lastQuotePreparation } from "./visit-facts.js";

// Tubería FIJA y corta del agente conversacional (no un bucle libre del modelo): 1) el modelo decide qué consultar (a veces nada: saludos, agradecimientos, charla) → 2) herramientas de solo lectura →
// 3) el modelo redacta en TEXTO LIBRE con lo que devolvieron → 4) verificación por procedencia (cifras, dinero, promesas de una persona), con un segundo intento si algo se rechaza.
// «Sin datos» de una herramienta NO es un fallo: el modelo lo sabe y responde con honestidad. Ante un error del modelo devuelve un estado y sin mensaje; quien responde usa el modo esencial.

// off = apagado; live = el agente conversacional ÚNICO atiende a todos los contactos elegibles, con el interruptor de emergencia de la base (src/agent/pilot.ts) y el MODO ESENCIAL (textos fijos, catálogo,
// cotización y derivación deterministas) cuando el interruptor está apagado o el modelo no puede responder.
export type AgentMode = "off" | "live";

// PLUSMEDIK_LLM_CONVERSATION=on (la bandera de la capa conversacional) enciende el agente; cualquier otro valor lo deja apagado (una errata nunca lo enciende).
export function resolveAgentMode(env: Record<string, string | undefined>): AgentMode {
  return env.PLUSMEDIK_LLM_CONVERSATION?.trim().toLowerCase() === "on" ? "live" : "off";
}

export interface AgentTurnInput {
  utterances: readonly Utterance[];
  recent?: readonly RecentEntry[];
  capabilities?: Capabilities;
  now?: Date;
}

export interface AgentDeps {
  model: AgentModel;
  tools: ToolRegistry;
  // Ejecuta la derivación REGISTRADA a una persona (cola al CRM) cuando el plan la pidió y el texto pasó la verificación. Devuelve true solo si el caso quedó registrado. Sin él no existe la derivación.
  handoff?: (reason: HandoffReason) => Promise<boolean>;
  // true si el turno ya no puede producir efectos (venció el plazo y el modo esencial tomó el relevo): antes de derivar se comprueba, para no registrar un caso tardío.
  cancelled?: () => boolean;
  // Datos que el redactor tiene SIEMPRE, sin depender de que el plan los pida (04-dic): el horario general confirmado y la preparación ya indicada en la última cotización. Sin esto, por defecto,
  // salen de src/system-prompt.ts y de los mensajes recientes. El modelo decide si la conversación los necesita.
  standingFacts?: (input: { now: Date; recent: readonly RecentEntry[] }) => Array<Omit<Fact, "id">>;
}

export function defaultStandingFacts(input: { now: Date; recent: readonly RecentEntry[] }): Array<Omit<Fact, "id">> {
  return [standingHoursFact(input.now), lastQuotePreparation(input.recent)].filter((fact): fact is NonNullable<typeof fact> => fact !== undefined);
}

const EMPTY_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, calls: 0 };
const addUsage = (total: ModelUsage, used: Partial<ModelUsage> | undefined): ModelUsage => ({
  inputTokens: total.inputTokens + (used?.inputTokens ?? 0),
  outputTokens: total.outputTokens + (used?.outputTokens ?? 0),
  reasoningTokens: total.reasoningTokens + (used?.reasoningTokens ?? 0),
  calls: total.calls + 1
});

// Una salida del modelo que no se puede usar. SOLO códigos: `reason` (qué falló), `detail` (campo del esquema y tipo de problema, p. ej. «toolCalls.0.tool:invalid_value»; nunca valores) y `stage` (plan o respond).
export class AgentOutputError extends Error {
  constructor(readonly reason: string, readonly detail?: string, public stage?: "plan" | "respond") {
    super(`agent_output_${reason}`);
    this.name = "AgentOutputError";
  }
}

// Un error del modelo se describe SOLO con códigos de la lista blanca (sin mensaje, sin cuerpo). Una salida vacía o ilegible lleva su motivo, su etapa y el detalle del campo.
const modelFailure = (error: unknown): AgentDecision["modelError"] =>
  error instanceof AgentOutputError ? { cause: "INVALID_OUTPUT", ...(error.stage ? { stage: error.stage } : {}), reason: error.reason, ...(error.detail ? { detail: error.detail } : {}) } : describeProviderError(error);

const MAX_ATTEMPTS = 2;
export const QUOTE_FALLBACK_TEXT = "Claro, te dejo el detalle 👇";

const ALLIED_STRUCTURED_FIELDS = [
  /\bfecha de recepcion\b/,
  /\bcodigo\b/,
  /\bprocedencia\b/,
  /\bderivacion\b/
];
const ALLIED_SECONDARY_FIELDS = [
  /\banalisis\b/,
  /\bpaciente\b/
];
const ALLIED_EXPLICIT = /\b(?:laboratorio aliado|tarifa (?:de )?convenio|precio (?:de )?convenio)\b|\b(?:precio|tarifa|costo)s?\s+(?:de\s+|para\s+)?(?:madrid|aliado)\b/;

// Formatos de derivación de muestras entre laboratorios o tarifas de convenios/aliados (C3): solo una persona lo atiende, el agente calla siempre.
// Las consultas de médicos o pacientes («Doctora, le voy a enviar la muestra de mi paciente para análisis», «¿Tienen convenio con la Caja Nacional?») SÍ reciben respuesta o derivación normal.
// Charla social: risa o emojis de risa, corta y sin pregunta. Se usa solo con tema OTHER (las reglas no vieron nada del laboratorio) y sin nada pendiente.
const LAUGH = /\b(?:j[aeiou]){2,}j?\w*|\b(?:k){3,}\b|\bxd+\b|\blol\b/i;
const LAUGH_EMOJI = /[\u{1F602}\u{1F923}\u{1F605}\u{1F606}\u{1F601}\u{1F60A}\u{1F60B}\u{1F61C}\u{1F61D}\u{1F648}\u{1F92D}\u{1F92A}]/u;
export function isSocialChitChat(text: string): boolean {
  const raw = text.trim();
  if (!raw || raw.includes("?") || raw.includes("¿")) return false;
  // Pedir una persona, una urgencia o un dolor nunca es charla aunque venga con risa.
  if (/\b(?:persona|humano|asesor\w*|alguien|hablar|llam\w*|urgen\w*|dolor\w*|duele|sangr\w*|ayuda)\b/.test(plain(raw))) return false;
  const words = plain(raw).split(/\s+/).filter(Boolean);
  if (words.length > 10) return false;
  return LAUGH.test(plain(raw)) || LAUGH_EMOJI.test(raw);
}

// Preguntar SI el laboratorio ofrece convenio («¿Hacen precio de convenio para empresas?», «¿tienen tarifa de convenio?») es un posible cliente nuevo, no un aliado pidiendo su tarifa:
// no se calla (03-dic). La ficha de derivación sigue callando aunque traiga una pregunta.
const ASKS_IF_OFFERED = /\b(?:hacen|tienen|ofrecen|manejan|dan|hay|existe|existen|trabajan con|se puede|podemos|podria|quisiera saber|como (?:funciona|es|seria))\b/;
export function isAlliedLabMessage(text: string): boolean {
  const normalized = plain(text.slice(0, 2000));
  if (!normalized) return false;
  if (ALLIED_EXPLICIT.test(normalized) && !ASKS_IF_OFFERED.test(normalized)) return true;
  const structuredHits = ALLIED_STRUCTURED_FIELDS.filter((pattern) => pattern.test(normalized)).length;
  const secondaryHits = ALLIED_SECONDARY_FIELDS.filter((pattern) => pattern.test(normalized)).length;
  if (structuredHits >= 2 && structuredHits + secondaryHits >= 3) return true;
  if (structuredHits >= 2 && /\b(?:enviar|mandar|derivar|remitir)\b.*\bmuestra\b|\bderivacion\b/.test(normalized)) return true;
  return false;
}

export async function runAgentTurn(deps: AgentDeps, input: AgentTurnInput): Promise<AgentDecision> {
  const now = input.now ?? new Date();
  const capabilities = input.capabilities ?? { handoff: false, quote: true };
  const recent = input.recent ?? [];
  let usage = EMPTY_USAGE;
  const done = (decision: Omit<AgentDecision, "usage" | "toolRuns" | "facts" | "violations"> & Partial<Pick<AgentDecision, "toolRuns" | "facts" | "violations">>): AgentDecision =>
    ({ toolRuns: [], facts: [], violations: [], ...decision, usage });
  if (input.utterances.length === 0) return done({ status: "VERIFIED" });
  // Mensajes del paciente de los últimos minutos que quedaron sin respuesta (04-dic: la respuesta no sale si el paciente sigue escribiendo; esta tanda los contesta junto con lo nuevo).
  const unanswered = unansweredRecent(recent, input.now ?? new Date()).filter((entry) => !isCourtesyOnly(entry.text));
  // Solo agradecimientos, despedidas o «ya me atendieron»: no se responde (sin llamar al modelo). Un mensaje con algo más sigue el camino de siempre (también si antes quedó una pregunta sin responder).
  if (input.utterances.every((utterance) => isCourtesyOnly(utterance.text)) && unanswered.length === 0) return done({ status: "SILENT", planFallback: "courtesy_only" });
  // Convenio o laboratorio aliado detectado por formato/regla: se registra y el agente calla siempre sin gastar modelo ni cotizar.
  if (input.utterances.some((utterance) => isAlliedLabMessage(utterance.text))) {
    const attempt = capabilities.handoff && deps.handoff && !deps.cancelled?.();
    const registered = attempt ? await deps.handoff!("ALLIED_LAB").catch(() => false) : false;
    return done({ status: "SILENT", planFallback: "allied_lab_rule", handoffRequested: true, ...(registered ? { handoffRegistered: true } : {}) });
  }

  // «sí» / «ok» solo ante una lista de VARIAS opciones (p. ej. «🔎 Falta confirmar … ¿Es esto lo que falta?»): se pregunta cuáles, sin modelo y sin adivinar (05-dic).
  const combinedUtterance = input.utterances.map((utterance) => utterance.text).join(" ");
  if (isBareYesToOptions(combinedUtterance, recent)) return done({ status: "VERIFIED", reply: ASK_WHICH_OPTIONS, planFallback: "options_which" });
  // «sí» estricto justo después de una cotización entregada: confirma la visita sin volver a pedir estudios ni mostrar el menú.
  if (isStrictYesAfterQuote(combinedUtterance, recent)) {
    const prep = lastQuotePreparation(recent);
    const reply = prep
      ? `${postQuoteConfirmMessage(now)}\n\n${prep.text.replace(/^[^\n]*\n/, "🧪 *Recuerda:* ")}`
      : postQuoteConfirmMessage(now);
    return done({ status: "VERIFIED", reply, planFallback: "yes_after_quote" });
  }

  // 1. El modelo decide qué consultar. Una salida del plan que no se puede leer NO tumba el turno: se responde sin herramientas (y el motivo queda en el registro).
  const availableTools = deps.tools.list();
  const isGreetingOrCourtesy = (text: string) => isCourtesyOnly(text) || /^(?:hola+|buen(?:os|as)\s*(?:dias|tardes|noches)?|buenas)[!.,?\s]*$/i.test(text.trim());
  const needs = input.utterances.map((utterance) => directQuoteNeed(utterance.text));
  const needUtterances = input.utterances.filter((_, index) => Boolean(needs[index]));
  const directNeedQuote =
    needUtterances.length > 0 &&
    input.utterances.every((utterance, index) => Boolean(needs[index]) || isGreetingOrCourtesy(utterance.text)) &&
    availableTools.some((tool) => tool.name === "quote_studies");
  let plan;
  if (directNeedQuote) {
    plan = { toolCalls: [{ tool: "quote_studies", input: { studies: needUtterances.map((utterance) => utterance.text) } }] };
  } else {
    try {
      plan = await deps.model.plan({ utterances: input.utterances, recent, tools: availableTools, capabilities });
      usage = addUsage(usage, plan.usage);
    } catch (error) {
      return done({ status: "MODEL_ERROR", modelError: modelFailure(error) });
    }
  }
  // No cotizar por un error del planificador si el paciente está pidiendo
  // exclusivamente sus resultados, su enlace o un comprobante. Mantener
  // íntegra la cotización por texto y la continuidad de estudios.
  const guarded = filterAdministrativeQuoteCalls(plan.toolCalls, input.utterances);
  if (guarded.suppressed) {
    plan = { ...plan, toolCalls: guarded.calls, fallback: plan.fallback ?? "administrative_quote_suppressed" };
  }
  // Opciones del último mensaje: solo entra lo que el paciente ELIGIÓ (número, palabra que la distingue, «todas», «sí»), nunca toda la lista (src/agent/option-choice.ts).
  const choice = applyOptionChoice(plan.toolCalls, input.utterances.map((utterance) => utterance.text).join("\n"), recent);
  if (choice.changed) plan = { ...plan, toolCalls: choice.calls };
  // «¿Y cuánto cuesta?» sin nombrar nada tras una cotización: es sobre esa cotización; se vuelve a armar (si no eligió de una lista).
  if (choice.picked.length === 0) {
    const again = keepPreviousQuote(plan.toolCalls, input.utterances.map((utterance) => utterance.text).join("\n"), recent, choice.removedUnchosen);
    if (again.changed) plan = { ...plan, toolCalls: again.calls };
    // «y el de glucosa también», «agrégame la urea»: lo nuevo se suma a la cotización vigente (no depende de que el modelo repita lo anterior).
    else {
      const added = addToPreviousQuote(plan.toolCalls, input.utterances.map((utterance) => utterance.text).join("\n"), recent);
      if (added.changed) plan = { ...plan, toolCalls: added.calls };
    }
  }
  const planInfo = plan.fallback ? { planFallback: plan.fallback } : {};

  // SILENCIO ante lo CLARAMENTE ajeno al laboratorio. El modelo propone; el sistema exige además que las reglas tampoco vean nada del laboratorio (tema OTHER en todo lo escrito) y que no haya nada pendiente con el contacto (ni pregunta abierta ni mensaje del paciente sin responder).
  const lastEntry = recent[recent.length - 1];
  // Un «gracias» / «ok» del paciente después de la cotización la CIERRA (03-dic): las opciones que quedaron debajo ya no cuentan como algo pendiente, y ese «gracias» no es un mensaje sin responder.
  const closedByCourtesy = lastEntry?.from === "PATIENT" && isCourtesyOnly(lastEntry.text);
  const hasPendingFlow =
    ["ASKED", "NAME_ASKED"].includes(resultsStageOf(recent) ?? "") ||
    (!closedByCourtesy &&
      (lastOffer(recent) !== undefined || lastEntry?.from === "PATIENT" || (lastEntry?.from === "ASSISTANT" && /\?/.test(lastEntry.text))));
  if (plan.silent === true && input.utterances.every((utterance) => utterance.topic === "OTHER") && !hasPendingFlow) return done({ status: "SILENT", ...planInfo });
  // Charla con risa o emojis, sin pregunta ni nada del laboratorio, con la conversación cerrada («No me gusta mi cara 😂», 03-dic): no se contesta aunque el modelo no lo marque.
  // El modelo a veces la deriva («una persona te atenderá»): una broma no ocupa a recepción. Pedir una persona sí se respeta (isSocialChitChat no la cuenta como charla).
  if (!hasPendingFlow && plan.toolCalls.length === 0 && plan.handoff !== "ALLIED_LAB" && plan.handoff !== "HOME_VISIT" && input.utterances.every((utterance) => utterance.topic === "OTHER" && isSocialChitChat(utterance.text))) {
    return done({ status: "SILENT", planFallback: "social_chit_chat" });
  }

  // Convenio o laboratorio aliado: solo una persona lo atiende. Se registra el caso (si la derivación existe y está disponible) y el agente CALLA siempre: no se llama al redactor ni se envía nada.
  if (plan.handoff === "ALLIED_LAB") {
    const attempt = capabilities.handoff && deps.handoff && !deps.cancelled?.();
    const registered = attempt ? await deps.handoff!("ALLIED_LAB").catch(() => false) : false;
    return done({ status: "SILENT", ...planInfo, handoffRequested: true, ...(registered ? { handoffRegistered: true } : {}) });
  }

  // 2. Herramientas de solo lectura. «Sin datos» pasa al modelo como una nota, no como un fallo.
  const patientText = [...unanswered.map((entry) => entry.text), ...input.utterances.map((utterance) => utterance.text)].join("\n");
  const tooled = await runToolCalls(deps.tools, plan.toolCalls, { now, patientText });
  const { runs, blocks } = tooled;
  // Orientación general (src/agent/clinical-guidance.ts): preparación o valores de referencia sin dato del laboratorio. Reemplaza el «sin datos» del conocimiento (no se le dice al modelo que no lo invente).
  // Pregunta por la preparación y el plan no la buscó: se busca la del laboratorio (lista de estudios) en lo que escribió y, si no nombra el estudio, en los mensajes recientes (p. ej. la cotización anterior).
  const preparationFacts = asksPreparation(patientText) && !tooled.facts.some((fact) => fact.refs.some((ref) => ref.startsWith("preparation:"))) ? await lookUpPreparation(deps.tools, patientText, recent, now) : [];
  const choiceFacts: Fact[] = choice.removedUnchosen
    ? [{ id: "option_choice:1", source: "QUOTE_ENGINE", text: "Le mostraste opciones y NO eligió ninguna, así que no se agregó ninguna a su cotización. En una frase pregúntale cuál quiere agregar (puede responder con el número o con el nombre, como le salga). No repitas la lista ni los precios.", refs: [] }]
    : choice.questionOnly
      ? [{ id: "option_choice:question", source: "QUOTE_ENGINE", text: "El paciente solo preguntó por esa opción (no pidió agregarla todavía). Responde su consulta con el dato de esa opción y pregúntale si quiere agregarla a su cotización.", refs: [] }]
      : [];
  const toolFacts = [...tooled.facts, ...preparationFacts, ...choiceFacts];
  const guidance = guidanceFor(patientText, toolFacts);
  // Lo que ya trajeron las herramientas no se repite (p. ej. lab_info ya devolvió el horario).
  const standing: Fact[] = (deps.standingFacts ?? defaultStandingFacts)({ now, recent })
    .filter((fact) => !toolFacts.some((other) => other.text.includes(fact.text) || fact.text.includes(other.text)))
    .map((fact, index) => ({ ...fact, id: `standing:${index + 1}` }));
  // Arregla su visita y su última cotización trae preparación (04-dic): indicación explícita de invitarlo y recordarle esa preparación (con los datos solos casi nunca la recordaba).
  // Si la cotización salió sin el bloque de preparación (p. ej. sin preparaciones aprobadas agregadas), se busca la aprobada de esos estudios con la herramienta de siempre.
  const visiting = asksVisit(patientText);
  const quotePreparationShown = standing.some((fact) => fact.source === "QUOTE_ENGINE" && /Preparación que ya se le indicó/.test(fact.text));
  const lastQuoteText = visiting && !quotePreparationShown ? [...recent].reverse().find((entry) => entry.from === "ASSISTANT" && /Total de los estudios cotizados/.test(entry.text))?.text : undefined;
  const fetchedPreparation: Fact[] =
    lastQuoteText && !toolFacts.some((fact) => fact.refs.some((ref) => ref.startsWith("preparation:"))) && deps.tools.get("study_preparation")
      ? (await runToolCalls(deps.tools, [{ tool: "study_preparation", input: { text: lastQuoteText.slice(0, 1500) } }], { now, patientText: lastQuoteText.slice(0, 1500) }).catch(() => ({ facts: [] as Fact[] }))).facts.map((fact) => ({ ...fact, id: `visit:${fact.id}` }))
      : [];
  const visitGuide: Fact[] = visiting && (quotePreparationShown || fetchedPreparation.length > 0) ? [{ ...VISIT_GUIDE, id: "visit:guide" }] : [];
  const facts = [...(guidance.length > 0 ? [...toolFacts, ...guidanceFacts(guidance)] : toolFacts), ...standing, ...fetchedPreparation, ...visitGuide];
  const preparationFigures = guidance.includes("PREPARATION") || facts.some((fact) => fact.refs.some((ref) => ref.startsWith("preparation:")));
  const notes = guidance.length > 0 || preparationFacts.length > 0 ? tooled.notes.filter((note) => !note.startsWith("lab_info:")) : tooled.notes;
  const guidanceInfo = guidance.length > 0 ? { guidance } : {};
  // Hay cotización si algún bloque trae precios (la cotización o las opciones). El aviso de los estudios que confirma la doctora no trae precios: solo, no es una cotización.
  const hasQuoteBlock = blocks.some((block) => /\bBs \d/.test(block));
  const quotePartial = facts.some((fact) => fact.source === "QUOTE_ENGINE" && /PARCIAL/.test(fact.text));
  // Una pregunta GENERAL de preparación o de valores de referencia no es una consulta médica: se responde con orientación general, sin derivar (si el plan la marcó MEDICAL).
  const plannedHandoff = plan.handoff === "MEDICAL" && guidance.length > 0 ? undefined : plan.handoff;
  const handoff = plannedHandoff !== undefined && capabilities.handoff && Boolean(deps.handoff) ? plannedHandoff : undefined;
  const base = { toolRuns: runs, facts, ...planInfo, ...guidanceInfo };

  // Estudios a DOMICILIO: texto fijo definido por el dueño (19-nov, como responde la Dra), sin redactor. Si además pidió precios, la cotización del catálogo va debajo. La promesa de que una persona confirma
  // solo se agrega si el caso QUEDÓ registrado.
  // El aviso al CRM ya NO sale aquí: sale cuando el paciente manda sus datos (src/turns.ts, dueño 21-nov), para que la alarma llegue con todo listo.
  if (plan.handoff === "HOME_VISIT") {
    // (04-dic) El pedido de datos YA se envió: no se repite (caso real: tras mandar fotos y «Confirmado, mañana 08:30», recibió otra vez el mismo texto). Si se pidieron los datos, lo que manda ahora es la
    // coordinación de la visita: se agradece UNA vez y el caso va al CRM (como cuando llegan los datos, src/turns.ts). Si ya se agradeció, lo atiende la Dra: silencio. Una cotización pedida sale igual.
    const stage = homeVisitStageOf(recent);
    if (stage !== undefined) {
      const quoteOnly = hasQuoteBlock ? { quoted: true, ...(quotePartial ? { quotePartial: true } : {}) } : {};
      if (stage === "THANKED" && blocks.length === 0) return done({ status: "SILENT", ...base, planFallback: "home_visit_thanked" });
      const attempt = stage === "ASKED" && capabilities.handoff && deps.handoff && !deps.cancelled?.();
      const registered = attempt ? await deps.handoff!("HOME_VISIT").catch(() => false) : false;
      const reply = [...(stage === "ASKED" ? [HOME_VISIT_THANKS] : []), ...blocks].join("\n\n");
      return done({ status: "VERIFIED", ...base, reply, ...quoteOnly, handoffRequested: true, ...(registered ? { handoffRegistered: true } : {}) });
    }
    const reply = [homeVisitMessage(false), ...blocks].join("\n\n");
    return done({ status: "VERIFIED", ...base, reply, ...(hasQuoteBlock ? { quoted: true, ...(quotePartial ? { quotePartial: true } : {}) } : {}), handoffRequested: true });
  }

  // 3. y 4. Redacción en texto libre y verificación. Hasta DOS intentos: si la verificación rechaza el primero, el modelo recibe solo los códigos de lo que falló. Nunca más (costo y tiempo acotados).
  let feedback: Violation[] | undefined;
  let firstViolations: Violation[] | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let text: string;
    try {
      const response = await deps.model.respond({ utterances: input.utterances, recent, facts, notes, hasQuoteBlock, capabilities, handoff: handoff !== undefined, ...(feedback ? { feedback } : {}) });
      usage = addUsage(usage, response.usage);
      // Métodos de pago: por ahora no se dice nada. Si el redactor los menciona, esas oraciones se IGNORAN (no se rechaza el mensaje): queda lo demás.
      text = stripPaymentTalk(response.text, { split: "sentence" }).trim();
    } catch (error) {
      return done({ status: "MODEL_ERROR", ...base, modelError: modelFailure(error), ...(firstViolations ? { repairs: 1, firstViolations } : {}) });
    }
    const problems = verifyReply({ text, facts, patientText, handoff: handoff !== undefined, guidanceFigures: preparationFigures });
    const repairInfo = firstViolations ? { repairs: 1, firstViolations } : {};
    if (problems.length === 0) {
      // Pasar con una persona: el texto solo puede decirlo si el caso QUEDÓ registrado. Se ejecuta DESPUÉS de verificar y ANTES de entregar el mensaje; si no se registra, no hay mensaje.
      if (handoff !== undefined) {
        const registered = deps.handoff && !deps.cancelled?.() ? await deps.handoff(handoff).catch(() => false) : false;
        if (!registered) return done({ status: "HANDOFF_FAILED", ...base, handoffRequested: true, ...repairInfo });
      }
      // «Lo confirma la doctora» (estudios fuera del catálogo): aviso al CRM, mejor esfuerzo; la respuesta no depende de eso (dueño, 21-nov).
      if (blocks.some((block) => block.startsWith("👩‍⚕️")) && capabilities.handoff && deps.handoff && !deps.cancelled?.()) await deps.handoff("STUDY_TO_CONFIRM").catch(() => false);
      // La cotización (precios del catálogo) la agrega el SISTEMA tal cual la armó el motor.
      const reply = [guidance.includes("PREPARATION") ? withPreparationNote(text) : text, ...blocks].join("\n\n");
      return done({ status: "VERIFIED", ...base, reply, ...(hasQuoteBlock ? { quoted: true, ...(quotePartial ? { quotePartial: true } : {}) } : {}), ...(handoff !== undefined ? { handoffRequested: true, handoffRegistered: true } : {}), ...repairInfo });
    }
    if (attempt === MAX_ATTEMPTS) {
      // El TEXTO del redactor se rechazó dos veces, pero la cotización del sistema (precios del catálogo) ya estaba armada: se envía con una frase fija en vez de perderla y caer al texto
      // genérico «escríbeme los nombres de los estudios» (simulación del 01-dic: «¿y cuánto cuesta?» tras cotizar el cultivo micológico). Sin derivación de por medio.
      if (hasQuoteBlock && handoff === undefined && blocks.some((block) => block.startsWith("👩‍⚕️")) && capabilities.handoff && deps.handoff && !deps.cancelled?.()) await deps.handoff("STUDY_TO_CONFIRM").catch(() => false);
      // Sigue contando como RECHAZADO (la medición del verificador no cambia); el piloto envía esta respuesta de respaldo en vez del modo esencial.
      if (hasQuoteBlock && handoff === undefined) return done({ status: "REJECTED", ...base, reply: [QUOTE_FALLBACK_TEXT, ...blocks].join("\n\n"), quoted: true, ...(quotePartial ? { quotePartial: true } : {}), violations: problems, ...repairInfo });
      return done({ status: "REJECTED", ...base, violations: problems, ...repairInfo });
    }
    feedback = firstViolations = problems;
  }
  return done({ status: "REJECTED", ...base });
}

// La preparación del laboratorio para lo que pregunta el paciente: primero en su mensaje, luego en los mensajes recientes (del más nuevo al más viejo). Nunca lanza.
async function lookUpPreparation(tools: ToolRegistry, patientText: string, recent: readonly RecentEntry[], now: Date) {
  if (!tools.get("study_preparation")) return [];
  for (const text of [patientText, ...[...recent].reverse().slice(0, 4).map((entry) => entry.text)]) {
    if (text.trim().length < 2) continue;
    const { facts } = await runToolCalls(tools, [{ tool: "study_preparation", input: { text: text.slice(0, 1500) } }], { now, patientText }).catch(() => ({ facts: [] as Fact[] }));
    if (facts.length > 0) return facts;
  }
  return [];
}

// Respuesta fija ante un pedido de estudios a domicilio: vive en src/home-visit.ts (los turnos reconocen el paso por ese texto).
export { homeVisitMessage } from "../home-visit.js";
