import { isTypoOf } from "./typo.js";
import { approvedPackage, contentTokens, headWords, identityTokens, isQualifierOnly, withoutComponentLists, itemKey, packageItems, qualifiersOf, studyQualifiers, unresolvedPackageGroups } from "./catalog-shadow.js";
import { normalizeVisibleKey, sameVisibleText, type SimpleStudy } from "./consensus.js";
import { withoutListMarker } from "./study-vocabulary.js";
import type { FinalVisualStudy } from "./analyze.js";
import type { CatalogStudy } from "./types.js";

// AGRUPACIÓN POR LÍNEA. Los lectores devuelven cada estudio como una fila, pero una línea como "Gasometría + Lactato" o "TGO / TGP" puede ser UNA
// expresión (p. ej. el nombre aprobado de un paquete) que al separarse pierde su identidad. `lineText` conserva el texto completo de la línea y,
// con él, la agrupación original. Solo se usa cuando las DOS lecturas coinciden en él; si no coinciden o falta, el sistema se comporta como siempre.
//
//  - Paquete por identidad explícita: si el texto de la línea ES el nombre o alias aprobado de un paquete y los estudios leídos cubren EXACTAMENTE
//    sus componentes, la línea se trata como ese paquete (un solo estudio con el texto de la línea). Nada se reemplaza por aproximación.
//  - Si la línea es un paquete aprobado pero las filas no lo reconstruyen sin ambigüedad (faltan componentes, sobran estudios), el grupo queda
//    pendiente: nunca se cobran componentes ni se inventa el paquete.
//  - Estudios pedidos en líneas SEPARADAS no se tratan como el paquete: no hay motivo para retenerlos aunque juntos formen uno.

export const lineKeyOf = (text: string): string => normalizeVisibleKey(withoutListMarker(text));

// El lineText fiable de una pareja de lecturas: ambas lo traen y coinciden (ignorando espaciado, mayúsculas y puntuación). Si una lectura trae una
// versión más corta o distinta NO se completa con la otra (una línea cortada y un estudio de otra línea no se distinguen): se ignora.
export function reliableLineText(a?: SimpleStudy, b?: SimpleStudy): string | undefined {
  const first = a?.lineText?.trim();
  const second = b?.lineText?.trim();
  if (!first || !second) return undefined;
  const x = lineKeyOf(first);
  const y = lineKeyOf(second);
  if (x === "" || y === "") return undefined;
  return x === y ? first : undefined;
}

// Comas y conjunciones solo separan una variante Ig explícita (IgG/IgM/IgA/IgE).
// No se dividen otras frases clínicas con coma o "y" que pueden formar parte del nombre.
const SEPARATORS = /\s*(?:\+|\/|;|,(?=\s*Ig\s*[AGME]\b))\s*|\s+(?:y|e)\s+(?=Ig\s*[AGME]\b)/i;

const EXPLICIT_IG_ISOTYPES = new Set(["igg", "igm", "iga", "ige"]);

// El desacuerdo ENTRE lectores sobre un isotipo explícito en la misma línea no
// autoriza asumir que la línea más corta está completa. Si ambas lecturas de
// lineText existen y una menciona IgG donde la otra no, el estudio afectado se
// retiene para revisión (sin inferir el isotipo que falta ni asignarle precio).
// No aplica cuando falta lineText: ahí no existe contraste suficiente.
export function lineIsotopeReadersDisagree(a?: SimpleStudy, b?: SimpleStudy): boolean {
  const first = a?.lineText?.trim();
  const second = b?.lineText?.trim();
  if (!first || !second) return false;
  const isotopes = (text: string): Set<string> =>
    new Set(identityTokens(text).filter((token) => EXPLICIT_IG_ISOTYPES.has(token)));
  const left = isotopes(first);
  const right = isotopes(second);
  return left.size !== right.size || [...left].some((variant) => !right.has(variant));
}

