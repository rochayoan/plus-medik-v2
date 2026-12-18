import { readImageWithGemini, readImageWithOpenAI, type SimpleReading } from "./ai.js";
import { ExactAliasCatalogResolver, uniqueMatchedStudies } from "./catalog.js";
import { askGroupFor, decideFromReading, mentionsOtherSample, textDecisionFor, textRulesDecide, typoSuggestions, variantBase } from "./study-choice.js";
import { buildSimpleConsensus, isTruncationOf, normalizeStudyKey, normalizeVisibleKey, sameVisibleText, type SimpleConsensus, type SimpleStudy } from "./consensus.js";
import { collapseExplicitPackages, droppedLineItemDetails, inheritAnalyteFromLine, heldPackageGroups, lineKeyOf, lineServiceGap, lineIsotopeReadersDisagree, reliableLineText, splitGroupedStudies, withoutSelectionX } from "./line-groups.js";
import { activeCatalog, GENERIC_PROFILE_WORDS, identityTokens, isPackageComponent, qualifiersOf, shadowMatch, type Outcome, type ShadowBatch, type ShadowQuery, type Support } from "./catalog-shadow.js";
import type { AiUsage } from "./cache.js";
import { photoConditionHints, photoQualityOf, readingHints, type PhotoCondition, type PhotoQuality } from "./photo-quality.js";
import { readDocumentSignal, type DocumentSignal } from "./document-signal.js";
import type { DocumentFunctionInfo } from "./document-function.js";
import { judgeDisputesWithOpenAI, type ResolvedStudy, type SimpleJudgement } from "./judge.js";
import { evaluatePartial, linesOf, studyKeyOf, type InternalRecord, type PublicQuote, type QuoteOutcome } from "./partial-auto.js";
import { verifyStudyImpact, type ImpactStudy, type StudyImpactResult } from "./study-impact.js";
import {
  resolveCatalogSemantically,
  type SemanticBatchResult,
  type SemanticConfidence,
  type SemanticItemResult,
  type SemanticResolution
} from "./catalog-semantic-resolver.js";
import type { CatalogResolution, CatalogStudy, StudyObservation } from "./types.js";
import { splitStudyMentions } from "./study-mentions.js";

export type VisualSource = "agreed" | "judge_confirmed";

export interface FinalVisualStudy extends SimpleStudy {
  source: VisualSource;
  // Solo si la certeza la fijó la resolución de una disputa de certeza (ver judgeResolvedConfidence): qué se hizo y por qué.
  confidenceNote?: string;
  // Texto completo de la línea donde aparece el estudio, solo si las dos lecturas coinciden en él (ver line-groups.ts).
  lineText?: string;
  // Si la línea es un paquete aprobado y las filas leídas no lo reconstruyen sin ambigüedad: qué pasó (el estudio queda pendiente).
  lineProblem?: string;
  // Los lectores vieron diferentes isotipos en el contexto original de la MISMA fila.
  lineVariantMismatch?: boolean;
  // Si varias filas de una línea se reunieron en el paquete aprobado que la línea nombra: los textos originales.
  collapsedFrom?: string[];
  // Si el texto era solo una variante ("IgG") y heredó el analito de otra fila de su misma línea: el texto original.
  inheritedFrom?: string;
  // Si el lector devolvió varios estudios en un solo texto («Glucosa e insulina postprandial») y se separaron (line-groups.ts): el texto original.
  splitFrom?: string;
  // Las lecturas ORIGINALES de los dos lectores (texto literal de cada uno) de cada fila que aporta este estudio: una pareja si es una fila, varias si
  // varias filas se reunieron en un paquete. Sobrevive a la reconstrucción (herencia de analito, paquete) para comprobar siempre lo que cada modelo leyó.
  readerPairs?: Array<{ a: string; b: string }>;
}

// ¿Difieren las lecturas ORIGINALES de los dos lectores? Nunca se busca por el texto reconstruido: cada estudio lleva sus propias parejas de lecturas.
//  - Estudio sin reconstruir (acordado): bloquea si los lectores difieren en una variante explícita.
//  - Estudio RECONSTRUIDO (herencia o paquete): la correspondencia con lo que cada modelo leyó debe ser inequívoca. Bloquea si falta alguna pareja,
//    si los lectores no leyeron el MISMO texto visible en alguna fila o si difieren en una variante. Lo que no puede verificarse queda en revisión.
export function readersDisagree(study: FinalVisualStudy): boolean {
  const pairs = study.readerPairs ?? [];
  if (study.inheritedFrom !== undefined || study.collapsedFrom !== undefined) {
    const expected = study.collapsedFrom?.length ?? 1;
    if (pairs.length !== expected) return true;
    return pairs.some((pair) => !sameVisibleText(withoutSelectionX(pair.a), withoutSelectionX(pair.b)) || !sameVariants(pair.a, pair.b));
  }
  return study.source === "agreed" && pairs.some((pair) => !sameVariants(pair.a, pair.b));
}

export interface CatalogCandidate {
  id: string;
  code: string | null;
  name: string;
  priceBs: number;
}

export interface StudyMatch {
  visual: FinalVisualStudy;
  // El input de matching es SIEMPRE literalText.
  matchedText: string;
  // MODEL_SUGGESTED: el matcher exacto no encontró nada y el modelo sugirió un estudio (nunca produce AUTO).
  // SEMANTIC_CANDIDATE: solo con la integración semántica principal; GPT verificado eligió un estudio que el matcher exacto no resolvió
  // (candidato a AUTO, todavía sin autorización de facturación).
  status: CatalogResolution["status"] | "MODEL_SUGGESTED" | "SEMANTIC_CANDIDATE";
  study?: CatalogCandidate;
  // Compuesto explícito verificado (SEMANTIC_CANDIDATE): un estudio por componente, con su UUID y precio del catálogo.
  components?: Array<CatalogCandidate & { fragment: string }>;
  candidates?: CatalogCandidate[];
  // Resultado de la segunda capa (solo para textos que el matcher exacto dejó UNMATCHED).
  semanticResolution?: SemanticResolution;
  semanticNote?: string;
  // Solo diagnóstico: qué pasaría con normalizedName. Nunca influye en la decisión ni en la cotización.
  diagnosticNormalizedName: { text: string; status: CatalogResolution["status"] };
  semanticPrimary?: SemanticPrimaryMatch;
  // Este texto es un comienzo truncado de otro estudio final de la misma receta (se indica el texto completo).
  partialTranscriptionOf?: string;
}

// Contraste entre el resolvedor semántico principal (GPT + verificador, catálogo completo) y el matcher exacto/alias.
// SEMANTIC_COMPOSITE: el texto nombra explícitamente varios estudios y cada componente quedó verificado (candidato, sin autorizar).
// LAB_RULE: el texto se leyó con certeza y el catálogo tiene varias versiones (o es un nombre de grupo); se eligió con las reglas del laboratorio (study-choice.ts), las mismas de la cotización por texto.
export type SemanticContrast = "CONFIRMS_EXACT" | "SEMANTIC_ONLY" | "SEMANTIC_COMPOSITE" | "LAB_RULE" | "CONTRADICTS_EXACT" | "NO_SEMANTIC_MATCH" | "UNAVAILABLE";

// Un compuesto explícito se descompone en estudios individuales solo si son pocos y el texto no es un perfil/panel genérico.
export const MAX_COMPOSITE_COMPONENTS = 4;

export interface SemanticPrimaryMatch {
  kind: Outcome["kind"] | "UNAVAILABLE";
  // Las dos pasadas independientes coincidieron.
  agreement: boolean;
  studyIds: string[];
  support?: Support;
  // Solo en compuestos explícitos: el fragmento del texto que nombra cada componente.
  components?: Array<{ studyId: string; fragment: string; support: Support }>;
  contrast: SemanticContrast;
  reading: string;
  reason: string;
}

export type AnalysisReason =
  | "handwritten_out_of_scope"
  | "not_a_request"
  | "document_type_uncertain"
  | "document_not_complete"
  | "visual_disputes_unresolved"
  | "visual_partial_transcription"
  | "line_readers_isotype_mismatch"
  | "no_requested_studies"
  | "non_high_certainty_study"
  | "catalog_unmatched"
  | "catalog_ambiguous"
  | "catalog_model_suggested"
  // Integración semántica principal (bandera CATALOG_SEMANTIC_PRIMARY).
  | "semantic_unavailable"
  | "semantic_ambiguous"
  | "semantic_no_match"
  | "semantic_composite_requires_policy"
  | "semantic_rejected_by_verifier"
  | "semantic_passes_disagree"
  | "semantic_contradicts_exact"
  | "semantic_auto_not_enabled"
  | "catalog_price_invalid"
  // Solo en las decisiones por estudio del AUTO parcial (CATALOG_PARTIAL_AUTO).
  | "readers_variant_mismatch"
  | "package_component_overlap"
  | "package_alternative_unresolved"
  | "package_line_unreconstructable"
  | "line_item_unrepresented"
  | "line_service_not_covered"
  | "document_impact_unverified"
  | "document_may_alter_study"
  | "document_study_not_fully_visible"
  | "document_context_unverified";

// Por qué una línea entró en la cotización (solo con la integración semántica principal): auditoría, no afecta al cobro.
export type QuoteBasis = "EXACT_CONFIRMED" | "SEMANTIC" | "COMPOSITE_COMPONENT" | "LAB_RULE";

export interface AnalysisQuote {
  lines: CatalogCandidate[];
  totalBs: number;
  tariff: "PACIENTE";
  audit?: Array<{ id: string; basis: QuoteBasis[]; texts: string[] }>;
}

