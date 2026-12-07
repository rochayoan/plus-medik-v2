import { MENU_OPTIONS } from "../greeting-menu.js";
import { fold } from "../text-normalize.js";
import { isCourtesyOnly } from "./courtesy.js";
import { isOpeningText, isQuoteAskText } from "./shadow.js";

// FOTO EN CURSO + TEXTO (05-dic, ver src/photo-in-progress.ts): ¿el texto que llegó mientras se leía la foto solo pide lo que la respuesta de la foto ya da (su cotización)? Entonces, si la foto ya respondió,
// no se repite nada. Frases de los chats reales (30-nov a 04-dic). Una pregunta nueva («¿tengo que ir en ayunas?»), nombres («solo la toxina») o datos NO cuentan: los responde el agente.

// «¿Realizan?», «¿hacen estos estudios?», «ese laboratorio realizan», «¿tienen eso?»: preguntar si lo hacen SIN nombrar nada (la foto ya lo dice).
const DO_YOU_DO = /^(?:y )?(?:ustedes )?(?:realizan|realiza|hacen|hace|tienen|tiene|procesan|sacan)(?: (?:ustedes|aqui|aca))?(?: (?:este|esta|estos|estas|ese|esa|esos|esas|eso|esto|el|la|los|las))?(?: (?:estudio|estudios|analisis|examen|examenes|laboratorio|laboratorios|prueba|pruebas|orden|receta))?$|^(?:este|esta|estos|estas|ese|esa|esos|esas) (?:estudio|estudios|analisis|examen|examenes|laboratorio|laboratorios|prueba|pruebas|orden) (?:realizan|hacen|tienen)$/;
// «cotización por favor», «me lo cotiza», «cuánto sale esto», «el precio de este laboratorio», «costo de estos análisis»: el precio de LO DE LA FOTO.
const DEM = "(?:esto|eso|ese|esa|este|esta|estos|esos|estas|esas|el|la|los|las|mi|mis|todo)";
const NOUN = "(?:estudio|estudios|analisis|examen|examenes|laboratorio|laboratorios|lavoratorio|prueba|pruebas|orden|receta)";
const TAIL = `(?: (?:de |del )?${DEM})?(?: ${NOUN})?`;
// «cotización por favor», «me lo cotiza», «cuánto sale esto», «precio y cuándo saldría el resultado»: la foto ya responde precio y plazo de entrega.
const TURNAROUND_TAIL = /(?:(?: y|,) (?:en )?(?:cuando|cuanto(?: tiempo)?)(?: (?:me|nos))? (?:saldria|saldrian|sale|salen|estaria|estarian|esta|estan|demora|demoran|tarda|tardan|entregan|entregarian)(?: el| los)?(?: resultados?)?|(?: y|,) (?:su |el )?tiempo de entrega)/;
const PRICE_OF_THIS = new RegExp(
  `^(?:(?:me )?(?:lo |la |los |las )?(?:puede |pueden |podria |podrian )?(?:cotiza|cotizan|cotizar|cotizame|cotizarme|cotice|coticeme|cotizacion)` +
  `|(?:(?:pasar|dar|enviar|mandar|indicar|saber)(?: el| los)? )?(?:el |los |la )?(?:precio|precios|costo|costos)` +
  `|(?:y )?(?:que|cual (?:es|seria) el) (?:costo|precio)(?: (?:tendria|tiene|tienen|seria|es|sale|tendrian))?` +
  `|cuanto (?:me )?(?:sale|salen|saldria|cuesta|cuestan|costaria|es|seria|vale|valen))${TAIL}(?:${TURNAROUND_TAIL.source})?$`
);
const COURTESY_WORDS = /\b(?:por favor|porfa|porfavor|porfabor|porfi|porfis|xfa|xfavor|gracias|disculpe|disculpa|(?:buen(?:os|as)?|buenas?) (?:dias?|tardes?|noches?)|buenas|hola|estare esperando su respuesta|estoy atenta|estoy atento|quisiera|queria|me podria|me puede|me pueden|una consulta)\b/g;

export function onlyAsksWhatThePhotoAnswers(text: string): boolean {
  if (isCourtesyOnly(text) || isOpeningText(text) || isQuoteAskText(text)) return true;
  if (text.trim() === MENU_OPTIONS[0]!.canonical) return true;
  const rest = fold(text).replace(/[^a-zñ\s]/g, " ").replace(COURTESY_WORDS, " ").replace(/\s+/g, " ").trim();
  if (rest === "") return true;
  return DO_YOU_DO.test(rest) || PRICE_OF_THIS.test(rest);
}