// itemKey quita los calificadores (incluidos los isotipos) para reconocer el analito.
// Aquí necesitamos conservar los isotipos escritos explícitamente: de lo contrario,
// una fila IgM parecería representar también IgG cuando la línea enumera ambas.
function tokensOf(text: string): string[] {
  const analyte = itemKey(text).split(" ").filter(Boolean);
  const isotopes = identityTokens(text).filter((token) => EXPLICIT_IG_ISOTYPES.has(token));
  return [...analyte, ...isotopes];
}

// Las filas de una línea que es un paquete aprobado, si lo reconstruyen EXACTAMENTE (un estudio por componente y ninguno de más).
function rowsCoverPackage(pkg: CatalogStudy, rows: FinalVisualStudy[]): boolean {
  const items = packageItems(pkg);
  if (items.length < 2 || rows.length !== items.length) return false;
  const unused = new Set(rows);
  for (const item of items) {
    const key = itemKey(item);
    const hit = [...unused].find((row) => itemKey(row.literalText) === key);
    if (!hit) return false;
    unused.delete(hit);
  }
  return unused.size === 0;
}

// Una fila cuyo texto es SOLO una variante ("IgG", "libre") no identifica un estudio. Hereda el analito de las filas DONANTES de su misma línea
// ("Anticardiolipina IgM" + "IgG" -> "Anticardiolipina IgG") solo si TODO esto es cierto; ante cualquier duda la fila queda como estaba (sin identificar,
// pendiente de revisión humana) y nunca se cotiza:
//  1. La línea es fiable (las dos lecturas coinciden en ella) y la comparten la fila suelta y los donantes.
//  2. Los donantes nombran todos el MISMO analito, y la línea nombra exactamente UN analito que coincide con el del donante. Una línea con dos analitos
//     ("Zetaina, Gamaina IgG") no permite saber a cuál pertenece la variante suelta.
//  3. La variante de la fila aparece en la línea y el resultado no repite el texto de otra fila.
// Las marcas y signos de la línea (cruces, rayas, subrayados...) no se interpretan ni impiden por sí solos heredar: son la forma habitual de pedir un estudio.
// Las palabras de negación o condición ("sin", "no", "excepto", "tachado"...) sí impiden el punto 2 porque no son parte del analito.
// La X de selección ("X", "(x)", "[x]") es una marca y no una palabra del analito: ver withoutSelectionX.
// Sin donante NO se hereda de la propia línea: una variante suelta sin ninguna fila que nombre el analito sigue sin identificar. El matching y la verificación
// de identidad se aplican igual al texto resultante: heredar solo reconstruye el texto de la fila, no decide qué estudio es.
// Separadores de una enumeración: comas, punto y coma, "/", saltos de línea y conjunciones (cualquier otra palabra se queda dentro del mismo trozo).
const LIST_SPLIT = /\s*[,;/\n]\s*|\s+(?:y|e|o|u|and|con|más|mas)\s+/i;

// La X de selección: una X suelta, "(x)" o "[x]" es la marca habitual de un estudio pedido, no una palabra del analito. Se ignora al decidir qué analito nombra
// una línea o una fila. Entre paréntesis o corchetes siempre es una marca. Una X suelta es parte del nombre cuando sigue directamente a una palabra del analito
// ("Factor X", "Rayos X"): ahí se conserva, y también ante la duda ("Anti-lambda X IgG" no se reconoce y queda en revisión). Es una marca al comienzo de la
// línea, tras un signo (",", ":", "/"...) o tras una variante ("IgG X"). No interpreta nada más: solo evita que la marca cuente como parte del analito.
const SELECTION_X = /[(\[{]\s*[xX]\s*[)\]}]|(?<![\p{L}\p{N}-])[xX](?![\p{L}\p{N}-])/gu;
export function withoutSelectionX(text: string): string {
  let changed = false;
  const result = text.replace(SELECTION_X, (match, offset: number, whole: string) => {
    if (match.length === 1) {
      const word = /[\p{L}\p{N}]+$/u.exec(whole.slice(0, offset).trimEnd())?.[0];
      if (word && !isQualifierOnly(word)) return match;
    }
    changed = true;
    return " ";
  });
  return changed ? result.replace(/\s+/g, " ").trim() : text;
}

