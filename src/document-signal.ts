import OpenAI from "openai";
import { z } from "zod";
import { strictJsonSchema } from "./ai.js";
import { cachedAiCall, usageFromResponses, type AiUsage } from "./cache.js";
import { identityTokens, type ShadowContext } from "./catalog-shadow.js";
import { normalizeStudyKey } from "./consensus.js";
import { derivationCues, FUNCTION_DEFINITIONS, FUNCTION_KINDS, functionCheckSchema, functionInstructions, fuseFunction, fuseKinds, type DocumentFunctionInfo, type FunctionKind, type FunctionRequest } from "./document-function.js";
import type { DocumentType } from "./types.js";
import { fusePhotoCondition, PHOTO_LEGIBILITY, PHOTO_LIGHTING, PHOTO_ORIENTATIONS, type PhotoCondition, type RawPhotoCondition } from "./photo-quality.js";

// Señal de TIPO e INTEGRIDAD del documento. Conserva el enum DocumentType, el campo completeDocumentVisible y las reglas de
// src/safety.ts (manuscrito, no es solicitud, tipo incierto, documento incompleto), y el criterio de dos lecturas independientes
// de fuseIndependentReadings (tipo distinto -> UNKNOWN; completo solo si ambas lecturas lo ven completo).
//
// La integridad no es un booleano que se dispara con cualquier recorte: se evalúa SOLO la zona relevante (lista de estudios con
// sus casillas y marcas, o las líneas del pedido manuscrito). El modelo debe enumerar las filas/marcas cortadas por el borde, las
// ocultas por objetos (sellos, dedos, dobleces, otras hojas) y los trazos borrados o ilegibles, y delimitar la zona con una caja. El
// código decide: cualquier elemento enumerado, una respuesta incoherente o una caja inválida => incompleto.
// Una caja que solo se ACERCA al borde no bloquea por sí sola: dispara una verificación enfocada en ese borde (dos lecturas
// independientes que deben nombrar lo que hay junto al borde y confirmar que nada continúa fuera). Si no se puede verificar, bloquea.
//
// Además extrae el CONTEXTO impreso (título, instrucciones) que ayuda a distinguir variantes del catálogo. Solo cuenta lo que ambas
// lecturas coinciden en declarar y que el texto de la línea respalda; nunca incluye datos del paciente.

const DOCUMENT_TYPES = ["TEXT_EXPLICIT_REQUEST", "MARK_DEPENDENT_FORM", "HANDWRITTEN_REQUEST", "NOT_A_REQUEST", "UNKNOWN"] as const;

// Coordenadas normalizadas 0..1000 relativas a la imagen completa.
const regionSchema = z.object({ left: z.number().int(), top: z.number().int(), right: z.number().int(), bottom: z.number().int() });
export type Region = z.infer<typeof regionSchema>;

const contextLineSchema = z.object({
  text: z.string(),
  role: z.enum(["TITLE", "INSTRUCTION", "SECTION", "OTHER"]),
  appliesToAllStudies: z.boolean(),
  declaresSpecimen: z.enum(["BLOOD", "URINE", "STOOL", "OTHER_FLUID", "NONE"]),
  declaresCollection: z.enum(["H24", "OCCASIONAL", "NONE"])
});
export type ContextLine = z.infer<typeof contextLineSchema>;

const signalSchema = z.object({
  documentType: z.enum(DOCUMENT_TYPES),
  studyRegion: regionSchema,
  studyRegionComplete: z.boolean(),
  rowsCutByImageEdge: z.array(z.string()),
  rowsHiddenByObjects: z.array(z.string()),
  erasedOrIllegible: z.boolean(),
  irrelevantCrops: z.array(z.string()),
  printedContext: z.array(contextLineSchema).default([]),
  // Para QUÉ sirve el documento (función), no cómo se escribe (formato). Ver FUNCTION_DEFINITIONS.
  documentFunction: z.enum(FUNCTION_KINDS),
  functionEvidence: z.array(z.string()),
  // Condiciones de la FOTO (no del papel): orientación del texto, legibilidad de la zona de estudios, desenfoque e iluminación. Ver photo-quality.ts.
  photoCondition: z.object({
    orientation: z.enum(PHOTO_ORIENTATIONS),
    legibility: z.enum(PHOTO_LEGIBILITY),
    blurry: z.boolean(),
    lighting: z.enum(PHOTO_LIGHTING),
    notes: z.string()
  }),
  reason: z.string()
});
// Esquema y prompt ANTERIORES a documentFunction. Solo para repetir sin gasto lecturas ya guardadas con ese contrato (la clave de caché incluye prompt y
// esquema): `compat: "legacy"`. En producción nunca se usa.
const legacySignalSchema = signalSchema.omit({ documentFunction: true, functionEvidence: true, photoCondition: true });
// Al modelo se le EXIGE photoCondition (esquema estricto), pero al leer su respuesta se acepta que falte: la foto queda "sin evaluar", que es el camino
// conservador (no relaja nada), y una respuesta sin el campo no hace fallar el análisis.
const signalReadSchema = signalSchema.extend({ photoCondition: signalSchema.shape.photoCondition.optional() });
type ModelSignal = z.infer<typeof signalSchema>;
// documentFunction, functionEvidence y photoCondition son obligatorios en lo que devuelve el modelo, pero opcionales en el tipo: las lecturas guardadas antes
// de existir el campo y las simulaciones de prueba no los traen (sin photoCondition, la foto queda "sin evaluar" y nada se relaja por ella).
export type RawSignal = Omit<ModelSignal, "documentFunction" | "functionEvidence" | "photoCondition"> & { documentFunction?: FunctionKind; functionEvidence?: string[]; photoCondition?: RawPhotoCondition };

// La zona de estudios no puede acercarse al borde de la imagen sin verificación: 15/1000 = 1.5 %.
export const EDGE_MARGIN = 15;

export type Edge = "top" | "bottom" | "left" | "right";
const EDGE_NAMES: Record<Edge, string> = { top: "superior", bottom: "inferior", left: "izquierdo", right: "derecho" };