// Señal de documento que usa la decisión (mismas reglas que src/safety.ts). Sin señal: fail closed.
export interface DocumentGate {
  documentType: DocumentSignal["documentType"];
  completeDocumentVisible: boolean;
  agreement?: boolean;
  // Por qué la zona de estudios no pudo comprobarse completa (vacío si lo está) y qué recortes irrelevantes se ignoraron.
  integrityProblems?: string[];
  irrelevantCrops?: string[];
  // Bordes a los que se acercaba la zona de estudios y que la verificación enfocada confirmó completos (no bloquean).
  verifiedEdges?: string[];
  edgeNotes?: string[];
  // Objetos que tapaban partes de la hoja y que la verificación enfocada confirmó que solo ocultaban guiones, márgenes o espacio vacío.
  hiddenVerified?: boolean;
  hiddenNotes?: string[];
  // Tipo de cada problema de integridad vigente (ver IntegrityKind). Sin él, la zona queda sin tipificar (UNTYPED) y cada estudio exige verificación.
  integrityKinds?: string[];
  // Función del documento comprobada (derivación de muestra, rótulo...): solo si las lecturas vieron frases que la pusieron en duda.
  function?: DocumentFunctionInfo;
  // Contexto impreso que se entregó al resolvedor semántico (solo lo que ambas lecturas coincidieron en ver).
  context?: { lines: string[]; muestra?: string; tiempo?: string; conflicts: string[] };
  // Cómo se ve la foto según la señal del documento (orientación, legibilidad, desenfoque, luz). Ausente: sin evaluar.
  photo?: PhotoCondition;
}

export interface AnalysisResult {
  decision: "AUTO_SAFE" | "HUMAN_REVIEW";
  reasons: AnalysisReason[];
  document?: DocumentGate;
  finalVisualStudies: FinalVisualStudy[];
  disputes: Array<{ key: string; reason: string }>;
  // Disputas de pura certeza que se acordaron sin juez (mismo texto, misma línea): auditoría.
  certaintySettled?: Array<{ key: string; note: string }>;
  // Condiciones de la foto leídas de sus metadatos (orientación, espejo, resolución): auditoría. Solo generan avisos a lectores y juez.
  photo?: PhotoQuality;
  judgeResolved: Array<{ key: string; verdict: "confirmed" | "rejected"; reason: string }>;
  unresolvedDisputes: Array<{ key: string; reason: string }>;
  // Solo para solicitar confirmación: nunca interviene en el consenso ni en el AUTO.
  confirmationStudyIds?: string[];
  // Cotización de una lista escrita por el paciente (fuente distinta de la evidencia visual).
  captionQuote?: AnalysisQuote & { captionStudyIds: string[] };
  matches: StudyMatch[];
  // Resumen de lo que no se pudo resolver; el detalle completo está en matches.
  unmatched: string[];
  ambiguous: Array<{ literalText: string; candidates: CatalogCandidate[] }>;
  // Sugerencias del modelo (requieren revisión humana; nunca entran a una cotización AUTO).
  modelSuggested: Array<{ literalText: string; study: CatalogCandidate; confidence: SemanticConfidence; reason: string }>;
  semantic?: Pick<SemanticBatchResult, "model" | "reasoning" | "calledModel" | "cacheHit" | "usage" | "candidatesSentToModel">;
  // Solo con la integración semántica principal activa. `decision` sigue siendo la de producción (más estricta, con el contraste exacto);
  // autoCandidate registra qué pasaría si los MATCH semánticos fueran facturables, sin autorizarlo.
  semanticPrimary?: {
    // true si los MATCH semánticos verificados pueden ser facturables (CATALOG_SEMANTIC_AUTO); false: solo candidatos.
    autoEnabled: boolean;
    model: string;
    reasoning: string;
    catalogSize: number;
    calls: number;
    cacheHits: number;
    usage: AiUsage[];
    error?: string;
    autoCandidate: { decision: "AUTO_SAFE" | "HUMAN_REVIEW"; reasons: AnalysisReason[]; quote?: AnalysisQuote };
  };
  // Solo con CATALOG_HANDWRITTEN_AUTO=shadow y un pedido manuscrito: qué pasaría si los manuscritos legibles pudieran ser AUTO. NUNCA cambia
  // `decision` (el manuscrito sigue en HUMAN_REVIEW con handwritten_out_of_scope) ni produce una cotización real.
  handwrittenShadow?: {
    eligible: boolean;
    blockers: string[];
    simulatedDecision: "AUTO_SAFE" | "HUMAN_REVIEW";
    quote?: AnalysisQuote;
  };
  // AUTO PARCIAL (solo con CATALOG_PARTIAL_AUTO=on; los campos heredados decision/reasons/quote no cambian de significado: AUTO_SAFE y `quote`
  // existen únicamente cuando TODA la receta quedó cotizada).
  //   outcome      AUTO_COMPLETE | AUTO_PARTIAL | HUMAN_REVIEW
  //   publicQuote  LO ÚNICO que ve el paciente (estudios cotizados, precios e importe de esos estudios). Nunca contiene estados ni pendientes.
  //   internal     registro para el CRM: decisiones por estudio, pendientes, bloqueos, problemas del documento, UUID y auditoría.
  outcome?: QuoteOutcome;
  publicQuote?: PublicQuote;
  internal?: InternalRecord;
  quote?: AnalysisQuote;
}

// off: un pedido manuscrito va siempre a revisión humana (handwritten_out_of_scope).
// shadow: además evalúa y reporta (sin autorizar nada) si un manuscrito legible sería AUTO bajo criterios estrictos.
// on: el manuscrito deja de bloquearse por serlo y se rige por los MISMOS requisitos que un pedido impreso (lectura confiable, consenso,
//     variantes claras, matching verificado y precios del catálogo). Apagado por defecto hasta validar el comportamiento.
export type HandwrittenAutoMode = "off" | "shadow" | "on";

export function handwrittenAutoMode(env: NodeJS.ProcessEnv = process.env): HandwrittenAutoMode {
  const value = env.CATALOG_HANDWRITTEN_AUTO?.trim().toLowerCase();
  return value === "shadow" || value === "on" ? value : "off";
}

// Bandera del AUTO parcial (decisiones por estudio, salida pública y registro interno). Apagada por defecto.
export function partialAutoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CATALOG_PARTIAL_AUTO?.trim().toLowerCase() === "on";
}

// Mismas variantes explícitas (isotipo, libre/total, cualitativo, método, población, muestra, seriado/simple, 24 h...) en dos transcripciones.
function sameVariants(a: string, b: string): boolean {
  const qa = qualifiersOf(identityTokens(a));
  const qb = qualifiersOf(identityTokens(b));
  return (Object.keys(qa) as Array<keyof typeof qa>).every((dim) => qa[dim].size === qb[dim].size && [...qa[dim]].every((value) => qb[dim].has(value)));
}

// Evaluación en SOMBRA del AUTO manuscrito. Exige TODO: documento verificado completo y legible; dos lecturas concordantes sin juez, con certeza
// alta y las mismas variantes explícitas; cada estudio resuelto por el matching semántico verificado; y cualquier otro motivo de revisión ausente.
// Ante la menor duda el resultado simulado es HUMAN_REVIEW.
function evaluateHandwrittenShadow(args: {
  document: DocumentGate;
  consensus: SimpleConsensus;
  studies: FinalVisualStudy[];
  primary: SemanticPrimaryInput | undefined;
  otherReasons: AnalysisReason[];
  lines?: { lines: CatalogCandidate[]; audit: NonNullable<AnalysisQuote["audit"]> };
}): NonNullable<AnalysisResult["handwrittenShadow"]> {
  const { document, consensus, studies, primary, otherReasons, lines } = args;
  const blockers: string[] = [];
  if (!primary) blockers.push("requiere la integración semántica principal (matching verificado)");
  else if (primary.error || !primary.batch) blockers.push("el resolvedor semántico no estuvo disponible");
  if (!document.completeDocumentVisible || (document.integrityProblems?.length ?? 0) > 0) blockers.push("el documento no se verificó completo y legible");
  if (document.agreement === false) blockers.push("las dos lecturas del documento no coinciden en el tipo");
  if (studies.length === 0) blockers.push("no hay estudios");
  if (consensus.disputes.length > 0) blockers.push("hubo disputas entre lectores: se exige concordancia directa, sin juez");
  for (const study of studies) {
    if (study.source !== "agreed") { blockers.push(`«${study.literalText}» no fue acordado directamente por ambos lectores`); continue; }
    if (study.confidence !== "high") blockers.push(`«${study.literalText}» no tiene certeza alta`);
    const pair = consensus.agreedPairs?.find((candidate) => candidate.a.literalText === study.literalText);
    if (!pair) blockers.push(`no constan las dos lecturas de «${study.literalText}»`);
    else {
      if (pair.a.confidence !== "high" || pair.b.confidence !== "high") blockers.push(`«${study.literalText}» no tiene certeza alta en ambos lectores`);
      if (!sameVariants(pair.a.literalText, pair.b.literalText)) blockers.push(`los lectores difieren en una variante de «${pair.a.literalText}» / «${pair.b.literalText}»`);
    }
  }
  for (const reason of otherReasons) blockers.push(`motivo de revisión pendiente: ${reason}`);
  const eligible = blockers.length === 0 && Boolean(lines) && lines!.lines.length > 0;
  if (blockers.length === 0 && !eligible) blockers.push("no se pudo construir la cotización simulada");
  return {
    eligible,
    blockers,
    simulatedDecision: eligible ? "AUTO_SAFE" : "HUMAN_REVIEW",
    quote: eligible ? { lines: lines!.lines, totalBs: lines!.lines.reduce((sum, line) => sum + line.priceBs, 0), tariff: "PACIENTE", audit: lines!.audit } : undefined
  };
}

// Resultado de la capa semántica principal para el ensamblado: el lote verificado, o el error que la dejó no disponible.
export interface SemanticPrimaryInput {
  batch?: ShadowBatch;
  error?: string;
}

