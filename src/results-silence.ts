import { fold, plain } from "./text-normalize.js";
import { mentionsQuoting } from "./typo.js";
import { STUDY_NEEDS } from "./study-needs.js";

// Recibos, accesos e interpretación de resultados corresponden al personal.
// La decisión se toma ANTES de cualquier modelo. Los pedidos de cotización,
// citas, preparación o atención humana explícita siguen su propio flujo.
const RESULTS = /\b(resultado\w*|informe\w*)\b/;
const RESULTS_STATUS = /\b(salio|salieron|est[aá]n listos|est[aá] listo|ya esta|ya estan)\b/;
const STUDY = /\b(hemograma|glucosa|analisis|estudio\w*|examen\w*)\b/;
// «quería recoger mis estudios»: el paciente va a retirar algo que ya se hizo.
const PICKUP = /\b(recoger\w*|recojo|retirar\w*|retiro|buscar\w*)\b/;
const OTHER_INTENT = /\b(cotiz\w*|cotic\w*|precio\w*|cuesta\w*|costo\w*|presupuesto\w*|tarifa\w*|cuanto (sale|cuesta|cuestan|vale|valen)|ayuno\w*|preparacion\w*|muestra\w*|direccion\w*|ubicacion\w*|sucursal\w*|turno\w*|cita\w*|agendar\w*|reserva\w*|pago\w*|pagar\w*|factura\w*|receta\w*|orden medica|persona|asesor\w*|recepcion|humano|hablar con|llamenme|llamame|dolor\w*|fiebre\w*|sangrad\w*|sangrand\w*|medicamento\w*)\b/;
const OFFICE_HOURS = /\b(horario\w* (de )?(atencion|apertura|la sucursal|laboratorio)|horario\w* del laboratorio|a que hora (abren|abre|atienden|atiende|cierran|cierra)|hasta que hora (abren|atienden|atiende|estan abiertos)|desde que hora (abren|atienden)|cuando (abren|atienden)|a que hora abre el laboratorio)\b/;
const PICKUP_HOURS = /\bpuedo pasar\b.*\b(recoger\w*|retirar\w*|buscar\w*)\b|\b(recoger\w*|retirar\w*)\b.*\bpuedo pasar\b/;
// (04-dic) Pedir permiso para venir o recoger en un MOMENTO dado («me dijeron que mis resultados estaría para las 7, ¿será que lo puedo recoger mañana?», caso real: salió el menú): la pregunta es si
// puede venir ese día, se responde con el horario (como recepción: «claro, puede pasar mañana, atendemos 24 horas»). Si además pregunta si YA está listo, es consulta de estado (READY_CHECK).
const VISIT_WHEN = /\b(?:(?:lo|la|los|las) )?(?:puedo|podria|podre|puede|podemos|podriamos|se puede) (?:pasar\w* (?:a |por )?|ir\w* (?:a |por )?|venir\w* (?:a |por )?)?(?:recoger\w*|retirar\w*|buscar\w*|pasar\w*|ir|venir)\b.*\b(?:manana|hoy|pasado manana|esta (?:noche|tarde)|en la (?:noche|tarde|manana)|el (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|fin de semana)|a las? \d{1,2}|domingo|sabado|feriado)\b/;
const STATUS_ASKED = /\b(?:ya (?:esta|estan|salio|salieron|estara|estaran)|estan? listos?|esta lista|estan listas)\b/;
const RESULTS_HOURS =/\b(horario\w* (de )?(entrega|retiro|recogida) (de )?resultado\w*|a que hora (entregan|salen|estan) (los |mis )?resultado\w*)\b/;

// Consultas sobre un resultado YA realizado (¿ya está?, ¿puedo recogerlo?, enviarlo, contraseña, acceso): una persona verifica con el nombre del paciente o el comprobante. Se distinguen de preguntar
// cuánto TARDA un resultado (información para hacerse un estudio), que sigue el flujo normal con los tiempos del catálogo.
const READY_INTENT = /\b(ya (esta|estan|salio|salieron|llego|llegaron|puedo|pueden)|estan? listos?|cuando (me |nos )?(entregan|entregaran|estan|esta|salen|sale|llegan)|como (va|vas|van)|recoger|recojo|retirar|retiro|buscar|pasar\w* (a|por|el|los)|enviar\w*|mandar\w*|por este medio|link|enlace|contrasena|clave|acceso|entrar|ingresar|sistema|descarg\w*|pdf|a que hora (entregan|puedo|pasar|salen|estan))\b/;
const TURNAROUND_INFO = /\b(cuanto (tiempo )?(demora|demoran|tarda|tardan|tardara|tardaran)|en cuanto tiempo|en cuantos dias|cuantos dias (demora|tarda|tardan))\b/;
const MINE = /\b(mis|mi|me|nos|ya esta|ya estan|ya salio|ya salieron|recoger|enlace|link|contrasena|sistema)\b/;
const INTERPRET = /\b(significa\w*|interpret\w*|positivo|negativo|alto|baja|bajo|normal|enfermedad|diagnos\w*)\b/;