const definitions: Record<(typeof DOCUMENT_TYPES)[number], string> = {
  TEXT_EXPLICIT_REQUEST: "TEXT_EXPLICIT_REQUEST: solicitud impresa o digitada que nombra explícitamente los estudios pedidos (también una lista o cotización impresa de estudios por realizar, aunque no tenga firma de médico).",
  MARK_DEPENDENT_FORM: "MARK_DEPENDENT_FORM: formulario impreso con una lista de estudios donde los pedidos se indican con una marca (X, check, círculo, subrayado, tachado, rayón...). Los datos manuscritos del paciente, del diagnóstico o del médico NO lo convierten en manuscrito: lo que importa es cómo se piden los estudios.",
  HANDWRITTEN_REQUEST: "HANDWRITTEN_REQUEST: el pedido clínico depende de texto manuscrito (los estudios están escritos a mano como texto libre).",
  NOT_A_REQUEST: "NOT_A_REQUEST: el documento no pide estudios por realizar (resultados con valores medidos, comprobantes de pago, documentos de identidad, trámites).",
  UNKNOWN: "UNKNOWN: no se puede determinar el tipo de documento."
};

export function documentInstructions(variant: "A" | "B", options: { legacy?: boolean } = {}): string {
  const functionBlock = options.legacy ? "" : `documentFunction: para QUÉ sirve el documento, decidido por su FUNCIÓN y no por su formato (escrito a mano, impreso o con casillas no decide nada):
${(variant === "A" ? FUNCTION_DEFINITIONS : [...FUNCTION_DEFINITIONS].reverse()).join("\n")}
- Una palabra suelta como 'derivación' no basta: decide por lo que el documento ES. Una muestra física visible (tubo, jeringa, frasco) junto al papel, o un texto que dice que la muestra ya se tomó y se envía a otro laboratorio, indican derivación de muestra. Una firma y sello de un médico que ordena estudios para un paciente indican solicitud médica.
- functionEvidence: hasta 5 textos literales u objetos visibles que justifican tu clasificación.
photoCondition: cómo se ve la FOTO (no el papel), mirando la zona relevante:
- orientation: UPRIGHT si el texto se lee derecho; ROTATED_90 / ROTATED_180 / ROTATED_270 si hay que girar la foto en sentido horario esos grados
  para leerlo derecho; UNCLEAR si no puedes saberlo.
- legibility: GOOD si todas las letras, números y marcas de la zona se distinguen con seguridad; REDUCED si se leen pero con esfuerzo en algunas partes;
  POOR si alguna parte de la zona no se puede leer con seguridad (borrosa, oscura, quemada por un reflejo, demasiado pequeña). Ante la duda, la peor.
- blurry: true si la foto está desenfocada o movida en la zona relevante.
- lighting: GOOD, DIM (poca luz u oscura), GLARE (reflejos o brillo que tapan texto) o UNEVEN (sombras o luz desigual).
- notes: en una frase, qué parte se ve mal y por qué (vacío si todo se ve bien).
`;
  const order = variant === "A" ? [...DOCUMENT_TYPES] : [...DOCUMENT_TYPES].reverse();
  return `
Clasifica el documento de la imagen (una solicitud de estudios de laboratorio) y evalúa si la ZONA RELEVANTE está completa, sin leer ni listar los estudios.
Tipos posibles:
${order.map((type) => `- ${definitions[type]}`).join("\n")}
HANDWRITTEN_REQUEST significa que el pedido clínico depende de texto manuscrito; por ahora ese caso no puede ser AUTO.

ZONA RELEVANTE: la lista impresa de estudios con sus casillas, óvalos y marcas, o las líneas donde se escribe el pedido manuscrito, y cualquier
sección donde haya marcas o escritura que pida estudios ("Otros estudios", banco de sangre, imagenología) cuando tenga contenido.
- studyRegion: la caja que contiene toda esa zona, en coordenadas 0 a 1000 relativas a la imagen completa (left, top, right, bottom).
- rowsCutByImageEdge: filas de estudios, casillas, marcas o líneas de pedido que el borde de la imagen corta o que continúan fuera de la foto
  (texto cortado a media palabra, una raya que sale de la imagen, casillas que quedan a medias). Vacío si ninguna.
- rowsHiddenByObjects: filas o marcas que un sello, dedo, doblez, rotura u otra hoja tapan o vuelven ilegibles. Vacío si ninguna.
- erasedOrIllegible: true si hay trazos borrados, tachados ilegibles o escritura ilegible en la zona relevante que podrían ocultar un estudio pedido.
- irrelevantCrops: recortes u ocultamientos que NO tocan la zona relevante (encabezado, título, datos del paciente, firmas, sellos,
  tablas administrativas vacías, márgenes, otra hoja de fondo). Descríbelos aquí en vez de marcar el documento como incompleto.
- studyRegionComplete=false solo si algún elemento de las listas anteriores es verdadero o no puedes comprobar que toda la zona relevante está dentro de la
  imagen. Un recorte irrelevante NO lo vuelve false. Ante la duda sobre la zona relevante, responde false.

printedContext: líneas IMPRESAS (texto literal) del título, encabezados e instrucciones que califican los estudios pedidos, p. ej. el título del
formulario, una indicación de muestra ("Muestra: orina de 24 horas") o una instrucción general. NO incluyas nombres de estudios, datos del
paciente o del médico, fechas, números de registro, direcciones, firmas ni sellos. Para cada línea:
- role: TITLE, INSTRUCTION, SECTION (encabezado de una parte del formulario) u OTHER.
- appliesToAllStudies: true solo si la línea califica TODOS los estudios del formulario (no solo una sección).
- declaresSpecimen: BLOOD, URINE, STOOL u OTHER_FLUID solo si la línea DECLARA la muestra de los estudios (p. ej. "Solicitud de examen de sangre",
  "Muestra de orina"). NONE si no la declara: el nombre de un servicio, área o institución (p. ej. "Servicio de banco de sangre", "Sangre segura",
  "Laboratorio") NO es una declaración de muestra.
- declaresCollection: H24 u OCCASIONAL solo si la línea declara cómo se recolecta (orina de 24 horas / ocasional); NONE en otro caso.
Si no hay líneas útiles, devuelve [].
${functionBlock}En reason explica en una frase qué ves (qué documento es, cómo se piden los estudios y qué recortes hay).
`;
}

