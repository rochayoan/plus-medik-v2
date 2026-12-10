import { z } from "zod";
import { searchCatalog } from "../catalog-search.js";
import { normalizeStudyKey } from "../consensus.js";
import type { ConversationReader } from "../conversation-state-store.js";
import { detectTopics, type KnowledgeAnswer } from "../knowledge-answers.js";
import { formatDoctorConfirms, formatGroupedOptions, OPTIONS_PER_MENTION, OPTIONS_TOTAL_LIMIT } from "../quote-options.js";
import type { DoubtDecision, DoubtResolver } from "../medical-reasoning.js";
import { evaluateSession, extractWithNotes, formatSessionQuote, isKnownStudyPhrase, preferredByMethod, preferredBySample, QUOTE_TEXTS, type SessionItem } from "../quote-session.js";
import { splitStudyMentions } from "../study-mentions.js";
import { ambiguousQuantification, onlyDescriptive, reliesOnDescriptive, sharesIdentity, withoutAmbiguousQuantification } from "../mention-guards.js";
import type { CatalogStudy } from "../types.js";
import { emojiFor, formatBs, turnaroundSuffix } from "../whatsapp-quote.js";
import type { Fact, ToolCall, ToolContext, ToolDef, ToolErrorCode, ToolRun } from "./contracts.js";
import { isOnlyAsking, needOf, restOfNeed } from "../study-needs.js";
import { antibodyClassClash, combinedStudyFor, isExactCatalogName, isOnlyMethod, truncatedCatalogName, withoutDiseaseWords, withoutSampleSite, withoutUnavailableMethod } from "../mention-cleanup.js";
import { chooseAmong, knownNamesOf, reviewFuzzy, sampleAsAdjective, typoSuggestions, coreOfMention, allNameWords, namedChoice, namesWord, IG_WORDS, FORM_WORDS, STOP_WORDS, isPanel, hasWord, versionBase, withVersionSiblings, chooseVersions, withJoinedAcronyms, groupOf, plainMention, textDecisionFor } from "../study-choice.js";
export { chooseVersions, coreOfMention, sampleAsAdjective, withVersionSiblings } from "../study-choice.js";
import { asksMolecular, isMolecular, synonymForms, usableBySynonym } from "../study-choice.js";

// Herramientas del agente conversacional: SOLO LECTURA y deterministas. Envuelven lo que ya funciona (conocimiento aprobado, catálogo, motor de cotización, memoria); no inventan datos, no envían y no derivan.
// Cada una devuelve HECHOS con procedencia; si no hay dato devuelve «sin datos» con un MOTIVO en código (eso no es un fallo: el agente lo sabe y responde con honestidad). Los precios JAMÁS van en un hecho: solo en
// el bloque de cotización que arma el motor con el catálogo y que el SISTEMA agrega al mensaje.

export const TOOL_LIMITS = { maxCalls: 4, timeoutMs: 4000, maxFactsPerCall: 6 } as const;

export interface ToolRegistry {
  list(): ReadonlyArray<{ name: string; description: string }>;
  get(name: string): ToolDef | undefined;
}

export function createToolRegistry(tools: readonly ToolDef[]): ToolRegistry {
  const byName = new Map<string, ToolDef>();
  for (const tool of tools) {
    if (byName.has(tool.name)) throw new Error(`herramienta repetida: ${tool.name}`);
    if (tool.readOnly !== true) throw new Error(`la herramienta ${tool.name} no es de solo lectura`);
    byName.set(tool.name, tool);
  }
  return { list: () => [...byName.values()].map(({ name, description }) => ({ name, description })), get: (name) => byName.get(name) };
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | "TIMEOUT"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<"TIMEOUT">((resolve) => { timer = setTimeout(() => resolve("TIMEOUT"), ms); timer.unref?.(); })]).finally(() => { if (timer) clearTimeout(timer); });
};

// Lo que el modelo lee de una herramienta que no dio datos (sin cifras ni datos del paciente): «sin datos» es información, no un fallo.
const NOTE_BY_ERROR: Record<ToolErrorCode, string> = {
  UNKNOWN_TOOL: "no existe",
  INVALID_INPUT: "no se pudo consultar (pedido mal formado)",
  TOO_MANY_CALLS: "no se consultó (demasiadas consultas)",
  TIMEOUT: "no respondió a tiempo",
  FAILED: "no se pudo consultar ahora",
  NO_DATA: "sin datos aprobados sobre eso"
};

// Ejecuta las llamadas pedidas por el plan, de a una y en orden, con tope de cantidad y de tiempo. Nunca lanza: un fallo es un código y el turno sigue. `notes`: una línea por herramienta que no dio datos.
// Varias llamadas a quote_studies en un turno («¿realizan pcr o elisas para sífilis?» → una por estudio) daban dos cotizaciones con dos totales, o el aviso de la doctora repetido (simulación del
// 01-dic): se unen en UNA sola llamada, en el lugar de la primera, con todos los estudios y sugerencias. Una entrada que no tiene la forma esperada se deja tal cual (la valida la herramienta).
export function mergeQuoteCalls(calls: readonly ToolCall[]): ToolCall[] {
  const quotes = calls.filter((call) => call.tool === "quote_studies");
  if (quotes.length < 2) return [...calls];
  const inputs = quotes.map((call) => call.input as { studies?: unknown; guesses?: unknown });
  if (!inputs.every((input) => input && Array.isArray(input.studies) && (input.guesses === undefined || input.guesses === null || Array.isArray(input.guesses)))) return [...calls];
  // Dentro de los topes de la herramienta (30 estudios, 10 sugerencias).
  const studies = inputs.flatMap((input) => input.studies as string[]).slice(0, 30);
  const guesses = inputs.flatMap((input) => (Array.isArray(input.guesses) ? input.guesses : [])).slice(0, 10);
  const merged: ToolCall = { ...quotes[0]!, input: { studies, ...(guesses.length > 0 ? { guesses } : {}) } };
  const first = calls.indexOf(quotes[0]!);
  return calls.flatMap((call, index) => (index === first ? [merged] : call.tool === "quote_studies" ? [] : [call]));
}