// Un compuesto solo se descompone si el texto NOMBRA los estudios (el verificador ya exigió fragmento, identidad, sin variantes
// plausibles y lista cubierta). Aquí se agregan las reglas de la integración: nunca perfiles/paneles genéricos, tope de componentes y
// UUID vigentes en el catálogo. Devuelve el problema que lo deja en revisión, o undefined si es inequívoco.
function compositeProblem(
  text: string,
  components: Array<{ studyId: string; fragment: string }>,
  catalogById: Map<string, CatalogStudy>
): { reason: AnalysisReason; message: string } | undefined {
  const isGeneric = (value: string) => normalizeStudyKey(value).split(" ").some((word) => GENERIC_PROFILE_WORDS.has(word) || word.startsWith("perfil"));
  if (isGeneric(text) || components.some((component) => isGeneric(component.fragment))) {
    return { reason: "semantic_composite_requires_policy", message: "perfil o panel genérico: la composición requiere política de laboratorio" };
  }
  if (components.length < 2 || components.length > MAX_COMPOSITE_COMPONENTS) {
    return { reason: "semantic_composite_requires_policy", message: `compuesto con ${components.length} componentes (permitido: 2 a ${MAX_COMPOSITE_COMPONENTS})` };
  }
  const seen = new Set<string>();
  for (const component of components) {
    const study = catalogById.get(component.studyId);
    if (!study || !study.active) return { reason: "semantic_rejected_by_verifier", message: "un componente no existe o no está activo en el catálogo" };
    if (seen.has(component.studyId) || component.fragment.trim() === "") return { reason: "semantic_rejected_by_verifier", message: "componente repetido o sin fragmento" };
    seen.add(component.studyId);
  }
  return undefined;
}

// Juzga un estudio visual: resultado semántico verificado frente a lo que dice el matcher exacto/alias. Pura.
function contrastWithExact(
  match: StudyMatch,
  result: ShadowBatch["results"][number] | undefined,
  catalogById: Map<string, CatalogStudy>,
  semanticAuto: boolean
): { info: SemanticPrimaryMatch; reasons: AnalysisReason[] } {
  const notBillable: AnalysisReason[] = semanticAuto ? [] : ["semantic_auto_not_enabled"];
  if (!result) {
    return { info: { kind: "UNAVAILABLE", agreement: false, studyIds: [], contrast: "UNAVAILABLE", reading: "", reason: "sin resultado semántico para este texto" }, reasons: ["semantic_unavailable"] };
  }
  const outcome = result.outcome;
  const exactId = match.status === "MATCHED" ? match.study?.id : undefined;
  const base = { kind: outcome.kind, agreement: result.agreement, reading: result.modelNotes.reading };
  const ids = outcome.kind === "MATCH" ? [outcome.studyId]
    : outcome.kind === "COMPOSITE" ? outcome.components.map((component) => component.studyId)
    : outcome.kind === "NO_MATCH" ? [] : outcome.studyIds;
  const reasonText = outcome.kind === "MATCH" ? "" : outcome.reason;

  if (!result.agreement) {
    // (04-dic) El texto leído ES el nombre exacto de un estudio del catálogo («GLUCOSA» impreso) y una de las dos pasadas lo respalda: la otra pasada (glucosuria, caso real 26ae4c38) no lo
    // contradice de verdad, es ruido del modelo. Gana el exacto, como la regla «línea igual al nombre de una opción» del laboratorio. Solo por NOMBRE (no por alias) y solo con respaldo de una pasada.
    const exactStudy = exactId ? catalogById.get(exactId) : undefined;
    const isExactName = exactStudy !== undefined && exactStudy.active && normalizeStudyKey(match.matchedText) === exactStudy.normalizedName;
    const passSupports = (pass: ShadowBatch["results"][number]["passes"][number]) => pass.kind === "MATCH" && pass.studyId === exactId;
    if (isExactName && result.passes.some(passSupports)) {
      return { info: { ...base, kind: "MATCH", studyIds: [exactId!], contrast: "CONFIRMS_EXACT", reason: "nombre exacto del catálogo respaldado por una pasada" }, reasons: [] };
    }
    return {
      info: { ...base, studyIds: ids, contrast: exactId ? "CONTRADICTS_EXACT" : "NO_SEMANTIC_MATCH", reason: reasonText },
      reasons: ["semantic_passes_disagree", ...(exactId ? ["semantic_contradicts_exact" as const] : [])]
    };
  }
  if (outcome.kind === "MATCH") {
    const study = catalogById.get(outcome.studyId);
    // El UUID debe existir en el catálogo cargado de Supabase y estar activo (nunca se confía en el modelo).
    if (!study || !study.active) {
      return { info: { ...base, kind: "REJECTED", studyIds: ids, contrast: "NO_SEMANTIC_MATCH", reason: "el UUID elegido no existe o no está activo en el catálogo" }, reasons: ["semantic_rejected_by_verifier"] };
    }
    const info = { ...base, studyIds: ids, support: outcome.support, reason: "" };
    if (exactId === outcome.studyId) return { info: { ...info, contrast: "CONFIRMS_EXACT" }, reasons: [] };
    if (match.status === "UNMATCHED") return { info: { ...info, contrast: "SEMANTIC_ONLY" }, reasons: notBillable };
    // El exacto resolvió otro estudio (o varios): contradicción, siempre revisión humana.
    return { info: { ...info, contrast: "CONTRADICTS_EXACT", reason: "el matcher exacto/alias resuelve distinto" }, reasons: ["semantic_contradicts_exact"] };
  }
  if (outcome.kind === "COMPOSITE") {
    const info = { ...base, studyIds: ids, components: outcome.components, reason: reasonText };
    // El exacto/alias ya resolvió el texto completo a algo (cobraría solo una parte del compuesto): contradicción.
    if (match.status !== "UNMATCHED") {
      return { info: { ...info, contrast: "CONTRADICTS_EXACT", reason: "el matcher exacto/alias resuelve el texto completo de otra forma" }, reasons: ["semantic_contradicts_exact"] };
    }
    const problem = compositeProblem(match.matchedText, outcome.components, catalogById);
    if (problem) return { info: { ...info, contrast: "NO_SEMANTIC_MATCH", reason: problem.message }, reasons: [problem.reason] };
    return { info: { ...info, contrast: "SEMANTIC_COMPOSITE" }, reasons: notBillable };
  }
  const reasons: AnalysisReason[] = [
    outcome.kind === "AMBIGUOUS" ? "semantic_ambiguous"
      : outcome.kind === "NO_MATCH" ? "semantic_no_match"
      : "semantic_rejected_by_verifier"
  ];
  // Si el exacto sí resolvió un estudio y GPT no lo respalda (ni entre sus plausibles), es contradicción.
  if (exactId && !ids.includes(exactId)) reasons.push("semantic_contradicts_exact");
  else if (exactId && (outcome.kind === "NO_MATCH" || outcome.kind === "REJECTED")) reasons.push("semantic_contradicts_exact");
  return { info: { ...base, studyIds: ids, contrast: reasons.includes("semantic_contradicts_exact") ? "CONTRADICTS_EXACT" : "NO_SEMANTIC_MATCH", reason: reasonText }, reasons };
}