export interface IntegrityEvaluation {
  complete: boolean;
  problems: string[];
}

function validRegion(r: Region): boolean {
  return r.left >= 0 && r.top >= 0 && r.right <= 1000 && r.bottom <= 1000 && r.left < r.right && r.top < r.bottom;
}

// Bordes a los que se acerca la caja de estudios (vacío si la caja es inválida: eso es un problema duro, no de proximidad).
export function touchedEdges(region: Region): Edge[] {
  if (!validRegion(region)) return [];
  const { left, top, right, bottom } = region;
  return [top < EDGE_MARGIN && "top", bottom > 1000 - EDGE_MARGIN && "bottom", left < EDGE_MARGIN && "left", right > 1000 - EDGE_MARGIN && "right"].filter(Boolean) as Edge[];
}

// Problemas que NUNCA se relajan: lo que el modelo no confirma, lo que enumera como cortado/oculto/ilegible y una caja inválida.
// Única excepción: lo oculto por objetos que la verificación enfocada (dos lecturas) confirmó que solo tapa un guion, viñeta, margen o espacio
// vacío. En ese caso la duda del modelo sobre la zona (studyRegionComplete=false) solo se perdona si él mismo la explicó con esos objetos.
// La FOTO no deja leer con seguridad la zona de estudios (legibility POOR): se trata igual que escritura ilegible. Nunca se relaja.
const photoIllegible = (raw: RawSignal): boolean => raw.photoCondition?.legibility === "POOR";
const illegible = (raw: RawSignal): boolean => raw.erasedOrIllegible || photoIllegible(raw);

export function hardProblems(raw: RawSignal, hiddenVerified = false): string[] {
  const problems: string[] = [];
  const explainedByHidden = hiddenVerified && raw.rowsHiddenByObjects.length > 0;
  if (!raw.studyRegionComplete && !explainedByHidden) problems.push("el modelo no confirma que la zona de estudios esté completa");
  for (const row of raw.rowsCutByImageEdge) problems.push(`cortado por el borde: ${row}`);
  if (!hiddenVerified) for (const row of raw.rowsHiddenByObjects) problems.push(`oculto por un objeto: ${row}`);
  if (raw.erasedOrIllegible) problems.push("hay trazos borrados o escritura ilegible en la zona de estudios");
  if (photoIllegible(raw)) problems.push(`la foto no deja leer con seguridad la zona de estudios${raw.photoCondition!.notes.trim() ? ` (${raw.photoCondition!.notes.trim()})` : ""}`);
  if (!validRegion(raw.studyRegion)) problems.push("la caja de la zona de estudios es inválida");
  return problems;
}

// Tipo de cada problema de integridad. Permiten decidir (cotización parcial) qué problemas solo dejan estudios sin ver y cuáles invalidan
// toda la lectura:
//  - CUT_EDGE / HIDDEN / EDGE_UNVERIFIED: hay zonas que no se ven (pueden contener MÁS estudios o afectar a los visibles).
//  - ERASED / INVALID_BOX / UNEXPLAINED_DOUBT: la lectura misma no es confiable (tachaduras, caja inválida, duda del modelo sin causa).
export type IntegrityKind = "CUT_EDGE" | "HIDDEN" | "EDGE_UNVERIFIED" | "ERASED" | "INVALID_BOX" | "UNEXPLAINED_DOUBT";

export function integrityKinds(raw: RawSignal, verifiedEdges: ReadonlySet<Edge> = new Set(), hiddenVerified = false): IntegrityKind[] {
  const kinds: IntegrityKind[] = [];
  if (raw.rowsCutByImageEdge.length > 0) kinds.push("CUT_EDGE");
  if (!hiddenVerified && raw.rowsHiddenByObjects.length > 0) kinds.push("HIDDEN");
  if (touchedEdges(raw.studyRegion).some((edge) => !verifiedEdges.has(edge))) kinds.push("EDGE_UNVERIFIED");
  if (illegible(raw)) kinds.push("ERASED");
  if (!validRegion(raw.studyRegion)) kinds.push("INVALID_BOX");
  const explained = raw.rowsCutByImageEdge.length > 0 || raw.rowsHiddenByObjects.length > 0 || illegible(raw);
  if (!raw.studyRegionComplete && !explained) kinds.push("UNEXPLAINED_DOUBT");
  return kinds;
}

const proximityProblem = (edges: Edge[]) => `la zona de estudios toca el borde ${edges.map((edge) => EDGE_NAMES[edge]).join(" y ")} de la imagen`;

// La decisión de integridad es del código: no basta con que el modelo diga "completo". Los bordes verificados no cuentan como problema.
export function evaluateIntegrity(raw: RawSignal, verifiedEdges: ReadonlySet<Edge> = new Set(), hiddenVerified = false): IntegrityEvaluation {
  const problems = hardProblems(raw, hiddenVerified);
  const unverified = touchedEdges(raw.studyRegion).filter((edge) => !verifiedEdges.has(edge));
  if (unverified.length > 0) problems.push(proximityProblem(unverified));
  return { complete: problems.length === 0, problems };
}

// ───────────────────────────── verificación enfocada de bordes ─────────────────────────────

const edgeCheckSchema = z.object({
  checks: z.array(z.object({
    edge: z.enum(["top", "bottom", "left", "right"]),
    elementsNearEdge: z.array(z.object({ text: z.string(), fullyVisible: z.boolean() })),
    anythingContinuesBeyondEdge: z.boolean()
  })),
  reason: z.string()
});
export type EdgeCheck = z.infer<typeof edgeCheckSchema>;

export interface EdgeRequest {
  instructions: string;
  variant: "A" | "B";
  edges: Edge[];
  imageBase64: string;
  mimeType: string;
}