export type ResultsRouting = "SILENT" | "READY_CHECK" | "OFFICE_HOURS" | "NORMAL";

// «mis estudios que me realicé ayer»: el estudio YA se hizo (se pregunta por el resultado, no por hacérselo).
const DONE_ALREADY = /\b(que me (hice|realice|saque|tome|hicieron|tomaron|sacaron)|me (hice|realice|saque) (el|los|la|las|unos|unas|ayer|hoy|el dia|en la manana))\b/;

// El laboratorio QUEDÓ en enviarle algo y el paciente lo espera (caso real 21-nov: «unos análisis que me tenían que enviar» no se reconocía y el modelo solo respondió «Hola, buenos días.»).
const PENDING_DELIVERY = /\b(?:me|nos|le|les) (?:tenian|tenia|iban|iba|habian|habia|quedaron|quedo|dijeron|dijo) (?:que |a |de |en )?(?:enviar|mandar|pasar|entregar|dar)\w*|\bquedaron (?:de|en) (?:enviar|mandar|pasar|entregar)\w*|\b(?:estoy|sigo|seguimos|estamos|quedo|quedamos) esperando\b|\bno me (?:llega|llego|llegan|llegaron|enviaron|mandaron|pasaron|entregaron)\b|\b(?:enviarme|mandarme|pasarme|entregarme)\b/;

const SAMPLE_DONE =/\b(ya )?(me (tomaron|sacaron)|le (tomaron|sacaron)|deje|traje|lleve|envie|mande|entregue) (la |mi |las |mis |una |unas |su |sus )?muestras?\b/g;
// Problemas para ver el resultado en línea («me pide orden y contraseña», «no logro entrar a su sistema»): son del camino de resultados aunque no digan «resultado».
const PORTAL = /\b(contrasena|clave)\b.*\b(orden|entrar|ingresar|resultado\w*|sistema|pagina)\b|\b(orden|entrar|ingresar)\b.*\b(contrasena|clave)\b|\b(entrar|ingresar|acceder|abrir)\b.*\b(sistema|pagina|portal|plataforma)\b/;
const HYPOTHETICAL = /\b(entregarian|entregaria|estaria|estarian|saldria|saldrian|tendria|tendrian|demoraria|demorarian|tardaria|tardarian)\b|\b(?:podria|podrian|pueden)\s+(?:entregar\w*|salir|estar|tener\w*)\b/;
const HOW_LONG = /\b(en cuanto( tiempo)?|cuantas horas|cuantos dias|en que tiempo|que tiempo)\b/;
const NEED_BY = /\b(?:necesito|necesitaria|debo tener|tengo que tener|tendria que tener|me hace falta|los necesito|lo necesito|los requiero)\b[^.?!\n]{0,50}\bpara (?:el|la|mi|este|esta|el dia) ?(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|manana|pasado manana|consulta|cita|control|viaje|trabajo|operacion|cirugia|\d{1,2})\b/;
const ALREADY = /\b(ya|listos?|salio|salieron|ayer|anoche|esta manana|hace \d+ dias|el (lunes|martes|miercoles|jueves|viernes|sabado|domingo))\b/;

// Pedir que SU resultado salga antes («el panel mixto… ¿será que no puede salir lo más antes posible?», caso real 30-nov, sin decir «resultado»): es de resultados (el agente lo cotizaba).
const EXPEDITE = /\b(?:salir|salga|salgan|este|esten|estar|entregar\w*|tenerlo|tenerla|tenerlos|tener\w* listo\w*|apurar\w*|adelantar\w*) (?:lo |un poco )?(?:mas )?(?:antes|rapido|pronto)(?: posible)?\b|\b(?:apurar|apuren|adelantar|adelanten) (?:el|los|la|mi|mis|su|sus) (?:resultado\w*|examen\w*|analisis|estudio\w*|panel\w*|cultivo\w*)\b/;

// Pedir que le envíen su resultado/estudio por este medio («envíamelo», «mándamelo», «me lo envía por este medio»): es consulta de resultado propio aunque nombre el estudio y no diga «resultado».
// No se activa si el paciente está enviando algo («por aquí te paso la orden») o pide datos no clínicos («pásamelo el número de cuenta», «mándame la ubicación»).
// Pagos (03-dic): «me lo pasas por aquí el número para depositar», «pásame el QR para transferir» piden un dato para pagar, no un resultado.
const NON_RESULT_SEND_TARGET = /\b(?:numero de cuenta|numero para (?:depositar|transferir|pagar|el deposito|la transferencia)|cuenta(?: bancaria)?|qr|deposit\w*|transferen\w*|transferir|orden(?: medica)?|receta|ubicacion|direccion|sucursal|horario\w*|precio\w*|costo\w*|cotizacion|catalogo|tarifa\w*)\b/;
const PATIENT_SENDING_TO_LAB = /\b(?:por (?:este medio|whatsapp|aqui|aca)\s+(?:te|le|les)\s+(?:paso|envio|mando)|(?:te|le|les)\s+(?:paso|envio|mando)\s+(?:por (?:este medio|whatsapp|aqui|aca)|la orden|mi orden|el comprobante|la foto))\b/;
// «el laboratorio» a secas no es SU resultado («¿el laboratorio atiende por aquí?», 03-dic): cuenta «mi/mis lab» o «el lab DE <estudio>» («el lab de helicobacter… por este medio»).
const OWN_LAB = String.raw`(?:(?:mi|mis) lab(?:oratorio)?s?|(?:el|los) lab(?:oratorio)?s? de \w+)`;
const SEND_OWN_RESULT = new RegExp(
  String.raw`\b(?:envia(?:me)?(?:lo|la|los|las)|manda(?:me)?(?:lo|la|los|las)|(?:me|nos) (?:lo|la|los|las) (?:envia\w*|manda\w*|pasa\w*|entrega\w*))\b` +
    String.raw`|\b${OWN_LAB}\b.*\bpor (?:este medio|whatsapp|aqui|aca)\b` +
    String.raw`|\bpor (?:este medio|whatsapp|aqui|aca)\b.*\b(?:envi\w*|mand\w*|entreg\w*|${OWN_LAB})\b`
);

