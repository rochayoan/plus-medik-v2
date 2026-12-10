import { normalizeStudyKey } from "./consensus.js";
import { fixQuantificationTypos } from "./mention-guards.js";
import { isOnlyMethod } from "./mention-cleanup.js";
import { ACID_ABBREVIATION, joinIsotypes, REQUEST_PREFIX } from "./study-vocabulary.js";

// MENCIONES DE ESTUDIOS: separa lo que el paciente escribió en un estudio por mención, ANTES de buscar en el catálogo. Los pacientes escriben listas de todas las formas:
//   · separadores: saltos de línea, viñetas («-», «•», «1.», «2)»), comas, punto y coma, punto seguido, «+», «/», « - », «y», «e», «o», «u»;
//   · una palabra común a varios estudios y después solo las variantes: «testosterona total y libre», «hepatitis b y c», «toxoplasma igg e igm», «clamidia igg-igm», «bilirrubina total y directa».
//     Las variantes sueltas («libre», «c», «igm») NO se buscan solas (encontraban cualquier cosa: «c» → vitamina C, «directa» → Coombs directo): heredan la palabra común de la mención anterior;
//   · la abreviatura y el nombre largo juntos: «PSA antígeno prostático específico total» (también con errata: «antigueno») → «psa total»; «VPH» = «HPV».
// Un nombre que el catálogo (o la lista de sinónimos) ya conoce ENTERO no se corta aunque tenga «y»: «bilirrubina total y fracciones», «grupo sanguíneo y factor Rh».
// Si el paciente quiere un PANEL lo nombra («perfil lipídico», «perfil tiroideo»): ese nombre no tiene separadores y sigue siendo una sola mención. Estudios escritos por separado se cotizan por separado.
// Solo texto: nunca decide qué estudio es ni su precio (eso lo hace el catálogo con el motor de siempre).

// Variantes que, solas, no nombran un estudio: completan la palabra común de la mención anterior.
const QUALIFIER_WORDS = new Set([
  "total", "totales", "libre", "libres", "directa", "directo", "indirecta", "indirecto", "fraccionada", "fraccionadas", "fracciones",
  "igg", "igm", "iga", "ige", "hdl", "ldl", "vldl", "a", "b", "c", "d", "e", "1", "2",
  "ayunas", "en", "postprandial", "pospandrial", "post", "prandial", "basal", "serico", "serica", "plasmatico", "plasmatica",
  "cuantitativo", "cuantitativa", "cualitativo", "cualitativa", "ionico", "anticuerpos", "antigeno", "ac", "ag"
]);
// «orina» o «sangre» SOLAS son un estudio («hemograma y orina» = examen de orina); «en orina», «en sangre», «de 24 horas» completan la mención anterior.
const SAMPLE_PHRASE = /^(?:en|de)\s+(?:sangre|orina(?:\s+de\s+24\s*(?:h|hrs|horas))?|24\s*(?:h|hrs|horas))$/;
// La mención anterior termina con variantes: se quitan para obtener la palabra común («testosterona total» → «testosterona»; «glucosa en ayunas» → «glucosa»).
const TRAILING_QUALIFIER = new Set([
  "total", "totales", "libre", "libres", "directa", "directo", "indirecta", "indirecto", "igg", "igm", "iga", "ige", "hdl", "ldl", "vldl", "a", "b", "c", "d", "e", "1", "2",
  "cuantitativo", "cuantitativa", "cualitativo", "cualitativa", "serico", "serica", "plasmatico", "plasmatica", "ionico", "ayunas", "postprandial", "basal", "sangre", "orina", "en", "24", "h", "hrs", "horas", "de"
]);
// Menciones que no nombran ningún estudio («precio de los examen», «los laboratorios», «por favor»): se descartan.
const GENERIC_WORDS = new Set([
  "precio", "precios", "costo", "costos", "cotizacion", "cotizar", "cotizame", "cotiza", "cotice", "cotices", "valor", "examen", "examenes", "estudio", "estudios", "laboratorio", "laboratorios", "labo", "labos", "analisis", "prueba", "pruebas",
  "de", "del", "los", "las", "el", "la", "un", "una", "unos", "estos", "esos", "este", "ese", "mis", "mi", "por", "favor", "porfa", "porfavor", "gracias", "quiero", "necesito", "cuanto", "cuesta", "cuestan", "sale", "salen",
  // charla alrededor de los estudios («buenas tardes», «quisiera saber si realizan el», «me pidieron estos»)
  "hola", "buenas", "buenos", "buen", "dia", "dias", "tarde", "tardes", "noche", "noches", "disculpe", "disculpa", "saludos", "doctora", "doctor", "dra", "dr", "lic", "licenciada", "senorita",
  "quisiera", "queria", "saber", "si", "realizan", "realiza", "hacen", "hace", "tienen", "tiene", "hay", "me", "le", "les", "podria", "puede", "pueden", "dar", "decir", "que", "con", "y", "o", "para",
  "estas", "esas", "esta", "esto", "esa", "ese", "igual", "ambas", "ambos", "aqui", "ayuda", "consulta", "informacion", "info", "pidieron", "piden", "pide", "mandaron", "manda", "orden", "receta", "medico", "detallados", "detallado", "detalle", "ademas", "tambien", "otro", "otra",
  "indicar", "indicaron", "indico", "indica", "indicando", "registro", "paciente", "datos", "sirve", "sirven"
]);
const isGeneric = (text: string): boolean => tokens(text).every((token) => GENERIC_WORDS.has(token));