export function edgeInstructions(variant: "A" | "B", edges: Edge[]): string {
  const meaning: Record<Edge, string> = {
    top: "top: el borde SUPERIOR de la imagen tal como se ve (la parte de arriba de la foto)",
    bottom: "bottom: el borde INFERIOR de la imagen (la parte de abajo de la foto)",
    left: "left: el borde IZQUIERDO de la imagen",
    right: "right: el borde DERECHO de la imagen"
  };
  const list = (variant === "A" ? edges : [...edges].reverse()).map((edge) => `- ${meaning[edge]}`).join("\n");
  const rules = [
    "- elementsNearEdge: los elementos de CONTENIDO de la lista de estudios (nombres, casillas, marcas, texto de pedido) más cercanos a ese borde, con su texto literal. Si no hay ninguno junto al borde, devuelve [].",
    "- fullyVisible: true solo si ese elemento se ve ENTERO dentro de la imagen (todas las letras, la casilla completa, la marca completa).",
    "- anythingContinuesBeyondEdge: true si algún TEXTO, casilla, marca o fila de estudios queda cortado por el borde, o si el contenido de la lista evidentemente continúa fuera de la foto (una palabra a medias, una casilla partida, una fila o columna de estudios que sigue más allá del borde). Las líneas divisorias, bordes de tabla o rayas de subrayado que solo llegan hasta el borde de la foto NO cuentan por sí solas. Si hay una duda razonable de que haya contenido de estudios fuera de la foto, true."
  ];
  return `
Revisa SOLO los bordes de la imagen indicados y comprueba si la lista de estudios de la solicitud queda completa dentro de la foto.
Bordes a revisar:
${list}
Para cada borde devuelve una entrada en checks:
${(variant === "A" ? rules : [...rules].reverse()).join("\n")}
Ignora el encabezado, datos del paciente, firmas, sellos y márgenes: solo importa la lista de estudios y sus marcas.
En reason explica en una frase qué hay junto a cada borde.
`;
}

// Acepta un borde solo si el modelo nombró al menos un elemento junto a él, todos enteros, y nada continúa fuera.
export function edgeCheckPassed(value: EdgeCheck, edges: Edge[]): { ok: boolean; notes: string[] } {
  const notes: string[] = [];
  for (const edge of edges) {
    const check = value.checks.find((candidate) => candidate.edge === edge);
    if (!check) notes.push(`${EDGE_NAMES[edge]}: sin verificación`);
    else if (check.anythingContinuesBeyondEdge) notes.push(`${EDGE_NAMES[edge]}: algo continúa más allá del borde`);
    else if (check.elementsNearEdge.length === 0 || check.elementsNearEdge.some((element) => element.text.trim() === "")) notes.push(`${EDGE_NAMES[edge]}: no se identificó lo que hay junto al borde`);
    else if (check.elementsNearEdge.some((element) => !element.fullyVisible)) notes.push(`${EDGE_NAMES[edge]}: hay un elemento que no se ve entero`);
  }
  return { ok: notes.length === 0, notes };
}

// ───────────────────────────── verificación enfocada de ocultamientos ─────────────────────────────
// Un dedo, sello o doblez que tapa el margen o el guion que antecede a una línea ya legible no debería impedir una cotización; uno que podría
// tapar letras de un estudio pedido o una marca de selección sí. En vez de interpretar el texto libre de la primera lectura, se vuelve a mirar la
// imagen con una pregunta concreta por objeto, en dos lecturas independientes. Solo se acepta si AMBAS dicen, para TODOS los objetos, que
// lo oculto no puede ser un estudio pedido ni su marca (guion/viñeta/margen/espacio vacío, o el rótulo de filas con su casilla visible y vacía
// en un formulario de casillas), nombran el texto visible contiguo y no tienen otras dudas sobre la zona. Nunca se supone lo que hay debajo.

const hiddenCheckSchema = z.object({
  items: z.array(z.object({
    index: z.number().int(),
    couldHide: z.enum(["STUDY_TEXT", "MARK_OR_SELECTION", "ONLY_BULLET_MARGIN_OR_BLANK", "UNSELECTED_ROW_LABEL_ONLY"]),
    visibleNeighbor: z.string()
  })),
  otherDoubts: z.boolean(),
  reason: z.string()
});
export type HiddenCheck = z.infer<typeof hiddenCheckSchema>;

export interface HiddenRequest {
  instructions: string;
  variant: "A" | "B";
  hidden: string[];
  imageBase64: string;
  mimeType: string;
}