// (05-dic, caso real 3) «el resultado del paciente <nombre y apellidos>, ¿a qué hora saldría?»: el condicional («saldría») parecía preventa y el agente terminó mostrando el menú. Si el mensaje
// NOMBRA al paciente del resultado («del paciente …», «de la paciente …», o nombre y apellido con mayúscula después de «resultado de»), ese estudio ya se hizo: es una consulta de resultado.
const PATIENT_WORD = /\bresultados?\s+(?:del|de\s+la|de\s+el)\s+paciente\b/i;
const CAPITALIZED_NAME = /\b[Rr]esultados?\s+(?:[Dd]e|[Dd]el)\s+(?:(?:la|el)\s+)?(?:[Pp]aciente\s+|[Ss]e[ñn]ora?\s+|[Ss]ra?\.?\s+|[Dd]o[ñn]a?\s+)?([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)/;
// Un estudio escrito con mayúsculas («el resultado de Hemograma Completo») no es un nombre de persona.
const STUDY_WORDS = new Set(["hemograma", "glucosa", "vitamina", "perfil", "examen", "prueba", "pruebas", "cultivo", "urocultivo", "coprocultivo", "panel", "orina", "heces", "colesterol", "trigliceridos", "creatinina", "urea", "acido", "insulina", "ferritina", "hepatitis", "chagas", "dengue", "covid", "pcr", "curva", "tolerancia", "beta", "hcg", "antigeno", "anticuerpo", "anticuerpos", "factor", "proteina", "hemoglobina", "electrolitos", "ionograma", "sodio", "potasio", "calcio", "magnesio", "fosforo", "bilirrubina", "transaminasa", "transaminasas", "tiempo", "grupo", "embarazo", "toxoplasma", "rubeola", "citomegalovirus", "helicobacter", "procalcitonina", "lipidos", "lipidico", "completo", "completa", "general", "tiroides", "hormona", "hormonas", "testosterona", "estradiol", "progesterona", "prolactina", "cortisol", "psa", "plaquetas", "glicosilada", "sangre", "analisis", "laboratorio", "laboratorios", "estudio", "estudios", "test", "antigenos", "igg", "igm"]);
function namesThePatient(raw: string): boolean {
  const clipped = raw.slice(0, 600);
  if (PATIENT_WORD.test(plain(clipped))) return true;
  const match = CAPITALIZED_NAME.exec(clipped);
  return Boolean(match && !STUDY_WORDS.has(plain(match[1]!)) && !STUDY_WORDS.has(plain(match[2]!)));
}

// Se analiza el lote completo. Solo las consultas inequívocas se redirigen.
// La frase de horario es canónica: jamás se traslada la parte privada de
// resultados a las herramientas, al LLM ni a la respuesta.
export function routeResultsMessage(text: string): ResultsRouting {
  const message = plain(text.slice(0, 4000));
  if (!message) return "NORMAL";
  const sendOwnResult = SEND_OWN_RESULT.test(message) && !NON_RESULT_SEND_TARGET.test(message) && !PATIENT_SENDING_TO_LAB.test(message);
  const resultsContext = RESULTS.test(message) || PORTAL.test(message) || EXPEDITE.test(message) || sendOwnResult || PICKUP_HOURS.test(message) || (STUDY.test(message) &&(RESULTS_STATUS.test(message) || PICKUP.test(message) || DONE_ALREADY.test(message) || PENDING_DELIVERY.test(message)));
  if (!resultsContext) return "NORMAL";
  // «¿Puede recoger otra persona mis resultados?»: es del camino de resultados (no un pedido de hablar con una persona).
  if (asksOtherPersonPickup(message)) return "READY_CHECK";
  // «ya me tomaron la muestra», «dejé una muestra anoche»: la muestra YA se entregó (no es una pregunta sobre cómo tomarla).
  if (OTHER_INTENT.test(message.replace(SAMPLE_DONE, " ")) || mentionsQuoting(message)) return "NORMAL";
  if ((OFFICE_HOURS.test(message) || (VISIT_WHEN.test(message) && !STATUS_ASKED.test(message)) || (PICKUP_HOURS.test(message) && !/\b(resultado\w*|informe\w*|patologia|a que hora|ya (esta|estan|salio|salieron)|estan? listos?)\b/.test(message))) && !RESULTS_HOURS.test(message)) return "OFFICE_HOURS";
  // Interpretación de un resultado («¿es normal?», «salió alto»): silencio, lo ve la Dra. Una URGENCIA no: se piden los datos como en cualquier consulta de resultados (decisión del dueño, 21-nov).
  if (INTERPRET.test(message)) return "SILENT";
  // Cuánto tarda un resultado, sin hablar de uno propio: información para hacerse el estudio (flujo normal).
  if (TURNAROUND_INFO.test(message) && !MINE.test(message) && !namesThePatient(text)) return "NORMAL";
  // «¿En cuánto salen?», «¿cuándo me entregarían?» sin nada que diga que el estudio YA se hizo: es cuánto TARDA (para hacérselo; suele venir justo después de una cotización). Lo responde el agente
  // con el tiempo de entrega del catálogo, no se piden datos de un resultado que no existe.
  if ((HYPOTHETICAL.test(message) || HOW_LONG.test(message)) && !ALREADY.test(message) && !namesThePatient(text) && !DONE_ALREADY.test(message) && !new RegExp(SAMPLE_DONE.source).test(message) && !PORTAL.test(message)) return "NORMAL";
  // Para CUÁNDO necesita los resultados de algo que todavía no se hizo («Debo tener los resultados para mi consulta del martes», caso real 04-dic tras una cotización): es preventa, lo responde el agente con
  // el tiempo de entrega. Si algo dice que el estudio YA se hizo («me hice el examen ayer…»), sigue siendo una consulta de su resultado. El día después de «para» no cuenta como «ya se hizo el lunes».
  if (NEED_BY.test(message) && !ALREADY.test(message.replace(/\bpara (?:el|la|mi|este|esta) \w+/g, " ")) && !DONE_ALREADY.test(message) && !new RegExp(SAMPLE_DONE.source).test(message) && !PORTAL.test(message) && !PENDING_DELIVERY.test(message)) return "NORMAL";
  // Cualquier otra consulta sobre un resultado propio («quiero consultar mis resultados», «resultado de Juan Pérez»): recepción verifica con los datos del paciente (decisión del dueño, 19-nov: ya no se calla).
  return "READY_CHECK";
}

export function isResultsOnlyRequest(text: string): boolean {
  const routing = routeResultsMessage(text);
  return routing === "SILENT" || routing === "READY_CHECK";
}

// Saludo según la hora de Bolivia (UTC-4, sin horario de verano).
export function boliviaGreeting(date: Date): string {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: "America/La_Paz" }).format(date)) % 24;
  return hour < 12 ? "Buenos días" : hour < 19 ? "Buenas tardes" : "Buenas noches";
}