export async function runToolCalls(
  registry: ToolRegistry,
  calls: readonly ToolCall[],
  context: ToolContext,
  limits: { maxCalls?: number; timeoutMs?: number } = {}
): Promise<{ runs: ToolRun[]; facts: Fact[]; blocks: string[]; notes: string[] }> {
  const maxCalls = limits.maxCalls ?? TOOL_LIMITS.maxCalls;
  const timeoutMs = limits.timeoutMs ?? TOOL_LIMITS.timeoutMs;
  const runs: ToolRun[] = [];
  const facts: Fact[] = [];
  const blocks: string[] = [];
  const notes: string[] = [];
  let counter = 0;
  for (const [index, call] of mergeQuoteCalls(calls).entries()) {
    const fail = (error: ToolErrorCode, why?: string): void => {
      runs.push({ tool: call.tool, ok: false, error, ...(why ? { why } : {}), factIds: [] });
      if (error !== "UNKNOWN_TOOL") notes.push(`${call.tool}: ${NOTE_BY_ERROR[error]}`);
    };
    if (index >= maxCalls) { fail("TOO_MANY_CALLS"); continue; }
    const tool = registry.get(call.tool);
    if (!tool) { fail("UNKNOWN_TOOL"); continue; }
    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) { fail("INVALID_INPUT"); continue; }
    try {
      const result = await withTimeout(tool.run(parsed.data, context), timeoutMs);
      if (result === "TIMEOUT") fail("TIMEOUT");
      else if (!result) fail("NO_DATA");
      else if ("noData" in result) fail("NO_DATA", result.noData.slice(0, 40));
      else if (result.facts.length === 0) fail("NO_DATA");
      else {
        const added = result.facts.slice(0, TOOL_LIMITS.maxFactsPerCall).map((fact): Fact => ({ ...fact, id: `${tool.name}:${++counter}` }));
        facts.push(...added);
        blocks.push(...(result.blocks ?? []));
        runs.push({ tool: tool.name, ok: true, factIds: added.map((fact) => fact.id) });
      }
    } catch {
      fail("FAILED");
    }
  }
  return { runs, facts, blocks, notes };
}

// ───────────────────────────── las herramientas ─────────────────────────────

// Lo que el modelo puede preguntar sobre el laboratorio (horarios, sucursales y ubicación, políticas, preparación y plazos por estudio): lo contesta el conocimiento APROBADO y vigente que ya usa el agente.
// El conocimiento reconoce el tema por el texto: si la pregunta que armó el modelo no lo delata, se prueba con lo que el paciente escribió (así una paráfrasis no deja la consulta en «sin datos»).
// Motivos de «sin datos»: NO_TOPIC (ni la pregunta ni el mensaje tocan un tema del conocimiento) o NO_APPROVED_DATA (el tema existe pero no hay un dato aprobado y vigente).
export function labInfoTool(options: { answer: (question: string) => Promise<KnowledgeAnswer | undefined> }): ToolDef {
  return {
    name: "lab_info",
    description: "Datos aprobados del laboratorio: horarios, sucursales y ubicación, políticas, preparación y plazos por estudio (no precios). Pasa la pregunta del paciente.",
    readOnly: true,
    input: z.object({ question: z.string().min(2).max(300) }).strict(),
    async run(input, context) {
      const { question } = input as { question: string };
      const asked = [question, ...(context.patientText && context.patientText.trim() !== question.trim() ? [context.patientText.slice(0, 1500)] : [])];
      for (const text of asked) {
        const answer = await options.answer(text);
        if (answer && answer.status !== "CLARIFY" && answer.body.trim() !== "") {
          return { facts: [{ source: "LAB_INFO", text: answer.body, refs: answer.refs.map((ref) => `${ref.kind}:${ref.key}@${ref.version}:${ref.contentHash.slice(0, 12)}`) }] };
        }
      }
      return { noData: asked.some((text) => detectTopics(text, true).length > 0) ? "NO_APPROVED_DATA" : "NO_TOPIC" };
    }
  };
}

// Opciones del catálogo con su precio, armadas por el SISTEMA (el redactor nunca escribe precios). Sirven cuando el paciente escribió un nombre genérico, parcial o con erratas («drogas», «antidoping»):
// se le sugieren los estudios que más se parecen para que elija. Solo entran estudios activos con precio válido. Se incluye el tiempo de entrega si el catálogo lo trae.
const SUGGESTION_LIMIT = 5;
function formatStudyOptions(studies: readonly CatalogStudy[]): string | undefined {
  const valid = studies.filter((study) => study.active && Number.isFinite(study.priceBs) && study.priceBs >= 0).slice(0, SUGGESTION_LIMIT);
  if (valid.length === 0) return undefined;
  return ["🩺 *PlusMedik* · Opciones que encontré", "", ...valid.map((study) => `${emojiFor(study.name)} ${study.name} — ${formatBs(study.priceBs)}${study.turnaroundText ? turnaroundSuffix(study.turnaroundText) : ""}`), "", "¿Cuál te cotizo?"].join("\n");
}

// Qué estudios del catálogo corresponden a lo que el paciente nombró. NUNCA devuelve precios: un precio solo llega al paciente por la cotización del catálogo.
export function findStudiesTool(options: { loadCatalog: () => Promise<readonly CatalogStudy[]>; minScore?: number }): ToolDef {
  return {
    name: "find_studies",
    description: "Estudios del catálogo que coinciden con un nombre escrito por el paciente (sin precios).",
    readOnly: true,
    input: z.object({ query: z.string().min(2).max(120) }).strict(),
    async run(input) {
      const { query } = input as { query: string };
      const hits = searchCatalog(query, await options.loadCatalog(), { limit: 5, minScore: options.minScore ?? 0.6 });
      if (hits.length === 0) return { noData: "NO_MATCH" };
      const block = formatStudyOptions(hits.map((hit) => hit.study));
      return { facts: hits.map((hit) => ({ source: "CATALOG" as const, text: `Estudio del catálogo: ${hit.study.name}`, refs: [`study:${hit.study.id}`] })), ...(block ? { blocks: [block] } : {}) };
    }
  };
}

const quoteNote = "La cotización con los precios del catálogo la agrega el sistema al mensaje; no escribas precios ni totales.";

// Palabras que solas no nombran un estudio: una lista separada solo por espacios nunca se corta en ellas.
const NOT_ALONE = new Set(["panel", "perfil", "prueba", "pruebas", "test", "examen", "examenes", "analisis", "estudio", "estudios", "virus", "antigeno", "anticuerpos", "cultivo", "completo", "completa",
  "seriado", "seriada", "simple", "convencional", "automatizado", "automatizada", "urinario", "urinaria", "sanguineo", "sanguinea", "plasmatico", "plasmatica", "heces", "liquido", "liquidos", "ocasional",
  "total", "libre", "directa", "indirecta", "igg", "igm", "iga", "ige", "de", "del", "en", "la", "el", "y", "o", "sangre", "orina", "serico", "serica", "rapida", "rapido", "cuantitativo", "cualitativo", "tipo", "patogenos"]);




// La cotización: usa el MISMO motor de texto de las sesiones de cotización, CON la búsqueda por parecido (erratas, nombres comunes, método preferido; el mismo umbral que la ruta de siempre). Cotiza los estudios
// identificados con certeza; lo DUDOSO (varias opciones plausibles, o un nombre que solo se parece) no se rechaza: se ofrece debajo, con su precio y fuera del total, para que el paciente confirme. Solo lo que
// no se parece a nada del catálogo queda como «no encontrado».
// Lo que el paciente dice de la sangre («en sangre», «sérico», «sanguíneo»).
const BLOOD_ASKED = /\b(?:en (?:la )?sangre|serico|serica|sanguineo|sanguinea|plasmatico|plasmatica)\b/;
// La muestra de un estudio que NO se hace en sangre (undefined = sangre o no se sabe). Un nombre que también dice «sangre» (ADN: sangre con EDTA o hisopado) cuenta como sangre.
export function sampleOf(name: string): string | undefined {
  const key = normalizeStudyKey(name);
  if (/\bsangre\b/.test(key)) return undefined;
  if (/\b(?:heces|fecal|fecales|coproparasitologico|parasitologico)\b/.test(key)) return "heces";
  if (/\b(?:orina|urinario|urinaria|\w+uria)\b/.test(key)) return "orina";
  if (/\b(?:semen|seminal|espermograma)\b/.test(key)) return "semen";
  if (/\besputo\b/.test(key)) return "esputo";
  if (/\b(?:liquido|liquidos|lcr)\b/.test(key)) return "líquido del cuerpo (no sangre)";
  if (/\b(?:secrecion|flujo|vaginal|uretral|conjuntival|faringea|faringeo|bronquial|ocular|nasal|hisopado|saliva)\b/.test(key)) return "secreción o hisopado";
  return undefined;
}

