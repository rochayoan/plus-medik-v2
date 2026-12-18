import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentPilot } from "../src/agent/pilot.js";
import type { RecentEntry } from "../src/agent/contracts.js";
import { resolveAgentSettings } from "../src/agent/openai.js";
import { answerFromBusinessData } from "../src/business-answers.js";
import type { AuditLease, AuditRepository } from "../src/audit.js";
import type { CrmHandoff } from "../src/crm-outbox/types.js";
import { homeVisitStageOf } from "../src/home-visit.js";
import { menuChoiceDecision } from "../src/greeting-menu.js";
import { resultsStageOf } from "../src/results-silence.js";
import { loadActiveCatalog } from "../src/supabase-catalog.js";
import { createTextHandler, type HandoffSink } from "../src/text-handler.js";
import { processTurns, type IncomingTurn } from "../src/turns.js";
import type { QuoteDeps } from "../src/whatsapp-quote.js";

type Path = "MENU" | "RESULTADOS_PIDE" | "RESULTADOS_GRACIAS" | "SILENCIO" | "AGENTE" | "COTIZA" | "DERIVA";
type Expected = {
  contiene?: string[];
  no_contiene?: string[];
  camino?: Path;
  cotiza?: string[];
  total?: number;
  sin_respuesta?: boolean;
  max_lineas?: number;
};
type ScenarioStep = {
  paciente?: string;
  lote?: string[];
  imagen?: string;
  staff?: string;
  esperar?: string;
  espera?: Expected;
};
type Scenario = {
  id: string;
  descripcion: string;
  pasos: ScenarioStep[];
  limite_diario_desde?: number;
};
type HistoryEntry = RecentEntry & { at: string };
type ScenarioRun = {
  id: string;
  descripcion: string;
  intento: number;
  modelUsed: boolean;
  apiUsage: { inputTokens: number; outputTokens: number; calls: number };
  steps: Array<{
    indice: number;
    entrada: string;
    respuesta: string;
    camino: string;
    herramientas: string[];
    latenciaMs: number;
    estado: "PASÓ" | "FALLÓ" | "SIN_EXPECTATIVAS";
    errores: string[];
    espera?: Expected;
  }>;
  crm: Array<{ label?: string; reasons: string[]; state: string }>;
  logs: Array<{ event: string; data: Record<string, unknown> }>;
  history: HistoryEntry[];
  passed: boolean;
};

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scenarioDir = join(projectRoot, "scripts", "data", "flujos");
const outputDir = join(projectRoot, "analisis-local");
const syntheticPhone = "59170000001";
const contactKey = "abcdef0123456789abcdef0123456789";
const lease: AuditLease = { owner: "simulador-en-memoria", fence: 1 };
let messageSequence = 0;

function assertScenario(value: unknown, source: string): Scenario {
  if (!value || typeof value !== "object") throw new Error(`Escenario inválido en ${source}: se esperaba un objeto.`);
  const scenario = value as Partial<Scenario>;
  if (typeof scenario.id !== "string" || !scenario.id.trim()) throw new Error(`Escenario inválido en ${source}: falta id.`);
  if (typeof scenario.descripcion !== "string" || !scenario.descripcion.trim()) throw new Error(`Escenario ${scenario.id}: falta descripcion.`);
  if (!Array.isArray(scenario.pasos) || scenario.pasos.length < 3 || scenario.pasos.length > 10) {
    throw new Error(`Escenario ${scenario.id}: pasos debe contener entre 3 y 10 mensajes/pasos.`);
  }
  for (const [index, raw] of scenario.pasos.entries()) {
    if (!raw || typeof raw !== "object") throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: paso inválido.`);
    const step = raw as ScenarioStep;
    if (![step.paciente, step.lote, step.imagen, step.staff, step.esperar].some((item) => item !== undefined)) {
      throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: falta paciente, lote, imagen, staff o esperar.`);
    }
    if (step.lote && (!Array.isArray(step.lote) || step.lote.length === 0 || step.lote.some((text) => typeof text !== "string" || !text.trim()))) {
      throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: lote debe ser una lista de textos no vacíos.`);
    }
    if (step.paciente !== undefined && typeof step.paciente !== "string") throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: paciente debe ser texto.`);
    if (step.imagen !== undefined && typeof step.imagen !== "string") throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: imagen debe ser un nombre ficticio.`);
    if (step.staff !== undefined && typeof step.staff !== "string") throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: staff debe ser texto.`);
    if (step.esperar !== undefined && typeof step.esperar !== "string") throw new Error(`Escenario ${scenario.id}, paso ${index + 1}: esperar debe ser duración como 2h.`);
  }
  return scenario as Scenario;
}

