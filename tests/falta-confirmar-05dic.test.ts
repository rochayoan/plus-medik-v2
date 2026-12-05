import { describe, expect, it } from "vitest";
import { applyOptionChoice, ASK_WHICH_OPTIONS, chosenOptions, isBareYesToOptions, lastOffer } from "../src/agent/option-choice.js";
import { runAgentTurn } from "../src/agent/pipeline.js";
import type { RecentEntry } from "../src/agent/contracts.js";
import { isUnhelpfulReply } from "../src/agent/shadow.js";

// 05-dic, dueño: agregar al pre-carrito desde «🔎 Falta confirmar» tiene que entender los números en cualquier formato, los nombres mal escritos, las exclusiones y no adivinar ante un «sí».
// Cotización real de una receta (acortada en lo ya cotizado).
const quote = [
  "🩺 PlusMedik · Cotización de tu receta",
  "",
  "🩸 HEMOGRAMA COMPLETO AUTOMATIZADO — Bs 45 (entrega: 2 horas)",
  "🧪 UREA — Bs 30 (entrega: 2 horas)",
  "🧪 CREATININA — Bs 30 (entrega: 2 horas)",
  "",
  "💰 Total de los estudios cotizados: Bs 105",
  "",
  "⚠️ Cotización parcial: hay estudios o detalles de la receta que no pudimos confirmar.",
  "",
  "🔎 Falta confirmar (no está sumado en el total):",
  "",
  "1. 🧪 SODIO — Bs 60 (entrega: 1 hora)",
  "2. 💧 SODIO EN ORINA OCASIONAL O 24 HORAS — Bs 80 (entrega: en el día)",
  "3. 🧪 IONOGRAMA 2 (sodio, potasio, cloro, calcio ionico) — Bs 220 (entrega: 1 hora)",
  "4. 🍬 GLUCOSA — Bs 30 (entrega: 2 horas)",
  "5. 💧 GLUCOSURIA - GLUCOSA EN ORINA 24 horas — Bs 75 (entrega: 2 horas)",
  "",
  "¿Es esto lo que falta? Confírmamelo, por favor.",
  "",
  "👩‍⚕️ Estos estudios te los confirma la doctora:",
  "▫️ LIPIDOS (PERFIL LIPIDICO)",
  "▫️ PCR CUANTITATIVO(ULTRA SENSIBLE)"
].join("\n");
const recent: RecentEntry[] = [{ from: "ASSISTANT", text: quote }];
const offer = lastOffer(recent)!;

describe("«Falta confirmar»: qué opciones eligió", () => {
  it.each([
    ["2 3 y 4", [2, 3, 4]],
    ["2,3,4", [2, 3, 4]],
    ["2 3 4", [2, 3, 4]],
    ["2 , 3,4", [2, 3, 4]],
    ["2,3 y 4", [2, 3, 4]],
    ["2-3-4", [2, 3, 4]],
    ["2.3.4", [2, 3, 4]],
    ["2/3/4", [2, 3, 4]],
    ["234", [2, 3, 4]],
    ["el 2 3 y 4 por favor", [2, 3, 4]],
    ["1️⃣ 4️⃣", [1, 4]],
    ["el primero y el cuarto", [1, 4]],
    ["todos", [1, 2, 3, 4, 5]],
    ["todos menos el 3", [1, 2, 4, 5]],
    ["todos excepto el ionograma", [1, 2, 4, 5]],
    ["el 2 y el 4 no", [2]],
    ["no el 1, si el 4", [4]],
    ["solo el 4", [4]],
    ["glucosa", [4]],
    ["la glucosa en sangre", [4]],
    ["glucoza y ionograma", [3, 4]],
    ["el de sodio", [1]],
    ["si el sodio y la glucosa", [1, 4]],
    ["sodio en orina", [2]],
    ["glucosuria", [5]],
    ["el ionogram", [3]],
    ["ionograma 2", [3]],
    ["las de orina", [2, 5]],
    ["el 2 y la glucosa", [2, 4]],
    ["sodio no, glucosa si", [4]]
  ])("«%s» → %j", (text, expected) => {
    expect(chosenOptions(text, offer)).toEqual(expected);
  });

  it.each(["sí", "ok", "gracias", "precio xfavor", "lipidos tambien", "y el pcr?", "567"])("«%s» no elige ninguna", (text) => {
    expect(chosenOptions(text, offer)).toEqual([]);
  });

  it("lo elegido se suma a lo ya cotizado; lo excluido no entra aunque el modelo lo pida", () => {
    const fromModel = [{ tool: "quote_studies" as const, input: { studies: ["SODIO", "IONOGRAMA 2 (sodio, potasio, cloro, calcio ionico)", "GLUCOSA"] } }];
    const result = applyOptionChoice(fromModel, "todos menos el 3", recent);
    const studies = (result.calls[0]!.input as { studies: string[] }).studies;
    expect(studies).toEqual(["HEMOGRAMA COMPLETO AUTOMATIZADO", "UREA", "CREATININA", "SODIO", "GLUCOSA", "SODIO EN ORINA OCASIONAL O 24 HORAS", "GLUCOSURIA - GLUCOSA EN ORINA 24 horas"]);
    expect(studies.some((name) => name.startsWith("IONOGRAMA"))).toBe(false);
  });
});

describe("«sí» solo ante varias opciones: se pregunta cuáles", () => {
  it.each(["sí", "Si", "si eso es", "eso es", "confirmo", "sí, por favor", "correcto"])("«%s» → preguntar", (text) => {
    expect(isBareYesToOptions(text, recent)).toBe(true);
  });
  it.each(["ok", "gracias", "si el 2", "sí, la glucosa", "bueno"])("«%s» → no", (text) => {
    expect(isBareYesToOptions(text, recent)).toBe(false);
  });
  it("tras «También suelen pedirse» (no pide confirmar) un «sí» no dispara la pregunta", () => {
    const suggestions: RecentEntry[] = [{ from: "ASSISTANT", text: "🧪 UREA — Bs 30\n💰 Total de los estudios cotizados: Bs 30\n\n➕ También suelen pedirse:\n1. 🧪 CREATININA — Bs 30\n2. 🧪 ACIDO URICO — Bs 30" }];
    expect(isBareYesToOptions("si", suggestions)).toBe(false);
  });
  it("con una sola opción el «sí» la elige (como antes)", () => {
    const one: RecentEntry[] = [{ from: "ASSISTANT", text: "🔎 Falta confirmar:\n1. 🧪 SODIO — Bs 60\n¿Es esto lo que falta? Confírmamelo, por favor." }];
    expect(isBareYesToOptions("si", one)).toBe(false);
    expect(chosenOptions("si", lastOffer(one)!)).toEqual([1]);
  });
  it("el agente responde la pregunta fija sin llamar al modelo", async () => {
    const model = { plan: () => { throw new Error("no debe llamarse"); }, write: () => { throw new Error("no debe llamarse"); } };
    const decision = await runAgentTurn({ model, tools: { list: () => [], run: async () => ({ ok: false }) } } as never, { utterances: [{ topic: "OTHER", text: "sí" }], recent });
    expect(decision.status).toBe("VERIFIED");
    expect(decision.reply).toBe(ASK_WHICH_OPTIONS);
    // El piloto no la cambia por el menú (no es una respuesta «vacía»).
    expect(isUnhelpfulReply(ASK_WHICH_OPTIONS)).toBe(false);
  });
});
