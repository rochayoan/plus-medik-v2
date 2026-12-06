import OpenAI from "openai";
import { usageFromResponses } from "./cache.js";
import { createDoubtResolver, REASONING_LIMITS, type DoubtResolver, type ReasoningClient, type ReasoningMode } from "./medical-reasoning.js";
import { assertModelCallsAllowed } from "./offline.js";

// Adaptador de OpenAI (API Responses, salida JSON estricta, sin herramientas) del razonamiento médico (src/medical-reasoning.ts), y su configuración. APAGADO por defecto: sin la bandera no se crea
// ningún cliente ni se hace ninguna llamada.
//
//   PLUSMEDIK_MEDICAL_REASONING=shadow|on        shadow: decide y solo se registra (el paciente ve lo de hoy); on: cotiza directo lo elegido
//   OPENAI_API_KEY                                la misma clave del resto del agente
//   OPENAI_MEDICAL_MODEL                          modelo; OBLIGATORIO (elegirlo es una decisión del dueño). Debe admitir salida JSON estricta
//   OPENAI_MEDICAL_REASONING                      opcional: low | medium | high | xhigh | max (por defecto low)
//   PLUSMEDIK_MEDICAL_REASONING_TIMEOUT_MS        opcional, 2000–30000 (por defecto 8000): si tarda más, se pregunta como hoy
// Cualquier valor inválido o faltante deja el razonamiento APAGADO y se registra solo un código (nunca el valor).

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const supportsReasoning = (model: string): boolean => !/^gpt-[34]/i.test(model.trim());

export function createOpenAiReasoningClient(options: { apiKey: string; model: string; reasoningEffort?: Effort }): ReasoningClient {
  let client: OpenAI | undefined;
  return {
    async run({ instructions, message, schemaName, schema, maxOutputTokens, timeoutMs }) {
      // Modo offline: ninguna llamada a modelos sale (también aquí).
      assertModelCallsAllowed("medical_reasoning", "openai", options.model);
      client ??= new OpenAI({ apiKey: options.apiKey, maxRetries: 0, timeout: timeoutMs });
      const response = await client.responses.create(
        {
          model: options.model,
          instructions,
          input: [{ role: "user", content: message }],
          max_output_tokens: maxOutputTokens,
          store: false,
          ...(options.reasoningEffort && supportsReasoning(options.model) ? { reasoning: { effort: options.reasoningEffort } } : {}),
          text: { format: { type: "json_schema" as const, name: schemaName, strict: true, schema } }
        },
        { timeout: timeoutMs, maxRetries: 0 }
      );
      const text = response.output_text;
      if (typeof text !== "string" || text.trim() === "") throw new Error("empty model output");
      return { text, usage: usageFromResponses(response.usage) };
    }
  };
}

export type MedicalReasoningConfigError = "INVALID_MODE" | "MISSING_API_KEY" | "MISSING_MODEL" | "INVALID_MODEL" | "INVALID_REASONING" | "INVALID_TIMEOUT";

export function medicalReasoningMode(env: Record<string, string | undefined>): ReasoningMode | "off" | "invalid" {
  const raw = env.PLUSMEDIK_MEDICAL_REASONING?.trim().toLowerCase();
  if (!raw || raw === "off") return "off";
  return raw === "shadow" || raw === "on" ? raw : "invalid";
}

// Devuelve el resolvedor SOLO si la bandera está en «shadow» u «on» y TODA la configuración es válida; si no, undefined (y un código en el registro si estaba pedida). `client` permite inyectar uno simulado.
export function resolveMedicalReasoning(env: Record<string, string | undefined>, log: (event: string, data: Record<string, unknown>) => void, options: { client?: ReasoningClient } = {}): DoubtResolver | undefined {
  const mode = medicalReasoningMode(env);
  if (mode === "off") return undefined;
  const fail = (error: MedicalReasoningConfigError): undefined => {
    log("medical_reasoning_config_invalid", { error });
    return undefined;
  };
  if (mode === "invalid") return fail("INVALID_MODE");
  const model = env.OPENAI_MEDICAL_MODEL?.trim() ?? "";
  if (!model) return fail("MISSING_MODEL");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(model)) return fail("INVALID_MODEL");
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!options.client && !apiKey) return fail("MISSING_API_KEY");
  const effort = env.OPENAI_MEDICAL_REASONING?.trim().toLowerCase() || "low";
  if (!(EFFORTS as readonly string[]).includes(effort)) return fail("INVALID_REASONING");
  const timeoutRaw = env.PLUSMEDIK_MEDICAL_REASONING_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : REASONING_LIMITS.defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 2000 || timeoutMs > 30000) return fail("INVALID_TIMEOUT");
  const client = options.client ?? createOpenAiReasoningClient({ apiKey: apiKey!, model, reasoningEffort: effort as Effort });
  log("medical_reasoning_ready", { mode, model });
  return createDoubtResolver({ client, mode, timeoutMs, log });
}