// `reasoning` (opcional, src/medical-reasoning.ts): razonamiento médico ANTES de preguntar. Solo ve las dudas que las reglas fijas no decidieron; en modo «on» lo elegido se cotiza directo.
export function quoteStudiesTool(options: { loadCatalog: () => Promise<readonly CatalogStudy[]>; reasoning?: DoubtResolver }): ToolDef {
  return {
    name: "quote_studies",
    description: "Cotiza estudios por su nombre tal como los escribió el paciente. El sistema agrega el detalle con precios del catálogo; tú nunca escribes precios.",
    readOnly: true,
    // Acepta lo que el modelo separe como sea: una lista entera en un solo texto (hasta 600 caracteres) o variantes sueltas («hepatitis b», «c»). Antes una «c» suelta hacía fallar TODA la cotización.
    // `guesses` (opcional, revisión del 23-nov): lo que el modelo CREE que quiso escribir el paciente cuando ve una errata o una abreviatura («hgc» → «beta hcg»). Solo se usa si lo escrito no aparece en el
    // catálogo (ni por errata), y siempre como SUGERENCIA para que el paciente confirme: nunca entra solo a la cotización.
    input: z.object({ studies: z.array(z.string().max(600)).min(1).max(30), guesses: z.array(z.object({ written: z.string().max(120), guess: z.string().max(120) }).strict()).max(10).optional() }).strict(),
    async run(input, context) {
      const catalog = withJoinedAcronyms(await options.loadCatalog());
      // Cada estudio por separado aunque vengan en una lista («testosterona total y libre», «hepatitis b y c», «clamidia igg-igm», viñetas, comas): ver src/study-mentions.ts.
      const known = knownNamesOf(catalog);
      // Lo que mandó el modelo se une en orden (un nombre por línea): una variante suelta («c» tras «hepatitis b») hereda la palabra común de la anterior.
      const written = (input as { studies: string[] }).studies.map((text) => text.trim()).filter((text) => text !== "");
      const guesses = ((input as { guesses?: Array<{ written: string; guess: string }> }).guesses ?? []).filter((item) => item.written.trim() !== "" && item.guess.trim() !== "");
      if (written.length === 0) return { noData: "NOT_QUOTABLE" };
      // Un nombre que la lista de opciones mostró RECORTADO o un pedido combinado que cubre varios componentes nombrados se resuelven enteros antes de partir por «+» o comas.
      const resolvedWhole = written.map((text) => truncatedCatalogName(text, catalog) ?? combinedStudyFor(text, catalog));
      const initialSplittable = written.filter((_text, index) => !resolvedWhole[index]);
      const batchCombined = initialSplittable.length >= 2 && initialSplittable.length <= 5 ? combinedStudyFor(initialSplittable.join(" y "), catalog) : undefined;
      const splittable = batchCombined ? [] : initialSplittable;
      const mentions = splittable.length > 0 ? splitStudyMentions(splittable.join("\n"), { isKnownName: (name) => known.has(name) || isKnownStudyPhrase(name) }) : [];
      const studies = mentions.length > 0 ? mentions : splittable.filter((text) => text.length >= 2);
      const byId = new Map(catalog.map((study) => [study.id, study]));
      const sure = new Map<string, CatalogStudy>();
      for (const study of resolvedWhole) if (study) sure.set(study.id, study);
      if (batchCombined) sure.set(batchCombined.id, batchCombined);
      const doubtful = new Map<string, CatalogStudy>();
      const notFound: string[] = [];
      // Cada nombre por separado: así lo dudoso de uno no tapa lo seguro de otro. El motor distingue «un pedido de estudios» de «charla» por el texto: un nombre que no está en el catálogo (o con una errata)
      // solo cuenta como pedido si el texto habla de cotizar (prueba real del 6-nov); por eso se antepone «cotizar».
      // Las opciones dudosas se agrupan por lo que pidió el paciente («Para «pcr»: …»): así entiende por qué aparece cada una.
      const doubtGroups = new Map<string, CatalogStudy[]>();
      // Los grupos que salieron de una errata o de lo que cree el modelo: con una sola opción se pregunta «¿Quisiste decir…?» (src/quote-options.ts).
      const typoLabels = new Set<string>();
      const groupNotes = new Set<string>();
      const doubt = (mention: string, list: readonly CatalogStudy[]) => {
        for (const study of list) {
          if (antibodyClassClash(mention, study.name)) continue;
          doubtful.set(study.id, study);
          const group = doubtGroups.get(mention) ?? [];
          if (!group.some((item) => item.id === study.id)) group.push(study);
          doubtGroups.set(mention, group);
        }
      };
      type Resolved = { matched: CatalogStudy[]; groups: string[][]; unresolved: boolean; forms: string[]; fuzzy: Set<string> };
      // (05-dic) Una sigla que el catálogo solo usa en la carga viral («CMV» → Bs 600; «CMV IgG» → ToRCH): sin pedir una prueba molecular, se prueba con su sinónimo aprobado
      // (cmv = citomegalovirus) y se usa si da estudios que no son moleculares ni paneles. La misma regla que la cotización por texto (study-choice.ts, mentionDecision).
      const resolve = (text: string): Resolved => {
        const first = resolveAsWritten(text);
        const key = normalizeStudyKey(text);
        if (asksMolecular(text, written.filter((line) => normalizeStudyKey(line).includes(key)))) return first;
        const found = studiesOf(first);
        // Nada encontrado («hemograma glucosa» entero: lo separa el paso siguiente) o nada que corregir: como siempre.
        if (found.length === 0 || (!found.some(isMolecular) && found.some(usableBySynonym))) return first;
        // Entre las opciones elige la regla de versiones; si con la sigla no decide, con el NOMBRE del sinónimo («citomegalovirus» → IgG + IgM).
        const settle = (result: Resolved, forms: readonly string[], keep: (study: CatalogStudy | undefined) => study is CatalogStudy): Resolved | undefined => {
          const matched = result.matched.filter(keep);
          const groups: string[][] = [];
          for (const ids of result.groups) {
            const options = ids.map((id) => byId.get(id)).filter(keep);
            if (options.length === 0) continue;
            // Queda una sola (la otra era la carga viral o un combo) y no salió por parecido: esa («giardia» sin el panel qPCR).
            const single = options.length === 1 && !result.fuzzy.has(options[0]!.name) ? options : undefined;
            const chosen = single ?? forms.map((form) => chooseAmong(options, form, catalog)).find((choice) => choice !== undefined && choice.length > 0);
            if (chosen) matched.push(...chosen.filter((study) => !matched.some((item) => item.id === study.id)));
            else groups.push(options.map((study) => study.id));
          }
          return matched.length > 0 || groups.length > 0 ? { ...result, matched, groups } : undefined;
        };
        const synonyms = synonymForms(coreOfMention(text));
        // 1) Lo encontrado sin la carga viral / detección, si queda algo que no sea combo ni panel («cmv» → IgG + IgM; «tuberculosis» → sin la qPCR).
        const notMolecular = (study: CatalogStudy | undefined): study is CatalogStudy => study !== undefined && !isMolecular(study);
        if (found.some(usableBySynonym)) return settle(first, [text, ...synonyms], notMolecular) ?? first;
        // 2) Solo combos, paneles o la carga viral («cmv igg» → ToRCH): se busca con el sinónimo.
        for (const form of synonyms) {
          const other = resolveAsWritten(form);
          const settled = !other.unresolved ? settle(other, [form], usableBySynonym) : undefined;
          if (settled) return settled;
        }
        return first;
      };
      const resolveAsWritten = (text: string): Resolved => {
        // «prueba de vih», «dosaje de ácido valproico», «examen de orina»: también se prueba el nombre sin la palabra de relleno (la que no es parte del estudio).
        // «zinc sérico o plasmático»: la muestra en sangre no cambia el estudio; también se prueba sin esas palabras.
        const core = coreOfMention(text);
        const withoutBlood = core.replace(/\b(?:serico|serica|plasmatico|plasmatica|sanguineo|sanguinea|en sangre)\b/g, " ").replace(/\s+/g, " ").trim();
        // La muestra dicha con «de/en + sustantivo» donde el catálogo usa el adjetivo (caso real 21-nov: «frotis de sangre periférica» = MORFOLOGIA DE FROTIS SANGUINEO; iba a «confirma la doctora»).
        const asAdjective = sampleAsAdjective(core);
        const forms = [...new Set([text, core, asAdjective, withoutBlood].filter((form) => form.length >= 2))];
        for (const form of forms) {
          if (onlyDescriptive(form)) continue;
          const { extraction, notes } = extractWithNotes(`cotizar ${form}`, catalog, { fuzzy: true });
          if (!extraction?.isRequest) continue;
          // Fuera lo que solo coincide por una palabra que describe y no identifica (src/mention-guards.ts).
          const related = (study: CatalogStudy | undefined) => study !== undefined && !reliesOnDescriptive(form, study);
          const matched = extraction.matched.filter(related);
          const groups = extraction.result.ambiguous.map((ids) => ids.filter((id) => related(byId.get(id)))).filter((ids) => ids.length > 0);
          if (matched.length === 0 && groups.length === 0) continue;
          // Los que salieron solo por PARECIDO (no por nombre, alias o sinónimo).
          const fuzzy = new Set(notes.interpreted.map((item) => item.studyName));
          return { matched, groups, unresolved: extraction.result.unresolved > 0, forms, fuzzy };
        }
        return { matched: [], groups: [], unresolved: true, forms, fuzzy: new Set() };
      };
      // Lo que el modelo cree que quiso escribir el paciente con `text` (si lo dijo): los estudios del catálogo que corresponden a esa idea, por nombre o por parecido fuerte. Nunca seguros.
      const guessedStudies = (text: string): CatalogStudy[] => {
        const keys = new Set([normalizeStudyKey(text), normalizeStudyKey(coreOfMention(text))]);
        const guess = guesses.find((item) => keys.has(normalizeStudyKey(item.written)) || keys.has(normalizeStudyKey(coreOfMention(item.written))))?.guess;
        if (!guess || normalizeStudyKey(guess) === normalizeStudyKey(text)) return [];
        const found = studiesOf(resolve(guess));
        const studies = found.length > 0 ? found : searchCatalog(guess, catalog, { limit: 3, minScore: 0.75 }).map((hit) => hit.study);
        return studies.filter((study) => !sure.has(study.id)).slice(0, OPTIONS_PER_MENTION);
      };
      const studiesOf = (result: { matched: CatalogStudy[]; groups: string[][] }) => [...result.matched, ...result.groups.flat().map((id) => byId.get(id)).filter((study): study is CatalogStudy => study !== undefined)];
      const queue = [...studies];
      // Estudio de una frase de la tabla de necesidades: el comienzo exacto de un nombre largo del catálogo (paneles) o la decisión de siempre.
      const studiesForPhrase = (phrase: string): CatalogStudy[] => { const byStart = truncatedCatalogName(phrase, catalog); return byStart ? [byStart] : textDecisionFor(phrase, catalog).sure; };
      // (dueño, 29-nov) Pidió «X en sangre» y X solo existe en otra muestra (heces, orina…): no se cobra; va como OPCIÓN, fuera del total, con la muestra en la que se hace, y el paciente decide.
      const sampleNotes = new Map<string, string>();
      // Sugerencias complementarias de una necesidad (se muestran todas, no solo las 6 de siempre).
      const needLabels = new Map<string, string>();
      // ¿Nombra un estudio del catálogo por su nombre, alias o regla (no solo por parecido)? «glucosa por diabetes» pide la glucosa.
      const namesCatalogStudy = (text: string, need: NonNullable<ReturnType<typeof needOf>>): boolean => {
        const rest = restOfNeed(text, need);
        if (rest === "") return false;
        if (groupOf(rest, catalog)) return true;
        const decided = textDecisionFor(rest, catalog);
        return decided.sure.length > 0 && !decided.unresolved;
      };
      const toSampleOption = (label: string, sureBefore: ReadonlySet<string>) => {
        const moved = [...sure].filter(([id, study]) => !sureBefore.has(id) && sampleOf(study.name) !== undefined);
        if (moved.length > 0) {
          // Se rearma la lista segura sin esos estudios (solo memoria de este turno) y pasan a opciones.
          const kept = [...sure].filter(([id]) => !moved.some(([other]) => other === id));
          sure.clear();
          for (const [id, study] of kept) sure.set(id, study);
          for (const [, study] of moved) doubt(label, [study]);
        }
        const samples = [...new Set((doubtGroups.get(label) ?? []).map((study) => sampleOf(study.name)).filter((sample): sample is string => sample !== undefined))];
        if (samples.length > 0) sampleNotes.set(label, samples.join(" o "));
      };
      for (let index = 0; index < queue.length && index < 40; index++) {
        const sureBefore = BLOOD_ASKED.test(normalizeStudyKey(queue[index]!)) ? new Set(sure.keys()) : undefined;
        try {
        // Sin «en sangre» ni una cuantificación que ese estudio no tiene (study-choice.ts, plainMention).
        const text = plainMention(queue[index]!, catalog);
        // Solo la pregunta, sin nombrar nada («qué estudios me puedo hacer»): no es un estudio y no va al aviso de la doctora.
        if (isOnlyAsking(text) || isOnlyMethod(text)) continue;
        // Nombre que la lista de opciones mostró recortado («… VIH 4ta Genera…»): el estudio que empieza así.
        const truncated = truncatedCatalogName(text, catalog);
        if (truncated) {
          sure.set(truncated.id, truncated);
          continue;
        }
        // «la enfermedad de chagas», «el virus del dengue»: solo lo que nombra (si no es ya una necesidad o un grupo con esas palabras).
        const disease = withoutDiseaseWords(text);
        if (disease && !needOf(text) && !groupOf(coreOfMention(text), catalog)) {
          queue.push(disease);
          continue;
        }
        // Nombre de un perfil («transaminasas», «perfil lipídico»): sus estudios, como los cotiza la Dra.
        const group = groupOf(coreOfMention(text), catalog);
        if (group) {
          if (group.pending) {
            if (!group.hideOptions) doubt(text, group.studies.filter((study) => !sure.has(study.id)));
          } else for (const study of group.studies) sure.set(study.id, study);
          if (group.note) groupNotes.add(group.note);
          // El nombre del grupo es también una NECESIDAD con complementarios («prueba de embarazo»: la rápida y, debajo, la cuantitativa): se suman como opción, fuera del total (dueño, 01-dic).
          const groupNeed = group.pending ? undefined : needOf(text);
          const needExtras = (groupNeed?.extra ?? []).flatMap((phrase) => studiesForPhrase(phrase)).filter((study) => !sure.has(study.id));
          if (groupNeed && needExtras.length > 0) {
            doubt(groupNeed.name, [...new Map(needExtras.map((study) => [study.id, study])).values()]);
            needLabels.set(groupNeed.name, groupNeed.name);
            groupNotes.add(`«${text}»: ya se cotizó directo lo que elige el laboratorio. Debajo van, fuera del total, otras opciones: menciónalas en una frase, sin enumerarlas ni obligarlo a elegir.${groupNeed.note ? ` ${groupNeed.note}` : ""}`);
          }
          // Depende de un dato que solo tiene el paciente (dueño, 25-nov): se le pide; ninguna opción se cotiza sola.
          if (group.ask) groupNotes.add(`«${text}»: no elijas ni cotices ninguna opción; pídele al paciente este dato con tus palabras, en una o dos frases: ${group.ask}`);
          continue;
        }
        // Una NECESIDAD sin nombre de estudio («nivel de alcohol», «chequeo general», «para la diabetes»): se cotiza directo el estudio que corresponde (src/study-needs.ts) y los complementarios van
        // debajo como sugerencia. Si el texto ya nombra un estudio del catálogo por su nombre, manda ese.
        // Un nombre exacto del catálogo («sifilis igg», «malaria igm») o un pedido explícito de cultivo/biopsia/secreción manda sobre la tabla de necesidades por síntoma.
        const explicitSpecimenProcedure = /\b(?:cultivo|antibiograma|biopsia|secrecion|herida|absceso|histopatologic\w*|citologi\w*)\b/.test(normalizeStudyKey(text));
        let need = isExactCatalogName(text, catalog) || explicitSpecimenProcedure ? undefined : needOf(text);
        // «glucosa por diabetes»: nombró el estudio; se cotiza lo nombrado, sin la explicación de para qué.
        if (need && namesCatalogStudy(text, need)) {
          queue.push(restOfNeed(text, need));
          continue;
        }
        // Si el catálogo ya no tiene el estudio principal de la necesidad, la tabla no aplica: decide el catálogo como siempre (no se deja todo como opción).
        if (need && need.quote.length > 0 && !need.doctor && need.quote.every((phrase) => studiesForPhrase(phrase).length === 0)) need = undefined;
        if (need) {
          // Lo principal se cotiza directo (reglas del laboratorio incluidas); los complementarios van debajo como sugerencia, fuera del total.
          const direct: CatalogStudy[] = [];
          for (const phrase of need.quote) for (const study of studiesForPhrase(phrase)) if (!sure.has(study.id)) { sure.set(study.id, study); direct.push(study); }
          const extras = new Map<string, CatalogStudy>();
          for (const phrase of need.extra ?? []) for (const study of studiesForPhrase(phrase)) if (!sure.has(study.id)) extras.set(study.id, study);
          // Las opciones van bajo el nombre de la necesidad («Para «prueba de embarazo»»), no bajo la frase entera del paciente («Para «disculpe una consulta hacen pruebas de embarazo»»).
          if (extras.size > 0) {
            doubt(need.name, [...extras.values()]);
            needLabels.set(need.name, need.name);
          }
          if (direct.length > 0 || extras.size > 0) groupNotes.add(`«${text}»: busca estudios para «${need.name}» sin nombrar uno. ${direct.length > 0 ? "Ya se cotizó directo el estudio que corresponde (va en la cotización con su precio): dilo en una frase, sin enumerarlo." : ""}${extras.size > 0 ? " Debajo van, fuera del total, otros que suelen sumarse: menciónalos en una frase como opcionales, sin enumerarlos ni obligarlo a elegir." : ""} No diagnostiques; si quiere, su médico puede indicarle otros.${need.note ? ` ${need.note}` : ""}`);
          if (need.doctor) notFound.push(need.doctor);
          if (direct.length > 0 || extras.size > 0 || need.doctor) continue;
        }
        // Solo palabras que describen («alcohol en sangre»): no piden ningún estudio del catálogo; ni se cotiza ni se sugiere (src/mention-guards.ts).
        if (onlyDescriptive(text)) {
          notFound.push(text);
          continue;
        }
        const { matched, groups, unresolved, forms, fuzzy } = resolve(text);
        // Lo escrito no nombra un estudio seguro: se quitan las palabras que no cambian QUÉ estudio es y se vuelve a intentar. Un método que ese estudio no tiene en el catálogo («hbsag elisa» → la
        // regla de siempre, la prueba rápida; dueño, 01-dic) o el sitio de la muestra («cultivo micológico de lámina ungueal»).
        if (groups.length === 0 && matched.every((study) => fuzzy.has(study.name))) {
          const cleaned = withoutUnavailableMethod(text, catalog) ?? withoutSampleSite(text, catalog);
          if (cleaned && cleaned !== normalizeStudyKey(text)) {
            queue.push(cleaned);
            continue;
          }
        }
        // «cualtitativa» puede ser cualitativa o cuantitativa: como no se sabe, cuenta como «sin especificar» y se cotiza la más barata o la que eligió el laboratorio («pcr cualtitativa» → «pcr» → semi).
        if (ambiguousQuantification(text)) {
          const plainer = withoutAmbiguousQuantification(text);
          if (plainer !== text) {
            queue.push(plainer);
            continue;
          }
        }
        // «t3 t4 tsh» (solo espacios): si el conjunto no es un estudio pero CADA palabra sí lo es, se cotiza cada una por separado. También si el conjunto solo salió por PARECIDO y cada palabra es un
        // estudio por su nombre («calcio sodio» no es el «IONOGRAMA 2»). Nunca con palabras que solas no son un estudio («panel pcr 13 patogenos»), y cada palabra tiene que NOMBRAR el estudio
        // (estar en su nombre, ser un alias aprobado o un sinónimo de la lista), no solo parecerse: «copro seriado» no es «coprocultivo» + «… seriado».
        const words = text.split(" ").filter((word) => word.length >= 2);
        const onlyByLikeness = matched.length > 0 && groups.length === 0 && matched.every((study) => fuzzy.has(study.name));
        if ((matched.length === 0 && groups.length === 0 || onlyByLikeness) && words.length >= 2 && words.length <= 6 && words.every((word) => !NOT_ALONE.has(word) && !/^\d+$/.test(word))
          && words.every((word) => { const one = resolve(word); return (one.matched.length > 0 || one.groups.length > 0) && (!onlyByLikeness || one.fuzzy.size === 0) && namesWord(word, studiesOf(one)); })) {
          queue.push(...words);
          continue;
        }
        const candidateGroups = groups.map((ids) => ids.map((id) => byId.get(id)).filter((study): study is CatalogStudy => study !== undefined));
        for (const study of matched) {
          if (!fuzzy.has(study.name)) {
            // Encontrado por su nombre, pero el paciente escribió algo más que ese nombre no tiene y UN estudio sí lo tiene todo: «hemoglobina glicosilad» → la glicosilada, no la «HEMOGLOBINA».
            const review = reviewFuzzy(study, text, catalog);
            sure.set("replace" in review ? review.replace.id : study.id, "replace" in review ? review.replace : study);
            continue;
          }
          const review = reviewFuzzy(study, text, catalog);
          if ("keep" in review) sure.set(review.keep.id, review.keep);
          else if ("replace" in review) sure.set(review.replace.id, review.replace);
          else candidateGroups.push(review.doubt);
        }
        for (const candidates of candidateGroups) {
          // Muestra por defecto EN SANGRE (decisión del dueño, 19-nov): «fósforo», «calcio», «creatinina» a secas → la versión en sangre con ese mismo nombre, si hay UNA. Nunca elige entre dos en sangre.
          // Muestra en sangre, nombre completo, alias compartido y versiones del mismo estudio: la misma decisión que usa la foto de la receta (study-choice.ts).
          const fixed = chooseAmong(candidates, text, catalog);
          if (fixed) for (const study of fixed) sure.set(study.id, study);
          else doubt(text, candidates);
        }
        if (!unresolved) continue;
        // Lo que el motor no resolvió: los estudios más parecidos del catálogo como POSIBLES (nunca como cotización segura). Sin nada seguro en este nombre, la búsqueda es más amplia (como antes).
        const nothing = matched.length === 0 && groups.length === 0;
        const asksPanel = /\bpanel\b/.test(normalizeStudyKey(text));
        const isPanelStudy = (study: CatalogStudy) => /\bpanel\b/.test(normalizeStudyKey(study.name));
        // Un panel nunca por parecido si el paciente no pidió un panel y hay un estudio suelto entre lo parecido (C11). Si lo ÚNICO que existe son paneles («leishmaniasis», «tricomonas»),
        // se ofrecen como opción: es la forma de venderlo y no dejarlo a la doctora (03-dic: «nunca» a secas los mandaba a la doctora).
        const withoutPanels = (list: readonly CatalogStudy[]): CatalogStudy[] => (!asksPanel && list.some((study) => !isPanelStudy(study)) ? list.filter((study) => !isPanelStudy(study)) : [...list]);
        const rawHits = forms.flatMap((form) => searchCatalog(form, catalog, { limit: nothing ? SUGGESTION_LIMIT : 3, minScore: nothing ? 0.5 : 0.6 })).sort((a, b) => b.score - a.score).map((hit) => hit.study).filter((study) => !sure.has(study.id) && sharesIdentity(text, study));
        const hits = withoutPanels(rawHits);
        if (hits.length > 0) doubt(text, [...new Map(hits.map((study) => [study.id, study])).values()].slice(0, nothing ? SUGGESTION_LIMIT : 3));
        else if (nothing) {
          // Antes de dejárselo a la doctora: ¿es una errata de algo del catálogo («hgc» → HCG, «lipsaa» → LIPASA)? Y si no, ¿qué cree el modelo que quiso escribir? Las dos son solo SUGERENCIAS.
          // Errata de un nombre con elección del laboratorio («hgc» → «hcg» → la HCG cualitativa): se sugiere esa.
          const typos = typoSuggestions(forms, catalog, sure);
          const rawSuggested = typos.length > 0 ? typos : guessedStudies(text);
          const suggested = withoutPanels(rawSuggested);
          if (suggested.length > 0) {
            doubt(text, [...new Map(suggested.map((study) => [study.id, study])).values()].slice(0, SUGGESTION_LIMIT));
            typoLabels.add(text);
          } else notFound.push(text);
        }
        } finally {
          if (sureBefore) toSampleOption(plainMention(queue[index]!, catalog), sureBefore);
        }
      }
      // RAZONAMIENTO MÉDICO antes de preguntar (dueño, 06-dic): las dudas que las reglas fijas dejaron (no las erratas, ni los complementarios de una necesidad, ni las de otra muestra) se
      // le pasan con TODO el pedido. En «on», lo que elige entra a la cotización (sin nota aparte); en «shadow» solo se registra. Si no decide, la duda sigue como hoy.
      const reasoned: DoubtDecision[] = [];
      // Dudas que el razonamiento decidió: sus opciones ya no se muestran (las de las demás dudas sí).
      const decidedLabels = new Set<string>();
      if (options.reasoning) {
        const open = [...doubtGroups].filter(([label]) => !typoLabels.has(label) && !needLabels.has(label) && !sampleNotes.has(label))
          .map(([label, list]) => ({ label, candidates: list.filter((study) => !sure.has(study.id)) }));
        const decisions = await options.reasoning.resolve({ context: [context?.patientText ?? "", ...written], quoted: [...sure.values()].map((study) => study.name), groups: open, source: "TEXT" });
        if (options.reasoning.mode === "on") {
          const sameLabel = (label: string) => label.replace(/\s+/g, " ").trim().slice(0, 200);
          for (const decision of decisions) {
            const group = open.find((item) => sameLabel(item.label) === decision.label && decision.chosen.every((study) => item.candidates.some((candidate) => candidate.id === study.id)));
            if (!group || decidedLabels.has(group.label)) continue;
            for (const study of decision.chosen) sure.set(study.id, study);
            decidedLabels.add(group.label);
            reasoned.push(decision);
          }
        }
      }
      const stillDoubtful = new Set([...doubtGroups].filter(([label]) => !decidedLabels.has(label)).flatMap(([, list]) => list.map((study) => study.id)));
      const possible = [...doubtful.values()].filter((study) => !sure.has(study.id) && stillDoubtful.has(study.id));
      const optionGroups = [...doubtGroups].filter(([label]) => !decidedLabels.has(label)).map(([label, list]) => ({ label, studies: list.filter((study) => !sure.has(study.id)), typo: typoLabels.has(label), ...(sampleNotes.has(label) ? { sample: sampleNotes.get(label)! } : {}), ...(needLabels.has(label) ? { max: 10, optional: true } : {}) })).filter((item) => item.studies.length > 0);
      const facts: Array<Omit<Fact, "id">> = [];
      if (sure.size > 0) facts.push({ source: "QUOTE_ENGINE", text: `Estudios identificados con certeza en el catálogo (${sure.size}): ${[...sure.values()].map((study) => study.name).join("; ")}`, refs: [...sure.keys()].map((id) => `study:${id}`) });
      if (possible.length > 0) facts.push({ source: "CATALOG", text: `Estudios POSIBLES para lo que pidió, sin confirmar (el sistema los muestra numerados con su precio, fuera del total, agrupados por lo que pidió): ${optionGroups.map((item) => `«${item.label}»: ${item.studies.slice(0, OPTIONS_PER_MENTION).map((study) => study.name).join("; ")}`).join(" · ")}`, refs: possible.slice(0, OPTIONS_TOTAL_LIMIT).map((study) => `option:${study.id}`) });
      for (const note of groupNotes) facts.push({ source: "QUOTE_ENGINE", text: note, refs: [] });
      for (const [label, sample] of sampleNotes) facts.push({ source: "CATALOG", text: `«${label}»: lo pidió en sangre, pero ese estudio se hace en muestra de ${sample}. Va debajo como opción, sin sumar al total: dile en una frase, con naturalidad, que se realiza en ${sample} y pregúntale si lo quiere así. No digas que no lo hacemos.`, refs: [] });
      const typoGroups = optionGroups.filter((item) => item.typo);
      if (typoGroups.length > 0) facts.push({ source: "CATALOG", text: `Lo que escribió como ${typoGroups.map((item) => `«${item.label}»`).join(", ")} parece un error de tipeo o una abreviatura: el sistema le muestra debajo lo que quizá quiso decir, con su precio, para que lo confirme. En una frase pregúntale si es eso (sin repetir nombres ni precios); si responde que sí, se agrega a la cotización.`, refs: [] });
      // Lo que no se parece a nada del catálogo: lo confirma LA DOCTORA (indicación del laboratorio, 20-nov). El sistema lo dice en un bloque fijo; el modelo no debe decir que no lo tenemos.
      if (notFound.length > 0) facts.push({ source: "QUOTE_ENGINE", text: `Estudios que confirma la doctora (el sistema ya lo dice en un bloque debajo, con la lista): ${notFound.join("; ")}. NO sabes si se realizan: no digas que sí ni que no (ni «podemos hacerlos» ni «no los tenemos»), no menciones otros laboratorios y no los enumeres en tu texto; solo que esos se los confirma la doctora.`, refs: [] });
      const blocks: string[] = [];
      if (sure.size > 0) {
        const item: SessionItem = { id: "agent", seq: 1, kind: "TEXT", status: "RESOLVED", studyIds: [...sure.keys()], ambiguous: [], unresolved: 0, reasons: [] };
        const evaluation = evaluateSession([item], [...catalog]);
        if (evaluation.kind === "QUOTE") {
          const complete = possible.length === 0 && notFound.length === 0;
          facts.push({ source: "QUOTE_ENGINE", text: complete ? quoteNote : `${quoteNote} La cotización es PARCIAL: solo suma los estudios identificados con certeza.${possible.length > 0 ? " Debajo van los POSIBLES con su precio y la pregunta de si agrega alguno: no la repitas." : ""}${notFound.length > 0 ? " Debajo también va el aviso de los que confirma la doctora." : ""}`, refs: [] });
          // Cada estudio con su tiempo de entrega junto al precio (dueño, 20-nov); «Tu cotización»: el paciente escribió los estudios, no mandó una receta.
          blocks.push(formatSessionQuote(evaluation.lines, evaluation.duplicates, QUOTE_TEXTS, { catalog, title: "Tu cotización" }));
          // El tiempo de entrega va en el bloque, pero el redactor no lo veía y decía «no tengo confirmado el tiempo de entrega» encima de «(entrega: en el día)» (caso real 21-nov, progesterona).
          const turnarounds = [...sure.values()].map((study) => `${study.name}: ${study.turnaroundText?.trim() || "lo confirma la doctora"}`);
          facts.push({ source: "QUOTE_ENGINE", text: `Tiempo de entrega de cada estudio cotizado (ya va en la cotización, junto a su precio): ${turnarounds.join("; ")}. Si pregunta cuánto tarda o cuándo sale, dilo con estos datos o di que va en la cotización; nunca digas que no tienes el tiempo de entrega.`, refs: [] });
        }
      }
      // Sin nota «Lo elegimos por ti» (dueño, 06-dic: «es innecesario»): lo elegido va en la cotización como cualquier otro estudio.
      if (reasoned.length > 0 && blocks.length > 0) {
        facts.push({ source: "QUOTE_ENGINE", text: `Ya está en la cotización con su precio, como cualquier otro estudio: ${reasoned.map((decision) => `«${decision.label}» → ${decision.chosen.map((study) => study.name).join(" + ")}`).join("; ")}. No digas que se eligió, no lo presentes como una duda ni pidas que lo confirme.`, refs: reasoned.flatMap((decision) => decision.chosen.map((study) => `study:${study.id}`)) });
      }
      const optionsBlock = formatGroupedOptions(optionGroups, blocks.length > 0);
      if (optionsBlock) blocks.push(optionsBlock);
      const doctorBlock = formatDoctorConfirms(notFound);
      if (doctorBlock) blocks.push(doctorBlock);
      if (blocks.length > 0) return { facts, blocks };
      return facts.length > 0 ? { facts } : { noData: "NOT_QUOTABLE" };
    }
  };
}