// El analito de una línea si nombra exactamente UNO: separando la enumeración (comas, ";", "/", "y", "o"...), un solo trozo conserva palabras que no son variantes.
export function lineAnalyte(lineText: string): string | undefined {
  const parts = withoutSelectionX(withoutListMarker(lineText)).split(LIST_SPLIT).map((part) => headWords(part)).filter((part) => part !== "");
  return parts.length === 1 ? parts[0] : undefined;
}

const variantsIn = (text: string): Set<string> => new Set(identityTokens(text));

// Sin el guion o la viñeta con que empieza («- IgM»).
const bare = (text: string): string => text.replace(/^[^\p{L}\p{N}(]+/u, "");

// El texto de una fila sin las marcas de selección ni el número de lista.
const writtenIn = (row: FinalVisualStudy): string => withoutSelectionX(withoutListMarker(row.literalText));

// Palabras que acompañan a una variante pero no nombran ningún analito: solas no se heredan.
const NOT_ANALYTE = new Set(["subclase", "subclases", "serologia", "anticuerpo", "anticuerpos", "ac", "determinacion", "dosaje", "prueba", "pruebas", "perfil", "panel"]);

export function inheritAnalyteFromLine(studies: FinalVisualStudy[]): FinalVisualStudy[] {
  const groups = new Map<string, FinalVisualStudy[]>();
  for (const study of studies) if (study.lineText) groups.set(lineKeyOf(study.lineText), [...(groups.get(lineKeyOf(study.lineText)) ?? []), study]);
  const replaced = new Map<FinalVisualStudy, FinalVisualStudy>();
  for (const rows of groups.values()) {
    if (!rows.some((row) => isQualifierOnly(writtenIn(row)))) continue;
    const heads = new Set(rows.filter((row) => !isQualifierOnly(writtenIn(row)) && headWords(writtenIn(row)) !== "").map((row) => headWords(writtenIn(row))));
    if (heads.size !== 1) continue;
    const head = [...heads][0]!;
    // «IgE, IgA, IgG subclases»: «subclases» describe una variante, no es el analito de las demás.
    if (head.split(" ").every((word) => NOT_ANALYTE.has(word))) continue;
    if (lineAnalyte(rows[0]!.lineText!) !== head) continue;
    const inLine = variantsIn(rows[0]!.lineText!);
    for (const row of rows) {
      const written = writtenIn(row);
      if (!isQualifierOnly(written)) continue;
      if (!identityTokens(written).every((token) => inLine.has(token))) continue;
      const literalText = `${head} ${bare(written)}`.trim();
      const clash = studies.some((other) => other !== row && sameVisibleText(other.literalText, literalText));
      if (clash) continue;
      // El lector ya pudo escribir el analito en el nombre normalizado («Toxoplasmosis IgM»): no se repite.
      const name = bare(withoutSelectionX(row.normalizedName));
      const normalizedName = head.split(" ").every((word) => identityTokens(name).includes(word)) ? name : `${head} ${name}`.trim();
      replaced.set(row, { ...row, literalText, normalizedName, inheritedFrom: row.literalText });
    }
  }
  return studies.map((study) => replaced.get(study) ?? study);
}

export function collapseExplicitPackages(studies: FinalVisualStudy[], catalog: CatalogStudy[]): FinalVisualStudy[] {
  const groups = new Map<string, FinalVisualStudy[]>();
  for (const study of studies) {
    if (!study.lineText) continue;
    const key = lineKeyOf(study.lineText);
    groups.set(key, [...(groups.get(key) ?? []), study]);
  }
  const replaced = new Map<FinalVisualStudy, FinalVisualStudy | null>();
  for (const rows of groups.values()) {
    const lineText = rows[0]!.lineText!;
    // Una sola fila cuyo texto ya ES la línea no necesita reconstrucción (el matcher ya ve el nombre completo).
    if (rows.length === 1 && lineKeyOf(rows[0]!.literalText) === lineKeyOf(lineText)) continue;
    const pkg = approvedPackage(lineText, catalog);
    if (!pkg) continue;
    // Una línea que es un estudio simple (no un paquete) solo es problema si fue separada en varias filas (p. ej. un cociente "A / B").
    if (packageItems(pkg).length < 2 && rows.length < 2) continue;
    if (rowsCoverPackage(pkg, rows)) {
      const rank = { low: 1, medium: 2, high: 3 } as const;
      const weakest = rows.reduce((worst, row) => (rank[row.confidence] < rank[worst.confidence] ? row : worst), rows[0]!);
      const collapsed: FinalVisualStudy = {
        ...rows[0]!,
        literalText: lineText,
        normalizedName: lineText,
        confidence: weakest.confidence,
        collapsedFrom: rows.map((row) => row.literalText),
        // Las lecturas originales de TODAS las filas que se reunieron: si alguna no consta, la reconstrucción no puede verificarse (ver readersDisagree).
        readerPairs: rows.flatMap((row) => row.readerPairs ?? [])
      };
      rows.forEach((row, index) => replaced.set(row, index === 0 ? collapsed : null));
    } else {
      const problem = `la línea «${lineText}» es el estudio aprobado «${pkg.name}», pero las filas leídas (${rows.map((row) => row.literalText).join(" | ")}) no lo reconstruyen sin ambigüedad`;
      rows.forEach((row) => replaced.set(row, { ...row, lineProblem: problem }));
    }
  }
  return studies.flatMap((study) => {
    if (!replaced.has(study)) return [study];
    const out = replaced.get(study);
    return out ? [out] : [];
  });
}

// ───────────────────────────── estudios agrupados en un mismo texto («Glucosa e insulina postprandial») ─────────────────────────────
// Un lector puede devolver como UN estudio un texto que nombra VARIOS unidos por "y", "e" o comas. Se separa en un estudio por parte, con el texto
// EXACTO de cada parte (nada se completa ni se agrega), solo si TODO esto se cumple; si no, el estudio queda como estaba:
//  1. Hay al menos dos partes y cada una nombra algo por sí misma: tiene una palabra de 3 o más letras que no es una variante (IgG, total, orina...),
//     ni un servicio (ATB). «Herpes 1 y 2», «IgG e IgM», «Urocultivo y ATB» o «Electrolitos (Na, K y Cl)» no se separan.
//  2. El texto completo no es el nombre o alias aprobado de un estudio, ni hay un estudio activo que nombre todas sus palabras: «Proteínas totales y
//     fraccionadas» o «Bilirrubina total y directa» son UN estudio.
//  3. Cada parte nombra algún estudio activo del catálogo (todas sus palabras están en su nombre o en un alias aprobado).
//  4. Alguna parte anterior podría heredar una palabra de la última (ver abajo); si no, el compuesto del catálogo ya separa los componentes y no se toca.
// INDICACIONES SIN LISTA FIJA: una palabra de la última parte que una parte anterior no lleva es una indicación que podría compartirse si el CATÁLOGO tiene esa
// parte con y sin la palabra (GLUCOSA y GLUCOSA POSTPANDRIAL; SODIO y SODIO EN ORINA; CORTISOL y CORTISOL MATUTINO). Se queda donde está escrita, y la parte
// anterior queda PENDIENTE (lineProblem) sin elegir versión: no se sabe si le aplica. Las demás partes siguen su curso.
// VOCABULARIO: palabras de los nombres (sin las listas de componentes entre paréntesis: IONOGRAMA (SODIO, POTASIO...) no «nombra» al sodio) y de los alias
// aprobados, con conectores y plurales de catalog-shadow. Una palabra escrita junta o separada («post pandrial») se reconoce si así está en el catálogo, y una
// errata (typo.ts) solo si corresponde a UNA sola palabra del catálogo. Así una indicación o una errata nueva del catálogo se reconoce sin tocar el código.
const GROUP_SPLIT = /\s*[,;]\s*|\s+(?:y|e)\s+/i;

interface CatalogVocabulary { words: Set<string>; studies: Array<Set<string>> }
type Word = { token: string; written: string };

// Las palabras de un texto del catálogo y, además, cada par de palabras seguidas escrito junto («post pandrial» → «postpandrial»).
function withJoinedPairs(tokens: string[]): string[] {
  return [...tokens, ...tokens.slice(1).map((token, index) => `${tokens[index]}${token}`)];
}

function catalogVocabulary(catalog: CatalogStudy[]): CatalogVocabulary {
  const studies = catalog.filter((study) => study.active).map((study) => new Set([withoutComponentLists(study.name), ...study.normalizedAliases].flatMap((text) => withJoinedPairs(contentTokens(text)))));
  return { words: new Set(studies.flatMap((tokens) => [...tokens])), studies };
}

// La palabra del catálogo que corresponde a `word`: ella misma, o la ÚNICA palabra del catálogo de la que es una errata.
function catalogWord(word: string, vocabulary: CatalogVocabulary): string | undefined {
  if (vocabulary.words.has(word)) return word;
  const typos = [...vocabulary.words].filter((known) => isTypoOf(word, known));
  return typos.length === 1 ? typos[0] : undefined;
}

// Las palabras de un texto leído en la forma del catálogo. Dos palabras seguidas se unen si juntas son una palabra del catálogo («post prandial» → «postpandrial»)
// y alguna de las dos no lo es por sí sola: «potasio orina» son dos palabras del catálogo y siguen siendo dos.
function wordsOf(text: string, vocabulary: CatalogVocabulary): Word[] {
  const raw = contentTokens(text);
  const out: Word[] = [];
  for (let index = 0; index < raw.length; index++) {
    const token = raw[index]!;
    const next = raw[index + 1];
    const separate = next !== undefined && vocabulary.words.has(token) && vocabulary.words.has(next);
    const joined = next !== undefined && !separate ? catalogWord(`${token}${next}`, vocabulary) : undefined;
    if (joined) {
      out.push({ token: joined, written: `${token} ${next}` });
      index++;
      continue;
    }
    out.push({ token: catalogWord(token, vocabulary) ?? token, written: token });
  }
  return out;
}

export function splitGroupedStudies(studies: FinalVisualStudy[], catalog: CatalogStudy[]): FinalVisualStudy[] {
  const vocabulary = catalogVocabulary(catalog);
  // Un estudio nombra las palabras si cada una está en su nombre o alias, igual o con una errata (la misma palabra puede estar bien escrita en un estudio y mal en otro).
  const has = (own: Set<string>, token: string) => own.has(token) || [...own].some((known) => isTypoOf(token, known));
  const named = (tokens: string[]) => tokens.length > 0 && vocabulary.studies.some((own) => tokens.every((token) => has(own, token)));
  const tokensOf = (text: string) => wordsOf(text, vocabulary).map((word) => word.token);
  return studies.flatMap((study) => {
    const parts = study.literalText.split(GROUP_SPLIT).map((part) => part.trim()).filter(Boolean);
    if (parts.length < 2) return [study];
    if (parts.some((part) => isQualifierOnly(part) || !contentTokens(part).some((token) => /[a-z]{3,}/.test(token) && !isQualifierOnly(token)))) return [study];
    if (approvedPackage(study.literalText, catalog) || named(tokensOf(study.literalText))) return [study];
    const partTokens = parts.map(tokensOf);
    if (!partTokens.every(named)) return [study];
    const last = wordsOf(parts[parts.length - 1]!, vocabulary);
    const shared = partTokens.map((own, index) => (index < parts.length - 1 ? last.filter((word) => !own.includes(word.token) && named([...own, word.token])) : []));
    if (shared.every((words) => words.length === 0)) return [study];
    return parts.map((part, index) => {
      const row: FinalVisualStudy = { ...study, literalText: part, normalizedName: part, lineText: study.lineText ?? study.literalText, splitFrom: study.literalText };
      const unclear = shared[index]!.map((word) => word.written);
      return unclear.length > 0
        ? { ...row, lineProblem: `«${study.literalText}»: no está claro si «${unclear.join(", ")}» también aplica a «${part}» (el catálogo tiene las dos versiones); queda pendiente sin elegir versión` }
        : row;
    });
  });
}

// Servicios que la línea pide (antibiograma/ATB) y que ni el texto del estudio ni el estudio elegido cubren.
export function lineServiceGap(source: FinalVisualStudy, chosen: CatalogStudy[]): string[] {
  if (!source.lineText) return [];
  const wanted = qualifiersOf(identityTokens(source.lineText)).servicio;
  if (wanted.size === 0) return [];
  const covered = new Set<string>([
    ...qualifiersOf(identityTokens(source.literalText)).servicio,
    ...chosen.flatMap((study) => [...studyQualifiers(study).servicio, ...study.normalizedAliases.flatMap((alias) => [...qualifiersOf(identityTokens(alias)).servicio])])
  ]);
  return [...wanted].filter((service) => !covered.has(service));
}

// Elementos de una línea con "+", "/" o ";" que ninguna fila de esa línea representa (el lector dejó fuera algo que SÍ está escrito).
export interface DroppedLineItem { item: string; lineText: string; message: string }

export function droppedLineItemDetails(studies: FinalVisualStudy[]): DroppedLineItem[] {
  const groups = new Map<string, FinalVisualStudy[]>();
  for (const study of studies) {
    if (study.lineText) groups.set(lineKeyOf(study.lineText), [...(groups.get(lineKeyOf(study.lineText)) ?? []), study]);
  }
  const out: DroppedLineItem[] = [];
  for (const rows of groups.values()) {
    const lineText = rows[0]!.lineText!;
    const items = lineText.split(SEPARATORS).map((item) => item.trim()).filter(Boolean);
    if (items.length < 2) continue;
    const represented = new Set(rows.flatMap((row) => tokensOf(row.collapsedFrom ? row.collapsedFrom.join(" ") : row.literalText)));
    for (const item of items) {
      const tokens = tokensOf(item);
      if (tokens.length > 0 && !tokens.every((token) => represented.has(token))) out.push({ item, lineText, message: `la línea «${lineText}» menciona «${item}» y ninguna fila de esa línea lo representa` });
    }
  }
  return [...new Map(out.map((entry) => [entry.message, entry])).values()];
}

export const droppedLineItems = (studies: FinalVisualStudy[]): string[] => droppedLineItemDetails(studies).map((entry) => entry.message);

const singleItem = (lineText: string): boolean => lineText.split(/\s*(?:\+|\/|;|,)\s*|\s+y\s+/i).filter(Boolean).length <= 1;

// ¿Cada componente se pidió en SU PROPIA línea (distinta de la de los otros y sin lista)? Entonces son estudios pedidos por separado.
export function separatelyRequested(parts: FinalVisualStudy[][]): boolean {
  const lines = new Set<string>();
  for (const sources of parts) {
    if (sources.length === 0) return false;
    for (const source of sources) {
      if (!source.lineText || !singleItem(source.lineText)) return false;
      if (source.lineProblem) return false;
    }
    const keys = new Set(sources.map((source) => lineKeyOf(source.lineText!)));
    if (keys.size !== 1) return false;
    const key = [...keys][0]!;
    if (lines.has(key)) return false;
    lines.add(key);
  }
  return true;
}

// Grupos de paquete sin resolver, descontando los que se pidieron claramente por separado (cada componente en su propia línea).
export function heldPackageGroups(pairs: Array<{ study: CatalogStudy; source: FinalVisualStudy }>, catalog: CatalogStudy[]): Array<{ pkg: CatalogStudy; parts: CatalogStudy[] }> {
  const selected = [...new Map(pairs.map((pair) => [pair.study.id, pair.study])).values()];
  return unresolvedPackageGroups(selected, catalog).filter((group) => {
    const sources = group.parts.map((part) => pairs.filter((pair) => pair.study.id === part.id).map((pair) => pair.source));
    return !separatelyRequested(sources);
  });
}