async function loadScenarios(): Promise<Scenario[]> {
  const names = (await readdir(scenarioDir)).filter((name) => name.endsWith(".json")).sort();
  if (names.length === 0) throw new Error(`No hay escenarios JSON en ${scenarioDir}.`);
  const loaded = await Promise.all(names.map(async (name) => {
    const source = join(scenarioDir, name);
    return assertScenario(JSON.parse(await readFile(source, "utf8")) as unknown, name);
  }));
  const ids = new Set<string>();
  for (const scenario of loaded) {
    if (ids.has(scenario.id)) throw new Error(`Id de escenario repetido: ${scenario.id}.`);
    ids.add(scenario.id);
  }
  return loaded;
}

function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/i.exec(value.trim());
  if (!match) throw new Error(`Duración de espera inválida: ${value}. Usa minutos (m), horas (h) o días (d).`);
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  return amount * (unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
}

function fold(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function matches(value: string, expected: string): boolean {
  if (expected.startsWith("/") && expected.lastIndexOf("/") > 0) {
    const lastSlash = expected.lastIndexOf("/");
    const expression = expected.slice(1, lastSlash);
    const flags = expected.slice(lastSlash + 1) || "i";
    return new RegExp(expression, flags).test(value);
  }
  return fold(value).includes(fold(expected));
}

function pathOf(logs: readonly { event: string; data: Record<string, unknown> }[], hasResponse: boolean): string {
  const latest = (event: string) => logs.filter((entry) => entry.event === event).at(-1)?.data;
  const results = latest("results_path");
  if (results?.action === "ASK" || results?.action === "ASK_NAME") return "RESULTADOS_PIDE";
  if (results?.action === "THANKS") return "RESULTADOS_GRACIAS";
  if (results?.action === "SILENT") return "SILENCIO";
  if (logs.some((entry) => entry.event === "reply_withheld" && entry.data.reason === "limited")) return "SILENCIO";
  if (latest("agent_menu")?.event === "INVALID_CHOICE") return "MENU";
  if (latest("text_turn")?.handoff === "recorded") return "DERIVA";
  if (latest("human_request_path")?.action === "ACK" || latest("home_visit_path")?.action === "THANKS") return "DERIVA";
  const pilot = latest("agent_pilot");
  const menu = latest("agent_menu");
  if (pilot?.status === "MENU" || menu?.event === "SHOWN") return "MENU";
  if (pilot?.status === "SILENT") return "SILENCIO";
  if (pilot?.handoff === "REGISTERED" || logs.some((entry) => entry.event === "reply_withheld_handoff" && entry.data.state === "REGISTERED")) return "DERIVA";
  if (pilot?.withQuote === true) return "COTIZA";
  return hasResponse ? "AGENTE" : "SILENCIO";
}

function verify(expected: Expected | undefined, reply: string, outputs: readonly string[], path: string): string[] {
  if (!expected) return [];
  const errors: string[] = [];
  for (const phrase of expected.contiene ?? []) if (!matches(reply, phrase)) errors.push(`No contiene "${phrase}".`);
  for (const phrase of expected.no_contiene ?? []) if (matches(reply, phrase)) errors.push(`Contiene texto prohibido "${phrase}".`);
  if (expected.camino && path !== expected.camino) errors.push(`Camino ${path}; se esperaba ${expected.camino}.`);
  for (const study of expected.cotiza ?? []) if (!matches(reply, study)) errors.push(`No cotiza "${study}".`);
  if (expected.total !== undefined) {
    const totalLine = /^\s*(?:💰\s*)?\*?Total de los estudios cotizados:\s*Bs\s*([0-9]+(?:[.,][0-9]{1,2})?)\*?\s*$/im.exec(reply);
    const actual = totalLine ? Number(totalLine[1]!.replace(",", ".")) : Number.NaN;
    if (!Number.isFinite(actual) || Math.abs(actual - expected.total) > 0.01) errors.push(`Total ${Number.isFinite(actual) ? actual : "no encontrado"} Bs; se esperaba ${expected.total} Bs.`);
  }
  if (expected.sin_respuesta && outputs.length > 0) errors.push(`Se esperaba silencio y hubo ${outputs.length} respuesta(s).`);
  if (!expected.sin_respuesta && outputs.length === 0 && (expected.contiene?.length || expected.cotiza?.length || expected.total !== undefined)) errors.push("Se esperaba una respuesta y no se envió ninguna.");
  if (expected.max_lineas !== undefined && reply.split(/\r?\n/).length > expected.max_lineas) errors.push(`Respuesta de ${reply.split(/\r?\n/).length} líneas; máximo ${expected.max_lineas}.`);
  return errors;
}

function makeAudit(options: { limitFrom?: number; isPaused: () => boolean }): AuditRepository {
  let runSequence = 0;
  let reservationSequence = 0;
  return {
    async claim() {
      if (options.isPaused()) return { kind: "duplicate", processingStatus: "HUMAN_PAUSED", reason: "HUMAN_PAUSED" };
      return { kind: "claimed", runId: `sim-run-${++runSequence}`, lease, takeover: false, seq: runSequence };
    },
    async renewLease() { return true; },
    async recordIgnored() {},
    async recordEvidence() {},
    async recordFailure() {},
    async reserveSend() {
      reservationSequence += 1;
      return options.limitFrom !== undefined && reservationSequence >= options.limitFrom ? "limited" : "reserved";
    },
    async confirmSend() { return "proceed"; },
    async recordReply() {}
  };
}

function recentEntries(history: HistoryEntry[], ids: Array<string | undefined>, excluded: readonly string[]): RecentEntry[] {
  return history
    .map((entry, index) => ({ entry, id: ids[index] }))
    .filter(({ id }) => id === undefined || !excluded.includes(id))
    .slice(-7)
    .map(({ entry }) => ({ ...entry }));
}

async function runScenario(scenario: Scenario, attempt: number, model: NonNullable<ReturnType<typeof resolveAgentSettings>>, catalog: Awaited<ReturnType<typeof loadActiveCatalog>>): Promise<ScenarioRun> {
  const history: HistoryEntry[] = [];
  const historyIds: Array<string | undefined> = [];
  const logs: ScenarioRun["logs"] = [];
  const sent: string[] = [];
  const crm: ScenarioRun["crm"] = [];
  let nowMs = Date.now();
  let humanPausedUntil = 0;
  let messageCounter = 0;
  const log = (event: string, data: Record<string, unknown>) => logs.push({ event, data });
  const append = (entry: HistoryEntry, messageId?: string) => {
    history.push(entry);
    historyIds.push(messageId);
  };
  const recent = (excludeIds: readonly string[] = []) => recentEntries(history, historyIds, excludeIds);
  const pilot = createAgentPilot({
    model: model.model,
    modelName: model.modelName,
    phones: new Set([syntheticPhone]),
    switch: { enabled: async () => true },
    handoffEnabled: true,
    now: () => nowMs,
    context: {
      loadCatalog: async () => catalog,
      answer: async (question) => answerFromBusinessData(question),
      contactKeyFor: () => contactKey,
      recent: async ({ excludeIds }) => recent(excludeIds),
      capabilities: { handoff: true, quote: true }
    },
    log
  });
  const fakeCrm: CrmHandoff = {
    async submit(_ctx, cases) {
      for (const item of cases) crm.push({ ...(item.label ? { label: item.label } : {}), reasons: [...item.reasons], state: "REGISTERED" });
      return cases.map(() => ({ state: "REGISTERED" as const }));
    },
    async submitSessionReview() { return []; }
  };
  const fakeTextHandoff: HandoffSink = {
    operational: true,
    async record(request) {
      crm.push({ reasons: [request.reason], state: "REGISTERED" });
      return "RECORDED";
    }
  };
  const textHandler = createTextHandler({ log, handoff: fakeTextHandoff, attention: true });
  const audit = makeAudit({
    ...(scenario.limite_diario_desde !== undefined ? { limitFrom: scenario.limite_diario_desde } : {}),
    isPaused: () => nowMs < humanPausedUntil
  });
  const deps: QuoteDeps = {
    audit,
    loadCatalog: async () => catalog,
    downloadImage: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]) }),
    analyze: async () => { throw new Error("El simulador no ejecuta análisis de imágenes."); },
    sendText: async (_to, body) => {
      sent.push(body);
      append({ from: "ASSISTANT", text: body, at: new Date(nowMs).toISOString() });
    },
    log,
    leaseRenewIntervalMs: 3_600_000,
    turns: {
      contactKeyFor: () => contactKey,
      resultsStage: async () => resultsStageOf(recent()),
      homeVisitStage: async () => homeVisitStageOf(recent()),
      menuChoice: async ({ text, sentAt }) => {
        const decision = menuChoiceDecision(text, recent(), sentAt === undefined ? undefined : sentAt * 1000);
        if (!decision) return undefined;
        return decision.alreadyAnswered
          ? { canonical: decision.option.canonical, alreadyAnswered: true as const }
          : decision.option.canonical;
      },
      afterMenu: async () => recent().at(-1)?.from === "ASSISTANT" && /cotizar estudios|resultados|ubicaci[oó]n/i.test(recent().at(-1)?.text ?? ""),
      agentPilot: pilot,
      crmHandoff: fakeCrm,
      handlers: { text: textHandler },
      ignorePayment: true,
      ...(scenario.limite_diario_desde !== undefined ? { dailyCap: { max: scenario.limite_diario_desde - 1, windowSeconds: 86_400 } } : {})
    }
  };
  const stepResults: ScenarioRun["steps"] = [];
  let apiInputTokens = 0;
  let apiOutputTokens = 0;
  let apiCalls = 0;
  let modelUsed = false;

  for (const [index, step] of scenario.pasos.entries()) {
    nowMs += 1000;
    if (step.esperar) nowMs += parseDuration(step.esperar);
    const startOutput = sent.length;
    const startLog = logs.length;
    const startTime = performance.now();
    const incoming: IncomingTurn[] = [];
    const patientMessages = step.lote ?? (step.paciente !== undefined ? [step.paciente] : []);
    for (const text of patientMessages) {
      const messageId = `sim-${scenario.id}-${attempt}-${++messageCounter}`;
      append({ from: "PATIENT", text, at: new Date(nowMs).toISOString() }, messageId);
      incoming.push({ messageId, from: syntheticPhone, kind: "TEXT", text, timestamp: Math.floor(nowMs / 1000) });
    }
    if (step.imagen) {
      const messageId = `sim-${scenario.id}-${attempt}-image-${++messageCounter}`;
      append({ from: "PATIENT", text: `[imagen ficticia: ${step.imagen}]`, at: new Date(nowMs).toISOString() }, messageId);
      incoming.push({ messageId, from: syntheticPhone, kind: "IMAGE", mediaId: `ficticia-${step.imagen}`, timestamp: Math.floor(nowMs / 1000) });
    }
    if (step.staff !== undefined) {
      append({ from: "STAFF", text: step.staff, at: new Date(nowMs).toISOString() });
      humanPausedUntil = nowMs + 24 * 60 * 60 * 1000;
    }
    if (incoming.length > 0) await processTurns(incoming, deps);
    const latencyMs = Math.round(performance.now() - startTime);
    const outputs = sent.slice(startOutput);
    const reply = outputs.join("\n");
    const stepLogs = logs.slice(startLog);
    const path = pathOf(stepLogs, outputs.length > 0);
    const pilotLogs = stepLogs.filter((entry) => entry.event === "agent_pilot");
    const tools = pilotLogs.flatMap((entry) => Array.isArray(entry.data.tools)
      ? (entry.data.tools as Array<{ tool?: unknown }>).flatMap((tool) => typeof tool.tool === "string" ? [tool.tool] : [])
      : []);
    for (const entry of pilotLogs) {
      const usage = entry.data.usage;
      if (usage && typeof usage === "object") {
        const usageRecord = usage as Record<string, unknown>;
        if (typeof usageRecord.inputTokens === "number") apiInputTokens += usageRecord.inputTokens;
        if (typeof usageRecord.outputTokens === "number") apiOutputTokens += usageRecord.outputTokens;
        if (typeof usageRecord.calls === "number") apiCalls += usageRecord.calls;
        modelUsed ||= typeof usageRecord.calls === "number" && usageRecord.calls > 0;
      }
      modelUsed ||= ["VERIFIED", "REJECTED", "MODEL_ERROR", "HANDOFF_FAILED"].includes(String(entry.data.status));
    }
    const errors = verify(step.espera, reply, outputs, path);
    stepResults.push({
      indice: index + 1,
      entrada: step.staff !== undefined ? `RECEPCIÓN: ${step.staff}` : patientMessages.length ? patientMessages.join(" + ") : step.imagen ? `IMAGEN FICTICIA: ${step.imagen}` : `esperar ${step.esperar}`,
      respuesta: reply || "(sin respuesta)",
      camino: path,
      herramientas: [...new Set(tools)],
      latenciaMs: latencyMs,
      estado: step.espera ? (errors.length ? "FALLÓ" : "PASÓ") : "SIN_EXPECTATIVAS",
      errores: errors,
      ...(step.espera ? { espera: step.espera } : {})
    });
  }
  const modelUsage = { inputTokens: apiInputTokens, outputTokens: apiOutputTokens, calls: apiCalls };
  return {
    id: scenario.id,
    descripcion: scenario.descripcion,
    intento: attempt,
    modelUsed,
    apiUsage: modelUsage,
    steps: stepResults,
    crm,
    logs,
    history,
    passed: stepResults.every((step) => step.estado !== "FALLÓ")
  };
}