// ───────────── PREPARACIÓN de un estudio (revisión del 24-nov): el texto de la lista del laboratorio («Preparacion:» de lab_tests.notes) ─────────────
// Qué estudios nombra un texto libre («¿para un hemograma es necesario ir en ayunas?»): tramos de 1 a 4 palabras que son un perfil conocido o que se parecen MUCHO a un estudio del catálogo (nombre, alias o
// sinónimo). Del tramo más largo al más corto; cada palabra se usa una sola vez. Solo para responder la preparación: nunca cotiza.
const PREP_SKIP = new Set(["para", "un", "una", "el", "la", "los", "las", "de", "del", "en", "es", "son", "que", "y", "o", "como", "cual", "cuales", "necesario", "necesita", "necesito", "vaya", "ir", "voy", "tengo", "tiene", "hay", "sin", "comer", "ayuno", "ayunas", "preparacion", "prepararme", "debo", "puedo", "hacer", "hacerme", "examen", "estudio", "analisis", "prueba", "muestra", "junto", "recojo", "llevo", "traigo", "me", "mi", "se", "si", "no", "con", "por", "favor", "hola", "buenas", "dias", "tardes", "noches", "cuanto", "tiempo", "horas", "requiere", "requisito", "requisitos", "24", "hrs"]);
export function studiesNamedIn(text: string, catalog: readonly CatalogStudy[], limit = 6): CatalogStudy[] {
  const tokens = normalizeStudyKey(text.slice(0, 600)).split(" ").filter(Boolean);
  const used = new Set<number>();
  const found = new Map<string, CatalogStudy>();
  for (let size = Math.min(4, tokens.length); size >= 1; size--) {
    for (let start = 0; start + size <= tokens.length; start++) {
      const indices = Array.from({ length: size }, (_, offset) => start + offset);
      if (indices.some((index) => used.has(index))) continue;
      const window = indices.map((index) => tokens[index]!);
      if (PREP_SKIP.has(window[0]!) || PREP_SKIP.has(window[window.length - 1]!) || window.every((word) => PREP_SKIP.has(word) || word.length < 3)) continue;
      const phrase = window.join(" ");
      const group = groupOf(phrase, catalog);
      const hits = group ? group.studies : (() => {
        // El nombre del estudio EMPIEZA con lo escrito («microalbuminuria» → «MICROALBUMINURIA OCASIONAL (…)»); si no, el parecido fuerte del buscador.
        const starts = catalog.filter((study) => study.active && !isPanel(study) && (study.normalizedName === phrase || study.normalizedName.startsWith(`${phrase} `) || (study.normalizedAliases ?? []).includes(phrase)));
        const ranked = starts.length > 0 && starts.length <= 4 ? starts : (() => {
          const list = searchCatalog(phrase, catalog, { limit: 4, minScore: 0.8 });
          const best = list[0]?.score ?? 0;
          return list.filter((hit) => hit.score >= best - 0.05 && !isPanel(hit.study)).slice(0, 3).map((hit) => hit.study);
        })();
        // Varias versiones del mismo estudio: la que se cotizaría («tsh» → TSH (ECLIA), no la neonatal).
        return ranked.length > 1 ? chooseVersions(ranked, phrase) ?? ranked : ranked;
      })();
      if (hits.length === 0) continue;
      for (const study of hits) found.set(study.id, study);
      for (const index of indices) used.add(index);
    }
  }
  return [...found.values()].slice(0, limit);
}