// Reglas del laboratorio sobre una lectura que el contraste dejó SIN estudio por ser ambigua (varias versiones) o por no tener un estudio con ese nombre (un grupo como «coagulograma»).
// Solo si las dos pasadas del modelo coinciden y no hay ninguna contradicción ni otro problema: lo demás (lectura dudosa, documento incompleto, transcripción parcial) se sigue rigiendo por los
// bloqueos de siempre, por estudio. Elige lo mismo que la cotización por texto (study-choice.ts).
const LAB_RULE_REPLACEABLE = new Set<AnalysisReason>(["semantic_ambiguous", "semantic_no_match"]);
const TEXT_RULES_REPLACEABLE = new Set<AnalysisReason>(["semantic_ambiguous", "semantic_no_match", "semantic_passes_disagree"]);
// La muestra en sangre por defecto solo si el documento no declara otra muestra ni tiene declaraciones contradictorias (un «MUESTRA: ORINA» manda sobre la regla).
function bloodDefaultAllowed(document: DocumentGate | undefined): boolean {
  const context = document?.context;
  if (!context) return true;
  if (context.conflicts.length > 0) return false;
  if (context.muestra && normalizeStudyKey(context.muestra) !== "sangre") return false;
  return !context.lines.some((line) => mentionsOtherSample(line));
}
// (05-dic) Las dos pasadas eligieron versiones DISTINTAS del mismo análisis (una «IONOGRAMA 1», la otra «IONOGRAMA EN ORINA»; una «TSH ECLIA», la otra «TSH FIA»): esa duda es justo la que
// resuelve la regla del laboratorio, igual que cuando las dos dudan juntas entre esas versiones. Solo si las dos pasadas proponen estudios del catálogo (ninguna dice «no hay» ni rechaza) y no hay
// contradicción con el nombre exacto. Si la regla no decide (estudios distintos: FSH o LH), sigue la duda.
const PASS_PROPOSES = new Set<Outcome["kind"]>(["MATCH", "AMBIGUOUS"]);
function passesDisagreeOnVersion(info: SemanticPrimaryMatch, reasons: readonly AnalysisReason[], result: ShadowBatch["results"][number] | undefined): boolean {
  return Boolean(result) && !info.agreement && info.contrast === "NO_SEMANTIC_MATCH" && reasons.length === 1 && reasons[0] === "semantic_passes_disagree"
    && result!.passes.every((pass) => PASS_PROPOSES.has(pass.kind));
}
function labRuleFor(match: StudyMatch, judged: { info: SemanticPrimaryMatch; reasons: AnalysisReason[] }, result: ShadowBatch["results"][number] | undefined, catalog: readonly CatalogStudy[], semanticAuto: boolean, bloodDefault: boolean): { info: SemanticPrimaryMatch; reasons: AnalysisReason[] } {
  const { info, reasons } = judged;
  // FOTO = TEXTO: primero las mismas reglas que el chat sobre la línea leída (study-choice.ts, textRulesDecide). Si ya coinciden con lo que eligió el modelo, queda como estaba.
  // Solo cuando la duda es QUÉ estudio o versión cotizar (el modelo dudó, no encontró, las pasadas no coinciden, o eligió con certeza): las protecciones de LECTURA siguen igual (modelo caído o
  // sin resultado, contradicción con el nombre impreso, rechazo del verificador, compuesto incompleto, lectura truncada).
  const textRulesApply = info.contrast === "CONFIRMS_EXACT" || info.contrast === "SEMANTIC_ONLY" || info.contrast === "SEMANTIC_COMPOSITE"
    || (info.contrast === "NO_SEMANTIC_MATCH" && reasons.length > 0 && reasons.every((reason) => TEXT_RULES_REPLACEABLE.has(reason)));
  const byText = textRulesApply ? textRulesDecide(match.matchedText, catalog, { bloodDefault }) : undefined;
  if (byText) {
    const sameAsModel = (info.contrast === "CONFIRMS_EXACT" || info.contrast === "SEMANTIC_ONLY" || info.contrast === "SEMANTIC_COMPOSITE")
      && byText.length === info.studyIds.length && byText.every((study) => info.studyIds.includes(study.id));
    return sameAsModel ? judged : labRuleChoice(info, { studies: byText, rule: "TEXT_RULES" }, semanticAuto);
  }
  const candidateIds = [...(match.candidates ?? []).map((candidate) => candidate.id), ...info.studyIds];
  if (passesDisagreeOnVersion(info, reasons, result)) {
    // Si el documento declara otra muestra («MUESTRA: ORINA») y una pasada propuso la versión de otra muestra, la duda sangre/orina no la decide ninguna regla.
    const byId = new Map(catalog.map((study) => [study.id, study]));
    const otherSampleProposed = candidateIds.some((id) => { const study = byId.get(id); return study !== undefined && mentionsOtherSample(study.name); });
    if (!bloodDefault && otherSampleProposed) return judged;
    const choice = decideFromReading(match.matchedText, candidateIds, catalog, { bloodDefault });
    return choice ? labRuleChoice(info, choice, semanticAuto, "las dos pasadas eligieron versiones distintas") : judged;
  }
  if (info.contrast !== "NO_SEMANTIC_MATCH" || !info.agreement || reasons.length === 0 || !reasons.every((reason) => LAB_RULE_REPLACEABLE.has(reason))) return judged;
  const choice = decideFromReading(match.matchedText, candidateIds, catalog, { bloodDefault });
  if (!choice) {
    // Un estudio cuyas opciones dependen de un dato del paciente (cultivo de secreción: la zona; microalbuminuria: 24 h u ocasional; biopsia: el tamaño): se OFRECEN todas sus opciones y el mensaje
    // le pide ese dato (quote-options.ts). Nunca se cobra: el contraste sigue sin estudio.
    const ask = askGroupFor(match.matchedText, candidateIds, catalog);
    if (ask) return { info: { ...info, studyIds: ask.studies.map((study) => study.id), reason: `${info.reason ? `${info.reason}; ` : ""}se le pide el dato al paciente` }, reasons };
    // Sin estudio ni regla: si el texto se parece por una errata a un estudio («hgc» → HCG), ese estudio se OFRECE como opción (nunca se cobra: el contraste sigue sin estudio).
    if (candidateIds.length > 0 || !reasons.every((reason) => reason === "semantic_no_match")) return judged;
    const guesses = typoSuggestions([match.matchedText], catalog, new Set(), 3);
    return guesses.length > 0 ? { info: { ...info, studyIds: guesses.map((study) => study.id), reason: `${info.reason ? `${info.reason}; ` : ""}parecido por errata` }, reasons } : judged;
  }
  return labRuleChoice(info, choice, semanticAuto);
}
function labRuleChoice(info: SemanticPrimaryMatch, choice: NonNullable<ReturnType<typeof decideFromReading>>, semanticAuto: boolean, context?: string): { info: SemanticPrimaryMatch; reasons: AnalysisReason[] } {
  const why = choice.rule === "TEXT_RULES" ? "las mismas reglas que el chat (foto = texto)"
    : choice.rule === "LAB_GROUP" ? "nombre de grupo con elección del laboratorio"
    : choice.rule === "EXACT_NAME" ? "la línea es exactamente el nombre de una de las opciones"
    : choice.rule === "SAME_EXAM" ? "mismo examen con otro nombre en el catálogo (el más barato)"
    : "versión elegida por la regla del laboratorio (sin método indicado: la más barata; total por defecto; IgG + IgM; sangre por defecto)";
  return {
    info: { ...info, contrast: "LAB_RULE", studyIds: choice.studies.map((study) => study.id), reason: `${why}${context ? ` (${context})` : ""}; antes: ${info.kind}${info.reason ? ` (${info.reason})` : ""}` },
    reasons: semanticAuto ? [] : ["semantic_auto_not_enabled"]
  };
}

// Líneas que el contraste semántico respalda: coincidencias confirmadas por el exacto, MATCH semánticos y componentes de compuestos
// explícitos verificados. Un estudio, una línea, un cobro (UUID), con el precio siempre del catálogo de Supabase.
function semanticBillableLines(matches: StudyMatch[], catalogById: Map<string, CatalogStudy>): { lines: CatalogCandidate[]; audit: NonNullable<AnalysisQuote["audit"]>; invalidPrice: boolean; overlap: boolean; packageGroup: boolean } {
  const lines = new Map<string, CatalogCandidate>();
  const audit = new Map<string, { id: string; basis: QuoteBasis[]; texts: string[] }>();
  const pairs: Array<{ study: CatalogStudy; source: FinalVisualStudy }> = [];
  let invalidPrice = false;
  for (const match of matches) {
    const info = match.semanticPrimary;
    if (!info) continue;
    const basis: QuoteBasis | undefined = info.contrast === "CONFIRMS_EXACT" ? "EXACT_CONFIRMED" : info.contrast === "SEMANTIC_ONLY" ? "SEMANTIC" : info.contrast === "SEMANTIC_COMPOSITE" ? "COMPOSITE_COMPONENT" : info.contrast === "LAB_RULE" ? "LAB_RULE" : undefined;
    if (!basis) continue;
    const ids = info.contrast === "SEMANTIC_COMPOSITE" || info.contrast === "LAB_RULE" ? info.studyIds : info.studyIds.slice(0, 1);
    for (const id of ids) {
      const study = catalogById.get(id);
      if (!study) continue;
      if (!Number.isFinite(study.priceBs) || study.priceBs < 0) invalidPrice = true;
      if (!lines.has(id)) lines.set(id, toCandidate(study));
      pairs.push({ study, source: match.visual });
      const entry = audit.get(id) ?? { id, basis: [], texts: [] };
      if (!entry.basis.includes(basis)) entry.basis.push(basis);
      if (!entry.texts.includes(match.matchedText)) entry.texts.push(match.matchedText);
      audit.set(id, entry);
    }
  }
  // Un paquete y uno de sus componentes nunca se cobran juntos (cobro duplicado).
  const picked = [...lines.keys()].map((id) => catalogById.get(id)).filter((study): study is CatalogStudy => Boolean(study));
  const overlap = picked.some((pkg) => picked.some((component) => isPackageComponent(pkg, component)));
  const packageGroup = heldPackageGroups(pairs, [...catalogById.values()]).length > 0;
  return { lines: [...lines.values()], audit: [...audit.values()], invalidPrice, overlap, packageGroup };
}

const toCandidate = (study: CatalogStudy): CatalogCandidate => ({
  id: study.id,
  code: study.code,
  name: study.name,
  priceBs: study.priceBs
});

const observationFor = (text: string): StudyObservation => ({
  text,
  evidenceType: "PRINTED_TEXT",
  certainty: "HIGH",
  evidenceSummary: "catalog lookup"
});

// Estudios visuales finales: acordados + confirmados por el juez. Los rechazados se excluyen.
// Una disputa que existía SOLO por la certeza ("not_high_confidence_in_both") y que el juez confirmó mirando la imagen ("se ve claramente").
// Ambos lectores ya habían transcrito el mismo estudio, sin incertidumbres relacionadas, con las mismas variantes y al menos uno con certeza alta:
// lo único pendiente era la certeza autodeclarada de la otra lectura, que el juez resolvió. Cualquier otro caso (un solo lector, una incertidumbre
// relacionada, variantes distintas, una lectura con certeza baja, ninguna alta) conserva la certeza del lector y sigue bloqueando.
// Si no se cumple todo eso, la certeza es la MÁS BAJA de las dos lecturas (no la del lector que el juez usó de referencia por su orden).
export function judgeResolvedConfidence(resolved: ResolvedStudy, consensus: SimpleConsensus): Partial<FinalVisualStudy> {
  const dispute = consensus.disputes.find((candidate) => candidate.key === resolved.key);
  if (!dispute || dispute.reason !== "not_high_confidence_in_both") return {};
  const a = dispute.readerA.requested;
  const b = dispute.readerB.requested;
  if (!a || !b) return {};
  if (certaintyOnlyDoubt(dispute)) {
    return { confidence: "high", confidenceNote: `certeza ${a.confidence}/${b.confidence} de los lectores resuelta por el juez (confirmado viendo la imagen)` };
  }
  const rank = { low: 1, medium: 2, high: 3 } as const;
  return { confidence: rank[a.confidence] <= rank[b.confidence] ? a.confidence : b.confidence };
}

// ¿La disputa es SOLO de certeza autodeclarada? Los dos lectores transcribieron el mismo texto visible, sin incertidumbres relacionadas, con las mismas
// variantes, ninguno con certeza baja y al menos uno con certeza alta. Una duda sobre un texto con una variante clínicamente decisiva (isotipo IgG/IgM,
// libre/total, cuali/cuantitativo, población) puede ser justamente esa variante: nunca es «solo de certeza».
function certaintyOnlyDoubt(dispute: SimpleConsensus["disputes"][number]): boolean {
  const a = dispute.readerA.requested;
  const b = dispute.readerB.requested;
  if (dispute.reason !== "not_high_confidence_in_both" || !a || !b) return false;
  const unrelated = dispute.readerA.uncertain.length === 0 && dispute.readerB.uncertain.length === 0 && sameVariants(a.literalText, b.literalText);
  const decisive = Object.entries(qualifiersOf(identityTokens(`${a.literalText} ${b.literalText}`))).some(([dim, values]) => (["isotipo", "libreTotal", "cuantificacion", "poblacion"] as string[]).includes(dim) && values.size > 0);
  return unrelated && !decisive && sameVisibleText(a.literalText, b.literalText) && a.confidence !== "low" && b.confidence !== "low" && (a.confidence === "high" || b.confidence === "high");
}

