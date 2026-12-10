import { describe, expect, it, vi } from "vitest";
import type { AuditRepository } from "../src/audit.js";
import { AT_DOOR_MESSAGE } from "../src/at-door.js";
import type { AgentClient } from "../src/agent/openai.js";
import { createIntentRouterRunner } from "../src/agent/intent-handlers.js";
import type { RecentEntry } from "../src/agent/contracts.js";
import type { TraceEventInput } from "../src/trace.js";
import { processTurns, type IncomingTurn } from "../src/turns.js";
import type { CatalogStudy } from "../src/types.js";
import type { QuoteDeps } from "../src/whatsapp-quote.js";

const FROM = "59170000099";
const LEASE = { owner: "owner-e2e", fence: 1 };

const CATALOG: CatalogStudy[] = [
  {
    id: "st-hemo",
    code: "108",
    name: "HEMOGRAMA COMPLETO AUTOMATIZADO",
    normalizedName: "hemograma completo automatizado",
    normalizedAliases: ["hemograma", "hemograma completo"],
    priceBs: 45,
    active: true
  },
  {
    id: "st-glu",
    code: "397",
    name: "GLUCOSA",
    normalizedName: "glucosa",
    normalizedAliases: ["glucosa", "glicemia"],
    priceBs: 30,
    active: true
  }
];

function makeTurn(text: string, id: string, timestamp = Math.floor(Date.now() / 1000)): IncomingTurn {
  return { kind: "TEXT", text, from: FROM, messageId: id, timestamp };
}

function buildE2eDeps(options: {
  client: AgentClient;
  recent?: RecentEntry[];
  settleMs?: number;
  newerTurn?: () => Promise<boolean>;
  photoInProgress?: {
    reader: {
      mediaInProgress: () => Promise<{ total: number; running: number }>;
      answeredSince: () => Promise<boolean>;
    };
    sleep?: () => Promise<void>;
    onlyAsksWhatThePhotoAnswers?: (text: string) => boolean;
  };
  ignorePayment?: boolean;
}) {
  const traces: TraceEventInput[] = [];
  const audit = {
    claim: vi.fn(async () => ({ kind: "claimed" as const, runId: "run-e2e", lease: LEASE, seq: 10 })),
    renewLease: vi.fn(async () => true),
    recordIgnored: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
    recordReply: vi.fn(async () => undefined),
    reserveSend: vi.fn(async () => "reserved" as const),
    confirmSend: vi.fn(async () => "proceed" as const)
  } as unknown as AuditRepository;

  const sendText = vi.fn(async () => ({ providerMessageId: "wamid.out.1" }));
  const submit = vi.fn(async () => [{ state: "REGISTERED" }]);
  const agentReply = vi.fn();
  const artifact = vi.fn();
  const log = vi.fn();

  const deps = {
    audit,
    sendText,
    loadCatalog: vi.fn(async () => CATALOG),
    analyze: vi.fn(async () => {
      throw new Error("NO DEBE EJECUTARSE");
    }),
    downloadImage: vi.fn(async () => ({ bytes: new Uint8Array() })),
    log,
    turns: {
      contactKeyFor: () => "c".repeat(64),
      ignorePayment: options.ignorePayment ?? true,
      handlers: {
        text: vi.fn(async () => ({ body: "LEGACY_SHOULD_NOT_RUN" }))
      },
      crmHandoff: { submit },
      convState: {
        patientBatch: vi.fn(),
        agentReply,
        artifact,
        flush: vi.fn(async () => undefined)
      },
      traceSink: {
        async write({ events }: { events: readonly TraceEventInput[] }) {
          traces.push(...events);
        }
      },
      ...(options.newerTurn
        ? {
            greetingWait: {
              waitMs: 0,
              newerTurn: options.newerTurn,
              sleep: async () => undefined
            }
          }
        : {}),
      ...(options.photoInProgress ? { photoInProgress: options.photoInProgress } : {}),
      intentRouter: createIntentRouterRunner({
        mode: "on" as const,
        client: options.client,
        modelName: "gpt-6.1-sol",
        settleMs: options.settleMs ?? 0,
        context: {
          loadCatalog: async () => CATALOG,
          answer: async () => undefined,
          contactKeyFor: () => "c".repeat(64),
          recent: async () => options.recent ?? [],
          capabilities: { handoff: true, quote: true }
        }
      })
    } as unknown as NonNullable<QuoteDeps["turns"]>
  } as unknown as QuoteDeps;

  return { deps, sendText, submit, agentReply, artifact, traces, log };
}

