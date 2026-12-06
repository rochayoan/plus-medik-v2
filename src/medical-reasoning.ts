import type { CatalogStudy } from "./types.js";

// RAZONAMIENTO MÉDICO ANTES DE PREGUNTAR (dueño, 04-dic y 06-dic). El MISMO resolvedor para el chat y para la foto transcrita (foto = texto).
//
// Orden de siempre:
//   1. Reglas fijas del laboratorio (study-choice.ts: versiones, la más barata, TOTAL, IgG + IgM, sangre por defecto, elecciones del laboratorio). Si deciden, este módulo ni se llama.
//   2. SOLO si las reglas dejaron una duda («Para «X»: 1… 2… 3…»), este resolvedor mira TODO el pedido (los demás estudios, si es embarazo, para quién es, la muestra, el diagnóstico)
//      y elige entre ESAS opciones lo que un profesional del laboratorio cotizaría sin dudar. Si depende de un dato que no está, responde «preguntar» y la duda sigue como hoy.
//   3. Nunca suma nada que no esté en las opciones de esa duda, ni más estudios de los que se pidieron.
//
// Seguridad: el modelo solo puede devolver NÚMEROS de las opciones mostradas; todo se valida aquí. Cualquier error, demora o respuesta inválida = no decide nada (se pregunta como hoy).
// Nunca lanza. Modos: «shadow» decide y solo se registra (el paciente ve lo de hoy); «on» cotiza directo lo elegido.

export type ReasoningMode = "shadow" | "on";

export interface DoubtGroup {
  // Lo que pidió el paciente o la línea de la receta («beta hcg cuantitativa», «GLUCOSA»).
  label: string;
  candidates: readonly CatalogStudy[];
}

export interface DoubtDecision {
  label: string;
  chosen: CatalogStudy[];
  // Una frase corta para el paciente (sin diagnóstico).
  reason: string;
}

export interface ReasoningUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

export interface ReasoningClient {
  run(input: { instructions: string; message: string; schemaName: string; schema: Record<string, unknown>; maxOutputTokens: number; timeoutMs: number }): Promise<{ text: string; usage?: ReasoningUsage }>;
}

export interface DoubtResolver {
  mode: ReasoningMode;
  // `context`: todo lo que se sabe del pedido (mensajes del paciente, líneas de la receta, pie de foto). `quoted`: nombres de lo que ya se cotizó seguro.
  resolve(input: { context: readonly string[]; quoted: readonly string[]; groups: readonly DoubtGroup[]; source: "TEXT" | "PHOTO" }): Promise<DoubtDecision[]>;
}

export const REASONING_LIMITS = {
  maxGroups: 8,
  minCandidates: 2,
  maxCandidates: 6,
  // Un pedido puede querer dos de una misma duda (IgG e IgM), nunca más.
  maxChosenPerGroup: 2,
  maxContextChars: 2500,
  maxReasonChars: 160,
  maxOutputTokens: 1200,
  defaultTimeoutMs: 8000
} as const;

export const REASONING_INSTRUCTIONS = [
  "Eres bioquímico/a de un laboratorio clínico en Bolivia. Un paciente o su médico pidió estudios; las reglas fijas del laboratorio ya cotizaron lo que estaba claro.",
  "Quedan DUDAS: para cada una ves lo que se pidió y las opciones del catálogo (numeradas, con precio y tiempo de entrega).",
  "Para cada duda decide con razonamiento médico, usando TODO el pedido (los otros estudios, para quién es, embarazo, edad, diagnóstico, la muestra que se menciona):",
  "- CHOOSE: si un profesional del laboratorio, con lo escrito, cotizaría esa opción sin dudar. Indica el número (o los dos números si el pedido nombra explícitamente las dos, p. ej. IgG e IgM).",
  "- ASK: si depende de un dato que no está (zona del cuerpo de un cultivo, tamaño de una biopsia, orina de 24 horas u ocasional, qué marcador exacto) o si las opciones son estudios clínicamente distintos y nada en el pedido indica cuál.",
  "Reglas:",
  "- La muestra es SANGRE salvo que el pedido diga orina, heces, líquido u otra.",
  "- No elijas un panel, combo o perfil si se pidió un estudio suelto; no elijas pruebas moleculares (PCR, carga viral) si no se nombran.",
  "- Si dos opciones son clínicamente equivalentes para lo pedido, la más barata.",
  "- Nunca elijas algo que el pedido no pide. Ante la duda real, ASK: equivocarse cuesta más que preguntar.",
  "- reason: UNA frase corta en español para el paciente, sin diagnosticar ni dar indicaciones médicas (p. ej. «la glucosa se mide en sangre junto con la insulina»). Vacío si es ASK.",
  "Responde SOLO con el JSON pedido, una decisión por duda, en el mismo orden."
].join("\n");