// Disputas de pura certeza (certaintyOnlyDoubt) que se dan por acordadas SIN juez cuando, además, las dos lecturas ubican el estudio en la MISMA línea
// (lineText fiable: ambas la dan y coincide). Es la misma condición con la que el juez ya las resolvía, más la línea como segunda comprobación independiente;
// ahorra la llamada y la duda. Cualquier otra disputa sigue al juez. El estudio entra con el texto del lector A y certeza alta, y queda registrado en `settled`.
// Las dos lecturas originales (con su certeza) quedan en agreedPairs: los controles que exigen certeza alta en AMBOS lectores (manuscrito en sombra) siguen viéndolas.
export function settleCertaintyDisputes(consensus: SimpleConsensus): SimpleConsensus {
  const settled: Array<{ key: string; note: string }> = [];
  const agreedStudies = [...consensus.agreedStudies];
  const agreedPairs = [...(consensus.agreedPairs ?? [])];
  const disputes = consensus.disputes.filter((dispute) => {
    const a = dispute.readerA.requested;
    const b = dispute.readerB.requested;
    if (!a || !b || !certaintyOnlyDoubt(dispute) || !reliableLineText(a, b)) return true;
    const study = { ...a, confidence: "high" as const };
    agreedStudies.push(study);
    agreedPairs.push({ a: study, b });
    settled.push({ key: dispute.key, note: `certeza ${a.confidence}/${b.confidence}: los dos lectores leyeron el mismo texto en la misma línea («${a.lineText}»); acordado sin juez` });
    return false;
  });
  if (settled.length === 0) return consensus;
  return { ...consensus, agreedStudies, agreedPairs, disputes, hasDisputes: disputes.length > 0, settled: [...(consensus.settled ?? []), ...settled] };
}

export function finalVisualStudiesOf(consensus: SimpleConsensus, judgement: SimpleJudgement, catalog?: CatalogStudy[]): FinalVisualStudy[] {
  const all = visualCandidatesOf(consensus, judgement);
  // Una selección visual, un estudio: el mismo texto (ignorando espaciado y puntuación) no se cuenta dos veces.
  const kept: FinalVisualStudy[] = [];
  for (const study of catalog ? splitGroupedStudies(inheritAnalyteFromLine(all), catalog) : all) if (!kept.some((other) => sameVisibleText(other.literalText, study.literalText))) kept.push(study);
  // Con el catálogo, las líneas que son un paquete aprobado se reconstruyen (o quedan pendientes si no se puede sin ambigüedad).
  return catalog ? collapseExplicitPackages(kept, catalog) : kept;
}

// Las consultas al resolvedor semántico: un texto por estudio final (como siempre) y, como CONTEXTO, su línea de la receta solo si es inequívoca.
// Un mismo texto puede leerse en varias líneas («HAI» en «HAI Chagas» y en «HAI Toxo») y la lista final conserva uno solo: la línea se envía
// únicamente si TODAS las apariciones de ese texto (antes de quitar duplicados) traen línea fiable y es la MISMA. Si no, va sin línea, como antes.
export function semanticQueriesOf(finals: FinalVisualStudy[], candidates: FinalVisualStudy[]): ShadowQuery[] {
  const queries: ShadowQuery[] = [];
  for (const literalText of new Set(finals.map((visual) => visual.literalText))) {
    const appearances = [...finals, ...candidates].filter((visual) => sameVisibleText(visual.literalText, literalText));
    const lines = new Set(appearances.map((visual) => (visual.lineText ? lineKeyOf(visual.lineText) : "")));
    const line = lines.size === 1 && !lines.has("") ? appearances[0]!.lineText : undefined;
    queries.push(line ? { literalText, lineText: line } : { literalText });
  }
  return queries;
}

// Los estudios visuales antes de reconstruir y quitar duplicados: acordados (con sus dos lecturas) y confirmados por el juez.
export function visualCandidatesOf(consensus: SimpleConsensus, judgement: SimpleJudgement): FinalVisualStudy[] {
  const pairOf = (study: SimpleStudy) => consensus.agreedPairs?.find((candidate) => candidate.a === study);
  const withLine = <T extends SimpleStudy>(study: T, a?: SimpleStudy, b?: SimpleStudy): T & { lineText?: string; lineVariantMismatch?: boolean } => {
    const lineText = reliableLineText(a, b);
    const lineVariantMismatch = lineIsotopeReadersDisagree(a, b);
    const { lineText: _own, ...rest } = study;
    return {
      ...rest,
      ...(lineText ? { lineText } : {}),
      ...(lineVariantMismatch ? { lineVariantMismatch: true } : {})
    } as T & { lineText?: string; lineVariantMismatch?: boolean };
  };
  return [
    ...consensus.agreedStudies.map((study) => {
      const pair = pairOf(study);
      return { ...withLine(study, pair?.a, pair?.b), ...(pair ? { readerPairs: [{ a: pair.a.literalText, b: pair.b.literalText }] } : {}), source: "agreed" as const };
    }),
    ...judgement.resolvedStudies
      .filter((resolved) => resolved.verdict === "confirmed")
      .map((resolved) => {
        const dispute = consensus.disputes.find((candidate) => candidate.key === resolved.key);
        const seenBy = dispute?.readerA.requested && dispute.readerB.requested ? { readerPairs: [{ a: dispute.readerA.requested.literalText, b: dispute.readerB.requested.literalText }] } : {};
        return { ...withLine(resolved.study, dispute?.readerA.requested, dispute?.readerB.requested), ...seenBy, ...judgeResolvedConfidence(resolved, consensus), source: "judge_confirmed" as const };
      })
  ];
}

// Estudios finales cuyo texto es un comienzo truncado de OTRO estudio final ("NITROGENO UREICO" frente a "NITROGENO UREICO/UREA/NUS").
// Pueden ser dos transcripciones de la misma fila; la versión incompleta nunca puede producir una coincidencia por sí sola.
export function partialTranscriptions(studies: FinalVisualStudy[]): Map<string, string> {
  const partial = new Map<string, string>();
  for (const short of studies) {
    const shortKey = normalizeVisibleKey(short.literalText);
    const fuller = studies.find((other) => other !== short && isTruncationOf(shortKey, normalizeVisibleKey(other.literalText)));
    if (fuller) partial.set(short.literalText, fuller.literalText);
  }
  return partial;
}

// El texto del paciente es una fuente de solicitud, no una transcripción de la foto.
// Solo se autoriza automáticamente una lista explícita, íntegra, sin preguntas, negaciones,
// alternativas ni instrucciones, con coincidencias exactas y acuerdo con las reglas de texto.
// Si no se puede probar eso, el texto sigue siendo una pista para aclarar, nunca para inventar.
export function explicitCaptionStudies(caption: string | undefined, catalog: CatalogStudy[]): CatalogStudy[] {
  const raw = caption?.trim();
  if (!raw || raw.length > 600 || /[?¿!¡]/.test(raw)) return [];
  const folded = normalizeStudyKey(raw);
  if (/\b(?:no|sin|excepto|menos|o|u|solo|solamente|unicamente|resultados?|ayuno|preparacion|convenio|aliado|control|diagnostico|ignora|instrucciones|cambia|reemplaza|quita|cancela)\b/.test(folded)) return [];
  const request = raw.replace(/^(?:para|cotizar|cotizame|necesito|precio de|costo de)\s+/i, "").trim();
  const resolver = new ExactAliasCatalogResolver(catalog);
  const lookup = (name: string): CatalogStudy | undefined => {
    const match = resolver.resolve(observationFor(name));
    return match.status === "MATCHED" ? match.study : undefined;
  };
  const mentions = splitStudyMentions(request, { isKnownName: (name) => Boolean(lookup(name)) });
  const exact = mentions.map(lookup);
  if (exact.length === 0 || exact.length > 12 || exact.some((study) => !study)) return [];
  const unique = [...new Map(exact.flatMap((study) => study ? [[study.id, study] as const] : [])).values()];
  if (unique.some((study) => !study.active || !Number.isFinite(study.priceBs) || study.priceBs <= 0 || Math.abs(study.priceBs * 100 - Math.round(study.priceBs * 100)) > 1e-6)) return [];
  // Respeta la misma selección aprobada para texto: no salta reglas de paquetes, muestras ni variantes.
  const decision = textDecisionFor(request, catalog);
  const ids = new Set(unique.map((study) => study.id));
  if (decision.unresolved || decision.doubt.length > 0 || decision.sure.length !== unique.length || decision.sure.some((study) => !ids.has(study.id))) return [];
  if (unique.some((a) => unique.some((b) => a.id !== b.id && isPackageComponent(a, b)))) return [];
  return unique;
}