export function hiddenInstructions(variant: "A" | "B", hidden: string[]): string {
  // Las definiciones son las mismas en las dos lecturas; lo que cambia es el método (qué se mira primero) y el orden de presentación.
  // Se invierte solo el orden de las definiciones de couldHide: la regla general y las de cierre quedan fijas para no sesgar a una de las lecturas.
  const general = [
    "- Primero distingue QUÉ podría estar debajo: (a) letras o continuación del texto de un estudio PEDIDO, (b) la marca de selección o su casilla, (c) solo el rótulo de filas que NO están pedidas, (d) solo guion, viñeta, margen o vacío. Nunca supongas lo que hay debajo de un objeto: solo cuenta lo que puedes ver junto a él."
  ];
  const definitions = [
    "- couldHide = STUDY_TEXT si lo oculto podría contener letras, palabras o la continuación del nombre de un estudio que está pedido o cuya selección NO puedes comprobar, un pedido escrito a mano (no hay casillas), una cantidad o cualquier texto de la solicitud que podría ser un estudio.",
    "- couldHide = MARK_OR_SELECTION si podría contener una casilla, un óvalo, una marca de selección (X, check, círculo, subrayado, tachado, raya sobre el texto) o parte de ella, sin ver entera.",
    "- couldHide = UNSELECTED_ROW_LABEL_ONLY SOLO si se cumplen las TRES condiciones: (1) es un formulario impreso donde un estudio se pide con una marca DENTRO de su casilla, óvalo o círculo, y NO subrayando, rayando ni tachando el texto del rótulo; (2) lo oculto es únicamente texto del rótulo de filas cuya casilla u óvalo se ve ENTERO y VACÍO; (3) ninguna de esas filas muestra señal alguna de selección. Si un estudio puede pedirse subrayando, rayando o tachando el texto, o el pedido es manuscrito, NO uses este valor: elige STUDY_TEXT.",
    "- couldHide = ONLY_BULLET_MARGIN_OR_BLANK SOLO si lo único que podría haber debajo es el guion o la viñeta que antecede a una línea ya legible, un margen o espacio vacío, y el texto de esa línea se ve COMPLETO a su lado."
  ];
  const closing = [
    "- Ante la duda razonable sobre lo que hay debajo, elige STUDY_TEXT.",
    "- visibleNeighbor: el texto de la solicitud que SÍ se ve junto a lo oculto (la palabra o línea contigua), literal. Con UNSELECTED_ROW_LABEL_ONLY nombra el rótulo visible de la fila cuya casilla vacía ves. Si no hay ninguno, deja la cadena vacía.",
    "- otherDoubts: true si, SIN contar los objetos de la lista, aún hay algún motivo para dudar de que toda la lista de estudios esté completa y legible (filas cortadas por el borde, trazos borrados o ilegibles, texto que continúa fuera de la foto)."
  ];
  const method = variant === "A"
    ? "Método: recorre los objetos en orden y, para cada uno, mira qué filas, casillas y marcas toca."
    : "Método: primero mira las casillas y marcas de selección que quedan junto a cada objeto y después el texto que tapa; responde por cada objeto en orden.";
  return `
Una lectura previa indicó que estos objetos (dedos, sellos, dobleces, otras hojas) ocultan partes de la solicitud de estudios:
${hidden.map((item, index) => `${index}. ${item}`).join("\n")}
Mira la imagen y, para CADA objeto (con su índice), decide qué podría haber debajo de lo que tapa.
${method}
${[...general, ...(variant === "A" ? definitions : [...definitions].reverse()), ...closing].join("\n")}
Ignora el encabezado, los datos del paciente, las firmas y los sellos: solo importa la lista de estudios y sus marcas.
En reason explica en una frase qué ves junto a cada objeto.
`;
}

// Acepta solo si TODOS los objetos están respondidos como "no pueden ocultar un estudio pedido ni su marca" (guion/margen/vacío o, solo en un
// formulario de casillas, rótulo de filas con casilla vacía visible), con texto contiguo nombrado, y sin otras dudas.
export function hiddenCheckPassed(value: HiddenCheck, count: number, options: { allowUnselectedLabels?: boolean } = {}): { ok: boolean; notes: string[] } {
  const notes: string[] = [];
  for (let index = 0; index < count; index++) {
    const item = value.items.find((candidate) => candidate.index === index);
    if (!item) notes.push(`objeto ${index}: sin respuesta`);
    else if (item.couldHide === "STUDY_TEXT") notes.push(`objeto ${index}: podría ocultar texto de un estudio`);
    else if (item.couldHide === "MARK_OR_SELECTION") notes.push(`objeto ${index}: podría ocultar una marca de selección`);
    else if (item.couldHide === "UNSELECTED_ROW_LABEL_ONLY" && !options.allowUnselectedLabels) notes.push(`objeto ${index}: solo se acepta que tape rótulos sin marcar en un formulario de casillas`);
    else if (item.visibleNeighbor.trim() === "") notes.push(`objeto ${index}: no se nombró el texto visible contiguo`);
  }
  if (value.otherDoubts) notes.push("hay otras dudas sobre la zona de estudios");
  return { ok: notes.length === 0, notes };
}

// ───────────────────────────── contexto impreso ─────────────────────────────

export interface DocumentContext extends ShadowContext {
  // Declaraciones que no se pudieron aplicar (líneas que contradicen a otras) y líneas que solo vio una de las dos lecturas.
  conflicts: string[];
  unagreedLines: string[];
}

const SPECIMEN_TOKEN: Record<string, { value: string; token: string }> = {
  BLOOD: { value: "sangre", token: "sangre" },
  URINE: { value: "orina", token: "orina" },
  STOOL: { value: "heces", token: "heces" }
};
const COLLECTION_TOKEN: Record<string, { value: string; token: string }> = {
  H24: { value: "24h", token: "24h" },
  OCCASIONAL: { value: "ocasional", token: "ocasional" }
};

// Solo las líneas que AMBAS lecturas vieron. Una declaración (muestra / recolección) existe si ambas la atribuyen a la misma línea,
// la línea califica a todos los estudios y su texto la respalda ("sangre", "orina"... aparecen de verdad en la línea).
// Declaraciones distintas entre líneas => conflicto: el contexto no desambigua esa característica.
export function fuseContext(a: ContextLine[], b: ContextLine[]): DocumentContext {
  const keyOf = (line: ContextLine) => normalizeStudyKey(line.text).replace(/ /g, "");
  const bByKey = new Map(b.map((line) => [keyOf(line), line]));
  const lines: string[] = [];
  const unagreed: string[] = [];
  const specimens = new Set<string>();
  const collections = new Set<string>();
  const conflicts: string[] = [];
  const seen = new Set<string>();
  for (const lineA of a) {
    const key = keyOf(lineA);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    const lineB = bByKey.get(key);
    if (!lineB) { unagreed.push(lineA.text); continue; }
    lines.push(lineA.text);
    if (!(lineA.appliesToAllStudies && lineB.appliesToAllStudies)) continue;
    const tokens = new Set(identityTokens(lineA.text));
    if (lineA.declaresSpecimen === lineB.declaresSpecimen && SPECIMEN_TOKEN[lineA.declaresSpecimen] && tokens.has(SPECIMEN_TOKEN[lineA.declaresSpecimen]!.token)) {
      specimens.add(SPECIMEN_TOKEN[lineA.declaresSpecimen]!.value);
    }
    if (lineA.declaresCollection === lineB.declaresCollection && COLLECTION_TOKEN[lineA.declaresCollection] && tokens.has(COLLECTION_TOKEN[lineA.declaresCollection]!.token)) {
      collections.add(COLLECTION_TOKEN[lineA.declaresCollection]!.value);
    }
  }
  for (const line of b) if (!seen.has(keyOf(line)) && keyOf(line) !== "") { seen.add(keyOf(line)); unagreed.push(line.text); }
  const context: DocumentContext = { lines, conflicts, unagreedLines: unagreed };
  if (specimens.size === 1) context.muestra = [...specimens][0];
  else if (specimens.size > 1) conflicts.push(`muestras declaradas contradictorias: ${[...specimens].join(", ")}`);
  if (collections.size === 1) context.tiempo = [...collections][0];
  else if (collections.size > 1) conflicts.push(`recolecciones declaradas contradictorias: ${[...collections].join(", ")}`);
  return context;
}