// ───────────────────────────── camino 2 del menú: «Consultar resultados» (decisión del dueño, 21-nov) ─────────────────────────────
// El agente NO sabe si un resultado está listo (no tiene acceso al sistema del laboratorio): su trabajo es dejarle a la Dra los datos con los que ella lo busca, los mismos que pide en el chat (nombre completo del
// paciente, o la foto del comprobante; el estudio y el día ayudan), para ahorrarle la vuelta de «verifico, ¿nombre del paciente?». Pasos:
//   1. Pide los datos (ASK). Si ya vinieron en el mismo mensaje, agradece directo.
//   2. Si el nombre llegó incompleto («señor Porfidio») o no llegó nada, lo pide UNA vez más (NAME_ASK). La segunda respuesta se agradece tal cual: nunca se insiste más.
//   3. Agradece (THANKS) y desde ahí, SILENCIO en todo lo de resultados: lo atiende la Dra.
// Ya no depende de que el caso quede registrado en el CRM (antes, sin CRM, la opción 2 no respondía nada).

// ASKED_EARLIER (29-nov): se le pidieron los datos, pero después el asistente respondió otra cosa (ubicación, cotización). Un pedido nuevo NO se toma como el dato; un mensaje que ES claramente el dato
// completo (nombre y apellido, con o sin carnet) sí: el paciente volvió a lo que había quedado pendiente (caso real: tras la ubicación y una cotización, «JUANA GARCIA 9988920sc»).
export type ResultsStage = "ASKED" | "NAME_ASKED" | "THANKED" | "ASKED_EARLIER";
// SWITCH_OFFER: mientras se esperan los datos llegó solo un número del menú («3»): se pregunta si quiere cambiar a esa opción (el texto lo arma src/greeting-menu.ts, menuSwitchOffer).
export type ResultsAction = "ASK" | "NAME_ASK" | "THANKS" | "PICKUP_INFO" | "SWITCH_OFFER" | "SILENT";
export type PatientData = "COMPLETE" | "PARTIAL" | "NONE";

