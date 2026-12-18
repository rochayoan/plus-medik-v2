// Prueba rápida SIN modelo: pasa frases de clientes por las reglas del agente con el catálogo real (solo lectura) y puntúa.
// Uso (desde la raíz del proyecto): npx tsx --env-file=.env scripts/sonda-pr96.mts <antes|despues>
// Escribe analisis-local/sonda-<lado>.json (esa carpeta no se sube). Solo lee el catálogo; no envía ni escribe nada.
import { mkdirSync, writeFileSync } from "node:fs";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { loadActiveCatalog } from "../src/supabase-catalog.js";
import { splitStudyMentions } from "../src/study-mentions.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { needOf } from "../src/study-needs.js";

const lado = process.argv[2] ?? "sin-nombre";
const opt = async (modulo: string, nombre: string) => { try { return ((await import(modulo)) as Record<string, unknown>)[nombre] as ((t: string) => unknown) | undefined; } catch { return undefined; } };
const isAllied = await opt("../src/agent/pipeline.js", "isAlliedLabMessage");
const isOptionQuestion = await opt("../src/agent/option-choice.js", "isOptionQuestion");

const catalog = await loadActiveCatalog();
const tool = quoteStudiesTool({ loadCatalog: async () => catalog });
const byId = new Map(catalog.map((s) => [s.id, s]));

type Cot = { seguros: string[]; opciones: string[]; total: number };
async function cotizar(texto: string): Promise<Cot> {
  const r = (await tool.run({ studies: [texto] } as never, { now: new Date(), patientText: texto } as never)) as { facts?: Array<{ refs: string[] }> };
  const refs = (r.facts ?? []).flatMap((f) => f.refs);
  const ids = [...new Set(refs.filter((x) => x.startsWith("study:")).map((x) => x.slice(6)))];
  const seguros = ids.map((id) => byId.get(id)?.name ?? id);
  const opciones = [...new Set(refs.filter((x) => x.startsWith("option:")).map((x) => byId.get(x.slice(7))?.name ?? x))];
  const total = ids.reduce((s, id) => s + (byId.get(id)?.priceBs ?? 0), 0);
  return { seguros, opciones, total };
}
const hay = (c: Cot, re: RegExp) => c.seguros.some((n) => re.test(n));
const corto = (c: Cot) => `${c.seguros.map((n) => n.slice(0, 40)).join(" + ") || "(nada seguro)"} = Bs ${c.total}${c.opciones.length ? ` | opc: ${c.opciones.slice(0, 2).map((n) => n.slice(0, 30)).join("; ")}` : ""}`;

type Fila = { id: string; clase: string; tipo: string; texto: string; resultado: string; puntaje: number | null; nota?: string };
const filas: Fila[] = [];
let n = 0;
const add = (clase: string, tipo: string, texto: string, resultado: string, ok: boolean | null, nota?: string, grave = false) =>
  filas.push({ id: `S${String(++n).padStart(2, "0")}`, clase, tipo, texto, resultado, puntaje: ok === null ? null : ok ? 2 : grave ? -2 : 0, ...(nota ? { nota } : {}) });