// Abreviatura + nombre largo (o solo el nombre largo, con erratas comunes): se deja la forma que el catálogo usa.
const EXPANSIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bantig?u?enos? prostaticos? especificos?\b/g, "psa"],
  [/\bantig?u?enos? prostaticos?\b/g, "psa"],
  [/\bvirus del? papiloma(?: humano)?\b/g, "hpv"],
  [/\bvph\b/g, "hpv"],
  // En la serología («Toxoplasma gondii IgM») la especie no cambia el estudio. Sin la clase se conserva: «DETECCION DE TOXOPLASMA GONDII» es otro estudio.
  [/\btoxoplasm(?:a|osis)(?: gondii?(?= ig ?[gmae]\b))?\b/g, "toxo"],
  [/\bvirus de (?:la )?inmunodeficiencia humana\b/g, "hiv"],
  // El catálogo nombra el VIH por su sigla en inglés en todas sus pruebas («HIV 1,2 (PRUEBA RAPIDA)», «WESTERN BLOT HIV»); «VIH» solo aparece dentro de las listas de los paneles.
  [/\bvih\b/g, "hiv"],
  // «(P. Rápida)» de las recetas y listas de los médicos
  [/\bp rapid(a|o)s?\b/g, "prueba rapid$1"],
  // «tbc» es siempre tuberculosis. «tb» lo es solo sola o con su clase o método («tb», «la tb IgG», «tb elisa»); delante de otro estudio o palabra es «también» en WhatsApp
  // («hemograma y tb glucosa», «tb el perfil lipídico», 03-dic) y se quita.
  [/\btbc\b/g, "tuberculosis"],
  [/\btb\b(?=\s*$|\s+(?:ig ?[gmae]|elisa|eliza|clia|eclia|pcr|cultivo|quantiferon|rapida|rapido)\b)/g, "tuberculosis"],
  [/\btb\s+(?:(?:el|la|los|las|un|una|unos|unas)\s+)?(?=\S)/g, ""],
  [/\b(?:vhb|hbv)\b/g, "hepatitis b"],
  [/\b(?:vhc|hcv)\b/g, "hepatitis c"],
  [/\b(?:vha|hav)\b/g, "hepatitis a"]
];

// Siglas con puntos como las escriben las recetas y los pacientes («H.A.I. Chagas», «H.A.I.Toxo», «V.D.R.L», «H.I.V.», «células L.E.», «8 a.m.»): se juntan («HAI Chagas», «VDRL»), como las nombra
// el catálogo. Sin esto quedaban «h a i chagas», que no coincide con nada. Una sola letra con punto no es sigla («vit. d», «ác. úrico», «P. Rápida»).
export const joinDottedAcronyms = (text: string): string => text.replace(/(?<![A-Za-z])[A-Za-z](?:\.[A-Za-z])+\.?(?![A-Za-z])/g, (acronym) => acronym.replace(/\./g, ""));