export function resultsAskMessage(date: Date): string {
  return [`${boliviaGreeting(date)}, gracias por preferirnos 😊 Para verificar tu resultado, pásame por favor:`, "👤 Nombre completo del paciente", "🧪 Qué estudio te hiciste y qué día", "o la foto de tu comprobante de pago 🧾"].join("\n");
}
export const RESULTS_NAME_ASK = "¿Me pasas el nombre completo del paciente (nombre y apellidos), por favor? 🙏";
// Tono cálido y que el paciente entienda que en un rato lo atienden (dueño, 21-nov).
export const RESULTS_THANKS = "¡Gracias por compartirnos tus datos! 😊 Enseguida la doctora revisa tu resultado y te responde por aquí 🙏";
// Lo que dijo la Dra (6-nov), confirmado por el dueño (21-nov).
export const RESULTS_PICKUP_INFO = "Sí, otra persona puede recoger el resultado presentando el comprobante de pago 🧾";
// Cierre del texto que ofrece cambiar de opción (revisión del 23-nov): deja claro cómo seguir con el resultado si el número fue un error. También marca el paso (ver STAGE_MARKERS).
export const RESULTS_SWITCH_TAIL = "Si no es así y quieres consultar tu resultado, pásame el nombre completo del paciente (nombre y apellidos) 🙏";
export const RESULTS_SIGNATURES: Record<Exclude<ResultsAction, "SILENT">, string> = { ASK: "RESULTS_READY_CHECK", NAME_ASK: "RESULTS_NAME_ASK", THANKS: "RESULTS_DATA_THANKS", PICKUP_INFO: "RESULTS_PICKUP_INFO", SWITCH_OFFER: "RESULTS_SWITCH_OFFER" };

export function resultsReplyBody(action: Exclude<ResultsAction, "SILENT" | "SWITCH_OFFER">, date: Date): string {
  return action === "ASK" ? resultsAskMessage(date) : action === "NAME_ASK" ? RESULTS_NAME_ASK : action === "THANKS" ? RESULTS_THANKS : RESULTS_PICKUP_INFO;
}

// En qué paso está el contacto, según los mensajes recientes (24 h) que le envió el asistente: el más reciente de los textos de este camino manda. Si la Dra escribió DESPUÉS de uno de ellos, ella ya lo atiende
// (cuenta como agradecido: silencio). Se lee el texto (no una marca aparte) para que funcione igual si el paciente respondió con una foto.
// Pedir los datos (ASKED / NAME_ASKED) solo sigue vigente si fue lo ÚLTIMO que dijo el asistente: si después respondió otra cosa (la ubicación, una cotización), el paciente cambió de tema y ese pedido se
// cerró (caso real 23-nov: tras responder la ubicación, «Si» quedó sin respuesta y «Cotozame hcg, hiv y Sífilis» recibió «Enseguida la doctora revisa tu resultado»). El agradecimiento (THANKED) no se cierra:
// el resultado ya está en manos de la Dra.
const STAGE_MARKERS: ReadonlyArray<readonly [ResultsStage, string]> = [
  ["THANKED", plain("Enseguida la doctora revisa tu resultado")],
  ["THANKED", plain("ya tengo tus datos. La doctora verifica tu resultado")], // texto anterior (hasta el 21-nov)
  ["NAME_ASKED", plain("¿Me pasas el nombre completo del paciente (nombre y apellidos)")],
  ["ASKED", plain("Si no es así y quieres consultar tu resultado")],
  ["ASKED", plain("Para verificar tu resultado, pásame por favor")],
  ["ASKED", plain("Ve pasándome el nombre completo del paciente")] // texto anterior (hasta el 21-nov)
];
const STAFF_ON_RESULTS = /\b(ya esta listo su resultado|su resultado ya esta listo|sus resultados ya estan listos|ya estan listos sus resultados|puede pasar a recoger|ya esta (en sistema|su resultado|el resultado)|verifico|en proceso|resultado previo|se le avisara|le avisare|le aviso|(este|ese|esos|estos) (es|son) sus? resultados?|nombre (completo )?del paciente|comprobante|comprovante)\b/;
export function resultsStageOf(recent: ReadonlyArray<{ readonly from: string; readonly text: string }>): ResultsStage | undefined {
  let staffSpoke = false;
  let answeredOther = false;
  for (let index = recent.length - 1; index >= 0; index--) {
    const entry = recent[index]!;
    if (entry.from === "STAFF") {
      // La Dra ya está atendiendo un resultado en este chat («verifico», «ya está listo su resultado», «en proceso»): es suyo, silencio.
      if (STAFF_ON_RESULTS.test(plain(entry.text))) return "THANKED";
      staffSpoke = true;
    }
    if (entry.from !== "ASSISTANT") continue;
    const text = plain(entry.text);
    const hit = STAGE_MARKERS.find(([, marker]) => text.includes(marker));
    if (!hit) {
      answeredOther = true;
      continue;
    }
    if (staffSpoke || hit[0] === "THANKED") return "THANKED";
    return answeredOther ? "ASKED_EARLIER" : hit[0];
  }
  return undefined;
}

