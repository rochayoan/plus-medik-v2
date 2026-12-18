import { describe, expect, it, vi } from "vitest";
import type { AuditRepository } from "../src/audit.js";
import { MENU_OPTIONS } from "../src/greeting-menu.js";
import type { Produced } from "../src/guarded-turn.js";
import { withPhotoContextWait } from "../src/photo-context-wait.js";
import { createMediaRunsReader, waitForPhotoInProgress, type MediaRunsReader } from "../src/photo-in-progress.js";
import { onlyAsksWhatThePhotoAnswers } from "../src/agent/photo-followup.js";
import { processTurns } from "../src/turns.js";
import type { QuoteDeps } from "../src/whatsapp-quote.js";

// 05-dic, caso real: menú → foto de la receta (tardó ~60 s en leerse) → «1» → «Y qué costo tendría». El «1» se contestó enseguida con «¿Qué estudios necesitas cotizar?» sin saber de la foto.
// En los chats reales (30-nov a 04-dic) el 40 % de las fotos llega con texto antes de la 1ª respuesta y casi siempre es sobre esa foto. Las frases de abajo son de esos chats.

describe("¿el texto solo pide lo que la foto ya responde?", () => {
  it.each([
    MENU_OPTIONS[0]!.canonical, // el «1» del menú ya traducido
    "Y que costo tendría",
    "Cotización por favor",
    "Buenos días, cotización por favor",
    "Realizan?",
    "Ese laboratorio realizan",
    "REALIZAN ESOS ESTUDIOS...",
    "Me podría pasar precio porfavor",
    "cuanto sale este estudio porfa",
    "costo de estos analisis, porfis",
    "Me lo podría cotizar esa orden porfavor",
    "Buenas tarde me lo puede cotizar porfabor",
    "Por favor",
    "Gracias",
    "Estoy atenta",
    "Buenas tardes el precio de este laboratorio por favor"
  ])("«%s» → sí", (text) => expect(onlyAsksWhatThePhotoAnswers(text)).toBe(true));

  it.each([
    "Tengo que ir en ayunas?",
    "Tipo de muestra",
    "Cuánto me sale la toxina ?",
    "Todos los puntos que están marcados porfa",
    "Tsh sería la ECLIA",
    "y que horario lo hacen",
    "Ya estará los resultados",
    "Para estos análisis solo es de sangre?",
    "Quisiera hacer una cita para el lunes",
    "Estos 2 me recomendaron"
  ])("«%s» → no (pregunta o pide otra cosa: responde el agente con la foto a la vista)", (text) => expect(onlyAsksWhatThePhotoAnswers(text)).toBe(false));
});

describe("esperar a la foto en curso", () => {
  const key = "a".repeat(64);
  const reader = (states: Array<{ total: number; running: number }>, answered = true): MediaRunsReader & { calls: number } => {
    const self = {
      calls: 0,
      mediaInProgress: vi.fn(async () => states[Math.min(self.calls++, states.length - 1)]!),
      answeredSince: vi.fn(async () => answered)
    };
    return self;
  };
  const sleep = vi.fn(async () => undefined);
  it("sin foto en curso no espera nada", async () => {
    expect(await waitForPhotoInProgress({ reader: reader([{ total: 0, running: 0 }]), sleep }, key, 1_000_000)).toEqual({ kind: "NO_PHOTO" });
  });
  it("una foto ya terminada (antes del texto) tampoco hace esperar", async () => {
    expect(await waitForPhotoInProgress({ reader: reader([{ total: 1, running: 0 }]), sleep }, key, 1_000_000)).toEqual({ kind: "NO_PHOTO" });
  });
  it("espera mientras se lee y avisa si la foto ya respondió", async () => {
    const r = reader([{ total: 1, running: 1 }, { total: 1, running: 1 }, { total: 1, running: 0 }]);
    expect(await waitForPhotoInProgress({ reader: r, sleep, pollMs: 3000 }, key, 1_000_000)).toEqual({ kind: "PHOTO_DONE", answered: true, waitedMs: 6000 });
    expect(r.answeredSince).toHaveBeenCalledWith(key, new Date(1_000_000).toISOString());
  });
  it("si la foto se calló (no era receta) → terminó pero sin respuesta", async () => {
    expect(await waitForPhotoInProgress({ reader: reader([{ total: 1, running: 1 }, { total: 1, running: 0 }], false), sleep }, key, 1_000_000)).toMatchObject({ kind: "PHOTO_DONE", answered: false });
  });
  it("tiene un límite: no espera para siempre", async () => {
    expect(await waitForPhotoInProgress({ reader: reader([{ total: 1, running: 1 }]), sleep, pollMs: 3000, maxWaitMs: 9000 }, key, 1_000_000)).toEqual({ kind: "TIMEOUT", waitedMs: 9000 });
  });
  it("el lector solo hace GET y ante un error dice «no hay foto»", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      expect(url).toContain("kapso_media_id=not.is.null");
      return new Response(JSON.stringify([{ completed_at: null }, { completed_at: "2026-12-05T02:25:47Z" }]), { status: 200 });
    });
    const real = createMediaRunsReader({ baseUrl: "https://x.supabase.co", serviceKey: "k", fetchFn: fetchFn as unknown as typeof fetch });
    expect(await real.mediaInProgress(key, "2026-12-05T02:20:00Z")).toEqual({ total: 2, running: 1 });
    const broken = createMediaRunsReader({ baseUrl: "https://x.supabase.co", serviceKey: "k", fetchFn: (async () => { throw new Error("red"); }) as unknown as typeof fetch });
    expect(await broken.mediaInProgress(key, "2026-12-05T02:20:00Z")).toEqual({ total: 0, running: 0 });
    expect(await broken.answeredSince(key, "2026-12-05T02:20:00Z")).toBe(false);
  });
});