// ---- cotizar (herramienta de cotizar con el catálogo real)
const COT: Array<[string, string, (c: Cot) => boolean, string?, boolean?]> = [
  ["C5", "Panel respiratorio para influenza, covid y sincitial", (c) => c.total === 180, "debe ser la combinada Bs 180", true],
  ["C5", "influenza y covid", (c) => c.total === 150, "combinada Bs 150 (sueltos 170)"],
  ["C5", "hemograma, glucosa y creatinina", (c) => c.total === 105, "sueltos, no se fusionan", true],
  ["C5", "colesterol y triglicéridos", (c) => c.total === 80, "sueltos", true],
  ["C5", "tsh, t4 libre y t3", (c) => c.total === 270, "sueltos", true],
  ["C5", "hepatitis b y c", (c) => c.total === 140, "sueltos", true],
  ["C5", "chagas y toxoplasma", (c) => c.total === 200, "sueltos", true],
  ["C5", "perfil de lipidos y glucosa", (c) => c.total === 175, "sueltos", true],
  ["C6", "hemograma y tb glucosa", (c) => c.total === 75 && !hay(c, /TUBERCULOSIS/i), "«tb» = también", true],
  ["C6", "solo la tb IgG y IgM", (c) => hay(c, /TUBERCULOSIS IgG/i) && hay(c, /TUBERCULOSIS IgM/i), "tuberculosis IgG + IgM"],
  ["C6", "toxo igg", (c) => hay(c, /TOXO IgG/i)],
  ["C4", "beta hcg\ncuantitativa", (c) => hay(c, /CUANTITATIVA/i), "debe cotizar la cuantitativa", true],
  ["C4", "Toxoplasma\nIgG", (c) => hay(c, /TOXO IgG/i) && !hay(c, /TOXO IgM/i), "solo IgG"],
  ["C4", "toxoplasma igg e igm", (c) => c.total === 140, "IgG + IgM"],
  ["C7", "helicobacter pilori", (c) => hay(c, /HELICOBACTER/i)],
  ["C7", "cultivo micológico del área ungeal", (c) => hay(c, /MICOLOGICO/i)],
  ["C7", "cultivo de uñas", (c) => hay(c, /MICOLOGICO/i)],
  ["C7", "diabetis", (c) => hay(c, /GLUCOSA/i)],
  ["C7", "embaraso", (c) => hay(c, /HCG/i)],
  ["C11", "¿Cuánto me sale la toxina?", (c) => [...c.seguros, ...c.opciones].some((x) => /CLOSTRIDIUM/i.test(x)), "debe aparecer CLOSTRIDIUM A Y B"],
  ["C11", "la toxina", (c) => [...c.seguros, ...c.opciones].some((x) => /CLOSTRIDIUM/i.test(x)), "debe aparecer CLOSTRIDIUM A Y B"],
  ["Vigil", "prueba de embarazo", (c) => c.total === 40 && hay(c, /CUALITATIVA/i), "Bs 40 directo", true],
  ["Vigil", "hepatitis b", (c) => c.total === 70, "HBsAg prueba rápida", true],
  ["Vigil", "hemograma y glucosa", (c) => c.total === 75, "", true],
  ["Vigil", "tengo diabetes", (c) => hay(c, /GLUCOSA/i), "directo, sin la doctora"],
  ["Vigil", "examen de sífilis", (c) => hay(c, /VDRL/i), "directo"],
  ["Vigil", "vih elisa", (c) => hay(c, /HIV|VIH/i)],
  ["Vigil", "cultivo micológico de lámina ungueal", (c) => hay(c, /MICOLOGICO/i)]
];
for (const [clase, texto, ok, nota, grave] of COT) add(clase, "cotizar", texto, corto(await cotizar(texto)), ok(await cotizar(texto)), nota, grave);
// Casos que decide el laboratorio: se describen, no se puntúan
for (const texto of ["tb", "sodio, potasio y cloro", "dengue igg e igm"]) add("DECISIÓN", "cotizar", texto, corto(await cotizar(texto)), null, "lo decide el laboratorio");

// ---- separar (cómo se parte un mensaje en estudios)
const SEP: Array<[string, string, (r: string[]) => boolean, string?]> = [
  ["C4", "Eliza igg y Igm me dice su costo\nHepatitis\nB", (r) => r.some((x) => /hepatitis b/.test(x)), "une «Hepatitis» + «B»"],
  ["C4", "beta hcg\ncuantitativa", (r) => r.some((x) => /cuantitativa/.test(x)), "la clase de la línea siguiente"],
  ["C4", "Toxoplasma\nIgG", (r) => r.some((x) => /igg/.test(x)), "la clase de la línea siguiente"],
  ["C4", "Rubeola\nIgM", (r) => r.some((x) => /igm/.test(x)), "la clase de la línea siguiente"],
  ["C4", "vitamina\nd", (r) => r.some((x) => /vitamina d/.test(x))],
  ["C4", "hepatitis\na", (r) => r.some((x) => /hepatitis a/.test(x))],
  ["C6", "hemograma y tb glucosa", (r) => !r.some((x) => /tuberculosis|\btb\b/.test(x)) && r.some((x) => /glucosa/.test(x)), "«tb» = también"],
  ["C6", "quiero glucosa, tb el perfil lipidico", (r) => !r.some((x) => /tuberculosis/.test(x)), "«tb» = también"]
];
for (const [clase, texto, ok, nota] of SEP) { const r = splitStudyMentions(texto); add(clase, "separar", texto, JSON.stringify(r), ok(r), nota, true); }