// ───────────────────────────── señal fusionada ─────────────────────────────

export interface DocumentSignal {
  documentType: DocumentType;
  // true solo si AMBAS lecturas consideran completa la zona relevante (ver evaluateIntegrity).
  completeDocumentVisible: boolean;
  agreement: boolean;
  integrity: {
    problems: string[];
    irrelevantCrops: string[];
    studyRegion?: Region;
    // Bordes a los que se acercaba la zona y que la verificación enfocada confirmó completos.
    verifiedEdges?: string[];
    edgeNotes?: string[];
    // Objetos que ocultaban partes de la hoja y que la verificación enfocada confirmó que solo tapaban guiones, márgenes o espacio vacío.
    hiddenVerified?: boolean;
    hiddenNotes?: string[];
    // Tipos de los problemas que siguen vigentes (unión de las dos lecturas). Vacío si el documento está completo.
    kinds?: IntegrityKind[];
  };
  reasons: [string, string];
  context?: DocumentContext;
  // Función del documento (solicitud médica, derivación de muestra...). Ausente si nada la puso en duda.
  function?: DocumentFunctionInfo;
  // Cómo se ve la foto según las dos pasadas (orientación, legibilidad, desenfoque, luz). Ausente si alguna lectura no lo trae (sin evaluar).
  photo?: PhotoCondition;
}

const union = (a: Region, b: Region): Region => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) });

// Misma semántica que fuseIndependentReadings: tipo distinto -> UNKNOWN; completo solo si ambas lecturas lo ven completo.
export function fuseSignals(a: RawSignal, b: RawSignal, verifiedEdges: ReadonlySet<Edge> = new Set(), hiddenVerified = false): DocumentSignal {
  const agreement = a.documentType === b.documentType;
  const evalA = evaluateIntegrity(a, verifiedEdges, hiddenVerified);
  const evalB = evaluateIntegrity(b, verifiedEdges, hiddenVerified);
  const problems = [...evalA.problems.map((p) => `lectura A: ${p}`), ...evalB.problems.map((p) => `lectura B: ${p}`)];
  return {
    documentType: agreement ? a.documentType : "UNKNOWN",
    completeDocumentVisible: evalA.complete && evalB.complete,
    agreement,
    integrity: {
      problems,
      irrelevantCrops: [...new Set([...a.irrelevantCrops, ...b.irrelevantCrops])],
      studyRegion: validRegion(a.studyRegion) && validRegion(b.studyRegion) ? union(a.studyRegion, b.studyRegion) : undefined,
      verifiedEdges: [...verifiedEdges].map((edge) => EDGE_NAMES[edge]),
      hiddenVerified,
      kinds: [...new Set([...integrityKinds(a, verifiedEdges, hiddenVerified), ...integrityKinds(b, verifiedEdges, hiddenVerified)])]
    },
    reasons: [a.reason, b.reason],
    context: fuseContext(a.printedContext, b.printedContext),
    ...((photo) => (photo ? { photo } : {}))(fusePhotoCondition(a.photoCondition, b.photoCondition))
  };
}

export interface SignalRequest {
  instructions: string;
  // Contrato anterior a documentFunction (solo repeticiones sin gasto de lecturas ya guardadas).
  legacy?: boolean;
  variant: "A" | "B";
  imageBase64: string;
  mimeType: string;
}

export interface SignalDeps {
  complete: (request: SignalRequest) => Promise<{ value: unknown; usage?: AiUsage }>;
  // Verificación enfocada de bordes (solo se llama si la zona se acerca a un borde y no hay problemas duros).
  verifyEdges?: (request: EdgeRequest) => Promise<{ value: unknown; usage?: AiUsage }>;
  // Verificación enfocada de ocultamientos (solo si la única objeción son objetos que tapan partes de la hoja).
  verifyHidden?: (request: HiddenRequest) => Promise<{ value: unknown; usage?: AiUsage }>;
  // Comprobación enfocada de la FUNCIÓN del documento (solo si las lecturas vieron frases de derivación o rótulo de muestra).
  verifyFunction?: (request: FunctionRequest) => Promise<{ value: unknown; usage?: AiUsage }>;
  model: string;
  reasoning: string;
}

function params(model: string, reasoning: string, name: string, schema: Record<string, unknown>) {
  return {
    model,
    reasoning: { effort: reasoning as "low" | "medium" | "high" | "xhigh" | "max" },
    text: { format: { type: "json_schema" as const, name, strict: true, schema } }
  };
}
const signalParams = (model: string, reasoning: string, legacy = false) => params(model, reasoning, "document_integrity_signal", strictJsonSchema(legacy ? legacySignalSchema : signalSchema));
const edgeParams = (model: string, reasoning: string) => params(model, reasoning, "document_edge_verification", strictJsonSchema(edgeCheckSchema));
const hiddenParams = (model: string, reasoning: string) => params(model, reasoning, "document_hidden_verification", strictJsonSchema(hiddenCheckSchema));
const functionParams = (model: string, reasoning: string) => params(model, reasoning, "document_function_verification", strictJsonSchema(functionCheckSchema));