// Palabras delante del nombre que no son parte del estudio («labo de nivel de zinc», «examen de», «dosaje de»).
const LEADING_FILLER = /^(?:(?:la|el|una?|unos?|las|los|mi|un)\s+)?(?:labo|laboratorios?|pruebas?|examen(?:es)?|examenes|analisis|estudios?|dosajes?|dosificacion|test|nivel(?:es)?|valor(?:es)?|control|medicion|precios?|costos?|cotizacion(?:es)?)(?!\s+rapid)\s+(?:de\s+(?:la\s+|el\s+|los\s+|las\s+)?|del\s+|para\s+(?:el\s+|la\s+)?)?/;
const TRAILING_COURTESY = /\s+(?:por favor|porfavor|porfa|pf|gracias|muchas gracias)$/;
// Un artículo o adverbio restrictivo suelto delante del nombre («un helicobacter pylori», «el perfil lipídico», «solo la tb IgG»).
const LEADING_ARTICLE = /^(?:solo|solamente|unicamente|un|una|unos|unas|el|la|los|las)\s+(?=\S)/;

// Un guion que va hacia una variante de anticuerpo («toxoplasmosis - IgM», o «-IgG» en la línea siguiente) la une a su estudio: no separa dos pedidos. Separarlos dejaba el nombre
// suelto (que cotiza IgG + IgM) y además la variante pedida. Solo si tras la variante no sigue otro nombre: en «- IgG dengue» el guion es una viñeta.
const DASH_TO_VARIANT = /(?<=[\p{L}\p{N})])\s*[-–—]\s*(?=ig\s?[gm]\b[ \t.)]*(?:$|[\r\n,;+/]|[-–—]\s*ig|(?:y|e)\s+ig))/giu;

const MAX_MENTIONS = 30;

const clean = (text: string): string => normalizeStudyKey(text);
const tokens = (text: string): string[] => text.split(" ").filter(Boolean);

function stripFiller(text: string): string {
  let current = text.replace(TRAILING_COURTESY, "").trim().replace(REQUEST_PREFIX, "");
  for (let round = 0; round < 3; round++) {
    const next = current.replace(LEADING_FILLER, "").replace(LEADING_ARTICLE, "").trim();
    if (next === current || next === "") break;
    current = next;
  }
  return current;
}

function expand(text: string): string {
  let current = ` ${fixQuantificationTypos(text)} `;
  for (const [pattern, replacement] of EXPANSIONS) current = current.replace(pattern, replacement);
  current = joinIsotypes(current.replace(ACID_ABBREVIATION, "acido "));
  // «psa psa total» → «psa total» (la abreviatura y su nombre largo quedaron iguales)
  const out: string[] = [];
  for (const token of tokens(current.trim())) if (out[out.length - 1] !== token) out.push(token);
  return out.join(" ");
}

// El nombre del estudio que hay en lo escrito. La palabra de relleno («examen de») se quita salvo que forme parte de un nombre o alias del catálogo; y una muestra a secas cuyo
// «examen de …» el catálogo conoce es ese examen («análisis de orina», «hemograma y orina»). Si el catálogo no lo conoce («examen de sangre»), sigue siendo una duda.
function nameIn(text: string, known: (normalized: string) => boolean): string {
  const whole = expand(text.replace(TRAILING_COURTESY, "").trim().replace(LEADING_ARTICLE, "").trim());
  if (whole.split(" ").length > 1 && known(whole)) return whole;
  const stripped = expand(stripFiller(text));
  if (stripped !== "" && !stripped.includes(" ") && !known(stripped) && known(`examen de ${stripped}`)) return `examen de ${stripped}`;
  return stripped;
}

const onlyQualifiers = (text: string): boolean =>
  SAMPLE_PHRASE.test(text) || (tokens(text).length > 0 && tokens(text).every((token) => QUALIFIER_WORDS.has(token)) && tokens(text).some((token) => token !== "en" && token !== "de"));
function headOf(text: string): string {
  const parts = tokens(text);
  while (parts.length > 1 && TRAILING_QUALIFIER.has(parts[parts.length - 1]!)) parts.pop();
  return parts.length > 0 && parts.length < tokens(text).length ? parts.join(" ") : "";
}