describe("foto dudosa: solo se descarta su respuesta si lo nuevo nombra estudios", () => {
  const doubtful: Produced = { kind: "reply", body: "No pudimos identificar… ¿cuál de estos?", result: "no_quote", processingStatus: "COMPLETED", stale: "NONE" };
  const run = (namesStudies: boolean | undefined) => {
    const options = {
      waitMs: 9000, pollMs: 3000, sleep: async () => undefined, contactKeyFor: () => "a".repeat(64), newerTurn: async () => true, writtenAt: 1_796_444_686,
      ...(namesStudies === undefined ? {} : { newerNamesStudies: vi.fn(async () => namesStudies) })
    };
    return withPhotoContextWait(async () => doubtful, "59170000000", options)({ seq: 5 } as never);
  };
  it("después escribió «1» / «¿cuánto sale?» → la respuesta de la foto SALE", async () => expect(await run(false)).toEqual(doubtful));
  it("después escribió «amonio sérico» → se descarta (ese texto se cotiza)", async () => expect(await run(true)).toMatchObject({ quiet: true }));
  it("sin la función nueva, como antes: cualquier mensaje la descarta", async () => expect(await run(undefined)).toMatchObject({ quiet: true }));
});

describe("caso real completo: «1» + «Y qué costo tendría» mientras se lee la foto", () => {
  const lease = { owner: "o", fence: 1 };
  const from = "59170000000";
  const build = (photo: { answered: boolean } | "none") => {
    const audit = {
      claim: vi.fn(async () => ({ kind: "claimed" as const, runId: "run-1", lease, seq: 7 })),
      renewLease: vi.fn(async () => true),
      recordIgnored: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined),
      recordReply: vi.fn(async () => undefined),
      reserveSend: vi.fn(async () => "reserved" as const),
      confirmSend: vi.fn(async () => "proceed" as const)
    } as unknown as AuditRepository;
    const sendText = vi.fn(async () => undefined);
    const agentPilot = { mode: "live" as const, isPilot: () => true, produce: vi.fn(async () => ({ body: "¡Claro! Escríbeme los nombres de los estudios…", result: "conversation" as const, processingStatus: "COMPLETED" as const, stale: "NEWER_TURN" as const, signature: "AGENT:QUOTE_ASK", quality: "ANSWER" as const, quotedStudyIds: [] })) };
    let calls = 0;
    const reader: MediaRunsReader = {
      mediaInProgress: async () => (photo === "none" ? { total: 0, running: 0 } : { total: 1, running: calls++ < 2 ? 1 : 0 }),
      answeredSince: async () => photo !== "none" && photo.answered
    };
    const deps = {
      audit, sendText, loadCatalog: vi.fn(async () => []), analyze: vi.fn(), downloadImage: vi.fn(), log: vi.fn(),
      turns: { handlers: { text: vi.fn(async () => ({ body: "ruta de siempre" })) }, contactKeyFor: () => "a".repeat(64), agentPilot, photoInProgress: { reader, onlyAsksWhatThePhotoAnswers, sleep: async () => undefined } }
    } as unknown as QuoteDeps;
    return { deps, sendText, agentPilot };
  };
  const batch = [
    { kind: "TEXT" as const, text: MENU_OPTIONS[0]!.canonical, from, messageId: "t-1", timestamp: 1_796_444_702 },
    { kind: "TEXT" as const, text: "Y que costo tendría", from, messageId: "t-2", timestamp: 1_796_444_705 }
  ];
  it("la foto respondió con su cotización → NO se repite «¿qué estudios?»", async () => {
    const { deps, sendText, agentPilot } = build({ answered: true });
    await processTurns(batch, deps);
    expect(agentPilot.produce).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith("photo_in_progress", { outcome: "PHOTO_DONE", waitedMs: 6000, answered: true });
  });
  it("la foto se calló (no era receta) → el agente atiende el texto como siempre", async () => {
    const { deps, sendText, agentPilot } = build({ answered: false });
    await processTurns(batch, deps);
    expect(agentPilot.produce).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });
  it("sin foto: nada cambia", async () => {
    const { deps, sendText, agentPilot } = build("none");
    await processTurns(batch, deps);
    expect(agentPilot.produce).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });
  it("una pregunta nueva («¿tengo que ir en ayunas?») se responde después de la foto, con ella a la vista", async () => {
    const { deps, sendText, agentPilot } = build({ answered: true });
    await processTurns([{ kind: "TEXT", text: "Tengo que ir en ayunas?", from, messageId: "t-3", timestamp: 1_796_444_702 }], deps);
    expect(agentPilot.produce).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });
});