function defaultDeps(): SignalDeps {
  const model = process.env.OPENAI_READER_MODEL ?? "gpt-6.1-sol";
  const reasoning = process.env.OPENAI_DOCUMENT_REASONING ?? "medium";
  const call = async (p: ReturnType<typeof params>, text: string, imageBase64: string, mimeType: string) => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is required (define it in .env)");
    const client = new OpenAI({ apiKey });
    const response = await client.responses.create({
      ...p,
      input: [{
        role: "user",
        content: [
          { type: "input_text", text },
          { type: "input_image", image_url: `data:${mimeType};base64,${imageBase64}`, detail: "original" }
        ]
      }]
    });
    return { value: JSON.parse(response.output_text), usage: usageFromResponses(response.usage) };
  };
  return {
    model,
    reasoning,
    complete: (request) => call(signalParams(model, reasoning, request.legacy), request.instructions, request.imageBase64, request.mimeType),
    verifyEdges: (request) => call(edgeParams(model, reasoning), request.instructions, request.imageBase64, request.mimeType),
    verifyHidden: (request) => call(hiddenParams(model, reasoning), request.instructions, request.imageBase64, request.mimeType),
    verifyFunction: (request) => call(functionParams(model, reasoning), request.instructions, request.imageBase64, request.mimeType)
  };
}

export interface DocumentSignalResult {
  signal: DocumentSignal;
  // Las dos lecturas de primera pasada, tal como las devolvió el modelo (auditoría y simulaciones sin llamadas).
  raw?: [RawSignal, RawSignal];
  usage: AiUsage[];
  calls: number;
  cacheHits: number;
}

