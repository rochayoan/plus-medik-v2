import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AnalysisResult } from "../src/analyze.js";
import { ENGINE_FLAGS } from "../src/engine-flags.js";
import type { CatalogStudy } from "../src/types.js";
import { MAX_WEB_PHOTO_BYTES, handleWebPhoto, webPhotoResult, type WebPhotoDeps } from "../src/web-photo.js";

// Foto de receta en el cotizador web de los médicos (dueño, 30-nov): mismo motor que WhatsApp, sin guardar la imagen y sin precios en la respuesta.

const TOKEN = "token-web-de-prueba-solo-para-tests-0123456789";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";
const study = (id: string, name: string, priceBs: number, active = true): CatalogStudy =>
  ({ id, code: null, name, normalizedName: name.toLowerCase(), normalizedAliases: [], priceBs, active, category: null, sampleType: null, turnaroundText: null, preparationText: null }) as unknown as CatalogStudy;
const CATALOG = [study(A, "HEMOGRAMA COMPLETO", 45), study(B, "GLUCOSA", 20), study(C, "TSH (ECLIA)", 90), study(D, "INACTIVO", 10, false)];
const candidate = (id: string) => { const s = CATALOG.find((item) => item.id === id)!; return { id, code: null, name: s.name, priceBs: s.priceBs }; };

type Pending = { text?: string; uncertainty: string[]; candidates?: string[]; blockers?: string[] };
const analysis = (over: { outcome?: string; quoted?: string[]; pending?: Pending[]; reasons?: string[]; docType?: string; publicQuote?: boolean } = {}): AnalysisResult => {
  const quoted = (over.quoted ?? []).map(candidate);
  return {
    outcome: over.outcome ?? "AUTO_COMPLETE",
    reasons: over.reasons ?? [],
    ...(over.publicQuote === false ? {} : { publicQuote: { studies: quoted.map(({ name, priceBs }) => ({ name, priceBs })), totalBs: 0, totalLabel: "Total", tariff: "PACIENTE" } }),
    internal: {
      recipeStops: [],
      quoted: { lines: quoted, subtotalBs: 0 },
      pending: (over.pending ?? []).map((item, index) => ({ key: `k${index}`, kind: "STUDY", text: item.text ?? "algo", blockers: item.blockers ?? [], uncertainty: item.uncertainty, ...(item.candidates ? { candidates: item.candidates.map(candidate) } : {}) })),
      document: { type: over.docType ?? "TEXT_EXPLICIT_REQUEST" }
    }
  } as unknown as AnalysisResult;
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
function setup(over: Partial<WebPhotoDeps> = {}): WebPhotoDeps & { log: ReturnType<typeof vi.fn> } {
  return { config: { token: TOKEN }, loadCatalog: async () => CATALOG, analyze: vi.fn(async () => analysis({ quoted: [A] })), log: vi.fn(), ...over } as WebPhotoDeps & { log: ReturnType<typeof vi.fn> };
}
const call = (deps: WebPhotoDeps, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string } = {}) =>
  handleWebPhoto(new Request("https://agent.example/api/web/photo", {
    method: init.method ?? "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "image/jpeg", ...init.headers },
    ...(init.method === "GET" ? {} : { body: (init.body ?? JPEG) as BodyInit })
  }), deps);
const body = async (res: Response) => (await res.json()) as Record<string, any>;

describe("acceso: mismas reglas que la cotización web", () => {
  it("sin configuración responde 503 y no analiza nada", async () => {
    const deps = setup({ config: undefined });
    expect((await call(deps)).status).toBe(503);
    expect(deps.analyze).not.toHaveBeenCalled();
  });
  it("rechaza token incorrecto, navegador y método erróneo", async () => {
    const deps = setup();
    expect((await call(deps, { headers: { authorization: "Bearer otro" } })).status).toBe(401);
    expect((await call(deps, { headers: { origin: "https://web.example" } })).status).toBe(403);
    expect((await call(deps, { method: "GET" })).status).toBe(405);
    expect(deps.analyze).not.toHaveBeenCalled();
  });
});