// «Mismas condiciones que Ionograma en orina»: también va la preparación de ese estudio.
const SAME_AS = /mismas condiciones que (?:el |la |los |las )?(.+?)[.\s]*$/i;
export const PREPARATION_GUIDE = "Dila con tus palabras, clara y breve, SIN cambiar ni agregar indicaciones. Si indica ayuno de 8 a 12 horas, recomiéndale que la toma sea dentro de ese rango, ayúdale a calcular la hora según la hora de su última comida (si te la dice) y adviértele que un ayuno de más de 12 horas puede alterar el resultado. No le digas que lo consulte con su médico.";
export function preparationFactsFor(studies: readonly CatalogStudy[], catalog: readonly CatalogStudy[]): Array<Omit<Fact, "id">> {
  const lines: string[] = [];
  const refs: string[] = [];
  for (const study of studies) {
    const text = study.preparationText?.trim();
    if (!text) continue;
    const same = SAME_AS.exec(text)?.[1];
    const referenced = same ? studiesNamedIn(same, catalog, 1)[0] : undefined;
    const extra = referenced?.preparationText && referenced.id !== study.id ? ` (${referenced.name}: ${referenced.preparationText})` : "";
    lines.push(`«${study.name}»: ${text}${extra}`);
    refs.push(`preparation:${study.id}`);
  }
  if (lines.length === 0) return [];
  return [{ source: "CATALOG", text: `Preparación indicada por el laboratorio (su lista de estudios): ${lines.join(" · ")}. ${PREPARATION_GUIDE}`, refs }];
}
export function studyPreparationTool(options: { loadCatalog: () => Promise<readonly CatalogStudy[]> }): ToolDef {
  return {
    name: "study_preparation",
    description: "Preparación, ayuno y condiciones de toma de muestra de los estudios que nombra el paciente (texto de la lista del laboratorio). Pasa en \"text\" los estudios o la pregunta.",
    readOnly: true,
    input: z.object({ text: z.string().min(2).max(1500) }).strict(),
    async run(input) {
      const catalog = withJoinedAcronyms(await options.loadCatalog());
      const facts = preparationFactsFor(studiesNamedIn((input as { text: string }).text, catalog), catalog);
      return facts.length > 0 ? { facts } : { noData: "NO_STUDY" };
    }
  };
}