describe("intent-router E2E (processTurns)", () => {
  it("quotes study + ignores unapproved payment without stripPaymentTalk intercepting", async () => {
    const client: AgentClient = {
      run: vi.fn(async () => ({
        text: JSON.stringify({
          intents: [
            { intent: "QUOTE_STUDIES", subAction: "DEFAULT", confidence: 0.97, studies: ["hemograma"], guesses: [], question: "cotizar hemograma" },
            { intent: "PAYMENT_INFO", subAction: "DEFAULT", confidence: 0.88, studies: [], guesses: [], question: "pago por QR" }
          ],
          needsClarification: false,
          clarificationQuestion: null,
          reasoning: "Cotiza hemograma y pregunta por QR."
        })
      }))
    };

    const { deps, sendText, artifact, traces } = buildE2eDeps({ client, ignorePayment: true });
    await processTurns([makeTurn("Quiero cotizar hemograma y puedo pagar por QR?", "m-pay-1")], deps);

    expect(sendText).toHaveBeenCalledTimes(1);
    const sentBody = (sendText.mock.calls[0] as unknown[])[1] as string;
    expect(sentBody).toContain("HEMOGRAMA COMPLETO AUTOMATIZADO");
    expect(sentBody).toContain("Bs 45");
    expect(sentBody).not.toContain("LEGACY_SHOULD_NOT_RUN");
    expect(artifact).toHaveBeenCalledWith(expect.objectContaining({ kind: "QUOTE", studyIds: ["st-hemo"] }));
    expect(traces.some((e) => e.event === "PAYMENT_STRIPPED")).toBe(false);
  });

  it("yields silently during settle window when a newer turn arrives, and merges unanswered texts on the final turn", async () => {
    const client1Run = vi.fn();
    const { deps: deps1, sendText: send1, traces: traces1 } = buildE2eDeps({
      client: { run: client1Run },
      settleMs: 100,
      newerTurn: async () => true
    });

    await processTurns([makeTurn("Hola quiero cotizar hemograma", "m-seq-1")], deps1);
    expect(client1Run).not.toHaveBeenCalled();
    expect(send1).not.toHaveBeenCalled();
    expect(traces1.some((e) => e.event === "ROUTER_SETTLE_SUPERSEDED")).toBe(true);

    const seenInput = vi.fn();
    const client2: AgentClient = {
      run: vi.fn(async ({ input }) => {
        seenInput(input);
        return {
          text: JSON.stringify({
            intents: [
              { intent: "QUOTE_STUDIES", subAction: "DEFAULT", confidence: 0.98, studies: ["hemograma", "glucosa"], guesses: [], question: "hemograma y glucosa" }
            ],
            needsClarification: false,
            clarificationQuestion: null,
            reasoning: "Fusionó mensaje previo sin respuesta + mensaje actual."
          })
        };
      })
    };

    const { deps: deps2, sendText: send2, traces: traces2 } = buildE2eDeps({
      client: client2,
      settleMs: 100,
      newerTurn: async () => false,
      recent: [
        { from: "PATIENT", text: "Hola quiero cotizar hemograma", at: new Date(Date.now() - 5000).toISOString() }
      ]
    });

    await processTurns([makeTurn("y también glucosa por favor", "m-seq-2")], deps2);
    expect(send2).toHaveBeenCalledTimes(1);
    const sentBody = (send2.mock.calls[0] as unknown[])[1] as string;
    expect(sentBody).toContain("HEMOGRAMA COMPLETO AUTOMATIZADO");
    expect(sentBody).toContain("GLUCOSA");
    expect(sentBody).toContain("Bs 75");
    expect(traces2.some((e) => e.event === "ROUTER_MERGED_UNANSWERED")).toBe(true);
    expect(seenInput.mock.calls[0]?.[0]).toContain("Hola quiero cotizar hemograma");
    expect(seenInput.mock.calls[0]?.[0]).toContain("y también glucosa por favor");
  });

  it("closes silently when a photo just finished answering and the text only asked to quote the recipe", async () => {
    const client: AgentClient = {
      run: vi.fn(async () => ({
        text: JSON.stringify({
          intents: [
            { intent: "QUOTE_STUDIES", subAction: "ASK_HOW_TO_QUOTE", confidence: 0.97, studies: [], guesses: [], question: "cotizame la receta medica" }
          ],
          needsClarification: false,
          clarificationQuestion: null,
          reasoning: "Pide cotizar la receta médica sin nombrar estudios."
        })
      }))
    };

    const nowSec = Math.floor(Date.now() / 1000);
    let poll = 0;
    const { deps, sendText, traces } = buildE2eDeps({
      client,
      photoInProgress: {
        reader: {
          mediaInProgress: async () => (++poll === 1 ? { total: 1, running: 1 } : { total: 1, running: 0 }),
          answeredSince: async () => true
        },
        sleep: async () => undefined,
        // Simula que el regex viejo devolvió false para «cotizame la receta medica»
        onlyAsksWhatThePhotoAnswers: () => false
      }
    });

    await processTurns([makeTurn("cotizame la receta medica", "m-photo-1", nowSec)], deps);
    expect(sendText).not.toHaveBeenCalled();
    expect(traces.some((e) => e.event === "ROUTER_PHOTO_ALREADY_ANSWERED")).toBe(true);
  });

  it("closes silently without marking answered when the router model fails (modelDown)", async () => {
    const client: AgentClient = {
      run: vi.fn(async () => {
        throw new Error("OpenAI 503 upstream timeout");
      })
    };

    const { deps, sendText, agentReply, traces } = buildE2eDeps({ client });
    await processTurns([makeTurn("hola cuanto cuesta glucosa", "m-down-1")], deps);

    expect(sendText).not.toHaveBeenCalled();
    expect(agentReply).not.toHaveBeenCalled();
    expect(traces.some((e) => e.event === "ROUTER_MODEL_DOWN_SILENT")).toBe(true);
  });

  it("handles AT_DOOR and ALLIED_LAB cleanly through the LLM router with CRM handoffs", async () => {
    const doorClient: AgentClient = {
      run: vi.fn(async () => ({
        text: JSON.stringify({
          intents: [{ intent: "HUMAN_HANDOFF", subAction: "AT_DOOR", confidence: 0.99, studies: [], guesses: [], question: "puerta cerrada" }],
          needsClarification: false,
          clarificationQuestion: null,
          reasoning: "Paciente afuera del laboratorio."
        })
      }))
    };
    const door = buildE2eDeps({ client: doorClient });
    await processTurns([makeTurn("estoy afuera y la puerta esta cerrada", "m-door-1")], door.deps);
    expect(door.sendText).toHaveBeenCalledTimes(1);
    expect((door.sendText.mock.calls[0] as unknown[])[1]).toBe(AT_DOOR_MESSAGE);
    expect(door.submit).toHaveBeenCalledTimes(1);

    const alliedClient: AgentClient = {
      run: vi.fn(async () => ({
        text: JSON.stringify({
          intents: [{ intent: "ALLIED_LAB", subAction: "DEFAULT", confidence: 0.98, studies: [], guesses: [], question: "convenio" }],
          needsClarification: false,
          clarificationQuestion: null,
          reasoning: "Laboratorio externo."
        })
      }))
    };
    const allied = buildE2eDeps({ client: alliedClient });
    await processTurns([makeTurn("somos laboratorio externo para derivar muestras", "m-allied-1")], allied.deps);
    expect(allied.sendText).not.toHaveBeenCalled();
    expect(allied.submit).toHaveBeenCalledTimes(1);
    expect(allied.traces.some((e) => e.event === "ROUTER_SILENT")).toBe(true);
  });
});
