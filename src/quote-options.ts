import type { AnalysisResult } from "./analyze.js";
import type { CatalogStudy } from "./types.js";
import { emojiFor, formatBs, turnaroundSuffix } from "./whatsapp-quote.js";
import { askGroupFor, askGroupsAmong } from "./study-choice.js";

// Estudios POSIBLES (dudosos): lo que el motor no pudo confirmar con certeza pero que el catálogo sí tiene. En vez de rechazarlos, se muestran con su precio del catálogo, NUMERADOS y FUERA del total, para que
// el paciente confirme cuál quiso (decisión del dueño, 19-nov: «que mi agente no sea tan rechazador»). Lo usan la cotización por texto del agente y la de fotos. Nunca se suman ni se cotizan solos.

// 06-dic: con 8 se cortaba en silencio (foto real con 9 líneas dudosas: el «DIMERO D» no aparecía en ninguna parte). Ahora caben más y, si aun así sobran, se dice cuántos faltan.
export const DOUBTFUL_LIMIT = 16;
// Un nombre de catálogo larguísimo (paneles con la lista de patógenos) se acorta en la lista.
const MAX_OPTION_NAME = 90;
const shortName = (name: string): string => (name.length > MAX_OPTION_NAME ? `${name.slice(0, MAX_OPTION_NAME - 1).trimEnd()}…` : name);
const priced = (study: CatalogStudy): boolean => study.active && Number.isFinite(study.priceBs) && study.priceBs > 0;

// `asks`: estudios que dependen de un dato del paciente (dueño, 25-nov: cultivo de secreción, microalbuminuria, biopsia): se le pide ese dato debajo de la lista. Los de `hideOptions`
// (biopsia) no se listan: el precio lo confirma la doctora con el tamaño de la muestra.
export function formatDoubtfulOptions(studies: readonly CatalogStudy[], afterQuote: boolean, catalog: readonly CatalogStudy[] = []): string | undefined {
  const asks = askGroupsAmong(studies.map((study) => study.id), catalog);
  const hidden = new Set(asks.filter((group) => group.hideOptions).flatMap((group) => group.studies.map((study) => study.id)));
  const all = studies.filter((study) => priced(study) && !hidden.has(study.id));
  const valid = all.slice(0, DOUBTFUL_LIMIT);
  const overflow = all.length - valid.length;
  const askLines = asks.map((group) => `👉 ${group.ask}`);
  if (valid.length === 0 && askLines.length === 0) return undefined;
  if (valid.length === 0) return [afterQuote ? "🔎 *Para completar tu cotización:*" : "🩺 *PlusMedik*", "", ...askLines].join("\n");
  const lines = valid.map((study, index) => `${index + 1}. ${emojiFor(study.name)} ${shortName(study.name)} — ${formatBs(study.priceBs)}${study.turnaroundText ? turnaroundSuffix(study.turnaroundText) : ""}`);
  if (overflow > 0) lines.push(`…y ${overflow === 1 ? "1 estudio más" : `${overflow} estudios más`} de tu receta: te ${overflow === 1 ? "lo" : "los"} confirma la doctora por este chat.`);
  const asked = askLines.length > 0 ? ["", ...askLines] : [];
  return afterQuote
    ? ["🔎 *Falta confirmar* (no está sumado en el total):", "", ...lines, ...asked, "", "¿Es esto lo que falta? Confírmamelo, por favor."].join("\n")
    : ["🩺 *PlusMedik* · Falta confirmar", "", ...lines, ...asked, "", "¿Es esto lo que pide tu receta? Confírmamelo y te lo cotizo."].join("\n");
}

