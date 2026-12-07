import { plain } from "./text-normalize.js";

const STRICT_YES = /^si+(?:\s+(?:por\s+favor|porfa|porfavor|gracias))?$/;
const DELIVERED_QUOTE_MARKER = /Total de los estudios cotizados/i;
const SESSION_CONFIRM_PROMPT = /¿Eso es todo\?|Responde S[IÍ] y te paso la cotizaci[oó]n/i;
const OPTIONS_PROMPT = /conf[ií]rma(?:me|melo|mela|melos)\b|¿?agrego alguno|es esto lo que falta|cu[aá]l(?:es)? (?:agrego|quieres|deseas)|Dime cu[aá]l necesitas/i;

/**
 * Devuelve true únicamente cuando el mensaje del paciente es una confirmación
 * estricta con «sí» (opcionalmente seguida de cortesía breve), sin signos de pregunta.
 */
export function isStrictYes(text: string): boolean {
  const raw = text.trim();
  if (!raw || /[?¿]/.test(raw)) return false;
  return STRICT_YES.test(plain(raw));
}

/**
 * Devuelve true si el último mensaje del asistente fue una cotización ya entregada
 * (no una pregunta de cierre de sesión ni una lista de opciones) y el paciente
 * responde con un «sí» estricto para confirmar.
 */
export function isStrictYesAfterQuote(
  patientText: string,
  recent: readonly { from: string; text: string }[]
): boolean {
  if (!isStrictYes(patientText)) return false;
  const lastAssistant = [...recent].reverse().find((entry) => entry.from === "ASSISTANT");
  if (!lastAssistant) return false;
  if (!DELIVERED_QUOTE_MARKER.test(lastAssistant.text)) return false;
  if (SESSION_CONFIRM_PROMPT.test(lastAssistant.text)) return false;
  if (OPTIONS_PROMPT.test(lastAssistant.text)) return false;
  return true;
}