// Primer nivel: separadores que nunca están dentro de un nombre de estudio.
function splitOuter(raw: string): string[] {
  return raw
    .split(/\r?\n|;|,|\s\+\s|\+|\s[-–—]\s|\s\/\s|•|·|▪️|►/)
    // punto seguido entre estudios («Precio de los examen. Testosterona…»), pero no abreviaturas cortas («vit. d», «ac. urico», «dr.»)
    .flatMap((part) => part.split(/(?<=[a-záéíóúñ]{4,})\.\s+/i))
    // numeración en la misma línea: «1. hemograma 2. glucosa 3) creatinina»
    .flatMap((part) => part.split(/\s+\d{1,2}\s*[.)]\s+/))
    .map((part) => part.replace(/^\s*(?:[-*]+|\d{1,2}\s*[.)-])\s+/, "").trim())
    .filter((part) => part !== "");
}

// Segundo nivel: «y», «o», «más», «/», «e» y «u» y el guion pegado entre variantes («igg-igm»).
// «e» y «u» solo son conjunción delante de i-/hi- y o-/ho- («ferritina e hierro», «toxo igg e igm»): así «vitamina e» o «hepatitis e» no se cortan.
// «más» une estudios en los pedidos reales («coproparasitológico simple más un helicobacter pylori»).
function splitInner(text: string): string[] {
  // «igg-igm», «igg/igm» y también seguidas sin nada («rubeola igg igm», «psa total libre»)
  // (también «colesterol total hdl ldl»: real del 4–20 nov)
  const spaced = text.replace(/\b(igg|igm|iga|ige|total|libre|hdl|ldl|vldl)(?:\s*[-/]\s*|\s+)(?=(?:igg|igm|iga|ige|total|libre|hdl|ldl|vldl)\b)/g, "$1 y ");
  return spaced.split(/\s+(?:y|o|mas)\s+|\s+e\s+(?=h?i)|\s+u\s+(?=h?o)|\//).map((part) => part.trim()).filter((part) => part !== "");
}

export interface MentionOptions {
  // ¿El catálogo (nombre o alias) o la lista de sinónimos conoce este texto ENTERO? Así no se corta «bilirrubina total y fracciones».
  readonly isKnownName?: (normalized: string) => boolean;
}

// Las menciones de estudios de un texto, en orden y sin repetir, ya normalizadas (minúsculas, sin tildes, sin relleno). Nunca devuelve menciones vacías.
export function splitStudyMentions(raw: string, options: MentionOptions = {}): string[] {
  const text = joinDottedAcronyms(raw).replace(DASH_TO_VARIANT, " ");
  const known = options.isKnownName ?? (() => false);
  const out: string[] = [];
  const push = (mention: string): void => {
    if (mention.length >= 2 && !out.includes(mention) && out.length < MAX_MENTIONS) out.push(mention);
  };
  // La palabra común pasa de una parte a la siguiente aunque las separe una coma («colesterol total, hdl y ldl»).
  let previous = "";
  // Métodos o clases sueltos en un mensaje partido («Eliza igg y Igm me dice su costo» + «Hepatitis» + «B»): se guardan para completar el estudio siguiente.
  let pendingMethods: string[] = [];
  let pendingClasses: string[] = [];
  const PENDING_METHOD = new Set(["elisa", "eclia", "clia", "fia", "qpcr", "rapida", "rapido", "cuantitativa", "cuantitativo", "cualitativa", "cualitativo"]);
  const PENDING_CLASS = new Set(["igg", "igm", "iga", "ige", "total", "libre"]);
  const applyPending = (study: string): string[] => {
    if (pendingMethods.length === 0 && pendingClasses.length === 0) return [study];
    const existing = new Set(tokens(study));
    const methods = pendingMethods.filter((m) => !existing.has(m));
    const classes = pendingClasses.filter((c) => !existing.has(c));
    pendingMethods = [];
    pendingClasses = [];
    const suffix = methods.length > 0 ? ` ${methods.join(" ")}` : "";
    if (classes.length > 0) return classes.map((c) => `${study} ${c}${suffix}`);
    return [`${study}${suffix}`];
  };
  // Lo último que se agregó y en qué línea: una clase o método en la línea SIGUIENTE completa ese estudio («beta hcg» ⏎ «cuantitativa», «Toxoplasma» ⏎ «IgG»; 03-dic).
  let lastPushed: string[] = [];
  let lastStudyLine = -2;
  let currentLine = -1;
  const pushWithPending = (study: string): void => {
    lastPushed = [];
    for (const item of applyPending(study)) {
      const before = out.length;
      push(item);
      if (out.length > before) lastPushed.push(item);
    }
    previous = study;
    lastStudyLine = currentLine;
  };
  // Completa el estudio de la línea anterior con la clase o el método sueltos. Si ya traía una clase («Toxoplasma IgG» ⏎ «IgM»), se agrega la otra sin quitar la primera.
  const completePrevious = (methods: readonly string[], classes: readonly string[]): boolean => {
    if (previous === "" || lastStudyLine !== currentLine - 1 || lastPushed.length === 0) return false;
    const existing = new Set(tokens(previous));
    const newMethods = methods.filter((method) => !existing.has(method));
    // IgE suele pedirse sola (IgE total, «zetaina - IgE»): no se pega al estudio anterior.
    const newClasses = classes.filter((cls) => cls !== "ige" && !existing.has(cls));
    if (newMethods.length === 0 && newClasses.length === 0) return false;
    const hadClass = tokens(previous).some((token) => PENDING_CLASS.has(token));
    const base = hadClass ? headOf(previous) || previous : previous;
    const suffix = newMethods.length > 0 ? ` ${newMethods.join(" ")}` : "";
    const items = newClasses.length > 0 ? newClasses.map((cls) => `${base} ${cls}${suffix}`) : [`${previous}${suffix}`];
    if (!hadClass || newClasses.length === 0) for (const item of lastPushed) { const at = out.indexOf(item); if (at >= 0) out.splice(at, 1); }
    lastPushed = [];
    for (const item of items) { const before = out.length; push(item); if (out.length > before) lastPushed.push(item); }
    previous = items[0]!;
    lastStudyLine = currentLine;
    return true;
  };
  // Una línea que es ENTERA un nombre del catálogo no se corta por sus comas («HIV 1,2 AG-AC 4ta GENERACION (Elisa)», los paneles con su lista de patógenos): así llegan los nombres que el
  // paciente eligió de una lista de opciones.
  const outers = text.split(/\r?\n/).flatMap((line) => (known(clean(line)) ? [line] : splitOuter(line)));
  for (let idx = 0; idx < outers.length; idx++) {
    let outer = outers[idx]!;
    const wholeClean = nameIn(clean(outer), known);
    if (/^(?:hepatitis|vitamina)$/.test(wholeClean) && idx + 1 < outers.length) {
      const nextClean = clean(outers[idx + 1]!);
      if (/^[a-e]$/.test(nextClean)) {
        outer = `${outer} ${nextClean}`;
        idx++;
      }
    }
    currentLine = idx;
    const whole = nameIn(clean(outer), known);
    if (whole === "" || isGeneric(whole)) continue;
    if (isOnlyMethod(whole)) {
      const words = tokens(whole).map((token) => token.replace(/^elizas?$/, "elisa"));
      const methods = words.filter((word) => PENDING_METHOD.has(word));
      const classes = words.filter((word) => PENDING_CLASS.has(word));
      // Con un estudio justo en la línea anterior, la clase o el método son de ESE estudio. Sin estudio antes, quedan pendientes para el siguiente.
      if (completePrevious(methods, classes)) continue;
      for (const norm of methods) if (!pendingMethods.includes(norm)) pendingMethods.push(norm);
      for (const norm of classes) if (!pendingClasses.includes(norm)) pendingClasses.push(norm);
      continue;
    }
    if (known(whole)) {
      pushWithPending(whole);
      continue;
    }
    for (const inner of splitInner(outer.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase())) {
      const mention = nameIn(clean(inner), known);
      if (mention === "" || isGeneric(mention)) continue;
      if (previous !== "" && onlyQualifiers(mention)) {
        // Una letra suelta solo reemplaza a otra letra («vitamina d y e» → «vitamina e») o completa «hepatitis» + «b» en mensajes partidos; nunca se pega a «vitamina b12».
        const acceptsLetter = /^(?:hepatitis|vitamina)$/.test(previous);
        if (/^[a-e]$/.test(mention) && headOf(previous) === "" && !acceptsLetter) continue;
        const base = headOf(previous) || previous;
        const completed = `${base} ${mention}`;
        // Si «hepatitis» + «b» llegó en líneas distintas y aún había pendiente «elisa igg igm», reemplazar la mención genérica «hepatitis» por la específica.
        if (acceptsLetter && out[out.length - 1] === previous) out.pop();
        pushWithPending(completed);
        continue;
      }
      pushWithPending(mention);
    }
  }
  return out;
}