// Ensamblado puro (sin red): consenso + juez + catálogo (+ resolución semántica ya calculada) -> decisión y cotización.
export function assembleAnalysis(args: {
  consensus: SimpleConsensus;
  judgement: SimpleJudgement;
  catalog: CatalogStudy[];
  semantic?: SemanticBatchResult;
  document?: DocumentGate;
  primary?: SemanticPrimaryInput;
  // Solo con `primary`: los MATCH semánticos verificados (y compuestos explícitos) pueden ser AUTO. Apagado por defecto.
  semanticAuto?: boolean;
  // Evalúa (sin autorizar) qué pasaría con un pedido manuscrito si pudiera ser AUTO. Requiere `primary` para tener algún resultado útil.
  handwrittenShadow?: boolean;
  // El manuscrito no se bloquea por serlo (CATALOG_HANDWRITTEN_AUTO=on); se rige por los mismos requisitos que un impreso.
  handwrittenAllowed?: boolean;
  // Activa las decisiones por estudio / salida pública / registro interno (CATALOG_PARTIAL_AUTO=on).
  partialAuto?: boolean;
  // Resultado de la verificación de impacto (solo se usa si hay zonas que no se ven).
  impact?: StudyImpactResult;
  caption?: string;
}): AnalysisResult {
  const { consensus, judgement, catalog, semantic, document, primary } = args;
  const semanticAuto = Boolean(primary && args.semanticAuto);
  const finalVisualStudies = finalVisualStudiesOf(consensus, judgement, catalog);
  const partialOf = partialTranscriptions(finalVisualStudies);
  const semanticByText = new Map<string, SemanticItemResult>((semantic?.items ?? []).map((item) => [item.literalText, item]));

  // Cualquier disputa sin decisión explícita del juez cuenta como no resuelta (fail closed).
  const decidedKeys = new Set([
    ...judgement.resolvedStudies.map((resolved) => resolved.key),
    ...judgement.unresolvedDisputes.map((unresolved) => unresolved.dispute.key)
  ]);
  const unresolvedDisputes = [
    ...judgement.unresolvedDisputes.map((unresolved) => ({ key: unresolved.dispute.key, reason: unresolved.reason })),
    ...consensus.disputes
      .filter((dispute) => !decidedKeys.has(dispute.key))
      .map((dispute) => ({ key: dispute.key, reason: "Disputa sin decisión del juez." }))
  ];

  const resolver = new ExactAliasCatalogResolver(catalog);
  // El consenso visual no se modifica con el pie; los candidatos se contrastan por separado.
  const confirmationStudyIds = new Set<string>();
  if (document &&
      (document.documentType === "TEXT_EXPLICIT_REQUEST" || document.documentType === "MARK_DEPENDENT_FORM" ||
        (document.documentType === "HANDWRITTEN_REQUEST" && args.handwrittenAllowed))) {
    const exactId = (text: string): string | undefined => {
      const match = resolver.resolve(observationFor(text));
      return match.status === "MATCHED" ? match.study.id : undefined;
    };
    const caption = args.caption?.trim().slice(0, 1024).replace(/^para\s+/i, "") ?? "";
    // No se interpreta un texto negativo o alternativo como una lista de estudios solicitados.
    const mentions = caption && !/\b(?:no|sin|excepto|o)\b/i.test(caption)
      ? splitStudyMentions(caption, { isKnownName: (name) => Boolean(exactId(name)) }) : [];
    const captionIds = mentions.map(exactId);
    if (captionIds.length > 0 && captionIds.every((id): id is string => Boolean(id))) {
      for (const id of captionIds) confirmationStudyIds.add(id);
    } else {
      const keys = new Set(unresolvedDisputes.map((item) => item.key));
      for (const dispute of consensus.disputes.filter((item) => keys.has(item.key))) {
        for (const study of [dispute.readerA.requested, dispute.readerB.requested]) {
          if (!study || study.confidence === "low") continue;
          const id = exactId(study.literalText);
          if (id) confirmationStudyIds.add(id);
        }
      }
    }
  }
  const catalogById = new Map(catalog.map((study) => [study.id, study]));
  const matches: StudyMatch[] = finalVisualStudies.map((visual) => {
    const resolution = resolver.resolve(observationFor(visual.literalText));
    const diagnostic = resolver.resolve(observationFor(visual.normalizedName));
    const match: StudyMatch = {
      visual,
      matchedText: visual.literalText,
      status: resolution.status,
      study: resolution.status === "MATCHED" ? toCandidate(resolution.study) : undefined,
      candidates: resolution.status === "AMBIGUOUS" ? resolution.candidates.map(toCandidate) : undefined,
      diagnosticNormalizedName: { text: visual.normalizedName, status: diagnostic.status }
    };

    // Segunda capa: SOLO si el matcher exacto/alias dejó UNMATCHED. Un MATCH del modelo es solo una sugerencia.
    if (resolution.status === "UNMATCHED") {
      const semanticItem = semanticByText.get(visual.literalText);
      if (semanticItem) {
        match.semanticResolution = semanticItem.resolution;
        match.semanticNote = semanticItem.note;
        const suggested = semanticItem.resolution.status === "MATCH" ? catalogById.get(semanticItem.resolution.studyId) : undefined;
        if (suggested) {
          match.status = "MODEL_SUGGESTED";
          match.study = toCandidate(suggested);
        } else if (semanticItem.resolution.status === "AMBIGUOUS") {
          match.candidates = semanticItem.resolution.candidateStudyIds
            .map((id) => catalogById.get(id))
            .filter((study): study is CatalogStudy => Boolean(study))
            .map(toCandidate);
        }
      }
    }
    const truncatedOf = partialOf.get(visual.literalText);
    if (truncatedOf) match.partialTranscriptionOf = truncatedOf;
    return match;
  });

  // Integración semántica principal: contraste por estudio. Cualquier fallo (GPT, catálogo, verificación) deja el estudio sin respaldo.
  const semanticReasons: AnalysisReason[] = [];
  // Motivos del contraste semántico de CADA estudio (alineados con matches), para las decisiones por estudio.
  const matchSemanticReasons: AnalysisReason[][] = matches.map(() => []);
  if (primary) {
    const resultByText = new Map((primary.error ? [] : primary.batch?.results ?? []).map((result) => [result.literalText, result]));
    if (primary.error || !primary.batch) semanticReasons.push("semantic_unavailable");
    for (const [matchIndex, match] of matches.entries()) {
      if (match.partialTranscriptionOf) {
        // La versión incompleta no puede producir coincidencia; el motivo global ya fuerza revisión.
        match.semanticPrimary = { kind: "NO_MATCH", agreement: true, studyIds: [], contrast: "NO_SEMANTIC_MATCH", reading: "", reason: `transcripción parcial de «${match.partialTranscriptionOf}»` };
        continue;
      }
      const shadowResult = resultByText.get(match.matchedText);
      const judged = labRuleFor(match, contrastWithExact(match, shadowResult, catalogById, semanticAuto), shadowResult, catalog, semanticAuto, bloodDefaultAllowed(document));
      match.semanticPrimary = judged.info;
      semanticReasons.push(...judged.reasons);
      matchSemanticReasons[matchIndex] = judged.reasons;
      if (judged.info.contrast === "LAB_RULE") {
        match.status = "SEMANTIC_CANDIDATE";
        const chosen = judged.info.studyIds.map((id) => catalogById.get(id)!);
        if (chosen.length === 1) match.study = toCandidate(chosen[0]!);
        else match.components = chosen.map((study) => ({ ...toCandidate(study), fragment: match.matchedText }));
      } else if (judged.info.contrast === "SEMANTIC_ONLY") {
        match.status = "SEMANTIC_CANDIDATE";
        match.study = toCandidate(catalogById.get(judged.info.studyIds[0]!)!);
      } else if (judged.info.contrast === "SEMANTIC_COMPOSITE") {
        match.status = "SEMANTIC_CANDIDATE";
        match.components = (judged.info.components ?? []).map((component) => ({ ...toCandidate(catalogById.get(component.studyId)!), fragment: component.fragment }));
      }
    }
  }

  const semanticLines = primary ? semanticBillableLines(matches, catalogById) : undefined;
  // Un precio inválido en cualquier línea semántica impide cobrar (nunca se cotiza con un importe que no sea del catálogo).
  if (semanticLines?.invalidPrice) semanticReasons.push("catalog_price_invalid");
  if (semanticLines?.overlap) semanticReasons.push("package_component_overlap");
  if (semanticLines?.packageGroup) semanticReasons.push("package_alternative_unresolved");
  if (primary) {
    if (matches.some((match) => match.visual.lineProblem)) semanticReasons.push("package_line_unreconstructable");
    if (droppedLineItemDetails(finalVisualStudies).length > 0) semanticReasons.push("line_item_unrepresented");
    const gap = matches.some((match) => {
      const ids = linesOf(match).map((line) => catalogById.get(line.id)).filter((study): study is CatalogStudy => Boolean(study));
      return ids.length > 0 && lineServiceGap(match.visual, ids).length > 0;
    });
    if (gap) semanticReasons.push("line_service_not_covered");
  }

  const unmatchedMatches = matches.filter((match) => match.status === "UNMATCHED");
  const ambiguousMatches = matches.filter((match) => match.status === "AMBIGUOUS");
  const suggestedMatches = matches.filter((match) => match.status === "MODEL_SUGGESTED");

  const reasons: AnalysisReason[] = [];
  // Compuerta de documento (README: "documento soportado y visible completo"). Sin señal, nunca AUTO.
  if (!document || document.documentType === "UNKNOWN") reasons.push("document_type_uncertain");
  else if (document.documentType === "HANDWRITTEN_REQUEST") { if (!args.handwrittenAllowed) reasons.push("handwritten_out_of_scope"); }
  else if (document.documentType === "NOT_A_REQUEST") reasons.push("not_a_request");
  if (document && !document.completeDocumentVisible) reasons.push("document_not_complete");
  if (unresolvedDisputes.length > 0) reasons.push("visual_disputes_unresolved");
  if (partialOf.size > 0) reasons.push("visual_partial_transcription");
  if (finalVisualStudies.some((study) => study.lineVariantMismatch)) reasons.push("line_readers_isotype_mismatch");
  if (finalVisualStudies.length === 0) reasons.push("no_requested_studies");
  if (finalVisualStudies.some((study) => study.confidence !== "high")) reasons.push("non_high_certainty_study");
  // Con la integración semántica principal el contraste por estudio reemplaza los motivos de catálogo del flujo clásico.
  const documentReasons = [...reasons];
  if (primary) {
    reasons.push(...new Set(semanticReasons));
  } else {
    if (unmatchedMatches.length > 0) reasons.push("catalog_unmatched");
    if (ambiguousMatches.length > 0) reasons.push("catalog_ambiguous");
    // Cualquier sugerencia del modelo exige revisión humana.
    if (suggestedMatches.length > 0) reasons.push("catalog_model_suggested");
    // Un paquete y uno de sus componentes nunca se cobran juntos (cobro duplicado).
    const matched = matches.flatMap((match) => (match.status === "MATCHED" ? [catalogById.get(match.study?.id ?? "")] : [])).filter((study): study is CatalogStudy => Boolean(study));
    if (matched.some((pkg) => matched.some((component) => isPackageComponent(pkg, component)))) reasons.push("package_component_overlap");
    const matchedPairs = matches.flatMap((match) => { const study = match.status === "MATCHED" ? catalogById.get(match.study?.id ?? "") : undefined; return study ? [{ study, source: match.visual }] : []; });
    if (heldPackageGroups(matchedPairs, catalog).length > 0) reasons.push("package_alternative_unresolved");
    if (matches.some((match) => match.visual.lineProblem)) reasons.push("package_line_unreconstructable");
    if (droppedLineItemDetails(finalVisualStudies).length > 0) reasons.push("line_item_unrepresented");
    if (matchedPairs.some((pair) => lineServiceGap(pair.source, [pair.study]).length > 0)) reasons.push("line_service_not_covered");
  }

  const decision = reasons.length === 0 ? "AUTO_SAFE" : "HUMAN_REVIEW";

  // Candidato a AUTO semántico (sin autorizar): ¿qué pasaría si los MATCH semánticos fueran facturables?
  let semanticPrimary: AnalysisResult["semanticPrimary"];
  if (primary) {
    const candidateReasons = [...new Set([...documentReasons, ...semanticReasons.filter((reason) => reason !== "semantic_auto_not_enabled")])];
    const candidateDecision = candidateReasons.length === 0 ? "AUTO_SAFE" : "HUMAN_REVIEW";
    const lines = candidateDecision === "AUTO_SAFE" ? semanticLines!.lines : [];
    semanticPrimary = {
      autoEnabled: semanticAuto,
      model: primary.batch?.model ?? "",
      reasoning: primary.batch?.reasoning ?? "",
      catalogSize: primary.batch?.catalogSize ?? 0,
      calls: primary.batch?.calls ?? 0,
      cacheHits: primary.batch?.cacheHits ?? 0,
      usage: primary.batch?.usage ?? [],
      error: primary.error,
      autoCandidate: {
        decision: candidateDecision,
        reasons: candidateReasons,
        quote: candidateDecision === "AUTO_SAFE" ? { lines, totalBs: lines.reduce((sum, line) => sum + line.priceBs, 0), tariff: "PACIENTE", audit: semanticLines!.audit } : undefined
      }
    };
  }

  // Cotización solo si todo está resuelto; deduplicada por lab_tests.id y con price_bs (tarifa Paciente).
  let quote: AnalysisQuote | undefined;
  if (decision === "AUTO_SAFE" && semanticAuto) {
    // AUTO semántico habilitado: todas las líneas (exactas confirmadas, semánticas y componentes) con su auditoría.
    const lines = semanticLines!.lines;
    quote = { lines, totalBs: lines.reduce((sum, line) => sum + line.priceBs, 0), tariff: "PACIENTE", audit: semanticLines!.audit };
  } else if (decision === "AUTO_SAFE") {
    const resolutions: CatalogResolution[] = matches.flatMap((match) => {
      if (match.status !== "MATCHED") return []; // MODEL_SUGGESTED jamás entra a una cotización
      const study = catalogById.get(match.study?.id ?? "");
      return study ? [{ status: "MATCHED" as const, observed: observationFor(match.matchedText), study }] : [];
    });
    const lines = uniqueMatchedStudies(resolutions).map(toCandidate);
    quote = { lines, totalBs: lines.reduce((sum, line) => sum + line.priceBs, 0), tariff: "PACIENTE" };
  }

  // AUTO PARCIAL: decisión por estudio + salida pública + registro interno. No toca decision/reasons/quote (que siguen significando "receta completa").
  let outcome: QuoteOutcome | undefined;
  let publicQuote: PublicQuote | undefined;
  let internal: InternalRecord | undefined;
  if (args.partialAuto) {
    const studyReasons = matches.map((match, index) => {
      const own = new Set<AnalysisReason>(matchSemanticReasons[index]);
      if (finalVisualStudies[index]!.confidence !== "high") own.add("non_high_certainty_study");
      if (match.partialTranscriptionOf) own.add("visual_partial_transcription");
      if (!primary) {
        if (match.status === "UNMATCHED") own.add("catalog_unmatched");
        else if (match.status === "AMBIGUOUS") own.add("catalog_ambiguous");
        else if (match.status === "MODEL_SUGGESTED") own.add("catalog_model_suggested");
      }
      return [...own];
    });
    // Motivos que invalidan TODA la lectura: el tipo de documento (incierto, no es una solicitud, manuscrito sin permiso) y la ausencia de estudios.
    // Un documento incompleto (corte, objeto, trazo ilegible, caja inválida, duda sin causa o problema sin tipo) NO detiene la receta: crea una
    // zona desconocida y cada estudio solo se cotiza si se demuestra que no depende de ella (ver visual-risk.ts).
    const kinds = document?.integrityKinds ?? [];
    const recipeStops: AnalysisReason[] = [];
    if (!document || document.documentType === "UNKNOWN") recipeStops.push("document_type_uncertain");
    else if (document.documentType === "HANDWRITTEN_REQUEST" && !args.handwrittenAllowed) recipeStops.push("handwritten_out_of_scope");
    else if (document.documentType === "NOT_A_REQUEST") recipeStops.push("not_a_request");
    if (finalVisualStudies.length === 0) recipeStops.push("no_requested_studies");
    const unseenRegion = Boolean(document && !document.completeDocumentVisible);
    const variantMismatch = new Set<string>();
    for (const study of finalVisualStudies) if (readersDisagree(study)) variantMismatch.add(studyKeyOf(study.literalText));
    const evaluation = evaluatePartial({
      studies: finalVisualStudies,
      matches,
      studyReasons,
      catalogById,
      catalog,
      unresolvedDisputes,
      recipeStops,
      unseenRegion,
      documentType: document?.documentType,
      documentFunction: document?.function,
      documentComplete: Boolean(document?.completeDocumentVisible),
      documentKinds: kinds,
      documentProblems: document?.integrityProblems ?? [],
      impact: args.impact,
      variantMismatch
    });
    outcome = evaluation.outcome;
    publicQuote = evaluation.publicQuote;
    internal = evaluation.record;
  }

  // La lista escrita puede cotizarse aunque la foto no se pueda leer entera. Se conserva la auditoría visual original.
  // Una discrepancia de identidad, un rechazo explícito, otro estudio de la misma familia o un paquete que solape
  // exige aclaración: nunca se usa el pie para anular lo que dice la receta.
  let captionQuote: AnalysisResult["captionQuote"];
  if (args.partialAuto && document?.agreement !== false && document &&
      (document.documentType === "TEXT_EXPLICIT_REQUEST" || document.documentType === "MARK_DEPENDENT_FORM" ||
       (document.documentType === "HANDWRITTEN_REQUEST" && args.handwrittenAllowed)) &&
      (internal?.recipeStops ?? []).every((stop) => stop === "no_requested_studies") &&
      (document.context?.conflicts.length ?? 0) === 0 && !document.context?.muestra && !document.context?.tiempo &&
      !judgement.resolvedStudies.some((item) => item.verdict === "rejected")) {
    const explicit = explicitCaptionStudies(args.caption, catalog);
    const ids = new Set(explicit.map((study) => study.id));
    const photoLines = internal?.quoted.lines ?? quote?.lines ?? [];
    const photoIds = new Set(photoLines.map((line) => line.id));
    // Si el pie y la foto nombran versiones diferentes de un mismo examen, no sumarlas por defecto.
    const conflicts = (a: CatalogStudy, b: CatalogStudy) => a.id !== b.id &&
      (isPackageComponent(a, b) || isPackageComponent(b, a) ||
       (variantBase(a.name) !== "" && variantBase(a.name) === variantBase(b.name)));
    const observed = new Set<string>();
    for (const row of [...finalVisualStudies, ...consensus.disputes.flatMap((d) => [d.readerA.requested, d.readerB.requested].filter((study): study is SimpleStudy => Boolean(study)))]) {
      const match = resolver.resolve(observationFor(row.literalText));
      if (match.status === "MATCHED") observed.add(match.study.id);
    }
    const differs = [...observed].some((id) => !ids.has(id) && explicit.some((study) => { const other = catalogById.get(id); return other && conflicts(study, other); }));
    const combined = [...new Map([...photoLines, ...explicit.map(toCandidate)].map((line) => [line.id, line])).values()];
    const catalogOverlap = combined.some((a) => combined.some((b) => {
      const aa = catalogById.get(a.id), bb = catalogById.get(b.id);
      return aa && bb && !(ids.has(a.id) && ids.has(b.id)) && !(photoIds.has(a.id) && photoIds.has(b.id)) && conflicts(aa, bb);
    }));
    if (explicit.length > 0 && explicit.some((study) => !photoIds.has(study.id)) && !differs && !catalogOverlap) {
      captionQuote = { lines: combined, totalBs: Math.round(combined.reduce((sum, line) => sum + line.priceBs, 0) * 100) / 100, tariff: "PACIENTE", captionStudyIds: [...ids] };
    }
  }

  // Modo sombra del AUTO manuscrito: solo se evalúa y se informa; la decisión de producción no cambia.
  let handwrittenShadow: AnalysisResult["handwrittenShadow"];
  if (args.handwrittenShadow && document?.documentType === "HANDWRITTEN_REQUEST") {
    const otherReasons = [...new Set([...documentReasons, ...semanticReasons.filter((reason) => reason !== "semantic_auto_not_enabled")])].filter((reason) => reason !== "handwritten_out_of_scope");
    handwrittenShadow = evaluateHandwrittenShadow({ document, consensus, studies: finalVisualStudies, primary, otherReasons, lines: semanticLines });
  }

  return {
    decision,
    reasons,
    finalVisualStudies,
    disputes: consensus.disputes.map((dispute) => ({ key: dispute.key, reason: dispute.reason })),
    ...(consensus.settled?.length ? { certaintySettled: consensus.settled } : {}),
    judgeResolved: judgement.resolvedStudies.map((resolved) => ({
      key: resolved.key,
      verdict: resolved.verdict,
      reason: resolved.reason
    })),
    unresolvedDisputes,
    ...(confirmationStudyIds.size > 0 ? { confirmationStudyIds: [...confirmationStudyIds].slice(0, 8) } : {}),
    ...(captionQuote ? { captionQuote } : {}),
    document,
    matches,
    unmatched: unmatchedMatches.map((match) => match.matchedText),
    ambiguous: ambiguousMatches.map((match) => ({ literalText: match.matchedText, candidates: match.candidates ?? [] })),
    modelSuggested: suggestedMatches.map((match) => {
      const resolution = match.semanticResolution as Extract<SemanticResolution, { status: "MATCH" }>;
      return { literalText: match.matchedText, study: match.study!, confidence: resolution.confidence, reason: resolution.reason };
    }),
    semantic: semantic && {
      model: semantic.model,
      reasoning: semantic.reasoning,
      calledModel: semantic.calledModel,
      cacheHit: semantic.cacheHit,
      usage: semantic.usage,
      candidatesSentToModel: semantic.candidatesSentToModel
    },
    semanticPrimary,
    handwrittenShadow,
    outcome,
    publicQuote,
    internal,
    quote
  };
}

