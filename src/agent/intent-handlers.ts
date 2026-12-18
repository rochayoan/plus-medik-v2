import type { CatalogStudy } from "../types.js";
import { AT_DOOR_MESSAGE } from "../at-door.js";
import { standingHoursFact } from "../business-answers.js";
import { greetingMenu } from "../greeting-menu.js";
import { HOME_VISIT_THANKS } from "../home-visit.js";
import { HUMAN_REQUEST_MESSAGE } from "../human-request.js";
import { RESULT_CORRECTION_MESSAGE } from "../result-correction.js";
import { RESULTS_NAME_ASK } from "../results-silence.js";
import type { Capabilities, Fact, HandoffReason, ModelUsage, RecentEntry, ToolCall } from "./contracts.js";
import type { ClassifiedIntent, IntentRouterResult, RouterIntent } from "./intent-router.js";
import { classifyIntents, mergeUnansweredTexts } from "./intent-router.js";
import { AGENT_LIMITS, RESPOND_INSTRUCTIONS, type AgentClient } from "./openai.js";
import { answerFingerprint, withMapLink } from "./pilot.js";
import { QUOTE_FALLBACK_TEXT, homeVisitMessage } from "./pipeline.js";
import { buildAgentTools, QUOTE_ASK_MESSAGE, type AgentContextOptions } from "./shadow.js";
import { runToolCalls, type ToolRegistry } from "./tools.js";
import type { TraceCollector } from "../trace.js";
import { verifyReply } from "./verify.js";

/**
 * Registro modular de ramas por intención (Fase 2).
 *
 * Cada intención del `IntentRouter` se atiende en su propio handler aislado,
 * extrayendo `quotedStudyIds`, ejecutando derivaciones CRM (`STUDY_TO_CONFIRM`,
 * `HOME_VISIT`, `ALLIED_LAB`, `HUMAN_REQUEST`, `MEDICAL`) y respetando los datos
 * aprobados (sin inventar información comercial ni clínica).
 */

export interface IntentHandlerContext {
  texts: readonly string[];
  recent: readonly RecentEntry[];
  now: Date;
  tools: ToolRegistry;
  capabilities: Capabilities;
  client?: AgentClient;
  catalog?: readonly CatalogStudy[];
  handoff?: (reason: HandoffReason) => Promise<boolean>;
  trace?: TraceCollector;
  totalIntents?: number;
}

export interface BranchOutput {
  reply?: string;
  blocks?: string[];
  facts?: Fact[];
  quotedStudyIds?: string[];
  handoffReason?: HandoffReason;
  handoffRegistered?: boolean;
  silent?: boolean;
  menu?: boolean;
  result?: "conversation" | "quoted";
}

export type IntentHandler = (
  classified: ClassifiedIntent,
  ctx: IntentHandlerContext
) => Promise<BranchOutput>;

export type IntentHandlerRegistry = Record<RouterIntent, IntentHandler>;

export interface RoutedTurnOutput {
  body: string;
  silent: boolean;
  menu: boolean;
  result: "conversation" | "quoted";
  quotedStudyIds: string[];
  handoffReasons: HandoffReason[];
  signature?: string;
  usage?: Partial<ModelUsage>;
}

const DEFAULT_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, calls: 0 };

function mergeUsage(base: ModelUsage, add?: Partial<ModelUsage>): ModelUsage {
  if (!add) return base;
  return {
    inputTokens: base.inputTokens + (add.inputTokens ?? 0),
    outputTokens: base.outputTokens + (add.outputTokens ?? 0),
    reasoningTokens: base.reasoningTokens + (add.reasoningTokens ?? 0),
    calls: base.calls + (add.calls ?? 1)
  };
}

export function extractQuotedStudyIds(facts: readonly Fact[]): string[] {
  return [
    ...new Set(
      facts
        .filter((fact) => fact.source === "QUOTE_ENGINE")
        .flatMap((fact) => fact.refs)
        .filter((ref) => ref.startsWith("study:"))
        .map((ref) => ref.slice(6))
    )
  ];
}