function scenarioReport(run: ScenarioRun): void {
  const failures = run.steps.filter((step) => step.estado === "FALLÓ").length;
  console.log(`${failures === 0 ? "✓" : "✗"} ${run.id} · intento ${run.intento} · ${run.apiUsage.calls} llamada(s) · ${run.steps.reduce((sum, step) => sum + step.latenciaMs, 0)} ms`);
  for (const step of run.steps) {
    if (step.estado === "SIN_EXPECTATIVAS") continue;
    console.log(`  ${step.estado === "PASÓ" ? "✓" : "✗"} paso ${step.indice} · ${step.camino} · ${step.entrada}`);
    if (step.errores.length) console.log(`    ${step.errores.join(" ")}`);
    if (step.respuesta !== "(sin respuesta)") console.log(`    ${step.respuesta.replace(/\n/g, "\n    ")}`);
  }
}

async function main(): Promise<void> {
  const settings = resolveAgentSettings(process.env, () => {});
  if (!settings) throw new Error("Agente apagado o mal configurado: revisa las banderas y claves requeridas en .env; no se muestran sus valores.");
  const allScenarios = await loadScenarios();
  const filter = process.env.ESCENARIOS?.split("|").map((id) => id.trim().toLowerCase()).filter(Boolean);
  const scenarios = filter ? allScenarios.filter((scenario) => filter.some((part) => scenario.id.toLowerCase().includes(part))) : allScenarios;
  const missing = filter?.filter((part) => !scenarios.some((scenario) => scenario.id.toLowerCase().includes(part))) ?? [];
  if (missing.length) throw new Error(`No se encontraron escenarios que coincidan con: ${missing.join(", ")}.`);
  if (scenarios.length === 0) throw new Error("No hay escenarios seleccionados.");

  const catalog = await loadActiveCatalog();
  console.log(`Escenarios: ${scenarios.length} | catálogo en memoria: ${catalog.length} estudios | modelo: ${settings.modelName} | envíos reales: 0 | escritura en Supabase: 0\n`);
  const runs: ScenarioRun[] = [];
  for (const scenario of scenarios) {
    const first = await runScenario(scenario, 1, settings, catalog);
    runs.push(first);
    scenarioReport(first);
    if (!first.passed && first.modelUsed) {
      for (const attempt of [2, 3]) {
        const repeated = await runScenario(scenario, attempt, settings, catalog);
        runs.push(repeated);
        scenarioReport(repeated);
      }
    }
  }

  const summary = scenarios.map((scenario) => {
    const attempts = runs.filter((run) => run.id === scenario.id);
    const failed = attempts.filter((run) => !run.passed).length;
    return {
      id: scenario.id,
      attempts: attempts.length,
      passed: failed < 2,
      intermittent: failed === 1,
      stableFailure: failed >= 2,
      calls: attempts.reduce((sum, run) => sum + run.apiUsage.calls, 0),
      inputTokens: attempts.reduce((sum, run) => sum + run.apiUsage.inputTokens, 0),
      outputTokens: attempts.reduce((sum, run) => sum + run.apiUsage.outputTokens, 0)
    };
  });
  const date = new Date().toLocaleDateString("en-CA");
  await mkdir(outputDir, { recursive: true });
  const jsonPath = join(outputDir, `flujos-${date}.json`);
  await writeFile(jsonPath, `${JSON.stringify({
    fecha: date,
    modelo: settings.modelName,
    catalogoEstudios: catalog.length,
    seguridad: { envioWhatsApp: false, escrituraSupabase: false, auditoria: "en memoria", crm: "simulado" },
    resumen: summary,
    corridas: runs
  }, null, 2)}\n`, "utf8");
  const failedScenarios = summary.filter((item) => !item.passed);
  const calls = summary.reduce((sum, item) => sum + item.calls, 0);
  const inputTokens = summary.reduce((sum, item) => sum + item.inputTokens, 0);
  const outputTokens = summary.reduce((sum, item) => sum + item.outputTokens, 0);
  console.log(`\nResumen: ${summary.length - failedScenarios.length}/${summary.length} escenarios pasaron; ${calls} llamadas; ${inputTokens} tokens de entrada y ${outputTokens} de salida.`);
  if (failedScenarios.length) console.log(`Escenarios con fallos: ${failedScenarios.map((item) => item.id).join(", ")}.`);
  console.log(`JSON: ${jsonPath}`);
}

await main();
