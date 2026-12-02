import { normalizeStudyKey } from "./consensus.js";
import type { CatalogStudy } from "./types.js";

// Clases de palabras que el paciente agrega y que NO deben impedir cotizar (dueño, 01-dic: «tener reglas por clase para no preguntar uno por uno»). Solo se usan cuando lo escrito, tal cual, no
// resolvió a un estudio seguro: así nunca tapan un nombre que el catálogo sí tiene («vih elisa» → la 4ta generación por ELISA, que existe).

const METHOD = new Set(["elisa", "elisas", "eclia", "clia", "fia", "qpcr", "quimioluminiscencia", "inmunocromatografia", "fluorescencia", "metodo"]);
const CONNECTORS = new Set(["para", "de", "del", "por", "en", "el", "la", "los", "las", "con", "la", "un", "una"]);
// «PCR» es también un estudio (proteína C reactiva): solo cuenta como MÉTODO si va pegado a otro estudio («pcr para sífilis», «sífilis por pcr»).
const PCR_AS_METHOD = /^(?:rt )?q?pcr (?:para|de|del|en) .+|.+ (?:por|metodo) (?:rt )?q?pcr$/;

const wordsOf = (study: CatalogStudy): Set<string> => new Set([normalizeStudyKey(study.name), ...(study.normalizedAliases ?? [])].flatMap((name) => name.split(" ")));

// El método pedido no existe para ese estudio en el catálogo («hbsag elisa», «elisa para hbsag», «pcr para sífilis»): se quita el método y se aplica la regla de siempre (sin especificar = la
// elección del laboratorio o la más barata). Dueño, 01-dic: «ELISA de hepatitis B» → la prueba rápida. undefined = no hay método que quitar, o el catálogo sí lo tiene.
export function withoutUnavailableMethod(text: string, catalog: readonly CatalogStudy[]): string | undefined {
  const key = normalizeStudyKey(text);
  const tokens = key.split(" ").filter(Boolean);
  const pcrMethod = PCR_AS_METHOD.test(key);
  const methods = tokens.filter((token) => METHOD.has(token) || (pcrMethod && /^(?:q?pcr|rt)$/.test(token)));
  if (methods.length === 0) return undefined;
  const base = tokens.filter((token) => !METHOD.has(token) && !CONNECTORS.has(token) && !(pcrMethod && /^(?:q?pcr|rt)$/.test(token)));
  if (base.length === 0) return undefined;
  const wanted = methods.map((method) => method.replace(/s$/, "").replace(/^rt$/, "pcr"));
  const exists = catalog.some((study) => {
    if (!study.active) return false;
    const words = wordsOf(study);
    return base.every((word) => words.has(word)) && wanted.some((method) => [...words].some((word) => word === method || word.endsWith(method)));
  });
  return exists ? undefined : base.join(" ");
}

// Solo un MÉTODO, sin estudio («es la elisa, no la normal», simulación del 01-dic): no es un pedido; mostrar «todo lo que es ELISA» no ayuda. Lo resuelve la conversación.
export function isOnlyMethod(text: string): boolean {
  const tokens = normalizeStudyKey(text).split(" ").filter(Boolean);
  return tokens.length > 0 && tokens.some((token) => METHOD.has(token)) && tokens.every((token) => METHOD.has(token) || CONNECTORS.has(token) || ["es", "por", "metodo", "no", "normal", "solo", "sino"].includes(token));
}

// Dónde se tomó la muestra («de lámina ungueal», «de uñas», «de la piel», «del cabello»): no cambia QUÉ estudio es si el catálogo no lo distingue por esas palabras.
const SITE = /\b(?:de|del|en)\s+(?:(?:la|las|los|el|mi|mis)\s+)?(?:lamina ungueal|unas? de los pies|unas? del pie|unas? de las manos|unas|una del pie|ungueal|piel|cuero cabelludo|cabello|pelo|pies|pie)\b/g;
export function withoutSampleSite(text: string, catalog: readonly CatalogStudy[]): string | undefined {
  const key = normalizeStudyKey(text);
  const cleaned = key.replace(SITE, " ").replace(/\s+/g, " ").trim();
  if (cleaned === key || cleaned === "") return undefined;
  // Si algún estudio del catálogo nombra ese sitio, la palabra sí importa.
  const siteWords = key.split(" ").filter((word) => !cleaned.split(" ").includes(word) && !CONNECTORS.has(word));
  if (catalog.some((study) => study.active && siteWords.some((word) => wordsOf(study).has(word)))) return undefined;
  return cleaned;
}

// «La enfermedad de chagas», «el mal de chagas», «el virus del dengue», «infección por helicobacter»: la enfermedad es el nombre del estudio (simulación del 01-dic: «hacen examen de la
// enfermedad de chagas?» iba a la doctora). Se queda solo lo que nombra.
const DISEASE_WORDS = /^(?:[a-z0-9 ]*?\s)?(?:(?:la|el|los|las)\s+)?(?:enfermedad|enfermedades|mal|virus|infeccion|infecciones|bacteria|parasito)\s+(?:de|del|por)\s+(?:(?:la|el|los|las)\s+)?(.{3,})$/;
export function withoutDiseaseWords(text: string): string | undefined {
  const match = DISEASE_WORDS.exec(normalizeStudyKey(text));
  return match?.[1]?.trim() || undefined;
}

// Un nombre EXACTO del catálogo (nombre o alias aprobado): manda sobre la tabla de necesidades («sifilis igg» es ese estudio, no «sífilis» en general).
export function isExactCatalogName(text: string, catalog: readonly CatalogStudy[]): boolean {
  const key = normalizeStudyKey(text);
  return key !== "" && catalog.some((study) => study.active && (study.normalizedName === key || normalizeStudyKey(study.name) === key || (study.normalizedAliases ?? []).includes(key)));
}

// Nombre que la lista de opciones mostró RECORTADO («PANEL INTIMA PLUS 34 PATOGENOS – … VIH 4ta Genera…»): si es el comienzo de UN solo estudio, es ese.
export function truncatedCatalogName(text: string, catalog: readonly CatalogStudy[]): CatalogStudy | undefined {
  const trimmed = text.trim();
  const cut = /(?:…|\.\.\.)$/.test(trimmed);
  const key = normalizeStudyKey(trimmed.replace(/(?:…|\.\.\.)$/, ""));
  if (key.length < (cut ? 12 : 30)) return undefined;
  const found = catalog.filter((study) => study.active && normalizeStudyKey(study.name).startsWith(key));
  return found.length === 1 && normalizeStudyKey(found[0]!.name) !== key ? found[0] : undefined;
}