// ¿Trae el lote los datos con los que la Dra busca el resultado? COMPLETO: una foto (comprobante, orden), un número de orden o un nombre de al menos dos palabras (nombre y apellido). PARCIAL: una sola
// palabra de nombre («señor Porfidio»). Determinista y local: el texto de resultados nunca va a un modelo.
const TITLES = new Set(["senor", "senora", "sr", "sra", "srta", "senorita", "don", "dona", "dr", "dra", "doctor", "doctora", "lic"]);
const PARTICLES = new Set(["de", "del", "la", "las", "los", "y"]);
const NOT_NAME = /^(resultado\w*|estudio\w*|analisis|examen\w*|laboratorio\w*|prueba\w*|muestra\w*|orden|comprobante|pago|recibo|hola|buen\w*|tardes|noches|dias|gracias|favor|porfa\w*|disculpe|quiero|quisiera|queria|saber|consultar|ya|esta\w*|listo\w*|salio|salieron|cuando|hoy|ayer|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|semana|hice|hizo|realice|saque|me|yo|mis?|tus?|su|sus|el|lo|le|les|un|una|que|para|por|con|sin|en|es|son|si|no|ok\w*|nombre|paciente|apellido\w*|hemograma|glucosa|orina|heces|sangre|cultivo|urocultivo|hemocultivo|coprocultivo|vitamina|perfil|panel|patologia|biopsia|eco\w*|placa|rayos|tomografia|edad|anos|meses|cama|piso|sala)$/;
const NAME_MARKER = /(?:\bsoy(?: (?:el|la))?(?: paciente)?|\bme llamo|\bmi nombre(?: completo)?(?: es)?|\bnombre(?: completo)?(?: del paciente)?(?: es)?\s*:|\ba nombre de|\bcon el nombre de|\bpaciente(?: es)?|\bpx)\s*[:.-]?\s+([^\n,.;:!?¿¡()]+)/g;
const TITLE_MARKER = /\b(?:senor|senora|sr|sra|don|dona)\s+([^\n,.;:!?¿¡()]+)/g;
const ORDER = /\b(orden|n(ro|umero)?\.? de orden|codigo)\s*(n(ro|°|º)?\.?\s*)?\d{3,}/;
const nameTokens = (span: string): number => {
  const tokens = plain(span).split(" ").filter(Boolean);
  while (tokens.length > 0 && TITLES.has(tokens[0]!)) tokens.shift();
  if (tokens.length > 0 && PARTICLES.has(tokens[0]!)) return 0;
  let count = 0;
  for (const token of tokens.slice(0, 7)) {
    if (!/^[a-zñ]+$/.test(token) || NOT_NAME.test(token)) break;
    if (!PARTICLES.has(token)) count++;
  }
  return count;
};
const wholeNameTokens = (text: string): number => {
  const tokens = plain(fold(text).replace(/\b\d{1,3}\s*(anos|meses)\b/g, " ")).split(" ").filter(Boolean).filter((token) => !TITLES.has(token));
  if (tokens.length === 0 || tokens.length > 7) return 0;
  if (tokens.some((token) => !/^[a-zñ]+$/.test(token) || (NOT_NAME.test(token) && !PARTICLES.has(token)))) return 0;
  return tokens.filter((token) => !PARTICLES.has(token)).length;
};
// (29-nov) El carnet de identidad junto al nombre («JUANA GARCIA 9988920sc», «Juana García CI 9988920 SC») es parte del dato, no impide reconocer el nombre. Se quita para contar las palabras del nombre.
const CARNET = /\b(?:c\.?\s?i\.?|ci|carnet|cedula)?\s*(?:n(?:ro|°|º)?\.?\s*)?\d{5,10}(?:\s?-?\s?\d[a-z])?(?:\s?(?:sc|lp|cb|or|pt|tj|ch|bn|pd|be|pa))?\b/gi;
const withoutCarnet = (text: string): string => text.replace(CARNET, " ").replace(/\s+/g, " ").trim();
// (04-dic) El nombre en la misma pregunta: «¿Ya salieron los resultados de Jeremías Gonzales?» (caso real; se le volvían a pedir los datos). Va tras «resultado/estudio/examen/análisis/informe de|del»,
// con o sin parentesco antes («de mi esposa Ana Rojas»). Un estudio no es un nombre («resultados de colesterol y triglicéridos»): cuenta solo con 2 o más palabras de nombre y al menos una que NO esté en
// los nombres ni alias del catálogo. Sin las palabras del catálogo esta regla no se usa (queda como antes).
const RESULT_OF = /\b(?:resultado|estudio|examen|analisis|informe)\w*\s+de(?:l| la| los| las)?\s+([^\n,.;:!?¿¡()]+)/g;
const RELATION = new Set(["mi", "mis", "su", "sus", "esposo", "esposa", "hijo", "hija", "hijito", "hijita", "mama", "mami", "madre", "papa", "papi", "padre", "hermano", "hermana", "abuelo", "abuela", "abuelita", "abuelito", "nieto", "nieta", "tio", "tia", "sobrino", "sobrina", "primo", "prima", "bebe", "nene", "nena", "suegro", "suegra", "cunado", "cunada", "novio", "novia", "pareja", "amigo", "amiga", "esposito"]);
const nameAfterResult = (span: string, studyWords: ReadonlySet<string>): number => {
  const tokens = plain(span).split(" ").filter(Boolean);
  while (tokens.length > 0 && (TITLES.has(tokens[0]!) || RELATION.has(tokens[0]!))) tokens.shift();
  const name: string[] = [];
  for (const token of tokens.slice(0, 6)) {
    if (!/^[a-zñ]+$/.test(token) || (NOT_NAME.test(token) && !PARTICLES.has(token)) || RELATION.has(token)) break;
    if (!PARTICLES.has(token)) name.push(token);
  }
  return name.length >= 2 && name.some((token) => !isStudyWord(token, studyWords)) ? name.length : 0;
};
// ¿Puede traer un nombre tras «resultado de…»? (2 o más palabras que no son de la lista fija). Solo entonces se cargan las palabras del catálogo: un lote de resultados común no toca el catálogo.
const NO_WORDS: ReadonlySet<string> = new Set();
export const mayNameAfterResult = (text: string): boolean => [...plain(text.slice(0, 1000)).matchAll(RESULT_OF)].some((match) => nameAfterResult(match[1]!, NO_WORDS) > 0);
// Una palabra es «de estudio» si está en el catálogo o comparte raíz (5 letras) con una de él: «prostático» ~ «prostática», «triglicéridos» ~ «triglicérido».
const isStudyWord = (token: string, studyWords: ReadonlySet<string>): boolean => studyWords.has(token) || (token.length >= 5 && studyWords.has(`~${token.slice(0, 5)}`));
// Palabras de los nombres y alias del catálogo (para no confundir un estudio con un nombre), con sus raíces («~xxxxx»). Se calcula una vez por catálogo.
const studyWordsCache = new WeakMap<object, ReadonlySet<string>>();
export function studyWordsOf(catalog: ReadonlyArray<{ readonly normalizedName?: string; readonly name: string; readonly normalizedAliases?: readonly string[] }>): ReadonlySet<string> {
  const cached = studyWordsCache.get(catalog);
  if (cached) return cached;
  const words = new Set<string>();
  // Además del catálogo, las palabras de las necesidades de salud: «antígeno prostático» es PSA aunque el catálogo no diga «prostático».
  const texts = [...catalog.flatMap((study) => [study.normalizedName ?? study.name, ...(study.normalizedAliases ?? [])]), ...STUDY_NEEDS.flatMap((need) => need.triggers)];
  for (const text of texts) for (const word of plain(text).split(" ")) {
    if (!word) continue;
    words.add(word);
    if (word.length >= 5) words.add(`~${word.slice(0, 5)}`);
  }
  studyWordsCache.set(catalog, words);
  return words;
}