export const REASONING_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["decisions"],
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["doubt", "action", "options", "reason"],
        properties: {
          doubt: { type: "integer" },
          action: { type: "string", enum: ["CHOOSE", "ASK"] },
          options: { type: "array", items: { type: "integer" } },
          reason: { type: "string" }
        }
      }
    }
  }
};

const oneLine = (text: string): string => text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
const fold = (text: string): string => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Candado FIJO (no depende del modelo): nunca un panel, combo o perfil ni una prueba molecular/genética si lo pedido no la nombra. Así las dudas que el dueño dejó como opciones a propósito
// («tricomonas» y «leishmaniasis» solo existen como paneles; «intolerancia a la lactosa»: el test genético) no se cotizan solas.
const PANEL_NAME = /^(?:panel|perfil)\b|\b(?:combo|torch)\b|\d+\s*patogenos\b/;
const MOLECULAR_NAME = /\b(?:qpcr|rt-?qpcr|pcr en tiempo real|carga viral|genetico|genotipo|genotipificacion|biologia molecular|polimorfismo)\b/;
const MOLECULAR_ASKED = /\b(?:pcr|qpcr|carga|viral|genetico|genetica|genotipo|molecular|adn|arn)\b/;
export function forbiddenChoice(study: CatalogStudy, label: string): boolean {
  const name = fold(study.name);
  const asked = fold(label);
  const isPanel = study.name.length > 90 || PANEL_NAME.test(name);
  const asksPanel = /\b(?:panel|perfil|combo|torch)\b/.test(asked);
  if (isPanel) return !asksPanel;
  return MOLECULAR_NAME.test(name) && !MOLECULAR_ASKED.test(asked);
}

// Las dudas que este resolvedor puede decidir: entre 2 y 6 opciones con precio, sin repetir. Las demás se dejan como están.
export function eligibleGroups(groups: readonly DoubtGroup[]): DoubtGroup[] {
  const out: DoubtGroup[] = [];
  for (const group of groups) {
    const candidates = [...new Map(group.candidates.filter((study) => study.active && Number.isFinite(study.priceBs) && study.priceBs > 0).map((study) => [study.id, study])).values()];
    if (oneLine(group.label) === "" || candidates.length < REASONING_LIMITS.minCandidates || candidates.length > REASONING_LIMITS.maxCandidates) continue;
    out.push({ label: oneLine(group.label).slice(0, 200), candidates });
    if (out.length === REASONING_LIMITS.maxGroups) break;
  }
  return out;
}

export function buildReasoningMessage(context: readonly string[], quoted: readonly string[], groups: readonly DoubtGroup[]): string {
  let budget = REASONING_LIMITS.maxContextChars;
  const lines: string[] = [];
  for (const raw of context) {
    const text = oneLine(raw);
    if (text === "" || budget <= 0) continue;
    const piece = text.slice(0, budget);
    budget -= piece.length;
    lines.push(`- ${piece}`);
  }
  return [
    "PEDIDO (lo que escribió el paciente o dice la receta):",
    ...(lines.length > 0 ? lines : ["- (sin más texto)"]),
    "",
    `YA COTIZADO SEGURO: ${quoted.length > 0 ? quoted.map(oneLine).join("; ") : "(nada)"}`,
    "",
    "DUDAS:",
    ...groups.flatMap((group, index) => [
      `Duda ${index + 1}: «${group.label}»`,
      ...group.candidates.map((study, n) => `  ${n + 1}. ${oneLine(study.name)} — Bs ${study.priceBs}${study.turnaroundText ? ` (entrega: ${oneLine(study.turnaroundText)})` : ""}`)
    ])
  ].join("\n");
}

