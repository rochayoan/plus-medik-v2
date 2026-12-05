// Vocabulario GENERAL con el que se compara el texto de un estudio: normalización y calificadores clínicos (isotipo, libre/total, método, muestra...).
// Ningún nombre de estudio. Módulo sin dependencias: lo usan el consenso de lecturas (consensus.ts) y la búsqueda en el catálogo (catalog-shadow.ts).

export function normalizeStudyKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// El número de lista con que el médico enumera sus pedidos («1.-», «2)», «③», «4 - ») no es parte del nombre ni de la línea: un lector lo copia y el otro no.
// Solo se quita al comienzo y con su signo; un número que pertenece al nombre («24 horas», «17 - OH progesterona», «25 OH») se conserva.
const LIST_MARKER = /^\s*(?:[①-⓿❶-➓]|\(?\d{1,2}\s*\)|\d{1,2}\s*\.(?!\d)\s*[-–—]?|\d{1,2}\s*[-–—](?=\s+\p{L}{3}))\s*/u;
export const withoutListMarker = (text: string): string => text.replace(LIST_MARKER, "") || text;

// Abreviaturas con que se escriben los pedidos, sobre texto en minúsculas y sin tildes: «Sol.» (solicito) delante del nombre, y «ac.» delante del nombre de un ácido.
// «Ac» delante de otra cosa significa «anticuerpos»: no se toca.
// (05-dic) «proceder por IFI…», «realizar por ELISA…» también son la forma de pedir, no parte del estudio.
export const REQUEST_PREFIX = /^(?:(?:se\s+)?(?:solicitud\s+de|solicit[oa]|sol\.?)|(?:proceder|procesar|realizar|hacer)\s+(?:por|con|el|la)?)\s+(?=\S)/;
export const ACID_ABBREVIATION = /\bac\.?\s+(?=(?:urico|folico|valproico|lactico|biliares)\b)/g;
// «Ig M» escrito separado es «IgM».
export const joinIsotypes = (text: string): string => text.replace(/\big ([gmae])\b/g, "ig$1");

export type Dim ="isotipo" | "libreTotal" | "cuantificacion" | "metodo" | "poblacion" | "muestra" | "tiempo" | "servicio";

export const DIM_TOKENS: Record<Dim, Set<string>> = {
  isotipo: new Set(["igg", "igm", "iga", "ige", "igd"]),
  libreTotal: new Set(["libre", "total"]),
  cuantificacion: new Set(["cualitativo", "cuantitativo", "semicuantitativo"]),
  metodo: new Set(["eclia", "fia", "elisa", "clia", "ifi", "qpcr", "rt", "inmuno", "rapido", "fluorescencia", "inmunofluorescencia", "automatizado", "convencional"]),
  poblacion: new Set(["neonatal", "pediatrico", "varon", "mujer"]),
  muestra: new Set(["orina", "heces", "sangre", "saliva", "liquido", "esputo", "semen", "vaginal", "uretral", "nasal", "ocular", "faringea", "bronquial", "conjuntival", "bucal", "endocervical", "exocervical", "catete", "punta"]),
  tiempo: new Set(["24h", "2h", "ocasional", "seriado", "simple"]),
  // Servicio adicional que el texto pide junto al estudio ("Urocultivo y ATB"). Si el nombre del estudio no lo incluye, cotizar solo el estudio
  // ignoraría parte de lo pedido: queda en revisión salvo que el catálogo (nombre o alias aprobado) lo cubra.
  servicio: new Set(["antibiograma"])
};
export const DIMS = Object.keys(DIM_TOKENS) as Dim[];
const ALL_DIM_TOKENS = new Set(DIMS.flatMap((dim) => [...DIM_TOKENS[dim]]));

export const CONNECTORS = new Set(["de", "del", "la", "las", "el", "los", "en", "con", "por", "para", "un", "una", "y", "o", "a", "e", "al", "se"]);

const FOLD: Record<string, string> = {
  cualitativa: "cualitativo", cuantitativa: "cuantitativo", semicuantitativa: "semicuantitativo",
  serico: "sangre", serica: "sangre", suero: "sangre", plasma: "sangre",
  urinario: "orina", urinaria: "orina", fecal: "heces", fecales: "heces",
  pediatrica: "pediatrico", neonatales: "neonatal", varones: "varon", hombre: "varon", masculino: "varon", femenino: "mujer",
  ocasionales: "ocasional", ocacional: "ocasional", rapida: "rapido", totales: "total", liquidos: "liquido", seriada: "seriado", simples: "simple",
  antibiogramas: "antibiograma", atb: "antibiograma"
};

// Orden: unir "Ig M" -> igm, "semi cuantitativo", "24 horas" -> 24h antes de separar en tokens.
export function identityTokens(text: string): string[] {
  const normalized = normalizeStudyKey(text.normalize("NFKD"))
    .replace(/\big ([a-z])\b/g, "ig$1")
    .replace(/\bsemi cuantitativ/g, "semicuantitativ")
    .replace(/\b24 (horas|hrs|hr|h)\b/g, "24h")
    .replace(/\b2 (horas|hrs|hr|h)\b/g, "2h")
    .replace(/\brt qpcr\b/g, "rt qpcr")
    // El nombre completo del método que el catálogo escribe con su sigla. «Quimioluminiscencia» sola NO se traduce: puede ser CLIA o ECLIA.
    .replace(/\belectro ?quimio ?lumin[ei]s?c?encia\b/g, "eclia");
  return normalized.split(" ").filter(Boolean).map((token) => FOLD[token] ?? token);
}

// ¿El texto trae SOLO calificadores («IgG», «libre», «total en orina») y por sí mismo no nombra ningún estudio?
export const isQualifierOnly = (fragment: string): boolean => {
  const tokens = identityTokens(fragment).filter((token) => !CONNECTORS.has(token));
  return tokens.length > 0 && tokens.every((token) => ALL_DIM_TOKENS.has(token));
};
export const headWords = (fragment: string): string => identityTokens(fragment).filter((token) => !CONNECTORS.has(token) && !ALL_DIM_TOKENS.has(token)).join(" ");
