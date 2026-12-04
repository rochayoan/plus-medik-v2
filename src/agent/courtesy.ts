import { socialOf } from "../attention-filter.js";
import { plain } from "../text-normalize.js";

// Cortesías que NO merecen respuesta: un agradecimiento, una despedida, un acuse de que ya lo atendieron o puro ruido (emoji, risas). Contestarlas gasta un mensaje en vano y confunde («Con gusto te
// oriento…» a un «gracias»). Conservador a propósito: solo vocabulario cerrado (el del filtro de atención) y con una palabra de agradecimiento o despedida; un «ok» o «listo» solos NO cuentan, porque
// pueden ser la respuesta a una pregunta del agente o cerrar una solicitud. Un saludo NO es una cortesía: se responde ofreciendo ayuda.
const THANKS = /\b(gracias|gracia|thanks|agradezco|agradecid[oa]|chao|chau|adios|hasta luego)\b/;
// «Ya me atendieron (gracias)»: el paciente avisa que resolvió su asunto en persona.
const ALREADY_ATTENDED = /^(?:buen\w* \w+ )?ya me (?:atendieron|atendio|atendieron ya|resolvieron|ayudaron)(?: gracias| muchas gracias)?$/;

export function isCourtesyOnly(text: string): boolean {
  const raw = text.trim();
  if (raw === "" || /[?¿]/.test(raw)) return false;
  const social = socialOf(raw);
  if (social?.kind === "NOISE") return true;
  const folded = plain(raw);
  if (social?.kind === "COURTESY") return THANKS.test(folded);
  return ALREADY_ATTENDED.test(folded);
}

// Contestadores automáticos y bots de otras empresas: reconocibles por frases institucionales de bienvenida,
// respuesta automática o menú interactivo. El agente debe callar para no conversar con otro bot.
const AUTO_RESPONDER = /\b(?:mensaje automatico|respuesta automatica|contestador automatico|fuera de nuestro horario|en este momento no podemos atender\w*|por el momento no nos encontramos|nuestro horario de atencion es|responderemos a la brevedad|nos comunicaremos (?:contigo|con usted) a la brevedad|nuestros (?:asesores|ejecutivos|agentes) se pondran en contacto|gracias por comunicarte con\b|gracias por escribirnos a\b|gracias por contactar(?:nos| a| con)\b|selecciona una opcion|elige una opcion|marca el numero|digita (?:el|la)|presiona \d)\b/;
export function isAutoResponder(text: string): boolean {
  const folded = plain(text.slice(0, 1500));
  if (!folded) return false;
  return AUTO_RESPONDER.test(folded);
}
