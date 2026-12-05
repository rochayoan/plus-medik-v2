import { createHash } from "node:crypto";
import { plain } from "../text-normalize.js";

// Firma de una respuesta redactada por el modelo para la guarda de repeticiones (04-dic). Antes era solo el tipo («AGENT:ANSWER»): TODAS las respuestas libres tenían la misma firma, y una
// persona que recibía 3 respuestas distintas en 15 min quedaba marcada como bucle y silenciada (Cinthya, 17:27). Ahora la firma lleva una huella del CONTENIDO (sin mayúsculas, tildes,
// signos ni emojis): solo cuenta como repetición dar de verdad la misma respuesta, que es lo que pasa con un bot. Es una huella de NUESTRO texto (no del paciente) y no se puede revertir.
export function answerFingerprint(kind: "QUOTE" | "HANDOFF" | "ANSWER", reply: string): string {
  const essence = plain(reply).replace(/[^a-z0-9]+/g, " ").trim();
  return `AGENT:${kind}:${createHash("sha256").update(essence).digest("hex").slice(0, 12).toUpperCase()}`;
}
