import type { AnalysisResult } from "./analyze.js";
import type { DoubtDecision, DoubtResolver } from "./medical-reasoning.js";
import { buildPublicQuote, type PublicQuote } from "./partial-auto.js";
import { doubtfulLinesFromAnalysis, unlistedStudiesFromAnalysis } from "./quote-options.js";
import type { CatalogStudy } from "./types.js";

// LO QUE UNA FOTO DE RECETA DICE, decidido en UN solo lugar para WhatsApp (src/whatsapp-quote.ts, imageProducer) y para el cotizador web de los médicos (src/web-photo.ts). Foto = texto = mismas reglas:
// cada canal solo cambia CÓMO lo muestra (un mensaje de chat o una lista en pantalla). Si una regla cambia aquí, cambia en los dos; tests/photo-reading-parity.test.ts compara los dos caminos.
//
// Dos pasos:
//   1. reasonAboutPhoto (async): el razonamiento médico (apagado por defecto; «on»: elige entre las opciones dudosas, «shadow»: solo registra). Nunca lanza.
//   2. readPhoto (sin red): qué se cotiza, qué se ofrece para confirmar y qué se nombra como ausente del catálogo.

export const REQUEST_DOCUMENT_TYPES: ReadonlySet<string> = new Set(["TEXT_EXPLICIT_REQUEST", "MARK_DEPENDENT_FORM", "HANDWRITTEN_REQUEST"]);

type QuotedLine = { id: string; code?: string | null; name: string; priceBs: number };

export interface PhotoReasoning {
  reasoned: DoubtDecision[];
  // Los estudios de las líneas que el razonamiento decidió (ya no se ofrecen como duda).
  decidedIds: ReadonlySet<string>;
  // Cuántas líneas de la receta decidió el razonamiento.
  decidedLines: number;
  allDoubtsDecided: boolean;
  // Lo elegido por el razonamiento que no estaba ya leído (precio del catálogo).
  chosenStudies: CatalogStudy[];
}

export const NO_REASONING: PhotoReasoning = { reasoned: [], decidedIds: new Set(), decidedLines: 0, allDoubtsDecided: false, chosenStudies: [] };

const effectiveLinesOf = (analysis: AnalysisResult): QuotedLine[] => (analysis.captionQuote?.lines ?? analysis.internal?.quoted?.lines ?? analysis.quote?.lines ?? []) as QuotedLine[];
const isRequestLike = (analysis: AnalysisResult): boolean => REQUEST_DOCUMENT_TYPES.has(analysis.internal?.document?.type as string) && !(analysis.reasons ?? []).includes("not_a_request");

// RAZONAMIENTO MÉDICO antes de preguntar (dueño, 06-dic; src/medical-reasoning.ts): las líneas de la receta que quedaron en duda ENTRE opciones del catálogo (no las que dependen de un dato del paciente) se le
// pasan con toda la receta y el pie de foto. En «on», lo que elige se cotiza (suma al total) con una nota de qué se eligió; en «shadow» solo se registra. Si no decide, todo sigue como si no existiera.
export async function reasonAboutPhoto(analysis: AnalysisResult, catalog: readonly CatalogStudy[], options: { resolver?: DoubtResolver; caption?: string } = {}): Promise<PhotoReasoning> {
  const resolver = options.resolver;
  if (!resolver || !isRequestLike(analysis)) return NO_REASONING;
  const lines = effectiveLinesOf(analysis);
  const readIds = lines.map((line) => line.id);
  const doubtfulLines = doubtfulLinesFromAnalysis(analysis, catalog as CatalogStudy[]).filter((line) => !line.asksPatient);
  const groups = doubtfulLines.map((line) => ({ label: line.text, candidates: line.studies.filter((study) => !readIds.includes(study.id)) }));
  if (groups.length === 0) return NO_REASONING;
  const context = [...(options.caption ? [`Pie de foto: ${options.caption}`] : []), ...(analysis.matches ?? []).map((match) => `Línea de la receta: ${match.matchedText}`)];
  const decisions = await resolver.resolve({ context, quoted: lines.map((line) => line.name), groups, source: "PHOTO" });
  const reasoned = resolver.mode === "on" ? decisions : [];
  const decidedIds = new Set<string>();
  let decidedLines = 0;
  for (const group of groups) {
    if (!reasoned.some((decision) => decision.chosen.length > 0 && decision.chosen.every((study) => group.candidates.some((candidate) => candidate.id === study.id)))) continue;
    decidedLines++;
    for (const study of group.candidates) decidedIds.add(study.id);
  }
  const allDoubtsDecided = decidedLines > 0 && decidedLines === (analysis.internal?.pending?.length ?? 0);
  const chosenStudies = [...new Map(reasoned.flatMap((decision) => decision.chosen).filter((study) => !readIds.includes(study.id)).map((study) => [study.id, study])).values()];
  return { reasoned, decidedIds, decidedLines, allDoubtsDecided, chosenStudies };
}