// Las opciones AGRUPADAS por lo que pidió el paciente (cotización por texto del agente, 20-nov): «Para «pcr»: 1… 2… 3…», con la numeración seguida para que responda con el número. Sin el tope
// de 8 de antes (dejaba estudios «pendientes» sin opciones); solo un máximo por pedido y uno total para que el mensaje no sea interminable.
export const OPTIONS_PER_MENTION = 6;
export const OPTIONS_TOTAL_LIMIT = 30;
// `typo`: el grupo salió de una errata o de lo que el modelo cree que quiso escribir («hgc»). Si es la ÚNICA opción de todo el mensaje y tiene un solo estudio, se pregunta directo «¿Quisiste decir…?» con su
// precio (revisión del 23-nov); si hay varias, va en la lista numerada de siempre.
export function formatGroupedOptions(groups: ReadonlyArray<{ label: string; studies: readonly CatalogStudy[]; typo?: boolean; sample?: string; max?: number; optional?: boolean }>, afterQuote: boolean): string | undefined {
  const shown = groups.map((group) => ({ ...group, valid: group.studies.filter(priced) })).filter((group) => group.valid.length > 0);
  if (shown.length === 1 && shown[0]!.typo === true && !shown[0]!.sample && shown[0]!.valid.length === 1) {
    const study = shown[0]!.valid[0]!;
    return [
      `🔎 ¿Con «${shown[0]!.label}» quisiste decir *${shortName(study.name)}*? ${emojiFor(study.name)} — ${formatBs(study.priceBs)}${study.turnaroundText ? turnaroundSuffix(study.turnaroundText) : ""}`,
      afterQuote ? "Si es así, respóndeme «sí» y te lo sumo a la cotización 😊" : "Si es así, respóndeme «sí» y te armo la cotización 😊",
      TYPO_DOCTOR_NOTE
    ].join("\n");
  }
  let n = 0;
  const sections: string[] = [];
  for (const group of groups) {
    const valid = group.studies.filter(priced).slice(0, Math.min(group.max ?? OPTIONS_PER_MENTION, OPTIONS_TOTAL_LIMIT - n));
    if (valid.length === 0) continue;
    // (29-nov) Lo pidió en sangre y se hace en otra muestra: se avisa junto a la opción.
    sections.push(`*Para «${group.label}»:*`, ...(group.sample ? [`_Este estudio se hace en muestra de ${group.sample}, no en sangre._`] : []), ...valid.map((study) => `${++n}. ${emojiFor(study.name)} ${shortName(study.name)} — ${formatBs(study.priceBs)}${study.turnaroundText ? turnaroundSuffix(study.turnaroundText) : ""}`), "");
  }
  if (n === 0) return undefined;
  // (dueño, 29-nov) Si todo lo de abajo son complementarios opcionales de una necesidad ya cotizada, no hace falta el aviso de la doctora.
  const onlyOptional = groups.every((group) => group.optional === true);
  const doctorNote = onlyOptional ? [] : [OPTIONS_DOCTOR_NOTE];
  // El paciente no los pidió: son complementarios que suelen sumarse a lo que ya se le cotizó.
  if (onlyOptional && afterQuote) return ["➕ *También suelen pedirse* (opcionales, no están sumados en el total):", "", ...sections, "Si quieres agregar alguno, dime el número o el nombre."].join("\n");
  return afterQuote
    ? ["🔎 *Posiblemente también pediste alguno de estos* (no están sumados en el total):", "", ...sections, "¿Agrego alguno? Responde con el número o el nombre.", ...doctorNote].join("\n")
    : ["🩺 *PlusMedik* · Opciones que encontré", "", ...sections, "¿Cuál te cotizo?", ...doctorNote].join("\n");
}