async function draftWithModel(options: {
  client: AgentClient;
  texts: readonly string[];
  recent: readonly RecentEntry[];
  facts: readonly Fact[];
  notes: readonly string[];
  handoff?: boolean;
  trace?: TraceCollector;
}): Promise<{ text?: string; usage?: Partial<ModelUsage> }> {
  const recentBlock = options.recent
    .slice(-6)
    .map((r) => `[${r.from}] ${r.text.slice(0, 1500)}`)
    .join("\n");
  const factsBlock = options.facts.map((f) => `- [${f.source}] ${f.text}`).join("\n");
  const notesBlock = options.notes.join("\n");
  const prompt = [
    `Historial reciente:\n"""\n${recentBlock || "(vacío)"}\n"""`,
    `Mensaje del paciente:\n"""\n${options.texts.join("\n")}\n"""`,
    factsBlock ? `Datos aprobados disponibles:\n${factsBlock}` : "Datos aprobados disponibles: (ninguno)",
    notesBlock ? `Notas de herramientas:\n${notesBlock}` : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  const res = await options.client.run({
    instructions: RESPOND_INSTRUCTIONS,
    input: prompt,
    maxOutputTokens: AGENT_LIMITS.maxOutputTokens,
    timeoutMs: AGENT_LIMITS.timeoutMs
  });
  const text = res.text.trim();
  const verification = verifyReply({
    text,
    facts: options.facts,
    patientText: options.texts.join("\n"),
    ...(options.handoff ? { handoff: true } : {})
  });
  if (verification.length > 0) {
    options.trace?.add("VERIFY", "ROUTER_REPLY_REJECTED", "WARN", "Respuesta redactada rechazada por verificación de hechos.", {
      violations: verification
    });
    return { usage: res.usage };
  }
  return { text, usage: res.usage };
}

export const INTENT_HANDLERS: IntentHandlerRegistry = {
  async QUOTE_STUDIES(classified, ctx) {
    if (classified.subAction === "ASK_HOW_TO_QUOTE" && classified.studies.length === 0) {
      ctx.trace?.add("POST_PLAN", "ROUTER_QUOTE_ASK", "INFO", "Pedido de cotización sin estudios nombrados todavía.");
      return { reply: QUOTE_ASK_MESSAGE, result: "conversation" };
    }
    if (!ctx.capabilities.quote) {
      return { reply: QUOTE_ASK_MESSAGE, result: "conversation" };
    }

    const studies = [...classified.studies];
    if (classified.subAction === "ADD_TO_QUOTE" && ctx.tools.get("conversation_state")) {
      const stateRes = await runToolCalls(ctx.tools, [{ tool: "conversation_state", input: {} }], {
        now: ctx.now,
        patientText: ctx.texts.join("\n")
      });
      const prevLine = stateRes.facts.find(
        (f) => f.source === "CONVERSATION_STATE" && f.text.includes("Última cotización entregada en esta conversación:")
      )?.text;
      if (prevLine) {
        const prefix = "Última cotización entregada en esta conversación:";
        const prevStudies = prevLine
          .slice(prevLine.indexOf(prefix) + prefix.length)
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);
        const existingLower = new Set(studies.map((s) => s.toLowerCase()));
        const merged = [
          ...prevStudies.filter((s) => !existingLower.has(s.toLowerCase())),
          ...studies
        ];
        studies.length = 0;
        studies.push(...merged);
        ctx.trace?.add("TOOLS", "ROUTER_CONVERSATION_STATE", "INFO", `Se acumularon ${prevStudies.length} estudio(s) previos en ADD_TO_QUOTE.`, {
          prevStudies,
          merged
        });
      }
    }

    const effectiveStudies = studies.length > 0 ? studies : [classified.question || ctx.texts.join(" ")];
    const quoteInput: { studies: string[]; guesses?: Array<{ written: string; guess: string }> } = {
      studies: effectiveStudies,
      ...(classified.guesses.length > 0 ? { guesses: classified.guesses } : {})
    };
    const calls: ToolCall[] = [{ tool: "quote_studies", input: quoteInput }];
    const toolRes = await runToolCalls(ctx.tools, calls, { now: ctx.now, patientText: ctx.texts.join("\n") });
    const quotedStudyIds = extractQuotedStudyIds(toolRes.facts);
    const needsDoctorConfirm = toolRes.blocks.some((block) => block.startsWith("👩‍⚕️"));
    let doctorConfirmRegistered = false;
    if (needsDoctorConfirm && ctx.capabilities.handoff && ctx.handoff) {
      doctorConfirmRegistered = await ctx.handoff("STUDY_TO_CONFIRM").catch(() => false);
    }

    ctx.trace?.add("TOOLS", "ROUTER_QUOTE_STUDIES", "INFO", `Cotización ejecutada para: ${effectiveStudies.join(", ")}`, {
      studies: effectiveStudies,
      guesses: classified.guesses,
      quotedStudyIds,
      blocksCount: toolRes.blocks.length,
      needsDoctorConfirm,
      doctorConfirmRegistered
    });

    if (toolRes.blocks.length > 0) {
      return {
        reply: QUOTE_FALLBACK_TEXT,
        blocks: toolRes.blocks,
        facts: toolRes.facts,
        quotedStudyIds,
        ...(needsDoctorConfirm ? { handoffReason: "STUDY_TO_CONFIRM" as const, handoffRegistered: doctorConfirmRegistered } : {}),
        result: "quoted"
      };
    }

    return {
      facts: toolRes.facts,
      reply: "¿Podrías confirmarme el nombre exacto del estudio o enviarme una foto clara de tu receta para cotizártelo?",
      result: "conversation"
    };
  },

  async BRANCH_HOURS(classified, ctx) {
    const question = classified.question || ctx.texts.join("\n");
    const toolRes = await runToolCalls(ctx.tools, [{ tool: "lab_info", input: { question } }], {
      now: ctx.now,
      patientText: question
    });
    const hoursFactRaw = standingHoursFact(ctx.now);
    const hoursFact: Fact | undefined = hoursFactRaw ? { ...hoursFactRaw, id: "standing:hours" } : undefined;
    const facts = [...toolRes.facts, ...(hoursFact ? [hoursFact] : [])];
    ctx.trace?.add("TOOLS", "ROUTER_BRANCH_HOURS", "INFO", "Consulta de ubicación/horarios atendida.", {
      factsCount: facts.length
    });
    if (ctx.client) {
      const drafted = await draftWithModel({
        client: ctx.client,
        texts: [question],
        recent: ctx.recent,
        facts,
        notes: toolRes.notes,
        trace: ctx.trace
      });
      if (drafted.text) {
        return { reply: withMapLink(drafted.text, facts), facts, result: "conversation" };
      }
    }
    const fallbackFact = toolRes.facts[0]?.text ?? hoursFact?.text ?? "Atendemos las 24 horas en nuestra sede de Santa Cruz de la Sierra.";
    return { reply: withMapLink(fallbackFact, facts), facts, result: "conversation" };
  },

  async RESULTS_STATUS(classified, ctx) {
    if (classified.subAction === "CORRECTION") {
      const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("OUT_OF_SCOPE").catch(() => false) : false;
      ctx.trace?.add("POST_PLAN", "ROUTER_RESULTS_CORRECTION", "INFO", `Corrección de dato en resultado (CRM registrado: ${registered}).`);
      return { reply: RESULT_CORRECTION_MESSAGE, handoffReason: "OUT_OF_SCOPE", handoffRegistered: registered, result: "conversation" };
    }
    if (classified.subAction === "SEND_DATA") {
      const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("OUT_OF_SCOPE").catch(() => false) : false;
      ctx.trace?.add("POST_PLAN", "ROUTER_RESULTS_DATA_RECEIVED", "INFO", `Datos de resultado recibidos; derivado a recepción (CRM registrado: ${registered}).`);
      return {
        reply: "¡Gracias! Ya envié tus datos a recepción para que revisen tus resultados y te respondan a la brevedad.",
        handoffReason: "OUT_OF_SCOPE",
        handoffRegistered: registered,
        result: "conversation"
      };
    }
    ctx.trace?.add("POST_PLAN", "ROUTER_RESULTS_STATUS", "INFO", "Consulta de resultados: solicitando datos para recepción.");
    return { reply: RESULTS_NAME_ASK, result: "conversation" };
  },

  async HOME_VISIT(classified, ctx) {
    if (classified.subAction === "SEND_DATA") {
      const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("HOME_VISIT").catch(() => false) : false;
      ctx.trace?.add("POST_PLAN", "ROUTER_HOME_VISIT_DATA", "INFO", `Datos de domicilio recibidos (CRM registrado: ${registered}).`);
      return {
        reply: HOME_VISIT_THANKS,
        handoffReason: "HOME_VISIT",
        handoffRegistered: registered,
        result: "conversation"
      };
    }
    const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("HOME_VISIT").catch(() => false) : false;
    ctx.trace?.add("POST_PLAN", "ROUTER_HOME_VISIT", "INFO", `Toma a domicilio solicitada (CRM registrado: ${registered}).`);
    return {
      reply: homeVisitMessage(registered),
      handoffReason: "HOME_VISIT",
      handoffRegistered: registered,
      result: "conversation"
    };
  },

  async PAYMENT_INFO(classified, ctx) {
    const question = classified.question || ctx.texts.join("\n");
    const toolRes = await runToolCalls(ctx.tools, [{ tool: "lab_info", input: { question } }], {
      now: ctx.now,
      patientText: question
    });
    ctx.trace?.add("TOOLS", "ROUTER_PAYMENT_INFO", "INFO", "Consulta de métodos de pago evaluada contra datos aprobados.", {
      factsCount: toolRes.facts.length
    });
    if (toolRes.facts.length > 0) {
      return { reply: toolRes.facts[0]!.text, facts: toolRes.facts, result: "conversation" };
    }
    // Regla comercial: si METODOS_DE_PAGO aún está POR_COMPLETAR, nunca inventar métodos de pago.
    // Si viene junto a otra intención concreta (ej. cotización), respondemos lo demás sin inventar.
    if ((ctx.totalIntents ?? 1) > 1) {
      return { result: "conversation" };
    }
    return {
      reply: "Por este medio aún no tengo confirmados los detalles de métodos de pago; en recepción te los confirman directamente al momento de tu atención.",
      result: "conversation"
    };
  },

  async ALLIED_LAB(_classified, ctx) {
    const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("ALLIED_LAB").catch(() => false) : false;
    ctx.trace?.add("POST_PLAN", "ROUTER_ALLIED_LAB", "INFO", `Laboratorio aliado / convenio (CRM registrado: ${registered}); turno en silencio.`);
    return { silent: true, handoffReason: "ALLIED_LAB", handoffRegistered: registered, result: "conversation" };
  },

  async HUMAN_HANDOFF(classified, ctx) {
    const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("HUMAN_REQUEST").catch(() => false) : false;
    if (classified.subAction === "AT_DOOR") {
      ctx.trace?.add("POST_PLAN", "ROUTER_AT_DOOR", "INFO", `Paciente afuera / puerta cerrada (CRM registrado: ${registered}).`);
      return {
        reply: AT_DOOR_MESSAGE,
        handoffReason: "HUMAN_REQUEST",
        handoffRegistered: registered,
        result: "conversation"
      };
    }
    ctx.trace?.add("POST_PLAN", "ROUTER_HUMAN_HANDOFF", "INFO", `Derivación a persona (CRM registrado: ${registered}).`);
    return {
      reply: HUMAN_REQUEST_MESSAGE,
      handoffReason: "HUMAN_REQUEST",
      handoffRegistered: registered,
      result: "conversation"
    };
  },

  async MEDICAL_ADVICE(_classified, ctx) {
    const registered = ctx.capabilities.handoff && ctx.handoff ? await ctx.handoff("MEDICAL").catch(() => false) : false;
    ctx.trace?.add("POST_PLAN", "ROUTER_MEDICAL_ADVICE", "INFO", `Consulta médica clínica (CRM registrado: ${registered}).`);
    return {
      reply: "Para orientación médica o interpretación clínica de resultados, te comunico con nuestro personal del laboratorio para que te ayude.",
      handoffReason: "MEDICAL",
      handoffRegistered: registered,
      result: "conversation"
    };
  },

  async GREETING_MENU(_classified, ctx) {
    ctx.trace?.add("POST_PLAN", "ROUTER_GREETING_MENU", "INFO", "Saludo inicial detectado: enviando menú principal.");
    return { reply: greetingMenu(ctx.now), menu: true, result: "conversation" };
  },

  async COURTESY_ACK(_classified, ctx) {
    ctx.trace?.add("POST_PLAN", "ROUTER_COURTESY_ACK", "INFO", "Cortesía/agradecimiento puro: cierre cordial sin menú.");
    return { reply: "¡Con gusto! Si necesitas algo más, aquí estoy para ayudarte.", result: "conversation" };
  },

  async OTHER_INFO(classified, ctx) {
    const question = classified.question || ctx.texts.join("\n");
    const toolRes = await runToolCalls(
      ctx.tools,
      [
        { tool: "study_preparation", input: { text: question } },
        { tool: "lab_info", input: { question } }
      ],
      { now: ctx.now, patientText: question }
    );
    ctx.trace?.add("TOOLS", "ROUTER_OTHER_INFO", "INFO", "Consulta general atendida.", {
      factsCount: toolRes.facts.length
    });
    if (ctx.client && toolRes.facts.length > 0) {
      const drafted = await draftWithModel({
        client: ctx.client,
        texts: [question],
        recent: ctx.recent,
        facts: toolRes.facts,
        notes: toolRes.notes,
        trace: ctx.trace
      });
      if (drafted.text) {
        return { reply: withMapLink(drafted.text, toolRes.facts), facts: toolRes.facts, result: "conversation" };
      }
    }
    if (toolRes.facts.length > 0) {
      return { reply: withMapLink(toolRes.facts.map((f) => f.text).join("\n"), toolRes.facts), facts: toolRes.facts, result: "conversation" };
    }
    return {
      reply: "¿Podrías darme un poco más de detalle sobre lo que necesitas? Puedo ayudarte con cotizaciones de estudios, ubicación y horarios, resultados o tomas a domicilio.",
      result: "conversation"
    };
  }
};

