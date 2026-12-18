import { randomUUID } from "node:crypto";
import { createSupabaseRpc } from "./audit.js";

export type TraceStage =
  | "INGEST"
  | "PRE_LLM"
  | "LLM_PLAN"
  | "POST_PLAN"
  | "TOOLS"
  | "LLM_RESPOND"
  | "VERIFY"
  | "DELIVERY"
  | "FALLBACK"
  | "ERROR";

export type TraceLevel = "INFO" | "WARN" | "ERROR" | "DROP";

export interface TraceEventInput {
  stage: TraceStage;
  event: string;
  level: TraceLevel;
  summary: string;
  payload?: Record<string, unknown>;
  occurredAt?: string;
}

export interface StoredTraceEvent {
  seq: number;
  trace_id: string;
  contact_phone: string;
  stage: TraceStage;
  event: string;
  level: TraceLevel;
  summary: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

export interface RecentTracePhone {
  contact_phone: string;
  last_at: string;
  events: number;
}

export interface TraceSink {
  write(input: { traceId: string; contactPhone: string; contactKey?: string; events: readonly TraceEventInput[] }): Promise<void>;
  query?(input: { phone: string; afterSeq?: number; limit?: number }): Promise<{ rows: StoredTraceEvent[]; latest_seq: number }>;
  recentPhones?(limit?: number): Promise<RecentTracePhone[]>;
}

export interface TraceCollector {
  readonly traceId: string;
  readonly contactPhone: string;
  add(stage: TraceStage, event: string, level: TraceLevel, summary: string, payload?: Record<string, unknown>): void;
  events(): readonly TraceEventInput[];
  flush(): Promise<void>;
}

export const normalizePhone = (phone: string): string => phone.replace(/\D/g, "");

const MAX_LOCAL_EVENTS = 500;
let localSeq = 0;
const localBuffer: StoredTraceEvent[] = [];

function pushLocal(traceId: string, contactPhone: string, events: readonly TraceEventInput[]): void {
  const phone = normalizePhone(contactPhone);
  if (!/^[0-9]{6,20}$/.test(phone)) return;
  for (const item of events) {
    localSeq += 1;
    localBuffer.push({
      seq: localSeq,
      trace_id: traceId,
      contact_phone: phone,
      stage: item.stage,
      event: item.event,
      level: item.level,
      summary: item.summary,
      payload: item.payload ?? {},
      occurred_at: item.occurredAt ?? new Date().toISOString()
    });
  }
  if (localBuffer.length > MAX_LOCAL_EVENTS) localBuffer.splice(0, localBuffer.length - MAX_LOCAL_EVENTS);
}

export function queryLocalTraces(phone: string, afterSeq = 0, limit = 200): { rows: StoredTraceEvent[]; latest_seq: number } {
  const normalized = normalizePhone(phone);
  const matching = localBuffer.filter((row) => row.contact_phone === normalized && row.seq > afterSeq);
  const sliced = matching.slice(-Math.max(1, Math.min(500, limit)));
  const latest = sliced.length > 0 ? sliced[sliced.length - 1]!.seq : afterSeq;
  return { rows: sliced, latest_seq: latest };
}

export function recentLocalTracePhones(limit = 25): RecentTracePhone[] {
  const map = new Map<string, { last_at: string; events: number }>();
  for (const row of localBuffer) {
    const prev = map.get(row.contact_phone);
    if (!prev) map.set(row.contact_phone, { last_at: row.occurred_at, events: 1 });
    else map.set(row.contact_phone, { last_at: row.occurred_at > prev.last_at ? row.occurred_at : prev.last_at, events: prev.events + 1 });
  }
  return [...map.entries()]
    .map(([contact_phone, info]) => ({ contact_phone, ...info }))
    .sort((a, b) => (a.last_at < b.last_at ? 1 : -1))
    .slice(0, limit);
}

// Acota el payload para respetar el límite de 32 KB de la tabla sin lanzar errores.
function compactPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload) return {};
  try {
    const raw = JSON.stringify(payload);
    if (raw.length <= 24_000) return JSON.parse(raw) as Record<string, unknown>;
    return { truncated: true, preview: raw.slice(0, 12_000) };
  } catch {
    return { unserializable: true };
  }
}

const LEVEL_COLOR: Record<TraceLevel, string> = {
  INFO: "\x1b[36m",
  WARN: "\x1b[33m",
  DROP: "\x1b[35m",
  ERROR: "\x1b[31m"
};