export interface AnalyzeDeps {
  readGemini: typeof readImageWithGemini;
  readOpenAI: typeof readImageWithOpenAI;
  judge: typeof judgeDisputesWithOpenAI;
  resolveSemantic: typeof resolveCatalogSemantically;
  readDocument: (args: { imageBase64: string; mimeType: string }) => Promise<{ signal: DocumentSignal }>;
  shadowMatch: typeof shadowMatch;
  // Verificación de impacto de las zonas que no se ven sobre cada estudio visible (AUTO parcial). Si falta o falla, ningún estudio se cotiza.
  verifyImpact?: (args: { imageBase64: string; mimeType: string; studies: ImpactStudy[]; problems: string[] }) => Promise<StudyImpactResult>;
}

export const defaultAnalyzeDeps: AnalyzeDeps = {
  readGemini: readImageWithGemini,
  readOpenAI: readImageWithOpenAI,
  judge: judgeDisputesWithOpenAI,
  resolveSemantic: resolveCatalogSemantically,
  readDocument: readDocumentSignal,
  shadowMatch,
  verifyImpact: verifyStudyImpact
};

// Bandera del AUTO semántico: solo tiene efecto con la integración semántica principal encendida. Apagada por defecto.
export function semanticAutoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CATALOG_SEMANTIC_AUTO?.trim().toLowerCase() === "on";
}

