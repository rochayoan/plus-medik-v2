import { describe, expect, it } from "vitest";
import { asksStudyTurnaround, filterAdministrativeQuoteCalls } from "../src/agent/intent-guard.js";
import { onlyAsksWhatThePhotoAnswers } from "../src/agent/photo-followup.js";
import { runAgentTurn } from "../src/agent/pipeline.js";
import { createToolRegistry } from "../src/agent/tools.js";
import { searchCatalog } from "../src/catalog-search.js";
import { sharesIdentity } from "../src/mention-guards.js";
import { isStrictYes, isStrictYesAfterQuote } from "../src/quote-confirm.js";
import { isOnlyFiller } from "../src/quote-session.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import type { CatalogStudy } from "../src/types.js";
import { CATALOG } from "./support/study-catalog.js";

const TEST_DE_INDICAN: CatalogStudy = {
  id: "test-indican",
  code: "IND",
  name: "TEST DE INDICAN",
  normalizedName: "test de indican",
  normalizedAliases: [],
  priceBs: 250,
  category: "OXIDOLOGIA",
  active: true
};

const INMUNO_TOXO: CatalogStudy = {
  id: "inmuno-toxo-igm",
  code: "ITX",
  name: "INMUNO TOXO IgM",
  normalizedName: "inmuno toxo igm",
  normalizedAliases: [],
  priceBs: 70,
  category: "INMUNOLOGIA",
  active: true
};

const EXTRA_CATALOG = [...CATALOG, TEST_DE_INDICAN, INMUNO_TOXO];

describe("regresiones de producción (06-07 dic)", () => {
  it("«Cuando me. Podrían entregar los resultados?» va a flujo NORMAL (plazo), no a READY_CHECK", () => {
    expect(routeResultsMessage("Cuando me. Podrían entregar los resultados?")).toBe("NORMAL");
    expect(routeResultsMessage("Cuándo podrían salir los resultados?")).toBe("NORMAL");
    expect(routeResultsMessage("Ya salieron mis resultados?")).toBe("READY_CHECK");
  });

  it("verbos «indicar/indicaron» no coinciden con TEST DE INDICAN, pero «indican» exacto sí", () => {
    expect(searchCatalog("indicar", EXTRA_CATALOG)).toEqual([]);
    expect(searchCatalog("Me podria indicar", EXTRA_CATALOG)).toEqual([]);
    expect(sharesIdentity("indicar", TEST_DE_INDICAN)).toBe(false);
    expect(sharesIdentity("indicaron", TEST_DE_INDICAN)).toBe(false);
    expect(searchCatalog("test de indican", EXTRA_CATALOG)[0]?.study.id).toBe(TEST_DE_INDICAN.id);
    expect(searchCatalog("indican", EXTRA_CATALOG)[0]?.study.id).toBe(TEST_DE_INDICAN.id);
  });

  it("«inmunolab» no coincide con estudios «INMUNO ...»", () => {
    expect(searchCatalog("inmunolab", EXTRA_CATALOG)).toEqual([]);
    expect(sharesIdentity("inmunolab", INMUNO_TOXO)).toBe(false);
  });

  it("frases de relleno («esta orden», «igual», «Me podria indicar») no se extraen como estudios", () => {
    expect(splitStudyMentions("Me podría cotizar esta orden")).toEqual([]);
    expect(splitStudyMentions("Cotízame esto igual")).toEqual([]);
    expect(splitStudyMentions("Me podria indicar")).toEqual([]);
    const mentions = splitStudyMentions(
      "Me indicaron que ustedes realizan el análisis de panel respiratorio completo\nMe podria indicar"
    );
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toContain("panel respiratorio completo");

    expect(isOnlyFiller("esta orden")).toBe(true);
    expect(isOnlyFiller("igual")).toBe(true);
    expect(isOnlyFiller("Me podria indicar")).toBe(true);
    expect(isOnlyFiller("datos de esa paciente")).toBe(true);
  });

  it("intent-guard y photo-followup alineados con plazos condicionales y precio+entrega tras foto", () => {
    expect(asksStudyTurnaround("Cuando me. Podrían entregar los resultados?")).toBe(true);
    const filtered = filterAdministrativeQuoteCalls(
      [{ tool: "quote_studies", input: { studies: ["lipasa"] } }],
      [{ text: "Cuando me. Podrían entregar los resultados?", topic: "RESULTS" }]
    );
    expect(filtered.suppressed).toBe(false);
    expect(filtered.calls).toHaveLength(1);

    expect(onlyAsksWhatThePhotoAnswers("Buenas noches precio y cuando saldría el resultado??")).toBe(true);
    expect(onlyAsksWhatThePhotoAnswers("¿Tengo que ir en ayunas?")).toBe(false);
  });

  it("«sí» estricto tras una cotización entregada confirma la visita en lugar de preguntar qué estudio necesita", async () => {
    const deliveredQuote = [
      "🩺 *PlusMedik* · Cotización",
      "💧 EXAMEN GENERAL DE ORINA COMPLETA — Bs 35 (entrega: 2 horas)",
      "💰 *Total de los estudios cotizados: Bs 35*",
      "",
      "🧪 *PREPARACIÓN Y AYUNO*",
      "▫️ *EXAMEN GENERAL DE ORINA COMPLETA*",
      "• Colectar la 1ra orina de la mañana, previo aseo, chorro medio",
      "",
      "Respóndenos por este chat para continuar. 😊"
    ].join("\n");

    expect(isStrictYes("Si")).toBe(true);
    expect(isStrictYes("sí por favor")).toBe(true);
    expect(isStrictYes("ok")).toBe(false);
    expect(isStrictYes("dale")).toBe(false);
    expect(isStrictYes("si?")).toBe(false);

    expect(isStrictYesAfterQuote("Si", [{ from: "ASSISTANT", text: deliveredQuote }])).toBe(true);
    expect(isStrictYesAfterQuote("ok", [{ from: "ASSISTANT", text: deliveredQuote }])).toBe(false);
    expect(
      isStrictYesAfterQuote("Si", [
        { from: "ASSISTANT", text: "¿Eso es todo? Responde SÍ y te paso la cotización, o envíame los estudios que falten." }
      ])
    ).toBe(false);

    const decision = await runAgentTurn(
      {
        model: {
          plan: async () => {
            throw new Error("no debe llamar al planner ante «sí» estricto post-cotización");
          },
          respond: async () => {
            throw new Error("no debe llamar al responder ante «sí» estricto post-cotización");
          }
        },
        tools: createToolRegistry([])
      },
      {
        utterances: [{ text: "Si", topic: "OTHER" }],
        recent: [{ from: "ASSISTANT", text: deliveredQuote }],
        capabilities: { handoff: false, quote: true },
        now: new Date("2026-12-07T20:00:00Z")
      }
    );
    expect(decision.status).toBe("VERIFIED");
    expect(decision.planFallback).toBe("yes_after_quote");
    expect(decision.reply).toContain("24 horas");
    expect(decision.reply).toContain("https://maps.app.goo.gl/DU3r4eedeEWKHHZ2A");
    expect(decision.reply).toContain("Colectar la 1ra orina");
    expect(decision.reply).not.toContain("¿Qué estudio necesitas");
  });
});