function printConsoleTrace(phone: string, traceId: string, item: TraceEventInput): void {
  if (process.env.PLUSMEDIK_DEBUG_CONSOLE?.trim().toLowerCase() !== "on") return;
  const color = LEVEL_COLOR[item.level] ?? "";
  const reset = "\x1b[0m";
  const dim = "\x1b[2m";
  const time = item.occurredAt?.slice(11, 19) ?? "";
  const hasPayload = item.payload && Object.keys(item.payload).length > 0;
  console.log(`${dim}[${time}]${reset} ${dim}(${phone} · ${traceId.slice(0, 8)})${reset} ${color}[${item.level}] ${item.stage}/${item.event}${reset}: ${item.summary}`);
  if (hasPayload) console.log(`${dim}   ↳ ${JSON.stringify(item.payload)}${reset}`);
}

export function createTraceCollector(options: {
  traceId?: string;
  contactPhone: string;
  contactKey?: string;
  sink?: TraceSink;
}): TraceCollector {
  const traceId = options.traceId ?? randomUUID();
  const phone = normalizePhone(options.contactPhone);
  const items: TraceEventInput[] = [];
  let flushedCount = 0;

  return {
    traceId,
    contactPhone: phone,
    add(stage, event, level, summary, payload) {
      const entry: TraceEventInput = {
        stage,
        event: event.slice(0, 80),
        level,
        summary: summary.slice(0, 1000),
        payload: compactPayload(payload),
        occurredAt: new Date().toISOString()
      };
      items.push(entry);
      printConsoleTrace(phone, traceId, entry);
    },
    events: () => items,
    async flush() {
      if (items.length <= flushedCount) return;
      const pending = items.slice(flushedCount);
      flushedCount = items.length;
      pushLocal(traceId, phone, pending);
      if (!options.sink || !/^[0-9]{6,20}$/.test(phone)) return;
      try {
        await options.sink.write({
          traceId,
          contactPhone: phone,
          ...(options.contactKey && /^[0-9a-f]{64}$/.test(options.contactKey) ? { contactKey: options.contactKey } : {}),
          events: pending
        });
      } catch {
        // Mejor esfuerzo: la depuración nunca rompe ni retrasa la atención al paciente.
      }
    }
  };
}

export function createSupabaseTraceSink(options: {
  rpc?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  retentionDays?: number;
} = {}): TraceSink {
  let rpc = options.rpc;
  const call = (name: string, args: Record<string, unknown>) =>
    (rpc ??= createSupabaseRpc({ requestTimeoutMs: 2500, retryDelayMs: 100 }))(name, args);

  return {
    async write({ traceId, contactPhone, contactKey, events }) {
      const chunks: TraceEventInput[][] = [];
      for (let i = 0; i < events.length; i += 100) chunks.push(events.slice(i, i + 100));
      for (const chunk of chunks) {
        await call("plusmedik_trace_append", {
          p_trace_id: traceId,
          p_contact_phone: contactPhone,
          p_contact_key: contactKey ?? null,
          p_events: chunk.map((item) => ({
            stage: item.stage,
            event: item.event,
            level: item.level,
            summary: item.summary,
            payload: item.payload ?? {},
            occurred_at: item.occurredAt ?? new Date().toISOString()
          })),
          p_retention_days: options.retentionDays ?? 14
        });
      }
    },
    async query({ phone, afterSeq = 0, limit = 200 }) {
      const normalized = normalizePhone(phone);
      const res = await call("plusmedik_trace_query", {
        p_contact_phone: normalized,
        p_after_seq: afterSeq,
        p_limit: limit
      });
      const rows = Array.isArray(res.rows) ? (res.rows as StoredTraceEvent[]) : [];
      const latest = typeof res.latest_seq === "number" ? res.latest_seq : afterSeq;
      return { rows, latest_seq: latest };
    },
    async recentPhones(limit = 25) {
      const res = await call("plusmedik_trace_recent_phones", { p_limit: limit });
      return Array.isArray(res) ? (res as RecentTracePhone[]) : [];
    }
  };
}

export function resolveDebugTracesEnabled(env: Record<string, string | undefined>): boolean {
  const flag = env.PLUSMEDIK_DEBUG_TRACES?.trim().toLowerCase();
  if (flag === "off") return false;
  if (flag === "on") return true;
  return Boolean(env.PLUSMEDIK_DEBUG_LOGS_TOKEN?.trim());
}