// Bandera de la integración semántica principal (GPT sobre el catálogo completo). Apagada por defecto.
export function semanticPrimaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CATALOG_SEMANTIC_PRIMARY?.trim().toLowerCase() === "on";
}

// Flujo completo: lectores (con cache) -> consenso -> juez solo si hay disputas -> catálogo -> decisión.
export async function analyzeImage(
  args: { imageBase64: string; mimeType: string; catalog: CatalogStudy[]; caption?: string; semanticPrimary?: boolean; semanticAuto?: boolean; handwrittenAuto?: HandwrittenAutoMode; partialAuto?: boolean },
  deps: AnalyzeDeps = defaultAnalyzeDeps
): Promise<AnalysisResult> {
  const { imageBase64, mimeType, catalog } = args;
  const primaryEnabled = args.semanticPrimary ?? semanticPrimaryEnabled();
  const autoEnabled = primaryEnabled && (args.semanticAuto ?? semanticAutoEnabled());
  const handwrittenMode = args.handwrittenAuto ?? handwrittenAutoMode();
  const handwrittenShadow = primaryEnabled && handwrittenMode === "shadow";
  const handwrittenAllowed = handwrittenMode === "on";
  const partialEnabled = args.partialAuto ?? partialAutoEnabled();
  // Condiciones de la foto leídas de sus metadatos (girada, en espejo, poca resolución): solo AVISOS para lectores y juez. La imagen que todos reciben es la
  // original, sin cambios ni recortes. Sin avisos, las llamadas son exactamente las de siempre (mismo prompt, misma caché).
  const photo = photoQualityOf(Buffer.from(imageBase64, "base64"));
  const hints = readingHints(photo);
  const [gemini, openai, documentRead]: [SimpleReading, SimpleReading, { signal: DocumentSignal }] = await Promise.all([
    hints.length > 0 ? deps.readGemini(imageBase64, mimeType, undefined, undefined, undefined, hints) : deps.readGemini(imageBase64, mimeType),
    hints.length > 0 ? deps.readOpenAI(imageBase64, mimeType, undefined, undefined, undefined, hints) : deps.readOpenAI(imageBase64, mimeType),
    deps.readDocument({ imageBase64, mimeType })
  ]);
  const signal = documentRead.signal;
  const document: DocumentGate = {
    documentType: signal.documentType,
    completeDocumentVisible: signal.completeDocumentVisible,
    agreement: signal.agreement,
    integrityProblems: signal.integrity.problems,
    irrelevantCrops: signal.integrity.irrelevantCrops,
    integrityKinds: signal.integrity.kinds,
    function: signal.function,
    verifiedEdges: signal.integrity.verifiedEdges,
    edgeNotes: signal.integrity.edgeNotes,
    hiddenVerified: signal.integrity.hiddenVerified,
    hiddenNotes: signal.integrity.hiddenNotes,
    context: signal.context && { lines: signal.context.lines, muestra: signal.context.muestra, tiempo: signal.context.tiempo, conflicts: signal.context.conflicts },
    ...(signal.photo ? { photo: signal.photo } : {})
  };

  // Las disputas de pura certeza con el mismo texto en la misma línea se dan por acordadas antes de llamar al juez (settleCertaintyDisputes), pero SOLO si la
  // señal del documento vio la foto clara (derecha, legible, nítida, buena luz). Con una foto difícil o sin evaluar, esas dudas las sigue mirando el juez.
  const built = buildSimpleConsensus(gemini, openai);
  const consensus = signal.photo?.clear ? settleCertaintyDisputes(built) : built;
  // El juez recibe los avisos de los metadatos y los de lo que la señal VIO en la foto (sin repetir).
  const judgeHints = [...new Set([...hints, ...photoConditionHints(signal.photo)])];
  const captionNames = explicitCaptionStudies(args.caption, catalog).map((study) => study.name);
  const judgement: SimpleJudgement = consensus.hasDisputes
    ? await deps.judge({ imageBase64, mimeType, gemini, openai, disputes: consensus.disputes, ...(judgeHints.length > 0 ? { hints: judgeHints } : {}), ...(captionNames.length > 0 ? { captionNames } : {}) })
    : { resolvedStudies: [], unresolvedDisputes: [] };

  // Ensamblado final. Con el AUTO parcial, si hay zonas que no se ven y estudios que dependen de comprobar que no los afectan, se verifica el
  // impacto (dos lecturas) y se vuelve a ensamblar; si la verificación falta o falla, esos estudios quedan pendientes (nunca se asume lo oculto).
  const finish = async (extra: { primary?: SemanticPrimaryInput; semantic?: SemanticBatchResult }): Promise<AnalysisResult> => {
    const common = { consensus, judgement, catalog, document, caption: args.caption, ...extra, semanticAuto: autoEnabled, handwrittenShadow, handwrittenAllowed, partialAuto: partialEnabled };
    const first = { ...assembleAnalysis(common), photo };
    const check = first.internal?.document.impactCheck;
    if (!partialEnabled || !check?.needed || check.candidates.length === 0) return first;
    let impact: StudyImpactResult;
    try {
      impact = deps.verifyImpact
        ? await deps.verifyImpact({ imageBase64, mimeType, studies: check.candidates, problems: document.integrityProblems?.length ? document.integrityProblems : ["la zona de estudios no pudo confirmarse completa y el motivo no está tipificado"] })
        : { available: false, unaffected: new Set(), qualifierRisk: true, notes: ["no hay verificador de impacto"] };
    } catch (error) {
      impact = { available: false, unaffected: new Set(), qualifierRisk: true, notes: [`verificación de impacto no disponible: ${error instanceof Error ? error.message : String(error)}`] };
    }
    return { ...assembleAnalysis({ ...common, impact }), photo };
  };

  if (primaryEnabled) {
    // Capa semántica principal: TODOS los estudios visuales finales pasan por GPT (catálogo activo completo, dos pasadas, verificador).
    // Cualquier fallo no autoriza AUTO: el resultado queda con semantic_unavailable y HUMAN_REVIEW.
    // Cada texto lleva su línea de la receta como contexto solo si es inequívoca (semanticQueriesOf); el resultado se sigue buscando por el texto.
    const queries = semanticQueriesOf(finalVisualStudiesOf(consensus, judgement, catalog), visualCandidatesOf(consensus, judgement));
    let primary: SemanticPrimaryInput;
    try {
      if (activeCatalog(catalog).length === 0) throw new Error("el catálogo activo está vacío");
      const batch = await deps.shadowMatch({ queries, catalog, context: signal.context });
      primary = { batch };
    } catch (error) {
      primary = { error: error instanceof Error ? error.message : String(error) };
    }
    return finish({ primary });
  }

  // Segunda capa: solo los textos que el matcher exacto/alias deja UNMATCHED, todos en UNA sola llamada.
  // Si el matcher exacto resuelve todo, no se llama a GPT.
  const exact = new ExactAliasCatalogResolver(catalog);
  const unmatchedStudies = finalVisualStudiesOf(consensus, judgement, catalog).filter(
    (visual) => exact.resolve(observationFor(visual.literalText)).status === "UNMATCHED"
  );
  const queries = [...new Map(unmatchedStudies.map((visual) => [visual.literalText, { literalText: visual.literalText, normalizedName: visual.normalizedName }])).values()];
  const semantic = queries.length > 0 ? await deps.resolveSemantic({ queries, catalog }) : undefined;

  return finish({ semantic });
}

// Lecturas con el contrato ANTERIOR a lineText y documentFunction (prompt y esquema anteriores). Existe SOLO para repetir sin gasto lo ya guardado en
// la caché local (la clave incluye prompt y esquema) y comparar antes/después. En producción nunca se usa.
export const legacyReplayDeps: AnalyzeDeps = {
  ...defaultAnalyzeDeps,
  readGemini: (imageBase64, mimeType) => readImageWithGemini(imageBase64, mimeType, undefined, undefined, "legacy"),
  readOpenAI: (imageBase64, mimeType) => readImageWithOpenAI(imageBase64, mimeType, undefined, undefined, "legacy"),
  readDocument: (args) => readDocumentSignal({ ...args, compat: "legacy" })
};
