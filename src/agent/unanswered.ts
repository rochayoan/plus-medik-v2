import type { RecentEntry } from "./contracts.js";

// Mensajes del paciente que quedaron SIN respuesta justo antes de esta tanda (04-dic): la respuesta del agente no sale si el paciente sigue escribiendo (src/turns.ts, respuestas duplicadas), así que la
// tanda siguiente los contesta junto con lo nuevo. Solo los de los últimos minutos: un mensaje viejo sin respuesta no se retoma de golpe.
export function unansweredRecent(recent: readonly RecentEntry[], now: Date, windowMs = 3 * 60_000): RecentEntry[] {
  const out: RecentEntry[] = [];
  for (let index = recent.length - 1; index >= 0; index--) {
    const entry = recent[index]!;
    if (entry.from !== "PATIENT") break;
    const at = entry.at ? Date.parse(entry.at) : Number.NaN;
    if (!Number.isFinite(at) || now.getTime() - at > windowMs) break;
    out.unshift(entry);
  }
  return out;
}