export function createIntentHandlerRegistry(
  overrides: Partial<IntentHandlerRegistry> = {}
): IntentHandlerRegistry {
  return { ...INTENT_HANDLERS, ...overrides };
}

export async function executeRoutedIntents(
  routing: IntentRouterResult,
  ctx: IntentHandlerContext,
  registry: IntentHandlerRegistry = INTENT_HANDLERS
): Promise<RoutedTurnOutput> {
  if (routing.needsClarification && routing.clarificationQuestion && routing.intents.every((i) => i.confidence < 0.55)) {
    ctx.trace?.add("POST_PLAN", "ROUTER_CLARIFICATION", "INFO", "Baja confianza: solicitando aclaración breve al paciente.");
    return {
      body: routing.clarificationQuestion,
      silent: false,
      menu: false,
      result: "conversation",
      quotedStudyIds: [],
      handoffReasons: [],
      signature: answerFingerprint("ANSWER", routing.clarificationQuestion),
      ...(routing.usage ? { usage: routing.usage } : {})
    };
  }

  const seen = new Set<RouterIntent>();
  const uniqueIntents = routing.intents.filter((item) => {
    if (seen.has(item.intent)) return false;
    seen.add(item.intent);
    return true;
  });

  const parts: string[] = [];
  const blocks: string[] = [];
  const allFacts: Fact[] = [];
  const quotedStudyIds: string[] = [];
  const handoffReasons: HandoffReason[] = [];
  let handoffRegistered = false;
  let silent = false;
  let menu = false;
  let finalResult: "conversation" | "quoted" = "conversation";
  const usage: ModelUsage = mergeUsage(DEFAULT_USAGE, routing.usage);

  const enrichedCtx: IntentHandlerContext = { ...ctx, totalIntents: uniqueIntents.length };

  for (const classified of uniqueIntents) {
    const handler = registry[classified.intent];
    const out = await handler(classified, enrichedCtx);
    if (out.silent) silent = true;
    if (out.menu) menu = true;
    if (out.handoffReason) handoffReasons.push(out.handoffReason);
    if (out.handoffRegistered) handoffRegistered = true;
    if (out.facts && out.facts.length > 0) allFacts.push(...out.facts);
    if (out.quotedStudyIds) quotedStudyIds.push(...out.quotedStudyIds);
    if (out.blocks && out.blocks.length > 0) blocks.push(...out.blocks);
    if (out.reply && out.reply.trim() !== "") parts.push(out.reply.trim());
    if (out.result === "quoted") finalResult = "quoted";
  }

  const dedupedQuoteIds = [...new Set(quotedStudyIds)];
  const rawBody = [...parts, ...blocks].join("\n\n").trim();
  const body = rawBody ? withMapLink(rawBody, allFacts) : "";
  const effectiveSilent = silent && body === "";
  const signature = body
    ? answerFingerprint(finalResult === "quoted" ? "QUOTE" : handoffRegistered ? "HANDOFF" : "ANSWER", body)
    : undefined;

  ctx.trace?.add("DELIVERY", "ROUTER_COMPOSED", "INFO", `Respuesta compuesta (${uniqueIntents.length} rama(s), result=${effectiveSilent ? "silent" : finalResult}).`, {
    intents: uniqueIntents.map((i) => `${i.intent}:${i.subAction}`),
    quotedStudyIds: dedupedQuoteIds,
    handoffReasons,
    silent: effectiveSilent,
    bodyLength: body.length
  });

  return {
    body,
    silent: effectiveSilent,
    menu,
    result: finalResult,
    quotedStudyIds: dedupedQuoteIds,
    handoffReasons,
    ...(signature ? { signature } : {}),
    usage
  };
}

