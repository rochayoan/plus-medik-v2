import { plain } from "../text-normalize.js";
import type { Fact } from "./contracts.js";

// ¿El paciente arregla su VISITA (cuándo venir), sobre todo después de una cotización? Casos reales 04-dic: «¿Me podrían hacer todo mañana?», «Podría estar tipo 7 de la mañana», «¿Puedo pasar a las 7 am?»,
// «voy mañana en la mañana». El horario y la preparación de su última cotización ya los tiene el redactor (src/agent/visit-facts.ts, standingFacts); con ellos solos el modelo invitaba a venir pero casi nunca
// recordaba el ayuno (simulador 04-dic: 0 de 8). Aquí solo se reconoce la intención para darle la indicación explícita. El texto llega sin signos «?»: se miran los verbos.

const DAY = "(?:hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|feriado\\w*|fin de semana|noche|madrugada|temprano|tarde)";
const VISIT = new RegExp(
  [
    // «¿puedo ir/pasar/venir…?», «¿me podrían hacer/atender…?», «podría estar…», «podemos llegar…»
    "\\b(?:puedo|podria|podre|podemos|podriamos|pueden|podrian|puede|me pueden|me podrian|nos pueden|nos podrian)\\b[^.?!\\n]{0,40}\\b(?:ir|pasar|venir|llegar|estar|acercar\\w*|atender\\w*|hacer\\w*|realizar\\w*|tomar\\w*|sacar\\w*|recibir\\w*)\\b",
    // horario y días: «¿a qué hora…?», «¿qué día…?», «¿atienden el domingo?», «¿necesito cita?»
    "\\b(?:a que hora|que hora|desde que hora|hasta que hora|horario\\w*|que dia\\w*|cuando puedo|cuando podria|atienden|abren|cita\\w*)\\b",
    // un día junto a «ir / ser / pasar / está bien»: «¿o podría ser el lunes?», «voy mañana temprano, ¿está bien?»
    `\\b(?:ser|ir|voy|vamos|vengo|venimos|paso|pasamos|llego|llegamos|estare|estaremos|puede ser|podria ser)\\b[^.!\\n]{0,25}\\b${DAY}\\b`,
    `\\b${DAY}\\b[^.!\\n]{0,25}\\b(?:voy|vamos|vengo|venimos|paso|pasamos|llego|llegamos|esta bien|(?<!no )puedo|(?<!no )podria|(?<!no )se puede)\\b`,
    "\\ba las \\d{1,2}\\b|\\b\\d{1,2}\\s*(?:am|pm|hrs?|horas)\\b|\\b\\d{1,2} de la (?:manana|tarde|noche)\\b|\\btipo \\d{1,2}\\b",
    // para cuándo necesita los resultados: «debo tener los resultados para el martes», «los necesito para mi consulta»
    `\\b(?:necesito|debo tener|tengo que tener|me los entregan|estaran|estarian)\\b[^.?!\\n]{0,40}\\b(?:resultado\\w*|para (?:el|mi|la) (?:${DAY}|consulta|cita|control))\\b`,
    "\\bpara (?:mi|la|el) (?:consulta|cita|control)\\b"
  ].join("|")
);

export function asksVisit(text: string): boolean {
  return VISIT.test(plain(text.slice(0, 1500)));
}

// La indicación para el redactor cuando el paciente arregla su visita y su última cotización trae preparación.
export const VISIT_GUIDE: Omit<Fact, "id"> = {
  source: "CONVERSATION_STATE",
  text:
    "El paciente está arreglando su visita (cuándo venir) o pregunta para cuándo están sus resultados. Dile que SÍ puede venir el día y la hora que menciona (atendemos las 24 horas, sin cita) y, en UNA frase, " +
    "recuérdale lo esencial de la preparación que ya se le indicó en su última cotización (por ejemplo las horas de ayuno o traer la primera orina de la mañana), tal como dicen los datos. " +
    "Si dice para cuándo necesita los resultados, usa el tiempo de entrega de sus estudios. No repitas la cotización ni los precios.",
  refs: []
};
