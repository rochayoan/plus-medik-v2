import { normalizeStudyKey } from "../consensus.js";
import { isTypoOf } from "../typo.js";
import type { RecentEntry, ToolCall } from "./contracts.js";

// ELEGIR UNA OPCIÓN (dueño, 01-dic). Caso de la simulación: tras «Posiblemente también pediste…» con 4 opciones de hepatitis B, el paciente escribió «precio xfavor» y el modelo SUMÓ LAS
// CUATRO al total (Bs 760). Regla fija: de la lista que el agente mostró en su ÚLTIMO mensaje solo entra lo que el paciente eligió, y se entiende aunque lo escriba mal: el número («el 2», «la
// segunda»), una palabra que distingue la opción («la rápida», «eclia», «cuantitativa», aun con erratas), «todas», o «sí» cuando había una sola. Si no eligió ninguna, no se agrega ninguna.

export interface Offer {
  options: Array<{ n: number; name: string }>;
  // Lo que ya estaba cotizado (seguro) en ese mismo mensaje: se conserva al agregar lo elegido.
  quoted: string[];
}

const cleanName = (raw: string): string => raw.replace(/^[^\p{L}\p{N}(]+/u, "").replace(/\*/g, "").trim();
const OPTION_LINE = /^\s*(\d{1,2})\.\s+(.+?)\s+—\s+Bs\s*\d/;
const QUOTE_LINE = /^(?!\s*\d{1,2}\.\s)(.+?)\s+—\s+Bs\s*\d/;
const TYPO_QUESTION = /¿Con «.+?» quisiste decir \*(.+?)\*\?/;

// La lista de opciones más reciente de los últimos mensajes del agente (hasta 3; simulación del 01-dic: tras «precio xfavor» el agente reenvió la cotización sin la lista y «agrégame la de
// prueba rápida» ya no la encontraba). Una persona de recepción en medio o el menú cortan la búsqueda. Lo cotizado sale del mensaje con cotización más reciente.
// Una cotización que muestra SOLO opciones de una oferta anterior es la respuesta a «¿cuánto demora la cuantitativa?» (C1: se muestra la opción sin sumarla), no la cotización vigente.
// Sin esto, el «ok agrégala» siguiente perdía lo ya cotizado (03-dic: Bs 130 en vez de Bs 170).
const onlyOptionsOf = (quoted: readonly string[], options: Offer["options"]): boolean =>
  quoted.length > 0 && quoted.every((name) => options.some((option) => sameName(option.name, name)));

export function lastOffer(recent: readonly RecentEntry[]): Offer | undefined {
  let newer: string[] | undefined;
  let seen = 0;
  for (const entry of [...recent].reverse()) {
    if (entry.from === "PATIENT") continue;
    if (entry.from !== "ASSISTANT" || /1️⃣/.test(entry.text) || ++seen > 3) return undefined;
    const parsed = parseMessage(entry.text);
    if (parsed.options.length > 0) return { options: parsed.options, quoted: newer === undefined || onlyOptionsOf(newer, parsed.options) ? parsed.quoted : newer };
    if (newer === undefined && parsed.hasTotal) newer = parsed.quoted;
  }
  return undefined;
}

function parseMessage(text: string): { options: Offer["options"]; quoted: string[]; hasTotal: boolean } {
  const options: Offer["options"] = [];
  const quoted: string[] = [];
  let afterTotal = false;
  for (const line of text.split(/\r?\n/)) {
    if (/Total de los estudios cotizados/i.test(line)) afterTotal = true;
    const typo = TYPO_QUESTION.exec(line);
    if (typo) {
      options.push({ n: 1, name: cleanName(typo[1]!) });
      continue;
    }
    const option = OPTION_LINE.exec(line);
    if (option) {
      options.push({ n: Number(option[1]), name: cleanName(option[2]!) });
      continue;
    }
    const quote = QUOTE_LINE.exec(line);
    if (quote && !afterTotal) quoted.push(cleanName(quote[1]!));
  }
  return { options, quoted, hasTotal: afterTotal };
}

// La cotización más reciente de los últimos mensajes del agente (hasta 3; el menú o recepción cortan).
// Si la más reciente solo mostraba una opción por la que preguntaron, la vigente es la de la oferta anterior.
export function lastQuoted(recent: readonly RecentEntry[]): string[] {
  let newer: string[] | undefined;
  let seen = 0;
  for (const entry of [...recent].reverse()) {
    if (entry.from === "PATIENT") continue;
    if (entry.from !== "ASSISTANT" || /1️⃣/.test(entry.text) || ++seen > 3) return newer ?? [];
    const parsed = parseMessage(entry.text);
    if (newer === undefined) {
      if (!parsed.hasTotal) continue;
      newer = parsed.quoted;
      if (parsed.options.length > 0) return newer;
      continue;
    }
    if (parsed.options.length > 0) return onlyOptionsOf(newer, parsed.options) ? parsed.quoted : newer;
  }
  return newer ?? [];
}

// «¿Y cuánto cuesta?», «precio», «cuánto es todo» SIN nombrar nada, justo después de una cotización: es sobre ESA cotización (simulación del 01-dic: el agente dijo «el precio está abajo» y no
// había cotización debajo). Se vuelve a cotizar lo mismo, junto a lo que el modelo haya pedido.
const BARE_PRICE_WORDS = new Set(["y", "el", "la", "los", "las", "de", "del", "eso", "esos", "esto", "todo", "total", "en", "me", "nos", "le", "sale", "salen", "saldria", "es", "son", "seria", "cuanto", "cuesta", "cuestan", "costo", "precio", "precios", "vale", "valen", "xfavor", "porfa", "porfavor", "favor", "por", "gracias", "entonces", "pues", "ok", "y el", "q", "que"]);
// `force`: se quitaron opciones no elegidas; la cotización que ya tenía se conserva igual.
export function keepPreviousQuote(calls: readonly ToolCall[], patientText: string, recent: readonly RecentEntry[], force = false): { calls: ToolCall[]; changed: boolean } {
  const words = normalizeStudyKey(patientText.slice(0, 200)).split(" ").filter(Boolean);
  const bare = force || words.length > 0 && words.length <= 8 && words.every((word) => BARE_PRICE_WORDS.has(word)) && words.some((word) => /^(cuanto|cuesta|cuestan|costo|precio|precios|vale|valen|total)$/.test(word));
  if (!bare) return { calls: [...calls], changed: false };
  const quoted = lastQuoted(recent);
  if (quoted.length === 0) return { calls: [...calls], changed: false };
  const index = calls.findIndex((call) => call.tool === "quote_studies");
  const current = index >= 0 && Array.isArray((calls[index]!.input as { studies?: unknown })?.studies) ? ((calls[index]!.input as { studies: string[] }).studies) : [];
  const merged = [...quoted, ...current].filter((name, at, list) => list.findIndex((other) => sameName(other, name)) === at).slice(0, 30);
  const call: ToolCall = { tool: "quote_studies", input: { ...(index >= 0 ? (calls[index]!.input as object) : {}), studies: merged } };
  const out = [...calls];
  if (index >= 0) out[index] = call;
  else out.push(call);
  return { calls: out, changed: true };
}

// AGREGAR a la cotización vigente (03-dic, C19): «y el de glucosa también», «agrégame la urea», «súmale creatinina» tras una cotización. Antes dependía de que el modelo repitiera lo
// anterior (a veces sí, a veces no: total de Bs 30 en vez de Bs 75). Si el paciente reemplaza o quita («solo la glucosa», «en vez del hemograma», «quita la urea»), no se suma.
// «tb» cuenta como «también» solo si no es tuberculosis («tb igg», «tb elisa»).
const ADDS_TO_QUOTE = /\b(?:tambien|tb(?! (?:ig ?[gmae]|elisa|eliza|pcr|cultivo|quantiferon)\b)|agrega\w*|agreg[ao]\w*|anade\w*|anad[ei]\w*|suma(?:le|me|les|lo|la|r)?|sumen|incluye\w*|incluir\w*|ademas|junto con|otro mas|otra mas)\b/;
const REPLACES_QUOTE = /\b(?:solo|solamente|nomas|unicamente|en vez|en lugar|cambia\w*|cambio|reemplaz\w*|quita\w*|quite\w*|saca\w*|elimina\w*|borra\w*|sin el|sin la|sin los|sin las|ya no|mejor)\b/;
export function addToPreviousQuote(calls: readonly ToolCall[], patientText: string, recent: readonly RecentEntry[]): { calls: ToolCall[]; changed: boolean } {
  const text = normalizeStudyKey(patientText.slice(0, 400));
  if (!ADDS_TO_QUOTE.test(text) || REPLACES_QUOTE.test(text)) return { calls: [...calls], changed: false };
  const index = calls.findIndex((call) => call.tool === "quote_studies");
  if (index < 0) return { calls: [...calls], changed: false };
  const current = Array.isArray((calls[index]!.input as { studies?: unknown })?.studies) ? (calls[index]!.input as { studies: string[] }).studies : [];
  if (current.length === 0) return { calls: [...calls], changed: false };
  const quoted = lastQuoted(recent);
  if (quoted.length === 0) return { calls: [...calls], changed: false };
  const merged = [...quoted, ...current].filter((name, at, list) => list.findIndex((other) => sameName(other, name)) === at).slice(0, 30);
  if (merged.length === current.length) return { calls: [...calls], changed: false };
  const out = [...calls];
  out[index] = { tool: "quote_studies", input: { ...(calls[index]!.input as object), studies: merged } };
  return { calls: out, changed: true };
}

const ORDINALS: Record<string, number> = { primer: 1, primero: 1, primera: 1, "1ro": 1, "1ra": 1, segundo: 2, segunda: 2, "2do": 2, "2da": 2, tercer: 3, tercero: 3, tercera: 3, "3ro": 3, "3ra": 3, cuarto: 4, cuarta: 4, "4to": 4, "4ta": 4, quinto: 5, quinta: 5, "5to": 5, sexto: 6, sexta: 6, "6to": 6 };
const ALL = /\b(todos|todas|ambos|ambas|los dos|las dos|los tres|las tres|los cuatro|todo eso|toditos|toditas)\b/;
const YES = /^(si+|sip|claro|ese|esa|eso|dale|ok|okey|correcto|exacto|perfecto|agregalo|agregala|sumalo|sumala|ponlo|ponla|incluyelo|incluyela)\b/;
const CONVERSATIONAL_LAST = /\b(?:creo que es la ultima|ultima vez|ultima pregunta|ultima consulta|ultima cosa|a ultima hora)\b/;
// Palabras que NO distinguen una opción (pedir, precio, tiempo, cortesía).
const IGNORE = new Set(["precio", "precios", "cuanto", "cuesta", "cuestan", "sale", "salen", "tiempo", "demora", "tarda", "resultado", "resultados", "favor", "porfa", "porfavor", "xfavor", "gracias", "quiero", "quisiera", "agrega", "agregame", "agregalo", "agregala", "agregar", "anade", "anademe", "suma", "sumame", "sumar", "pon", "ponme", "incluye", "tambien", "ese", "esa", "esos", "esas", "este", "esta", "estos", "estas", "opcion", "numero", "examen", "estudio", "para", "por", "con", "los", "las", "del", "una", "uno", "que", "cual", "mejor", "barato", "barata", "cotiza", "cotizame", "cotizar", "hola", "buenas", "buenos", "dias", "tardes", "noches", "disculpe", "bien", "dale", "claro", "nomas", "solo"]);

// Qué opciones eligió el paciente (números de la lista). [] = ninguna.
export function chosenOptions(patientText: string, offer: Offer): number[] {
  const text = normalizeStudyKey(patientText.slice(0, 400)).replace(/\bsemi\s+cuantitativ/g, "semicuantitativ");
  const numbers = offer.options.map((option) => option.n);
  if (ALL.test(text)) return numbers;
  const picked = new Set<number>();
  for (const match of text.matchAll(/\b(\d{1,2})\b/g)) {
    const value = Number(match[1]);
    if (numbers.includes(value)) picked.add(value);
  }
  const textWords = text.split(" ").filter(Boolean);
  const lastAsOption = offer.options.length > 1 && !CONVERSATIONAL_LAST.test(text) && (textWords.length <= 4 || ADD_INTENT.test(text) || /\b(?:opcion|estudio|examen|lista)\b/.test(text));
  for (const word of textWords) {
    const value = ORDINALS[word];
    if (value !== undefined && numbers.includes(value)) picked.add(value);
    if ((word === "ultimo" || word === "ultima") && lastAsOption && numbers.length > 0) picked.add(numbers[numbers.length - 1]!);
  }
  if (picked.size > 0) return [...picked].sort((a, b) => a - b);
  if (offer.options.length === 1 && YES.test(text)) return numbers;
  // Palabras que solo tienen ALGUNAS opciones («rapida», «eclia», «cuantitativa», «antigeno e»), aunque vengan con erratas. Gana la opción con MÁS palabras en común con lo que escribió
  // («el antígeno e» → la del antígeno E, no las tres que dicen «antígeno»).
  const optionWords = offer.options.map((option) => new Set(normalizeStudyKey(option.name).replace(/\bsemi\s+cuantitativ/g, "semicuantitativ").split(" ").filter(Boolean)));
  const shared = new Set([...(optionWords[0] ?? [])].filter((word) => optionWords.every((set) => set.has(word))));
  const written = text.split(" ").filter((word) => word !== "" && !IGNORE.has(word) && !["el", "la", "lo", "de", "y", "o", "a", "en"].includes(word));
  const matches = (word: string, known: string): boolean => known === word || (word.length >= 4 && known.length >= 4 && known.startsWith(word)) || (word.length >= 5 && isTypoOf(word, known));
  const scores = optionWords.map((set) => {
    const distinctive = [...set].filter((word) => !shared.has(word) || offer.options.length === 1);
    return written.filter((word) => distinctive.some((known) => (word.length < 3 ? known === word : matches(word, known)))).length;
  });
  const best = Math.max(0, ...scores);
  if (best === 0) return [];
  for (const [index, score] of scores.entries()) if (score === best) picked.add(offer.options[index]!.n);
  // Si TODAS empatan, no distinguió nada (salvo que haya una sola).
  if (picked.size === offer.options.length && offer.options.length > 1) return [];
  return [...picked].sort((a, b) => a - b);
}

const sameName = (a: string, b: string): boolean => {
  const x = normalizeStudyKey(a.replace(/(?:…|\.\.\.)$/, ""));
  const y = normalizeStudyKey(b.replace(/(?:…|\.\.\.)$/, ""));
  return x === y || (Math.min(x.length, y.length) >= 12 && (x.startsWith(y) || y.startsWith(x)));
};

const ADD_INTENT = /\b(agrega\w*|anade\w*|suma\w*|pon\w*|incluy(?:e(?:me|lo|la|los|las)|a)|incluir|cotiz\w*|quiero|quisiera|deme|dame|tambien|(?:en )?total)\b/;
// Preguntas de tiempo dichas de otra forma (03-dic: «y la cuantitativa, ¿sale el mismo día?» sumaba la opción): «sale hoy», «el mismo día», «para cuándo», «cuántas horas», «tarda mucho».
const OPTION_QUESTION = /\b(cuanto (tiempo )?(demora|demoran|tarda|tardan|sale|salen|cuesta|cuestan|vale|valen)|en cuanto (tiempo|dias)|cuantos dias|cuantas horas|cuando (sale|salen|esta|estan|entreg\w*)|para cuando|(?:sale|salen|esta|estan|entregan|lo entregan) (?:el mismo dia|en el dia|hoy|manana|rapido)|mismo dia|(?:demora|demoran|tarda|tardan) mucho|tiempo de entrega|que es|que incluye|que contiene|para que sirve|como es|como se hace|preparacion|ayuno|requisitos|que muestra|informacion|precio|costo)\b/;

// Pregunta informativa sobre una opción («la cuantitativa, ¿cuánto demora?», «¿qué incluye la 2?»): no es elegirla para sumarla.
export function isOptionQuestion(patientText: string): boolean {
  const text = normalizeStudyKey(patientText.slice(0, 400));
  if (!text || ADD_INTENT.test(text)) return false;
  return OPTION_QUESTION.test(text);
}

// Ajusta lo que el modelo pidió cotizar a lo que el paciente ELIGIÓ. Las opciones no elegidas se quitan; las elegidas se agregan junto a lo ya cotizado. Si solo preguntó por una opción, se muestra sola sin sumarla.
export function applyOptionChoice(calls: readonly ToolCall[], patientText: string, recent: readonly RecentEntry[]): { calls: ToolCall[]; picked: string[]; removedUnchosen: boolean; questionOnly: boolean; changed: boolean } {
  const offer = lastOffer(recent);
  if (!offer) return { calls: [...calls], picked: [], removedUnchosen: false, questionOnly: false, changed: false };
  const numbers = chosenOptions(patientText, offer);
  const picked = offer.options.filter((option) => numbers.includes(option.n)).map((option) => option.name);
  const questionOnly = picked.length > 0 && isOptionQuestion(patientText);
  const isOption = (name: string) => offer.options.some((option) => sameName(option.name, name));
  let changed = false;
  let removedUnchosen = false;
  const out: ToolCall[] = [];
  for (const call of calls) {
    const input = call.input as { studies?: unknown } | undefined;
    if (call.tool !== "quote_studies" || !input || !Array.isArray(input.studies)) {
      out.push(call);
      continue;
    }
    const studies = (input.studies as unknown[]).filter((study): study is string => typeof study === "string");
    const kept = studies.filter((study) => (!isOption(study) && !(questionOnly && offer.quoted.some((q) => sameName(q, study)))) || picked.some((name) => sameName(name, study)));
    if (kept.length !== studies.length) changed = removedUnchosen = true;
    if (kept.length > 0) out.push({ ...call, input: { ...(input as object), studies: kept } });
    else changed = true;
  }
  if (picked.length > 0) {
    // Si solo preguntó por la opción, se consulta sola (tiempo/precio) sin sumarla a lo ya cotizado. Si la eligió, va junto a lo que ya estaba cotizado.
    const quoteIndex = out.findIndex((call) => call.tool === "quote_studies");
    const current = quoteIndex >= 0 ? ((out[quoteIndex]!.input as { studies: string[] }).studies) : [];
    const base = questionOnly ? [...current, ...picked] : [...offer.quoted, ...current, ...picked];
    const merged = base.filter((name, index, list) => list.findIndex((other) => sameName(other, name)) === index).slice(0, 30);
    const call: ToolCall = { tool: "quote_studies", input: { ...(quoteIndex >= 0 ? (out[quoteIndex]!.input as object) : {}), studies: merged } };
    if (quoteIndex >= 0) {
      if (merged.length !== current.length) changed = true;
      out[quoteIndex] = call;
    } else {
      changed = true;
      out.push(call);
    }
  }
  return { calls: out, picked, removedUnchosen: removedUnchosen && picked.length === 0, questionOnly, changed };
}
