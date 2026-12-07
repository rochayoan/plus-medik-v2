import { plain } from "../text-normalize.js";
import type { ToolCall, Utterance } from "./contracts.js";

// Los nombres de estudios pueden provenir de aliases y memoria validada.
// No hacer un control literal que bloquee esas cotizaciones legítimas.
// Solo suprimir errores inequívocos: el paciente busca RESULTADOS, enlaces
// o comprobantes, no pide un presupuesto.
const ADMIN_RESULTS = /\b(resultado\w*|enlace\w*|link\w*|descarg\w*|comprobante\w*|boleta\w*|contrase\w*)\b/;
const PRICE_REQUEST = /\b(cotiz\w*|cotic\w*|precio\w*|cuesta\w*|costo\w*|presupuesto\w*|tarifa\w*|cuanto (cuesta|cuestan|sale|salen|saldria|seria|es|vale|valen|cobran)|el total|monto total|en total)\b/;
// Cuánto TARDA un estudio en general («la cuantitativa, ¿cuánto demora en salir los resultados?», caso real 01-dic): es el tiempo de entrega de la cotización, no una consulta de resultados propios.
// Antes se bloqueaba por la palabra «resultados» y el agente respondía «no manejo tiempos de entrega» teniendo el dato en el catálogo.
const TURNAROUND_ASK = /\b(cuanto (?:tiempo )?(?:se )?(?:demora\w*|tarda\w*)|en cuanto (?:tiempo )?(?:sale|salen|esta|estan|entregan|lo entregan|los entregan|me (?:lo |los )?entregan|saldria\w*|estaria\w*|entregaria\w*)|que tiempo (?:demora\w*|tarda\w*)|cuanto (?:es el )?tiempo de (?:entrega|espera)|tiempo de entrega|cuando (?:sale|salen|entregan|saldria\w*|entregaria\w*|estaria\w*)|(?:podria|podrian|pueden)\s+(?:entregar\w*|salir|estar|tener\w*))\b/;
// …salvo que hable de SUS resultados («¿ya salieron mis resultados?», «me hice ayer, ¿cuánto demora?»): eso lo atiende recepción.
const OWN_RESULTS = /\b(ya|mis?|nuestros?|me (?:hice|hicieron|saque|sacaron|tome|tomaron)|hice|deje|dejamos|entregue|ayer|todavia|aun|listos?|listas?|salieron|salio)\b/;

export const asksStudyTurnaround = (text: string): boolean => {
  const current = plain(text);
  return TURNAROUND_ASK.test(current) && !OWN_RESULTS.test(current);
};

const EXISTING_ORDER_SAMPLE = /\b(?:orden|n(?:ro|umero)?\.?\s*(?:de\s*)?orden|codigo)\s*(?:n(?:ro|°|º)?\.?\s*)?\d{3,}\b/;
const SAMPLE_DELIVERY = /\b(?:enviar|mandar|llevar|traer|muestra)\b/;

export function filterAdministrativeQuoteCalls(calls: readonly ToolCall[], utterances: readonly Utterance[]): { calls: ToolCall[]; suppressed: boolean } {
  const current = plain(utterances.map((message) => message.text).join(" "));
  const isAdminResults = ADMIN_RESULTS.test(current) && !asksStudyTurnaround(current);
  const isExistingOrderSample = EXISTING_ORDER_SAMPLE.test(current) && SAMPLE_DELIVERY.test(current);
  if ((!isAdminResults && !isExistingOrderSample) || PRICE_REQUEST.test(current)) return { calls: [...calls], suppressed: false };
  const safe = calls.filter((call) => call.tool !== "quote_studies");
  return { calls: safe, suppressed: safe.length !== calls.length };
}