// Lo que el paciente pidió y el catálogo no tiene (ni parecido). Indicación del laboratorio (dueño, 20-nov): se cotiza lo que sí está y de lo demás se le dice que LA DOCTORA se lo confirma por este chat.
// Nunca se dice que no lo tenemos o que no lo realizamos, ni se mencionan otros laboratorios (algunos estudios se envían a otro laboratorio: eso lo decide la doctora).
export const OPTIONS_DOCTOR_NOTE = "Si no es ninguno de estos, te lo confirma la doctora por este chat.";
export const TYPO_DOCTOR_NOTE = "Si no es ese, te lo confirma la doctora por este chat.";
const DOCTOR_CONFIRMS_LIMIT = 10;
export function formatDoctorConfirms(mentions: readonly string[]): string | undefined {
  const shown = [...new Set(mentions.map((mention) => mention.trim()).filter((mention) => mention !== ""))].slice(0, DOCTOR_CONFIRMS_LIMIT);
  if (shown.length === 0) return undefined;
  const label = (mention: string) => mention.charAt(0).toUpperCase() + mention.slice(1);
  return [
    shown.length === 1 ? "👩‍⚕️ *Este estudio te lo confirma la doctora:*" : "👩‍⚕️ *Estos estudios te los confirma la doctora:*",
    "",
    ...shown.map((mention) => `▫️ ${label(mention)}`),
    "",
    "Te escribirá por este chat con el precio y el tiempo de entrega. 😊"
  ].join("\n");
}

// Estudios que la receta pide con claridad (se leyeron) pero el catálogo no tiene: se nombran para que la doctora los confirme, en vez de callarlos (prueba por WhatsApp, 30-nov: «histamina fecal»
// y «proteína X» desaparecían de la respuesta). Solo si la duda es de IDENTIDAD sin ningún candidato: una lectura dudosa o una zona que no se ve no es «no está en el catálogo».
export function unlistedStudiesFromAnalysis(analysis: AnalysisResult): string[] {
  const internal = analysis.internal;
  if (!internal || !Array.isArray(internal.pending) || !Array.isArray(internal.recipeStops) || internal.recipeStops.length > 0) return [];
  return internal.pending.flatMap((item) => item.kind === "STUDY" && (item.candidates ?? []).length === 0 && item.blockers.includes("semantic_no_match") && item.uncertainty.length === 1 && item.uncertainty[0] === "IDENTITY" && typeof item.text === "string" ? [item.text.replace(/\s+/g, " ").trim()] : []);
}

// Máximo de candidatos de UNA línea dudosa de la receta: más que esto ya no es «posiblemente», es no saber qué dice (se pide otra foto o lo ve una persona).
const MAX_CANDIDATES_PER_LINE = 4;

// Los posibles de una FOTO: líneas pendientes con candidatos del catálogo, para que el paciente las CONFIRME (no se le pide otra foto: no la va a mandar; dueño, 29-nov). Entran las dudas de LECTURA (qué dice),
// de IDENTIDAD (cuál estudio es) y de DOCUMENTO (se leyó, pero la foto no se ve entera). Nunca si algo visible puede anular o cambiar el estudio (tachado, condición), ni dudas de POLÍTICA (precio inválido,
// compuesto, manuscrito fuera de alcance), ni si algo invalida toda la lectura. Nunca se suman al total.
// Nunca lanza: ante un análisis incompleto o inesperado no hay posibles (la cotización sale como siempre).
export function possibleStudiesFromAnalysis(analysis: AnalysisResult, catalog: readonly CatalogStudy[]): CatalogStudy[] {
  const found = new Map<string, CatalogStudy>();
  for (const line of doubtfulLinesFromAnalysis(analysis, catalog)) for (const study of line.studies) found.set(study.id, study);
  // Todos: el tope (y el aviso de los que no caben) lo pone formatDoubtfulOptions.
  return [...found.values()];
}

