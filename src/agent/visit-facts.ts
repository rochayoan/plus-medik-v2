import type { RecentEntry } from "./contracts.js";

// La preparación que el SISTEMA ya le envió al paciente en su última cotización (el bloque «🧪 PREPARACIÓN Y AYUNO», con datos aprobados del laboratorio), como dato para el redactor (04-dic).
// Sirve para que, si el paciente arregla su visita («¿puedo ir mañana a las 7?»), el modelo le recuerde lo esencial (venir en ayunas, la primera orina de la mañana) sin reenviar la cotización.
// No interpreta la intención del paciente: solo copia lo que ya se le dijo. Qué hacer con eso lo decide el modelo.

const HEADER = "🧪 *PREPARACIÓN Y AYUNO*";
// Lo que viene después del bloque de preparación en una cotización y ya no es preparación.
const NEXT_BLOCK = /\n\s*(?:🔎|👩‍⚕️|Respóndenos por este chat|Para combinarlas|Para otros estudios de esta cotización)/u;
export const MAX_PREPARATION_FACT_CHARS = 900;
// Solo cuenta si la cotización está entre los últimos mensajes del asistente (una vieja ya no describe lo que va a hacerse).
const LOOKBACK_ASSISTANT_MESSAGES = 4;

export function lastQuotePreparation(recent: readonly RecentEntry[]): { source: "QUOTE_ENGINE"; text: string; refs: string[] } | undefined {
  const assistant = recent.filter((entry) => entry.from === "ASSISTANT").slice(-LOOKBACK_ASSISTANT_MESSAGES).reverse();
  for (const entry of assistant) {
    const start = entry.text.indexOf(HEADER);
    if (start < 0) continue;
    const after = entry.text.slice(start + HEADER.length);
    const end = after.search(NEXT_BLOCK);
    const body = (end >= 0 ? after.slice(0, end) : after).replace(/\*/g, "").replace(/\n{3,}/g, "\n\n").trim();
    if (body === "") return undefined;
    return {
      source: "QUOTE_ENGINE",
      text: `Preparación que ya se le indicó en su última cotización (si arregla su visita, recuérdale lo esencial en una línea; no la repitas entera):\n${body.slice(0, MAX_PREPARATION_FACT_CHARS)}`,
      refs: []
    };
  }
  return undefined;
}