describe("la imagen que llega", () => {
  it("solo se acepta una imagen real (tipo de contenido y firma del archivo)", async () => {
    const deps = setup();
    expect((await call(deps, { headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(415);
    expect((await call(deps, { body: new Uint8Array(0) })).status).toBe(400);
    const notImage = await call(deps, { body: new TextEncoder().encode("esto no es una foto, solo texto suelto") });
    expect(notImage.status).toBe(415);
    expect((await body(notImage)).error).toBe("unsupported_image");
    expect(deps.analyze).not.toHaveBeenCalled();
  });
  it("una imagen más grande que el tope se rechaza sin leerla", async () => {
    const deps = setup();
    const res = await call(deps, { headers: { "content-length": String(MAX_WEB_PHOTO_BYTES + 1) } });
    expect(res.status).toBe(413);
    expect(deps.analyze).not.toHaveBeenCalled();
  });
  it("el motor recibe la imagen en base64 con su tipo y solo el catálogo ACTIVO", async () => {
    const deps = setup();
    await call(deps);
    const args = (deps.analyze as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { imageBase64: string; mimeType: string; catalog: CatalogStudy[] };
    expect(args.mimeType).toBe("image/jpeg");
    expect(Buffer.from(args.imageBase64, "base64")).toEqual(Buffer.from(JPEG));
    expect(args.catalog.map((item) => item.id)).toEqual([A, B, C]);
  });
});

describe("lo que se devuelve", () => {
  it("receta completa: estudios seguros con id y nombre, SIN precios", async () => {
    const deps = setup({ analyze: vi.fn(async () => analysis({ quoted: [A, B] })) });
    const res = await call(deps);
    const json = await body(res);
    expect(res.status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: "READ", complete: true, possible: [], unlisted: [], pendingCount: 0 });
    expect(json.sure).toEqual([{ id: A, name: "HEMOGRAMA COMPLETO" }, { id: B, name: "GLUCOSA" }]);
    expect(JSON.stringify(json)).not.toMatch(/price|precio|\bBs\b|total/i);
  });
  it("lo seguro y lo dudoso viajan por separado; lo dudoso nunca repite lo seguro; lo que el catálogo no tiene se nombra", () => {
    const result = webPhotoResult(analysis({
      outcome: "AUTO_PARTIAL",
      quoted: [A],
      pending: [
        { uncertainty: ["IDENTITY"], candidates: [A, C] },
        { text: "histamina   fecal", uncertainty: ["IDENTITY"], candidates: [], blockers: ["semantic_no_match"] }
      ]
    }), CATALOG);
    expect(result.sure.map((s) => s.id)).toEqual([A]);
    expect(result.possible.map((s) => s.id)).toEqual([C]);
    expect(result.unlisted).toEqual(["histamina fecal"]);
    expect(result.complete).toBe(false);
    expect(result.pendingCount).toBe(2);
    expect(result.status).toBe("READ");
  });
  it("revisión humana sin nada seguro: lo dudoso se ofrece para confirmar (nunca se cotiza solo)", () => {
    const result = webPhotoResult(analysis({ outcome: "HUMAN_REVIEW", publicQuote: false, quoted: [], pending: [{ uncertainty: ["READING"], candidates: [B] }] }), CATALOG);
    expect(result.sure).toEqual([]);
    expect(result.possible.map((s) => s.id)).toEqual([B]);
    expect(result.status).toBe("READ");
    expect(result.complete).toBe(false);
  });
  it("una imagen que no es una solicitud de estudios no ofrece nada", () => {
    const result = webPhotoResult(analysis({ outcome: "HUMAN_REVIEW", publicQuote: false, reasons: ["not_a_request"], docType: "OTHER", pending: [{ uncertainty: ["READING"], candidates: [B] }] }), CATALOG);
    expect(result).toMatchObject({ status: "NOT_A_REQUEST", sure: [], possible: [] });
  });
  it("una solicitud donde no se reconoció ningún estudio avisa que no se reconoció nada", () => {
    expect(webPhotoResult(analysis({ outcome: "HUMAN_REVIEW", publicQuote: false, quoted: [] }), CATALOG).status).toBe("NOTHING_RECOGNIZED");
  });
  it("un análisis incompleto o inesperado no tumba la respuesta", () => {
    expect(webPhotoResult({} as AnalysisResult, CATALOG)).toEqual({ status: "NOTHING_RECOGNIZED", complete: false, sure: [], possible: [], doubts: [], unlisted: [], unresolved: [], pendingCount: 0 });
  });
  it("un estudio seguro que ya no está en el catálogo no se devuelve", () => {
    const result = webPhotoResult(analysis({ quoted: [A] }), [study(B, "GLUCOSA", 20)]);
    expect(result.sure).toEqual([]);
  });
});

describe("registro y fallos", () => {
  it("el registro lleva solo conteos y consumo de IA, nunca nombres, ids ni la imagen", async () => {
    const deps = setup({
      analyze: vi.fn(async () => analysis({ quoted: [A] })),
      now: (() => { let t = 1000; return () => (t += 250); })()
    });
    await call(deps);
    const [event, data] = deps.log.mock.calls[0]!;
    expect(event).toBe("web_photo");
    expect(data).toMatchObject({ status: "READ", sure: 1, possible: 0, unlisted: 0, bytes: JPEG.length, durationMs: 250, ai: { calls: 0, inputTokens: 0 } });
    const text = JSON.stringify(data);
    expect(text).not.toContain("HEMOGRAMA");
    expect(text).not.toContain(A);
  });
  it("si el motor falla responde 502 con un código fijo, sin el mensaje del proveedor", async () => {
    const deps = setup({ analyze: vi.fn(async () => { throw new Error("clave sk-secreta rechazada por el proveedor"); }) });
    const res = await call(deps);
    expect(res.status).toBe(502);
    expect(await body(res)).toEqual({ ok: false, error: "analysis_failed" });
    const [event, data] = deps.log.mock.calls[0]!;
    expect(event).toBe("web_photo_failed");
    expect(JSON.stringify(data)).not.toContain("sk-secreta");
  });
  it("si no se puede cargar el catálogo también responde 502 y no analiza", async () => {
    const deps = setup({ loadCatalog: async () => { throw new Error("db caída"); } });
    expect((await call(deps)).status).toBe(502);
    expect(deps.analyze).not.toHaveBeenCalled();
  });
});

describe("mismo motor que WhatsApp", () => {
  it("las banderas del motor de la web son idénticas a las del webhook de WhatsApp (no pueden desalinearse)", () => {
    const webhook = readFileSync(new URL("../api/kapso/webhook.ts", import.meta.url), "utf8");
    const literal = /const ENGINE_FLAGS = (\{[^}]*\}) as const;/.exec(webhook)?.[1];
    expect(literal, "no se encontró ENGINE_FLAGS en api/kapso/webhook.ts").toBeDefined();
    const parsed = Object.fromEntries([...literal!.matchAll(/(\w+):\s*("[^"]*"|true|false)/g)].map((match) => [match[1], JSON.parse(match[2]!)]));
    expect(parsed).toEqual(ENGINE_FLAGS);
  });
  it("la ruta de producción de la foto usa esas banderas y el analizador de WhatsApp (no una copia)", () => {
    const runtime = readFileSync(new URL("../src/web-photo-runtime.ts", import.meta.url), "utf8");
    expect(runtime).toMatch(/import \{ analyzeImage \} from "\.\/analyze\.js"/);
    expect(runtime).toMatch(/analyzeImage\(\{ imageBase64, mimeType, catalog, \.\.\.ENGINE_FLAGS \}\)/);
  });
});