// La última cotización entregada y la última receta leída (memoria): solo nombres del catálogo; nunca texto del paciente ni precios. Es lo único que la memoria estructurada aporta que el historial de mensajes no
// trae bien (qué estudios se cotizaron y qué leyó el motor de recetas de una foto).
export function conversationStateTool(options: { reader: ConversationReader; contactKey: string; loadCatalog?: () => Promise<readonly CatalogStudy[]> }): ToolDef {
  return {
    name: "conversation_state",
    description: "Los estudios de la última cotización entregada y de la última receta enviada por el paciente en esta conversación.",
    readOnly: true,
    input: z.object({}).strict(),
    async run() {
      const state = await options.reader.stateOf(options.contactKey);
      if (!state) return { noData: "NO_STATE" };
      const facts: Array<Omit<Fact, "id">> = [];
      const names = async (ids: readonly string[]): Promise<string[]> => {
        const byId = new Map((await options.loadCatalog?.() ?? []).map((study) => [study.id, study.name]));
        return ids.map((id) => byId.get(id)).filter((name): name is string => name !== undefined);
      };
      const lastQuote = [...state.artifacts].reverse().find((artifact) => artifact.kind === "QUOTE" && artifact.studyIds.length > 0);
      if (lastQuote && options.loadCatalog) {
        const list = await names(lastQuote.studyIds);
        if (list.length > 0) facts.push({ source: "CONVERSATION_STATE", text: `Última cotización entregada en esta conversación: ${list.join("; ")}`, refs: lastQuote.studyIds.map((id) => `study:${id}`) });
      }
      // La última receta leída por el motor de fotos (por nombres del catálogo) y cuántos puntos no se reconocieron.
      const lastRecipe = [...state.artifacts].reverse().find((artifact) => artifact.kind === "RECIPE");
      if (lastRecipe && options.loadCatalog && (lastRecipe.studyIds.length > 0 || lastRecipe.unrecognized > 0)) {
        const list = await names(lastRecipe.studyIds);
        const pending = lastRecipe.unrecognized > 0 ? ` y ${lastRecipe.unrecognized} punto${lastRecipe.unrecognized === 1 ? "" : "s"} sin reconocer` : "";
        facts.push({ source: "CONVERSATION_STATE", text: `Última receta enviada por el paciente: ${list.length > 0 ? list.join("; ") : "ningún estudio reconocido"}${pending}`, refs: lastRecipe.studyIds.map((id) => `study:${id}`) });
      }
      return facts.length > 0 ? { facts } : { noData: "NO_STATE" };
    }
  };
}
