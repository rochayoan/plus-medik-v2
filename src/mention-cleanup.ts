import { normalizeStudyKey } from "./consensus.js";
import type { CatalogStudy } from "./types.js";

// Clases de palabras que el paciente agrega y que NO deben impedir cotizar (dueño, 01-dic: «tener reglas por clase para no preguntar uno por uno»). Solo se usan cuando lo escrito, tal cual, no
// resolvió a un estudio seguro: así nunca tapan un nombre que el catálogo sí tiene («vih elisa» → la 4ta generación por ELISA, que existe).

// (05-dic, caso real 4) «IFI» suelto («proceder por IFI ELISA CHAGAS IgG y IgM») se buscaba como estudio y ofrecía ANA, ANCA y Anti-DNA, que no tienen nada que ver: es un MÉTODO.
const METHOD = new Set(["elisa", "elisas", "eliza", "elizas", "eclia", "clia", "cmia", "fia", "ifi", "inmunofluorescencia", "qpcr", "quimioluminiscencia", "inmunocromatografia", "fluorescencia", "metodo"]);
const CLASS_OR_QUANT = new Set(["igg", "igm", "iga", "ige", "total", "libre", "rapida", "rapido", "cuantitativa", "cuantitativo", "cualitativa", "cualitativo", "semicuantitativa", "semicuantitativo"]);
const CONNECTORS = new Set(["para", "de", "del", "por", "en", "el", "la", "los", "las", "con", "un", "una", "y", "e", "o", "u"]);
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

// Solo un MÉTODO o CLASE sin estudio («es la elisa, no la normal», «Eliza igg y Igm me dice su costo»): no es un pedido; mostrar todo lo que es ELISA no ayuda.
const METHOD_FILLER = new Set(["es", "por", "metodo", "no", "normal", "solo", "sino", "me", "dice", "su", "costo", "precio", "cuanto", "cuesta", "sale", "vale", "porfa", "porfavor", "favor", "gracias", "proceder", "procesar", "procesarlo", "realizar", "realizarlo", "hacer", "hacerlo", "favor"]);

// (05-dic, caso real 4) La CLASE de anticuerpo pedida manda: a «chagas igm» no se le ofrece CHAGAS IgG ELISA (ni al revés). Solo cuando los dos la dicen y no coinciden en ninguna.
const ANTIBODY_CLASSES = ["igg", "igm", "iga", "ige"] as const;
export function antibodyClassClash(mention: string, studyName: string): boolean {
  const asked = new Set(normalizeStudyKey(mention).split(" ").filter((word) => (ANTIBODY_CLASSES as readonly string[]).includes(word)));
  const offered = new Set(normalizeStudyKey(studyName).split(" ").filter((word) => (ANTIBODY_CLASSES as readonly string[]).includes(word)));
  return asked.size > 0 && offered.size > 0 && ![...asked].some((klass) => offered.has(klass));
}
export function isOnlyMethod(text: string): boolean {
  const tokens = normalizeStudyKey(text).split(" ").filter(Boolean);
  return tokens.length > 0 && tokens.some((token) => METHOD.has(token) || CLASS_OR_QUANT.has(token)) && tokens.every((token) => METHOD.has(token) || CLASS_OR_QUANT.has(token) || CONNECTORS.has(token) || METHOD_FILLER.has(token));
}

// Dónde se tomó la muestra («de lámina ungueal», «del área ungeal», «de uñas», «de la piel»): no cambia QUÉ estudio es si el catálogo no lo distingue por esas palabras.
const SITE = /\b(?:de|del|en)\s+(?:(?:la|las|los|el|mi|mis)\s+)?(?:(?:area|zona|region)\s+)?(?:lamina ungueal|unas? de los pies|unas? del pie|unas? de las manos|unas|una del pie|ung[eu]+al|piel|cuero cabelludo|cabello|pelo|pies|pie)\b/g;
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