// (04-dic) El nombre al COMIENZO del mensaje, seguido de lo demás: «Lucía Fernanda Torrico Salvatierra, hoy día me hice Procalcitonina me dijeron en 1 hora sale» (caso real: se le volvió a pedir el nombre).
// Cuenta el tramo hasta la primera coma, punto o salto de renglón, si TODO él es nombre: 3 o más palabras, o 2 escritas con mayúscula inicial («Ana Rojas, …»). Así «muy bien, …», «entonces nada, …» no
// pasan por nombre. Una cortesía nunca es nombre y, si hay palabras del catálogo, al menos una palabra no debe ser de estudio («Colesterol Triglicéridos, …»).
const LEADING_SPAN = /^\s*([^\n,.;:!?¿¡()]+)[,.;:!?\n]/;
const leadingName = (text: string, studyWords?: ReadonlySet<string>): number => {
  // El punto de un título abreviado («Sra. María Quispe, …») no corta el nombre.
  const span = LEADING_SPAN.exec(text.slice(0, 300).replace(/^\s*(?:sr|sra|srta|dr|dra|lic|don|doña|dona|señor|señora|senor|senora)\.?\s+/i, ""))?.[1];
  if (!span || isCourtesy(span)) return 0;
  const words = span.trim().split(/\s+/).filter((word) => !TITLES.has(plain(word)));
  const count = wholeNameTokens(words.join(" "));
  if (count < 2) return 0;
  const nameWords = words.filter((word) => !PARTICLES.has(plain(word)));
  if (studyWords && nameWords.every((word) => isStudyWord(plain(word), studyWords))) return 0;
  return count >= 3 || nameWords.every((word) => /^\p{Lu}/u.test(word)) ? count : 0;
};

export function patientDataIn(texts: readonly string[], hasImage: boolean, studyWords?: ReadonlySet<string>): PatientData {
  if (hasImage) return "COMPLETE";
  let best = 0;
  for (const text of texts) {
    const folded = fold(text.slice(0, 1000));
    if (ORDER.test(folded)) return "COMPLETE";
    if (studyWords) for (const match of plain(text.slice(0, 1000)).matchAll(RESULT_OF)) best = Math.max(best, nameAfterResult(match[1]!, studyWords));
    best = Math.max(best, wholeNameTokens(text), leadingName(text, studyWords));
    // Cada renglón por separado y sin el carnet: «te paso los datos del paciente para los resultados» + «JUANA GARCIA 9988920sc» en el renglón siguiente (caso real 29-nov).
    for (const line of text.slice(0, 1000).split(/\r?\n/)) best = Math.max(best, wholeNameTokens(withoutCarnet(line)));
    for (const match of folded.matchAll(NAME_MARKER)) best = Math.max(best, nameTokens(match[1]!));
    for (const match of folded.matchAll(TITLE_MARKER)) best = Math.max(best, nameTokens(match[1]!));
  }
  return best >= 2 ? "COMPLETE" : best === 1 ? "PARTIAL" : "NONE";
}