// Valida la respuesta del modelo. Cualquier cosa rara en una duda = esa duda no se decide (las demás sí, si están bien).
export function parseDecisions(text: string, groups: readonly DoubtGroup[]): DoubtDecision[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const raw = (parsed as { decisions?: unknown })?.decisions;
  if (!Array.isArray(raw)) return [];
  const out: DoubtDecision[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { doubt, action, options, reason } = item as { doubt?: unknown; action?: unknown; options?: unknown; reason?: unknown };
    if (!Number.isInteger(doubt) || action !== "CHOOSE" || !Array.isArray(options)) continue;
    const index = (doubt as number) - 1;
    const group = groups[index];
    if (!group || seen.has(index)) continue;
    const numbers = [...new Set(options)];
    if (numbers.length === 0 || numbers.length > REASONING_LIMITS.maxChosenPerGroup || numbers.length !== options.length) continue;
    if (!numbers.every((n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= group.candidates.length)) continue;
    // Nunca TODAS las opciones de una duda de más de dos: eso no es elegir.
    if (numbers.length === group.candidates.length && group.candidates.length > 2) continue;
    const chosen = numbers.map((n) => group.candidates[(n as number) - 1]!);
    if (chosen.some((study) => forbiddenChoice(study, group.label))) continue;
    seen.add(index);
    out.push({ label: group.label, chosen, reason: typeof reason === "string" ? oneLine(reason).slice(0, REASONING_LIMITS.maxReasonChars) : "" });
  }
  return out;
}

export function createDoubtResolver(options: {
  client: ReasoningClient;
  mode: ReasoningMode;
  timeoutMs?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
}): DoubtResolver {
  const timeoutMs = options.timeoutMs ?? REASONING_LIMITS.defaultTimeoutMs;
  const log = options.log ?? (() => undefined);
  return {
    mode: options.mode,
    async resolve({ context, quoted, groups: all, source }) {
      const groups = eligibleGroups(all);
      if (groups.length === 0) return [];
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<"TIMEOUT">((resolve) => { timer = setTimeout(() => resolve("TIMEOUT"), timeoutMs); });
        const result = await Promise.race([
          options.client.run({ instructions: REASONING_INSTRUCTIONS, message: buildReasoningMessage(context, quoted, groups), schemaName: "medical_reasoning", schema: REASONING_SCHEMA, maxOutputTokens: REASONING_LIMITS.maxOutputTokens, timeoutMs }),
          timeout
        ]);
        if (result === "TIMEOUT") {
          log("medical_reasoning", { mode: options.mode, source, outcome: "TIMEOUT", groups: groups.length, latencyMs: Date.now() - started });
          return [];
        }
        const decisions = parseDecisions(result.text, groups);
        // Solo ids y cantidades en el registro (nunca el texto del paciente).
        log("medical_reasoning", {
          mode: options.mode, source, outcome: "OK", groups: groups.length, chosen: decisions.length, asked: groups.length - decisions.length,
          chosenIds: decisions.flatMap((decision) => decision.chosen.map((study) => study.id)), latencyMs: Date.now() - started, ...(result.usage ? { usage: result.usage } : {})
        });
        return decisions;
      } catch {
        log("medical_reasoning", { mode: options.mode, source, outcome: "ERROR", groups: groups.length, latencyMs: Date.now() - started });
        return [];
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  };
}

// Lo que ve el paciente cuando el razonamiento eligió por él (modo «on»): qué se eligió y por qué, y que avise si su receta dice otra cosa.
export function formatReasonedChoices(decisions: readonly DoubtDecision[]): string | undefined {
  if (decisions.length === 0) return undefined;
  return [
    "ℹ️ *Lo elegimos por ti:*",
    ...decisions.map((decision) => `▫️ «${decision.label}» → ${decision.chosen.map((study) => study.name).join(" + ")}${decision.reason ? ` (${decision.reason.replace(/\.$/, "")})` : ""}`),
    "Si tu receta dice otra cosa, avísame y lo cambio."
  ].join("\n");
}
