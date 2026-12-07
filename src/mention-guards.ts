import { searchPhrases } from "./catalog-search.js";
import { normalizeStudyKey } from "./consensus.js";
import type { CatalogStudy } from "./types.js";
import { isTypoOf } from "./typo.js";

// Reglas GENERALES sobre lo que escribe el paciente, antes de cotizar o sugerir (pruebas por WhatsApp del 29-nov). Ninguna nombra un estudio:
//   · una palabra que solo DESCRIBE («alcohol» dentro de «ácido alcohol resistente», «horas», «tipo», «otros») no pide ningún estudio por sí sola;
//   · una sugerencia por parecido tiene que compartir una palabra que IDENTIFIQUE lo pedido: nunca se ofrece otro análisis porque coincide «semicuantitativo»;
//   · una errata en la cuantificación («senicuantitativa») se corrige solo si apunta a UNA de las tres; si puede ser dos, se pregunta.

// Palabras que aparecen dentro de nombres del catálogo y por sí solas no identifican el análisis.
const DESCRIPTIVE = new Set([
  "alcohol", "resistente", "horas", "hrs", "hasta", "otros", "grande", "mediana", "pequena", "pequenas", "tipo", "unidad", "humano", "genes", "flujo", "lesiones", "vitro",
  "transporte", "generacion", "evaluacion", "ejercicio", "parcial", "carga", "morfologica", "especifico", "maduros", "fragmentacion", "express", "combo"
]);

// Calificadores, muestras y relleno: acompañan a un estudio, no lo nombran.
const NOT_IDENTIFYING = new Set([
  "de", "del", "la", "las", "el", "los", "en", "con", "por", "para", "un", "una", "y", "o", "a", "e", "al",
  "examen", "examenes", "analisis", "prueba", "pruebas", "estudio", "estudios", "test", "dosaje", "nivel", "niveles", "laboratorio",
  "sangre", "serico", "serica", "plasmatico", "plasmatica", "sanguineo", "sanguinea", "orina", "heces",
  "cualitativo", "cualitativa", "cuantitativo", "cuantitativa", "semicuantitativo", "semicuantitativa", "semi", "total", "libre", "igg", "igm", "iga", "ige", "rapida", "rapido"
]);

const tokensOf = (text: string): string[] => normalizeStudyKey(text).split(" ").filter(Boolean);
const identifying = (token: string): boolean => token.length >= 3 && !NOT_IDENTIFYING.has(token) && !DESCRIPTIVE.has(token) && !/^\d+$/.test(token);

// ¿Lo escrito no trae ninguna palabra que identifique un análisis y sí alguna que solo describe («alcohol en sangre», «prueba de alcohol»)?
export function onlyDescriptive(mention: string): boolean {
  const tokens = tokensOf(mention);
  return tokens.some((token) => DESCRIPTIVE.has(token)) && !tokens.some(identifying);
}

// Dos palabras nombran lo mismo: iguales, una es el comienzo de la otra (abreviatura, plural, palabras pegadas) o una errata.
// Verbos comunes («indicar» ≠ «indican») o nombres de laboratorio («inmunolab» ≠ «inmuno») no se confunden con estudios.
const VERB_NOT_INDICAN = new Set(["indicar", "indicaron", "indico", "indica", "indicando"]);
const sameWord = (written: string, known: string): boolean => {
  if (known === "indican" && VERB_NOT_INDICAN.has(written)) return false;
  if (known === "inmuno" && written.endsWith("lab")) return false;
  return written === known || isTypoOf(written, known) || (Math.min(written.length, known.length) >= 5 && (known.startsWith(written) || written.startsWith(known)));
};

// ¿El estudio sugerido comparte con lo escrito (o con sus sinónimos) alguna palabra que identifique? Sin palabras identificadoras en lo escrito no se puede juzgar: se deja pasar.
export function sharesIdentity(mention: string, study: CatalogStudy): boolean {
  const written = searchPhrases(normalizeStudyKey(mention)).flatMap(tokensOf).filter(identifying);
  if (written.length === 0) return true;
  const known = [study.name, ...study.normalizedAliases].flatMap(tokensOf).filter(identifying);
  const joined = known.join("");
  return written.some((word) => known.some((other) => sameWord(word, other)) || (word.length >= 6 && joined.includes(word)));
}

// ¿El único vínculo entre lo escrito y el estudio es una palabra que solo describe («alcoholemis» ~ «alcohol» de «ácido alcohol resistente»)? Entonces no es lo que pidió,
// aunque venga dentro de una frase larga.
export function reliesOnDescriptive(mention: string, study: CatalogStudy): boolean {
  if (sharesIdentity(mention, study)) return false;
  const described = [study.name, ...study.normalizedAliases].flatMap(tokensOf).filter((token) => DESCRIPTIVE.has(token));
  return tokensOf(mention).some((word) => described.some((other) => sameWord(word, other)));
}

const QUANTIFICATIONS =["cualitativo", "cualitativa", "cuantitativo", "cuantitativa", "semicuantitativo", "semicuantitativa"];
const rootOf = (word: string): string => word.slice(0, -1);

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length]!;
}

// Las cuantificaciones que una palabra mal escrita podría ser (solo las más cercanas). Vacío: no es una errata de ninguna.
function readingsOf(token: string): string[] {
  if (token.length < 9 || QUANTIFICATIONS.includes(token)) return [];
  const near = QUANTIFICATIONS.filter((word) => isTypoOf(token, word)).map((word) => ({ word, distance: distance(token, word) }));
  const best = Math.min(...near.map((item) => item.distance));
  return near.filter((item) => item.distance === best).map((item) => item.word);
}

// «asto senicuantitativab» → «asto semicuantitativa». Una palabra que podría ser dos cuantificaciones distintas se deja como está (ver ambiguousQuantification).
export function fixQuantificationTypos(text: string): string {
  return text.split(" ").map((token) => {
    const readings = readingsOf(token);
    return new Set(readings.map(rootOf)).size === 1 ? readings[0]! : token;
  }).join(" ");
}

// «cualtitativa»: ¿cualitativa o cuantitativa? No se sabe cuál quiso.
export const ambiguousQuantification = (mention: string): boolean => tokensOf(mention).some((token) => new Set(readingsOf(token).map(rootOf)).size > 1);
// (dueño, 29-nov) Si no se sabe cuál quiso, es como si no la hubiera dicho: rige la regla de siempre «sin especificar = la más barata» (PCR → semicuantitativa), sin preguntar.
// Se quita solo esa palabra; si no queda nada que buscar, devuelve el texto tal cual.
export function withoutAmbiguousQuantification(mention: string): string {
  const kept = tokensOf(mention).filter((token) => new Set(readingsOf(token).map(rootOf)).size <= 1);
  return kept.length > 0 ? kept.join(" ") : mention;
}