export function createIntentRouterRunner(options: {
  mode: "shadow" | "on";
  client: AgentClient;
  modelName: string;
  context: AgentContextOptions;
  settleMs?: number;
}) {
  return {
    mode: options.mode,
    modelName: options.modelName,
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
    async classifyShadow(input: {
      from: string;
      messageId: string;
      contactKey?: string;
      excludeIds: readonly string[];
      texts: readonly string[];
      trace?: TraceCollector;
    }) {
      const recent = options.context.recent && input.contactKey
        ? await options.context.recent({ from: input.from, messageId: input.messageId, contactKey: input.contactKey, excludeIds: input.excludeIds }).catch(() => [])
        : [];
      const routing = await classifyIntents({
        client: options.client,
        input: { texts: input.texts, recent },
        ...(input.trace ? { trace: input.trace } : {})
      }).catch(() => undefined);
      if (!routing) return undefined;
      return { intents: routing.intents.map((i) => i.intent), needsClarification: routing.needsClarification };
    },
    async runTurn(input: {
      from: string;
      messageId: string;
      contactKey?: string;
      excludeIds: readonly string[];
      texts: readonly string[];
      photoJustAnswered: boolean;
      handoff?: (reason: HandoffReason) => Promise<boolean>;
      trace?: TraceCollector;
    }) {
      const recent = options.context.recent && input.contactKey
        ? await options.context.recent({ from: input.from, messageId: input.messageId, contactKey: input.contactKey, excludeIds: input.excludeIds }).catch(() => [])
        : [];
      const now = new Date();
      const mergedInput = mergeUnansweredTexts(input.texts, recent, now);
      const texts = mergedInput.texts;
      if (mergedInput.mergedCount > 0) {
        input.trace?.add("PRE_LLM", "ROUTER_MERGED_UNANSWERED", "INFO", `Se fusionaron ${mergedInput.mergedCount} mensaje(s) previos sin respuesta con el turno actual.`, {
          mergedCount: mergedInput.mergedCount,
          texts
        });
      }
      const routing = await classifyIntents({
        client: options.client,
        input: { texts, recent },
        ...(input.trace ? { trace: input.trace } : {})
      });
      if (routing.modelDown) {
        input.trace?.add("ERROR", "ROUTER_MODEL_DOWN_SILENT", "ERROR", `Fallo técnico del router (${routing.error ?? "UNKNOWN"}); se cierra en silencio sin marcar atendido.`);
        return { kind: "model_down" as const, ...(routing.error ? { error: routing.error } : {}) };
      }
      if (
        input.photoJustAnswered &&
        routing.intents.every(
          (i) =>
            (i.intent === "QUOTE_STUDIES" && i.subAction === "ASK_HOW_TO_QUOTE" && i.studies.length === 0) ||
            i.intent === "COURTESY_ACK" ||
            i.intent === "GREETING_MENU"
        )
      ) {
        input.trace?.add("POST_PLAN", "ROUTER_PHOTO_ALREADY_ANSWERED", "DROP", "La foto recién cotizó la receta; el texto que pedía cotizarla se cierra en silencio sin pedir foto de nuevo.", {
          intents: routing.intents.map((i) => `${i.intent}:${i.subAction}`)
        });
        return { kind: "photo_already_answered" as const };
      }
      const tools = buildAgentTools(options.context, input.contactKey);
      const routed = await executeRoutedIntents(routing, {
        texts,
        recent,
        now,
        tools,
        capabilities: { handoff: input.handoff !== undefined, quote: options.context.capabilities?.quote ?? true },
        client: options.client,
        ...(input.handoff ? { handoff: input.handoff } : {}),
        ...(input.trace ? { trace: input.trace } : {})
      });
      return {
        kind: "routed" as const,
        body: routed.body,
        silent: routed.silent,
        menu: routed.menu,
        result: routed.result,
        quotedStudyIds: routed.quotedStudyIds,
        ...(routed.signature ? { signature: routed.signature } : {})
      };
    }
  };
}
