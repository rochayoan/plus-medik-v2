// Compara dos resultados de la prueba rápida (scripts/sonda-pr96.mts): uno «antes» y uno «después». Etiqueta cada frase y resume por clase.
// Uso: node scripts/comparar-sonda.mjs <sonda-antes.json> <sonda-despues.json> [salida.md]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [, , rutaA, rutaD, salida = "analisis-local/comparacion-sonda.md"] = process.argv;
if (!rutaA || !rutaD) { console.error("Uso: node scripts/comparar-sonda.mjs <sonda-antes.json> <sonda-despues.json> [salida.md]"); process.exit(1); }
const a = JSON.parse(readFileSync(rutaA, "utf8")).filas;
const d = JSON.parse(readFileSync(rutaD, "utf8")).filas;
if (a.length !== d.length) { console.error(`Las dos pruebas tienen distinto número de frases (${a.length} y ${d.length}): usa la misma versión de scripts/sonda-pr96.mts en los dos lados.`); process.exit(1); }

const etiqueta = (x, y) => {
  if (x.puntaje === null) return y.resultado === x.resultado ? "DECISIÓN (igual)" : "DECISIÓN (cambió)";
  if (x.puntaje < 2 && y.puntaje === 2) return "MEJORA";
  if (x.puntaje === 2 && y.puntaje < 2) return "REGRESIÓN";
  if (x.puntaje === 2 && y.puntaje === 2) return "SIGUE BIEN";
  return y.puntaje < x.puntaje ? "REGRESIÓN" : "SIGUE MAL";
};
const filas = a.map((x, i) => ({ ...x, d: d[i], et: etiqueta(x, d[i]) }));
const clases = [...new Set(filas.map((f) => f.clase))].filter((c) => c !== "DECISIÓN");
const pct = (l, k) => { const p = l.filter((f) => (k === "a" ? f.puntaje : f.d.puntaje) !== null); if (!p.length) return 0; return Math.round((p.reduce((t, f) => t + (k === "a" ? f.puntaje : f.d.puntaje), 0) / (2 * p.length)) * 100); };
const cuenta = (l, et) => l.filter((f) => f.et === et).length;
const graves = (l, k) => l.filter((f) => (k === "a" ? f.puntaje : f.d.puntaje) < 0).length;

let md = "## Resumen por clase (prueba rápida, sin modelo)\n\n| Clase | Frases | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Graves antes | Graves después |\n|---|---|---|---|---|---|---|---|---|\n";
for (const c of [...clases, "TOTAL"]) {
  const l = c === "TOTAL" ? filas : filas.filter((f) => f.clase === c);
  const pa = pct(l, "a"), pd = pct(l, "d");
  md += `| ${c} | ${l.filter((f) => f.puntaje !== null).length} | ${pa}% | ${pd}% | ${pd - pa >= 0 ? "+" : ""}${pd - pa} | ${cuenta(l, "MEJORA")} | ${cuenta(l, "REGRESIÓN")} | ${graves(l, "a")} | ${graves(l, "d")} |\n`;
}
const fila = (f) => `| ${f.id} | ${f.clase} | ${f.texto.replace(/\n/g, " ⏎ ").replace(/\|/g, "/")} | ${f.resultado.replace(/\|/g, "/")} | ${f.d.resultado.replace(/\|/g, "/")} | ${f.nota ?? ""} |`;
const tabla = (t, l) => `\n## ${t} (${l.length})\n\n| id | Clase | Mensaje | Antes | Después | Qué se esperaba |\n|---|---|---|---|---|---|\n${l.map(fila).join("\n")}\n`;
md += tabla("REGRESIONES: funcionaba antes y ahora no", filas.filter((f) => f.et === "REGRESIÓN")) + tabla("MEJORAS", filas.filter((f) => f.et === "MEJORA")) + tabla("SIGUEN MAL en los dos lados", filas.filter((f) => f.et === "SIGUE MAL")) + tabla("DECISIONES DEL LABORATORIO (sin puntaje)", filas.filter((f) => f.clase === "DECISIÓN"));
mkdirSync(dirname(salida), { recursive: true });
writeFileSync(salida, md, "utf8");
console.log(md.split("\n## REGRESIONES")[0]);
console.log(`Detalle completo en ${salida}`);
