// Compara dos resultados del simulador (antes y después) paso por paso y arma la tabla de avance.
// Uso: node scripts/comparar-simulador.mjs <antes.json> <despues.json> [salida.md]
// Solo cuenta los escenarios que empiezan con «pr96-». Un paso pasa si falla menos de 2 veces; falla 1 vez = inestable.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [, , rutaA, rutaD, salida = "analisis-local/comparacion-simulador.md"] = process.argv;
if (!rutaA || !rutaD) { console.error("Uso: node scripts/comparar-simulador.mjs <antes.json> <despues.json> [salida.md]"); process.exit(1); }
const leer = (r) => JSON.parse(readFileSync(r, "utf8"));
const A = leer(rutaA), D = leer(rutaD);

const GRAVE = /no se envió ninguna|Para verificar tu resultado|Total \d+(?:\.\d+)? Bs/i;
function estados(run) {
  const mapa = new Map();
  for (const id of new Set(run.corridas.map((c) => c.id))) {
    if (!id.startsWith("pr96-")) continue;
    const intentos = run.corridas.filter((c) => c.id === id);
    const primero = intentos[0];
    for (const paso of primero.steps) {
      if (paso.estado === "SIN_EXPECTATIVAS") continue;
      const mismos = intentos.map((c) => c.steps.find((s) => s.indice === paso.indice)).filter(Boolean);
      const fallos = mismos.filter((s) => s.estado === "FALLÓ");
      const estado = intentos.length === 1 ? (fallos.length ? "FALLA" : "PASA") : fallos.length >= 2 ? "FALLA" : fallos.length === 1 ? "INESTABLE" : "PASA";
      const peor = fallos[0] ?? paso;
      const grave = fallos.some((s) => s.errores.some((e) => GRAVE.test(e)));
      mapa.set(`${id}#${paso.indice}`, { id, indice: paso.indice, entrada: paso.entrada, respuesta: (peor.respuesta || "(sin respuesta)").replace(/\s+/g, " ").slice(0, 170), camino: peor.camino, errores: peor.errores, estado, grave });
    }
  }
  return mapa;
}
const a = estados(A), d = estados(D);
const pts = (x) => (x.grave ? -2 : x.estado === "PASA" ? 2 : x.estado === "INESTABLE" ? 1 : 0);
const claveClase = (id) => (/^pr96-(c\d+|reg)/.exec(id)?.[1] ?? "otro").toUpperCase();
const etiqueta = (x, y) => (pts(x) < 2 && pts(y) === 2 ? "MEJORA" : pts(x) === 2 && pts(y) < 2 ? "REGRESIÓN" : pts(x) === 2 && pts(y) === 2 ? "SIGUE BIEN" : y.estado === "INESTABLE" || x.estado === "INESTABLE" ? "INESTABLE" : pts(y) < pts(x) ? "REGRESIÓN" : "SIGUE MAL");

const filas = [...a.keys()].filter((k) => d.has(k)).map((k) => ({ x: a.get(k), y: d.get(k), et: etiqueta(a.get(k), d.get(k)), clase: claveClase(a.get(k).id) }));
const clases = [...new Set(filas.map((f) => f.clase))].sort((p, q) => p.localeCompare(q, "es", { numeric: true }));
const pct = (l, k) => Math.round((l.reduce((t, f) => t + pts(f[k]), 0) / (2 * l.length)) * 100);
const cnt = (l, e) => l.filter((f) => f.et === e).length;

let md = `# Comparación con el modelo (simulador): antes contra después\n\nAntes: \`${rutaA}\` · Después: \`${rutaD}\`\n\n## Resumen por clase\n\n| Clase | Pasos | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Inestables | Graves antes | Graves después |\n|---|---|---|---|---|---|---|---|---|---|\n`;
for (const c of [...clases, "TOTAL"]) {
  const l = c === "TOTAL" ? filas : filas.filter((f) => f.clase === c);
  const pa = pct(l, "x"), pd = pct(l, "y");
  md += `| ${c} | ${l.length} | ${pa}% | ${pd}% | ${pd - pa >= 0 ? "+" : ""}${pd - pa} | ${cnt(l, "MEJORA")} | ${cnt(l, "REGRESIÓN")} | ${cnt(l, "INESTABLE")} | ${l.filter((f) => f.x.grave).length} | ${l.filter((f) => f.y.grave).length} |\n`;
}
const tabla = (titulo, et) => {
  const l = filas.filter((f) => et.includes(f.et));
  return `\n## ${titulo} (${l.length})\n\n| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |\n|---|---|---|---|---|\n${l.map((f) => `| ${f.x.id} · ${f.x.indice} | ${f.x.entrada.replace(/\n/g, " ⏎ ").replace(/\|/g, "/")} | ${f.x.estado}${f.x.grave ? " (GRAVE)" : ""} [${f.x.camino}] ${f.x.respuesta.replace(/\|/g, "/")} | ${f.y.estado}${f.y.grave ? " (GRAVE)" : ""} [${f.y.camino}] ${f.y.respuesta.replace(/\|/g, "/")} | ${f.y.errores.join(" ").replace(/\|/g, "/")} |`).join("\n")}\n`;
};
md += tabla("REGRESIONES", ["REGRESIÓN"]) + tabla("MEJORAS", ["MEJORA"]) + tabla("INESTABLES (el modelo no responde siempre igual)", ["INESTABLE"]) + tabla("SIGUEN MAL en los dos lados", ["SIGUE MAL"]);
mkdirSync(dirname(salida), { recursive: true });
writeFileSync(salida, md, "utf8");
console.log(md.split("\n## REGRESIONES")[0]);
console.log(`Detalle completo en ${salida}`);