// Las mismas líneas dudosas, cada una con su texto y sus candidatos (para el razonamiento médico: src/medical-reasoning.ts). `asksPatient`: depende de un dato del paciente (zona, tamaño): eso no
// lo decide ningún razonamiento.
export function doubtfulLinesFromAnalysis(analysis: AnalysisResult, catalog: readonly CatalogStudy[]): Array<{ text: string; studies: CatalogStudy[]; asksPatient: boolean }> {
  const internal = analysis.internal;
  if (!internal || !Array.isArray(internal.pending) || !Array.isArray(internal.recipeStops) || internal.recipeStops.length > 0) return [];
  const byId = new Map(catalog.map((study) => [study.id, study]));
  const quoted = new Set((internal.quoted?.lines ?? []).map((line) => line.id));
  const out: Array<{ text: string; studies: CatalogStudy[]; asksPatient: boolean }> = [];
  for (const item of internal.pending) {
    const line = doubtfulLineOf(item, catalog, byId, quoted);
    if (line) out.push(line);
  }
  return out;
}

type PendingLine = NonNullable<AnalysisResult["internal"]>["pending"][number];

// Una línea pendiente de la receta convertida en «duda con opciones» (o undefined si no se puede ofrecer: sin candidatos, demasiados, o algo que podría cambiar el estudio).
function doubtfulLineOf(item: PendingLine, catalog: readonly CatalogStudy[], byId: ReadonlyMap<string, CatalogStudy>, quoted: ReadonlySet<string>): { text: string; studies: CatalogStudy[]; asksPatient: boolean } | undefined {
  if (item.kind !== "STUDY" || !Array.isArray(item.candidates) || item.candidates.length === 0) return undefined;
  // Más de 4 opciones solo si son las de UN estudio que depende de un dato del paciente (cultivo de secreción: 6 zonas; biopsia: 6 tamaños).
  const asksPatient = Boolean(askGroupFor(item.text ?? "", item.candidates.map((candidate) => candidate.id), catalog));
  if (item.candidates.length > MAX_CANDIDATES_PER_LINE && !asksPatient) return undefined;
  if (!Array.isArray(item.uncertainty) || item.uncertainty.length === 0 || item.uncertainty.some((kind) => kind !== "READING" && kind !== "IDENTITY" && kind !== "DOCUMENT")) return undefined;
  if (Array.isArray(item.blockers) && item.blockers.includes("document_may_alter_study")) return undefined;
  const studies: CatalogStudy[] = [];
  for (const candidate of item.candidates) {
    const study = byId.get(candidate.id);
    if (study && priced(study) && !quoted.has(study.id) && !studies.some((other) => other.id === study.id)) studies.push(study);
  }
  return studies.length > 0 ? { text: typeof item.text === "string" ? item.text : "", studies, asksPatient } : undefined;
}

// Líneas de la receta que quedaron SIN confirmar y sin ninguna opción que ofrecer: ni dudas con candidatos (doubtfulLinesFromAnalysis), ni estudios que el catálogo no tiene (unlistedStudiesFromAnalysis),
// ni algo ya cotizado. Solo el texto de la línea. Es lo que el cotizador web muestra para que el médico no pierda una línea en silencio (la receta tenía más líneas de las que se ofrecen).
export function unconfirmedLinesFromAnalysis(analysis: AnalysisResult, catalog: readonly CatalogStudy[]): string[] {
  const internal = analysis.internal;
  if (!internal || !Array.isArray(internal.pending) || !Array.isArray(internal.recipeStops) || internal.recipeStops.length > 0) return [];
  const byId = new Map(catalog.map((study) => [study.id, study]));
  const quoted = new Set((internal.quoted?.lines ?? []).map((line) => line.id));
  const unlisted = new Set(unlistedStudiesFromAnalysis(analysis));
  const out: string[] = [];
  for (const item of internal.pending) {
    if (item.kind !== "STUDY" || typeof item.text !== "string") continue;
    const text = item.text.replace(/\s+/g, " ").trim();
    if (!text || unlisted.has(text) || out.includes(text)) continue;
    const candidates = Array.isArray(item.candidates) ? item.candidates : [];
    if (candidates.length > 0 && candidates.every((candidate) => quoted.has(candidate.id))) continue;
    if (doubtfulLineOf(item, catalog, byId, quoted)) continue;
    out.push(text);
  }
  return out;
}