export interface PhotoRead {
  // Lo leído con certeza (líneas de la cotización del motor), con su precio del catálogo. El canal decide cómo mostrarlas.
  readLines: QuotedLine[];
  readIds: string[];
  // La cotización pública del motor SOLO si el motor la aceptó (hay cotización y no es revisión humana); si no, undefined. WhatsApp la envía; la web usa sus estudios mostrados.
  acceptedQuote: PublicQuote | undefined;
  // Lo que el razonamiento eligió y se suma a lo cotizado: con cotización aceptada, o sin ella cuando la receta se puede aclarar. Vacío si no hay razonamiento «on».
  chosenQuoted: CatalogStudy[];
  // Estudios que la receta parece pedir pero no se pudieron confirmar y el catálogo sí tiene: se ofrecen (nunca suman al total). Ya sin lo leído ni lo decidido por el razonamiento.
  offered: CatalogStudy[];
  // Parte de `offered` que vino de la verificación de estudios (desacuerdos entre lectores sin resolver, o el pie de foto).
  confirmationIds: ReadonlySet<string>;
  // Lo que la receta pide con claridad y el catálogo no tiene (solo con cotización aceptada).
  unlisted: string[];
  looksLikeRequest: boolean;
  notARequest: boolean;
  // Una receta sin ninguna cotización aceptada todavía se puede aclarar con el paciente o el médico (hay algo que confirmar).
  canClarify: boolean;
}

const active = (study: CatalogStudy): boolean => study.active;
const uniqueById = (studies: readonly CatalogStudy[]): CatalogStudy[] => [...new Map(studies.map((study) => [study.id, study])).values()];

// Decide qué se cotiza y qué se ofrece. Mismas reglas que respondía imageProducer antes de esta función (se movieron aquí sin cambiar su resultado). Nunca lanza con un análisis incompleto.
export function readPhoto(analysis: AnalysisResult, catalog: readonly CatalogStudy[], reasoning: PhotoReasoning = NO_REASONING): PhotoRead {
  const readLines = effectiveLinesOf(analysis);
  const readIds = readLines.map((line) => line.id);
  const effectiveQuote = analysis.captionQuote ? buildPublicQuote(readLines) : analysis.publicQuote;
  const accepted = Boolean(effectiveQuote) && (Boolean(analysis.captionQuote) || analysis.outcome !== "HUMAN_REVIEW");
  const docType = analysis.internal?.document?.type;
  const looksLikeRequest = docType !== undefined && REQUEST_DOCUMENT_TYPES.has(docType);
  const reasons = analysis.reasons ?? [];
  const notARequest = reasons.includes("not_a_request");
  const canClarify = looksLikeRequest && !notARequest && !reasons.includes("handwritten_out_of_scope") && !reasons.includes("document_type_uncertain") &&
    (analysis.internal?.recipeStops ?? []).every((stop) => stop === "no_requested_studies");
  // Todas las dudas con opciones del catálogo (sin tope: el que se muestre lo pone cada canal).
  const doubtful = uniqueById(doubtfulLinesFromAnalysis(analysis, catalog as CatalogStudy[]).flatMap((line) => line.studies));
  const { decidedIds, chosenStudies } = reasoning;

  let offered: CatalogStudy[];
  let confirmationIds: ReadonlySet<string>;
  if (accepted) {
    // Con cotización: las dudas y los estudios por confirmar, sin lo ya leído ni lo decidido.
    const wanted = new Set(analysis.confirmationStudyIds ?? []);
    confirmationIds = wanted;
    offered = uniqueById([...doubtful, ...catalog.filter((study) => active(study) && wanted.has(study.id))]).filter((study) => !readIds.includes(study.id) && !decidedIds.has(study.id));
  } else {
    // Sin cotización: solo si la imagen parece una solicitud de estudios.
    const possible = looksLikeRequest && !notARequest ? doubtful : [];
    confirmationIds = new Set(canClarify ? analysis.confirmationStudyIds ?? [] : []);
    const confirmation = catalog.filter((study) => active(study) && confirmationIds.has(study.id));
    offered = chosenStudies.length > 0 && canClarify ? possible.filter((study) => !decidedIds.has(study.id)) : possible.length > 0 ? possible : confirmation;
  }

  return {
    readLines,
    readIds,
    acceptedQuote: accepted ? effectiveQuote : undefined,
    chosenQuoted: accepted || canClarify ? chosenStudies : [],
    offered,
    confirmationIds,
    unlisted: accepted ? unlistedStudiesFromAnalysis(analysis) : [],
    looksLikeRequest,
    notARequest,
    canClarify
  };
}
