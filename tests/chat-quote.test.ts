import { describe, expect, it } from "vitest";
import { chatQuote } from "../src/quote-session.js";

// La cotización por texto se acorta (dueño, 29-nov) sin perder nada de lo que informa: estudios, precios, tiempos, total y TODAS las indicaciones de preparación.
const PREPARATION = ["🧪 *PREPARACIÓN Y AYUNO*", "", "▫️ *ZETAINA*", "• Ayuno de 8 horas.", "", "▫️ *GAMAINA*", "• El laboratorio indica que no requiere preparación especial.", "", "Para combinarlas, consulta al laboratorio."];
const BODY = [
  "Claro, te dejo el precio:", "",
  "🩺 *PlusMedik* · Tu cotización", "",
  "🧪 ZETAINA — Bs 45 (entrega: 2 horas)", "🧪 GAMAINA — Bs 35 (entrega: en el día)", "",
  "💰 *Total de los estudios cotizados: Bs 80*", "",
  ...PREPARATION, "",
  "Respóndenos por este chat para continuar. 😊", "",
  "🔎 *Posiblemente también pediste alguno de estos* (no están sumados en el total):", "", "1. 🧪 BETAINA — Bs 20", "", "¿Agrego alguno? Responde con el número o el nombre."
].join("\n");

describe("cotización en la conversación", () => {
  const short = chatQuote(BODY);

  it("quita el encabezado, la despedida y las líneas en blanco dentro de la cotización", () => {
    expect(short).not.toContain("Tu cotización");
    expect(short).not.toContain("Respóndenos por este chat");
    expect(short.startsWith("Claro, te dejo el precio:\n\n🧪 ZETAINA — Bs 45 (entrega: 2 horas)\n🧪 GAMAINA — Bs 35 (entrega: en el día)\n💰 *Total de los estudios cotizados: Bs 80*\n\n🧪 *PREPARACIÓN Y AYUNO*")).toBe(true);
  });

  it("no quita ni cambia ninguna otra línea: la preparación va entera", () => {
    const removed = new Set(["", "🩺 *PlusMedik* · Tu cotización", "Respóndenos por este chat para continuar. 😊"]);
    const kept = (text: string) => text.split("\n").filter((line) => !removed.has(line));
    expect(kept(short)).toEqual(kept(BODY));
    for (const line of PREPARATION.filter(Boolean)) expect(short).toContain(line);
  });

  it("sin texto antes, empieza por la cotización", () => {
    expect(chatQuote(BODY.replace("Claro, te dejo el precio:\n\n", ""))).toMatch(/^🧪 ZETAINA/);
  });

  it("un mensaje que no es una cotización por texto queda igual", () => {
    const other = "Hola\n\n🩺 *PlusMedik* · Cotización de tu receta\n\n🧪 ZETAINA — Bs 45\n\nRespóndenos por este chat para continuar. 😊";
    expect(chatQuote(other)).toBe(other);
  });
});