const COMBINED_FILLER = new Set([
  "panel", "perfil", "prueba", "pruebas", "test", "examen", "examenes", "analisis", "estudio", "estudios",
  "respiratorio", "respiratoria", "viral", "virus", "bacteriano", "bacteriana", "completo", "completa",
  "cotizar", "cotizame", "quiero", "necesito", "hacen", "tienen", "para", "de", "del", "por", "en", "con", "el", "la", "los", "las", "un", "una"
]);

const COMBINED_QUALIFIERS = new Set(["total", "totales", "libre", "libres", "directa", "directo", "indirecta", "indirecto", "igg", "igm", "iga", "ige", "hdl", "ldl", "vldl"]);

// Varios componentes nombrados en un mismo pedido («panel respiratorio para influenza, covid y sincitial», «influenza y covid»): si un estudio del catálogo los cubre TODOS al menor precio válido sin agregar componentes no solicitados, se elige ese estudio.
export function combinedStudyFor(text: string, catalog: readonly CatalogStudy[]): CatalogStudy | undefined {
  if (isExactCatalogName(text, catalog)) return undefined;
  const raw = text.trim().toLowerCase();
  if (!raw || !/(?:,|\/|\+|\by\b|\be\b)/.test(raw)) return undefined;
  const afterRawClause = /^(?:.+?\s)?(?:para|de)\s+(.+)$/i.exec(raw)?.[1] ?? raw;
  const rawParts = afterRawClause.split(/\s*(?:,|\/|\+|\by\b|\be\b)\s*/i).map((part) => normalizeStudyKey(part)).filter(Boolean);
  if (rawParts.length < 2) return undefined;
  const parts = rawParts.map((part) => part.split(" ").filter((word) => word !== "" && !COMBINED_FILLER.has(word)).join(" ").trim());
  // Si algún segmento quedó vacío o es solo un calificador («testosterona total y libre»), no es un estudio combinado.
  if (parts.some((part) => part === "" || part.split(" ").every((word) => COMBINED_QUALIFIERS.has(word)))) return undefined;
  const unique = [...new Set(parts)];
  if (unique.length < 2) return undefined;
  const tokenMatchesWords = (token: string, words: readonly string[]) => words.some((word) => word === token || (token.length >= 4 && word.startsWith(token)));
  const partMatchesWords = (part: string, words: readonly string[]) => part.split(" ").every((token) => tokenMatchesWords(token, words));
  const hasUnrequestedComponent = (study: CatalogStudy): boolean => {
    const plusSegments = study.name.split("+").map((segment) => normalizeStudyKey(segment)).filter(Boolean);
    if (plusSegments.length <= 1) return false;
    return plusSegments.some((segment) => {
      const segWords = segment.split(" ").filter(Boolean);
      return !unique.some((part) => partMatchesWords(part, segWords));
    });
  };
  // Precio de los estudios sueltos equivalentes (si todos los componentes existen por separado) para comparar contra el combinado.
  const individualPrices = unique.map((part) => {
    const standalone = catalog
      .filter((study) => {
        if (!study.active || !Number.isFinite(study.priceBs) || study.priceBs < 0) return false;
        if (study.name.includes("+")) return false;
        const words = [...wordsOf(study)];
        return partMatchesWords(part, words) && !unique.some((other) => other !== part && partMatchesWords(other, words));
      })
      .sort((a, b) => a.priceBs - b.priceBs || a.name.length - b.name.length);
    return standalone[0]?.priceBs;
  });
  const individualSum = individualPrices.every((price): price is number => price !== undefined) ? individualPrices.reduce((sum, price) => sum + price, 0) : undefined;
  const matches = catalog
    .filter((study) => {
      if (!study.active || !Number.isFinite(study.priceBs) || study.priceBs < 0) return false;
      if (hasUnrequestedComponent(study)) return false;
      const words = [...wordsOf(study)];
      return unique.every((part) => partMatchesWords(part, words));
    })
    .filter((study) => individualSum === undefined || study.priceBs <= individualSum)
    .sort((a, b) => a.priceBs - b.priceBs || a.name.length - b.name.length);
  return matches[0];
}