// Solo cortesía («ok», «gracias», «muy amable», un emoji): no pide nada.
const COURTESY = /^((ok|okey|okis|oki|si|sip|gracias|muchas|mil|listo|vale|bueno|esta|bien|perfecto|dale|de|acuerdo|ya|entendido|muy|amable|claro)\s*)*$/;
export const isCourtesy = (text: string): boolean => COURTESY.test(plain(text.slice(0, 200)));

// «¿Puede recoger otra persona?»: se responde con lo que indicó la Dra (antes de agradecer los datos; después, silencio).
const OTHER_PERSON = /\b(otra persona|alguien mas|un familiar|familiar|un tercero|mi (esposo|esposa|hijo|hija|mama|papa|hermano|hermana|amigo|amiga|novio|novia|pareja))\b/;
const PICKUP_WORDS = /\b(recoger\w*|recog\w*|retirar\w*|buscar\w*|pasar a)\b/;
export const asksOtherPersonPickup = (text: string): boolean => {
  const message = plain(text.slice(0, 500));
  return OTHER_PERSON.test(message) && PICKUP_WORDS.test(message);
};

// Qué hacer con el lote. `query`: es una consulta de resultados (READY_CHECK). Sin paso previo y sin consulta, no es de este camino (undefined: sigue el flujo normal).
// `menuNumber`: el lote es SOLO un número del 1 al 5 (como los del menú). Mientras se esperan los datos no se toma como un dato del paciente: se le pregunta si quiere cambiar a esa opción (el 2 es la misma
// opción de resultados: se le pide el nombre). Caso real 23-nov: «2» → pedido de datos → «3» → «¿Me pasas el nombre completo del paciente…?».
export function decideResultsAction(input: { stage?: ResultsStage; query: boolean; data: PatientData; courtesy: boolean; pickup?: boolean; menuNumber?: number }): ResultsAction | undefined {
  const { query, data, courtesy, pickup, menuNumber } = input;
  if (input.stage === "THANKED") return "SILENT";
  // Pedido cerrado por otro tema: solo los datos completos lo retoman; lo demás sigue como si no hubiera paso previo.
  if (input.stage === "ASKED_EARLIER" && !query && data === "COMPLETE") return "THANKS";
  const stage = input.stage === "ASKED_EARLIER" ? undefined : input.stage;
  if (stage && menuNumber !== undefined && menuNumber >= 1 && menuNumber <= 5) return menuNumber === 2 ? "NAME_ASK" : "SWITCH_OFFER";
  if (pickup && data !== "COMPLETE") return "PICKUP_INFO";
  if (!stage) return query ? (data === "COMPLETE" ? "THANKS" : data === "PARTIAL" ? "NAME_ASK" : "ASK") : undefined;
  if (data === "COMPLETE") return "THANKS";
  if (courtesy) return "SILENT";
  return stage === "NAME_ASKED" ? "THANKS" : "NAME_ASK";
}

// Un mensaje que parece el dato pedido (nombre del paciente, número de orden, comprobante): sin preguntas ni pedidos propios (cotizar, precio, hablar con una persona, ubicación, horario).
// «Cotizar» se reconoce aunque venga mal escrito («cotozame», «cotisame»: src/typo.ts). Nombrar estudios SIN pedir cotizar sí puede ser el dato: el pedido de datos pregunta «qué estudio te hiciste y qué día».
// Corto (hasta 8 palabras), o más largo si se PRESENTA con un nombre completo explícito: «Mi nombre es Ronald Sosa Céspedes y este número dejé como referencia» (21-nov: con 11 palabras no se reconocía,
// el modelo improvisaba el agradecimiento y nunca salía el texto fijo).
const OWN_REQUEST = /\b(cotiz\w*|cotic\w*|precio\w*|cuesta\w*|costo\w*|cuanto\w*|persona|asesor\w*|humano|ubicacion|direccion|horario\w*|abren|atienden|resultado\w*|domicilio)\b/;
const EXPLICIT_NAME = /\b(me llamo|mi nombre (completo )?es|el nombre (completo )?(del paciente )?es|nombre (completo )?del paciente|a nombre de|con el nombre de)\b/;
export function looksLikeIdentification(text: string): boolean {
  const message = plain(text.slice(0, 500));
  if (!message || text.includes("?") || text.includes("¿") || OWN_REQUEST.test(message) || mentionsQuoting(message)) return false;
  if (message.split(/\s+/).length <= 8) return true;
  return message.split(/\s+/).length <= 30 && EXPLICIT_NAME.test(message) && patientDataIn([text], false) === "COMPLETE";
}