export async function readDocumentSignal(args: { imageBase64: string; mimeType: string; deps?: Partial<SignalDeps>; compat?: "legacy" }): Promise<DocumentSignalResult> {
  const legacy = args.compat === "legacy";
  const resolved = { ...defaultDeps(), ...args.deps };
  const usage: AiUsage[] = [];
  let calls = 0;
  let cacheHits = 0;
  const one = async (variant: "A" | "B"): Promise<RawSignal> => {
    const instructions = documentInstructions(variant, { legacy });
    let called = false;
    const value = await cachedAiCall({
      label: "openai-document-signal",
      provider: "openai",
      model: resolved.model,
      imageBase64: args.imageBase64,
      config: { prompt: instructions, mimeType: args.mimeType, params: signalParams(resolved.model, resolved.reasoning, legacy) },
      parse: (raw) => (legacy ? legacySignalSchema : signalReadSchema).parse(raw) as RawSignal,
      call: async () => {
        called = true;
        const response = await resolved.complete({ instructions, variant, imageBase64: args.imageBase64, mimeType: args.mimeType, legacy });
        if (response.usage) usage.push(response.usage);
        return { value: (legacy ? legacySignalSchema : signalReadSchema).parse(response.value) as RawSignal, usage: response.usage };
      }
    });
    if (called) calls++;
    else cacheHits++;
    return value;
  };
  const [a, b] = await Promise.all([one("A"), one("B")]);

  const baseRelevantType = a.documentType === b.documentType && (a.documentType === "TEXT_EXPLICIT_REQUEST" || a.documentType === "MARK_DEPENDENT_FORM" || a.documentType === "HANDWRITTEN_REQUEST");

  // FUNCIÓN del documento. El formato (manuscrito, casillas) dice cómo se escribe, no para qué sirve: una tarjeta de derivación de una muestra
  // ya tomada puede estar escrita igual que una receta. Si CUALQUIERA de las lecturas extrajo frases de derivación o rótulo de muestra, se
  // comprueba la imagen con dos lecturas independientes; sin verificador, con error o con discrepancia falla cerrado.
  //  1. Las dos lecturas ya clasifican la función (documentFunction): ambas solicitud -> sigue; ambas "no es solicitud" -> NON_QUOTABLE; cualquier
  //     otra combinación (una dice solicitud y la otra no, o dudan) -> UNCLEAR, sin más llamadas. No depende de palabras clave.
  //  2. Si las lecturas son anteriores al campo (no lo traen), o si ambas dicen "solicitud" pero extrajeron una frase explícita de derivación o rótulo,
  //     se comprueba la imagen con dos lecturas más (señales por palabras clave y objetos). Cualquier fallo de esa comprobación bloquea.
  const textSources = [...a.printedContext, ...b.printedContext].map((line) => line.text).concat(a.irrelevantCrops, b.irrelevantCrops, a.rowsHiddenByObjects, b.rowsHiddenByObjects, [a.reason, b.reason]);
  const hasReadings = a.documentFunction !== undefined && b.documentFunction !== undefined;
  const readingsVerdict = hasReadings ? fuseKinds(a.documentFunction!, b.documentFunction!) : undefined;
  const cues = derivationCues(textSources, { objects: !hasReadings });
  let functionInfo: DocumentFunctionInfo | undefined;
  if (baseRelevantType && hasReadings) {
    functionInfo = {
      cues,
      verdict: readingsVerdict!,
      kinds: [a.documentFunction!, b.documentFunction!],
      notes: [`lectura A: ${a.documentFunction} (${(a.functionEvidence ?? []).join("; ")})`, `lectura B: ${b.documentFunction} (${(b.functionEvidence ?? []).join("; ")})`],
      source: "readings"
    };
  }
  const needsVerification = baseRelevantType && cues.length > 0 && (!hasReadings || readingsVerdict === "REQUEST");
  if (needsVerification) {
    const readingNotes = functionInfo?.notes ?? [];
    functionInfo = { cues, verdict: "UNAVAILABLE", kinds: [], notes: [...readingNotes], source: "verification" };
    if (!resolved.verifyFunction) functionInfo.notes.push("no hay verificador de la función del documento");
    else {
      const verifyFunction = resolved.verifyFunction;
      const verifyOne = async (variant: "A" | "B") => {
        const instructions = functionInstructions(variant, cues);
        let called = false;
        const value = await cachedAiCall({
          label: "openai-document-function",
          provider: "openai",
          model: resolved.model,
          imageBase64: args.imageBase64,
          config: { prompt: instructions, mimeType: args.mimeType, params: functionParams(resolved.model, resolved.reasoning) },
          parse: (raw) => functionCheckSchema.parse(raw),
          call: async () => {
            called = true;
            const response = await verifyFunction({ instructions, variant, imageBase64: args.imageBase64, mimeType: args.mimeType });
            if (response.usage) usage.push(response.usage);
            return { value: functionCheckSchema.parse(response.value), usage: response.usage };
          }
        });
        if (called) calls++;
        else cacheHits++;
        return value;
      };
      try {
        const [fa, fb] = await Promise.all([verifyOne("A"), verifyOne("B")]);
        const fused = fuseFunction(fa, fb);
        functionInfo = { cues, verdict: fused.verdict, kinds: fused.kinds, notes: [...readingNotes, ...fused.notes], source: "verification" };
      } catch (error) {
        functionInfo.notes.push(`verificación de la función no disponible: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const functionBlocked = functionInfo !== undefined && functionInfo.verdict !== "REQUEST";
  // Lo que ya se sabe que no es una solicitud cotizable no gasta verificaciones visuales posteriores.
  const relevantType = baseRelevantType && !functionBlocked;

  // Verificación de ocultamientos: solo si la ÚNICA objeción son objetos que tapan partes de la hoja (sin cortes por el borde, trazos
  // borrados ni caja inválida) y la duda de cada lectura sobre la zona está explicada por esos objetos. Cualquier fallo o duda mantiene el bloqueo.
  const hiddenList = [...new Map([...a.rowsHiddenByObjects, ...b.rowsHiddenByObjects].map((item) => [normalizeStudyKey(item), item])).values()];
  const explainable = (raw: RawSignal) =>
    raw.rowsCutByImageEdge.length === 0 && !illegible(raw) && validRegion(raw.studyRegion) && (raw.studyRegionComplete || raw.rowsHiddenByObjects.length > 0);
  let hiddenVerified = false;
  const hiddenNotes: string[] = [];
  if (hiddenList.length > 0 && relevantType && explainable(a) && explainable(b) && resolved.verifyHidden) {
    const verifyHidden = resolved.verifyHidden;
    const verifyOne = async (variant: "A" | "B") => {
      const instructions = hiddenInstructions(variant, hiddenList);
      let called = false;
      const value = await cachedAiCall({
        label: "openai-document-hidden",
        provider: "openai",
        model: resolved.model,
        imageBase64: args.imageBase64,
        config: { prompt: instructions, mimeType: args.mimeType, params: hiddenParams(resolved.model, resolved.reasoning) },
        parse: (raw) => hiddenCheckSchema.parse(raw),
        call: async () => {
          called = true;
          const response = await verifyHidden({ instructions, variant, hidden: hiddenList, imageBase64: args.imageBase64, mimeType: args.mimeType });
          if (response.usage) usage.push(response.usage);
          return { value: hiddenCheckSchema.parse(response.value), usage: response.usage };
        }
      });
      if (called) calls++;
      else cacheHits++;
      return value;
    };
    try {
      const [ha, hb] = await Promise.all([verifyOne("A"), verifyOne("B")]);
      // Rótulos sin marcar solo se aceptan en formularios de casillas; un pedido manuscrito o impreso en texto no tiene casillas que comprobar.
      const options = { allowUnselectedLabels: a.documentType === "MARK_DEPENDENT_FORM" && b.documentType === "MARK_DEPENDENT_FORM" };
      const resultA = hiddenCheckPassed(ha, hiddenList.length, options);
      const resultB = hiddenCheckPassed(hb, hiddenList.length, options);
      hiddenNotes.push(...resultA.notes.map((note) => `verificación A: ${note}`), ...resultB.notes.map((note) => `verificación B: ${note}`));
      hiddenVerified = resultA.ok && resultB.ok;
    } catch (error) {
      hiddenNotes.push(`verificación de ocultamientos no disponible: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Verificación de bordes: solo si la ÚNICA objeción es la proximidad al borde (sin cortes, ocultamientos ni dudas del modelo) y es una
  // solicitud que podría llegar a AUTO. Cualquier fallo o duda deja el borde sin verificar, y entonces bloquea.
  const touched = [...new Set([...touchedEdges(a.studyRegion), ...touchedEdges(b.studyRegion)])];
  const onlyProximity = hardProblems(a, hiddenVerified).length === 0 && hardProblems(b, hiddenVerified).length === 0;
  let verified = new Set<Edge>();
  const edgeNotes: string[] = [];
  if (touched.length > 0 && relevantType && onlyProximity && resolved.verifyEdges) {
    const verifyEdges = resolved.verifyEdges;
    const verifyOne = async (variant: "A" | "B") => {
      const instructions = edgeInstructions(variant, touched);
      let called = false;
      const value = await cachedAiCall({
        label: "openai-document-edges",
        provider: "openai",
        model: resolved.model,
        imageBase64: args.imageBase64,
        config: { prompt: instructions, mimeType: args.mimeType, params: edgeParams(resolved.model, resolved.reasoning) },
        parse: (raw) => edgeCheckSchema.parse(raw),
        call: async () => {
          called = true;
          const response = await verifyEdges({ instructions, variant, edges: touched, imageBase64: args.imageBase64, mimeType: args.mimeType });
          if (response.usage) usage.push(response.usage);
          return { value: edgeCheckSchema.parse(response.value), usage: response.usage };
        }
      });
      if (called) calls++;
      else cacheHits++;
      return value;
    };
    try {
      const [ea, eb] = await Promise.all([verifyOne("A"), verifyOne("B")]);
      const resultA = edgeCheckPassed(ea, touched);
      const resultB = edgeCheckPassed(eb, touched);
      edgeNotes.push(...resultA.notes.map((note) => `verificación A: ${note}`), ...resultB.notes.map((note) => `verificación B: ${note}`));
      if (resultA.ok && resultB.ok) verified = new Set(touched);
    } catch (error) {
      edgeNotes.push(`verificación de borde no disponible: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const signal = fuseSignals(a, b, verified, hiddenVerified);
  if (functionInfo) {
    signal.function = functionInfo;
    // NON_QUOTABLE -> NOT_A_REQUEST; discrepancia, duda o sin verificación -> UNKNOWN (ambos detienen toda la receta en el flujo existente).
    if (functionInfo.verdict === "NON_QUOTABLE") signal.documentType = "NOT_A_REQUEST";
    else if (functionInfo.verdict !== "REQUEST") signal.documentType = "UNKNOWN";
  }
  signal.integrity.edgeNotes = edgeNotes;
  signal.integrity.hiddenNotes = hiddenNotes;
  return { signal, raw: [a, b], usage, calls, cacheHits };
}