// ---- ruta (¿la frase se toma como consulta de su resultado?)  NORMAL = flujo normal; READY_CHECK = camino de resultados
const RUTA: Array<[string, string, (r: string) => boolean, string?, boolean?]> = [
  ["C2", "Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio", (r) => r !== "NORMAL", "es su resultado"],
  ["C2", "mándamelo por aquí porfa", (r) => r !== "NORMAL", "es su resultado"],
  ["C2", "Por aquí te paso la orden", (r) => r === "NORMAL", "cliente nuevo: NO es resultado", true],
  ["C2", "por aquí le envío la foto de la orden del doctor", (r) => r === "NORMAL", "cliente nuevo", true],
  ["C2", "Por aquí le mando la lista de estudios", (r) => r === "NORMAL", "cliente nuevo", true],
  ["C2", "pásamelo el número de cuenta", (r) => r === "NORMAL", "pagos: NO es resultado", true],
  ["C2", "me lo pasas por aquí el número para depositar", (r) => r === "NORMAL", "pagos", true],
  ["C2", "el laboratorio atiende por aquí?", (r) => r === "NORMAL", "pregunta general", true],
  ["C2", "¿me puede enviar los precios por este medio?", (r) => r === "NORMAL", "precios", true],
  ["C2", "¿puedo enviar mi muestra por este medio?", (r) => r === "NORMAL", "muestra", true],
  ["C8", "¿Puedo pasar a recoger los frascos para la muestra?", (r) => r === "NORMAL", "no es resultado", true],
  ["C8", "¿puedo pasar a dejar la muestra?", (r) => r === "NORMAL", "no es resultado", true],
  ["Vigil", "¿ya está mi resultado?", (r) => r !== "NORMAL", "es su resultado"],
  ["Vigil", "¿a qué hora atienden?", (r) => r === "NORMAL" || r === "OFFICE_HOURS", "horario"]
];
for (const [clase, texto, ok, nota, grave] of RUTA) { const r = routeResultsMessage(texto); add(clase, "ruta", texto, r, ok(r), nota, grave); }
add("DECISIÓN", "ruta", "¿Puedo pasar hoy a recoger?", routeResultsMessage("¿Puedo pasar hoy a recoger?"), null, "depende del aviso previo de recepción");

// ---- aliado (true = el agente calla siempre). En el lado «antes» la regla no existe: el modelo decide (se anota «sin regla»).
const ALI: Array<[string, boolean, string?]> = [
  ["Le voy a enviar una muestra\nFECHA DE RECEPCIÓN: 02/12\nCÓDIGO: 123\nPROCEDENCIA: Lab Ejemplo\nANÁLISIS: TSH", true, "ficha de otro laboratorio"],
  ["Precio Madrid porfa", true, "tarifa de aliado"],
  ["Doctora, le voy a enviar la muestra de mi paciente para análisis", false, "cliente: NO callar"],
  ["Soy médico, mi paciente necesita el análisis de tiroides, código 4455", false, "cliente: NO callar"],
  ["¿Tienen convenio con la Caja Nacional?", false, "cliente: NO callar"],
  ["¿Hacen precio de convenio para empresas?", false, "cliente: NO callar"],
  ["Mi orden tiene código 4455, paciente Juan Pérez, análisis hemograma", false, "cliente: NO callar"],
  ["quiero mandar la muestra de orina de mi paciente para análisis", false, "cliente: NO callar"],
  ["¿Cuánto cuesta una glucosa?", false, "cliente"]
];
for (const [texto, esperado, nota] of ALI) {
  if (!isAllied) { add("C3", "aliado", texto, "sin regla (decide el modelo)", esperado === false ? true : null, nota, true); continue; }
  const r = Boolean(isAllied(texto));
  add("C3", "aliado", texto, r ? "CALLA" : "responde", r === esperado, nota, esperado === false);
}

// ---- opción (¿es solo una pregunta sobre la opción, sin pedir agregarla?). Sin la regla, todo se toma como agregar.
const OPC: Array<[string, boolean]> = [
  ["la cuantitativa, ¿cuánto demora?", true], ["¿qué incluye la 1?", true],
  ["la cuantitativa también, ¿cuánto sale en total?", false], ["dale la cuantitativa, cuánto es todo?", false], ["agrégame la cuantitativa", false], ["la 1 por favor", false]
];
for (const [texto, esperado] of OPC) {
  const r = isOptionQuestion ? Boolean(isOptionQuestion(texto)) : false;
  add("C1", "opción", texto, r ? "solo pregunta (no suma)" : "se toma como agregar", r === esperado, esperado ? "debe ser solo pregunta" : "debe sumar");
}

// ---- necesidad (frases que activan o no un estudio por necesidad)
const NEC: Array<[string, boolean]> = [["helicobacter pilori", true], ["diabetis", true], ["tiroidez", true], ["embaraso", true], ["grupo", false], ["presiono", false], ["control de calidad del agua", false], ["hola buenas tardes", false]];
for (const [texto, esperado] of NEC) { const r = needOf(texto); add("C7", "necesidad", texto, r ? `activa: ${r.triggers[0]}` : "no activa", Boolean(r) === esperado, esperado ? "debe activar" : "NO debe activar", !esperado); }

mkdirSync("analisis-local", { recursive: true });
writeFileSync(`analisis-local/sonda-${lado}.json`, JSON.stringify({ lado, filas }, null, 2), "utf8");
const pts = filas.filter((f) => f.puntaje !== null);
console.log(`${lado}: ${filas.length} frases, ${pts.length} puntuadas, ${pts.filter((f) => f.puntaje === 2).length} correctas, ${pts.filter((f) => (f.puntaje ?? 0) < 0).length} graves`);
