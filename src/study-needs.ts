import { normalizeStudyKey } from "./consensus.js";
import { isTypoOf, typoDistance } from "./typo.js";

// NECESIDADES del paciente que no nombra un estudio («quiero medir mi nivel de alcohol», «un chequeo general», «estudios para la tiroides», «para ver si tengo diabetes»): el agente COTIZA DIRECTO
// el estudio que corresponde y deja debajo, como sugerencia, los complementarios. Dueño, 29-nov: «venderle el estudio que resuelve su necesidad, sin esperar a la Dra».
// Tabla armada con los estudios de laboratorio que se piden habitualmente para cada necesidad (práctica clínica general); no interpreta síntomas ni diagnostica.
//   · `triggers`: frases (sin tildes) que nombran la necesidad; basta con que aparezcan como palabras completas en lo que escribió el paciente.
//   · `unless`: palabras que indican OTRA cosa («bacilo ácido alcohol resistente» no es una alcoholemia).
//   · `quote`: el estudio (o los estudios) que se COTIZA DIRECTO para esa necesidad (dueño, 29-nov: «diabetes → glucosa», sin hacer elegir). Se busca con el resolvedor de siempre, así que valen las reglas
//     del laboratorio (sin método = el más barato, etc.). Lo que el catálogo no tenga no se cotiza; nunca hay precios ni ids aquí.
//   · `extra`: complementarios que suelen sumarse; van DEBAJO de la cotización como sugerencia, fuera del total, sin obligar a responder.
//   · `note`: lo que el agente debe aclarar en una frase (p. ej. que no miden el nivel de alcohol del momento).
//   · `doctor`: lo que además confirma la doctora, porque el catálogo no lo tiene tal cual.
export interface StudyNeed {
  name: string;
  triggers: readonly string[];
  unless?: readonly string[];
  quote: readonly string[];
  extra?: readonly string[];
  note?: string;
  doctor?: string;
}

export const STUDY_NEEDS: readonly StudyNeed[] = [
  {
    name: "alcohol",
    triggers: ["alcohol", "alcoholemia", "alcoholemias", "alcoholemis", "alcolemia", "etanol", "nivel de alcohol", "consumo de alcohol", "alcoholismo", "alcoholico", "alcoholica", "tomo alcohol", "bebo alcohol"],
    unless: ["acido", "bacilo", "baar", "resistente"],
    quote: ["gama glutamil transferasa ggt"],
    extra: ["transaminasa got", "transaminasa gpt", "hemograma completo"],
    note: "Estos estudios muestran cómo el consumo de alcohol afecta al hígado y la sangre, pero NO miden el nivel de alcohol del momento: dilo en una frase, con naturalidad. La alcoholemia (nivel de alcohol en sangre) se la confirma la doctora.",
    doctor: "Alcoholemia (nivel de alcohol en sangre)"
  },
  {
    name: "chequeo general",
    // 5 directos como máximo: con más, la cotización sale sin la preparación (ayuno) — dueño, 29-nov.
    triggers: ["chequeo", "chequeo general", "chequeo completo", "check up", "checkup", "control general", "control anual", "chequeo anual", "chequeo de rutina", "estudios de rutina", "analisis de rutina", "examenes de rutina", "examenes generales", "analisis generales", "estudios generales"],
    quote: ["hemograma completo", "glucosa", "colesterol total", "trigliceridos", "creatinina"],
    extra: ["examen general de orina", "acido urico", "transaminasa gpt"]
  },
  {
    name: "diabetes",
    triggers: ["diabetes", "diabetico", "diabetica", "diabeticos", "diabeticas", "azucar", "azucar alta", "glucosa alta", "azucar en la sangre", "nivel de azucar", "prediabetes", "resistencia a la insulina"],
    quote: ["glucosa"],
    extra: ["hemoglobina glicosilada hb a1c", "insulina basal"]
  },
  {
    name: "corazón y colesterol",
    triggers: ["colesterol alto", "trigliceridos altos", "grasa en la sangre", "riesgo cardiovascular", "salud del corazon", "chequeo del corazon", "chequeo cardiaco", "corazon", "cardiaco", "cardiaca", "cardiologico"],
    quote: ["colesterol total", "colesterol hdl", "colesterol ldl", "trigliceridos"],
    extra: ["glucosa"]
  },
  {
    // Dueño, 01-dic: «hipertensión» no es para la doctora, tenemos estudios para eso. Los de control habituales (riñón, azúcar y grasas); los electrolitos, la orina y el ácido úrico, como sugerencia.
    name: "presión alta",
    triggers: ["hipertension", "hipertension arterial", "hipertenso", "hipertensa", "hipertensos", "presion alta", "presion arterial alta"],
    quote: ["creatinina", "glucosa", "colesterol total", "trigliceridos"],
    extra: ["ionograma", "examen general de orina", "acido urico"]
  },
  {
    // Dueño, 01-dic: una infección sin decir dónde → el hemograma (el estudio de base); la PCR y la orina, como sugerencia. Las de orina y las sexuales tienen su propia fila (frase más larga, gana).
    name: "infección",
    triggers: ["infeccion", "infecciones", "infeccion en la sangre"],
    quote: ["hemograma completo"],
    extra: ["proteina c reactiva", "examen general de orina"]
  },
  {
    name: "infecciones de transmisión sexual",
    triggers: ["transmision sexual", "enfermedades venereas", "enfermedad venerea", "infeccion sexual", "infecciones sexuales", "enfermedades sexuales", "enfermedad sexual", "contagio sexual", "relaciones sin proteccion", "relacion sin proteccion", "ets", "its", "examen de ets", "examen de its", "prueba de ets", "analisis de ets"],
    quote: ["vih", "vdrl"],
    extra: ["hepatitis b antigeno de superficie", "hepatitis c", "herpes", "PANEL qPCR 12 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL"]
  },
  {
    // «Completo» (caso real 30-nov: «un análisis completo de ETS, cuánto está y qué incluye»): el panel más barato directo y los más grandes como opción.
    name: "panel completo de ITS",
    triggers: ["ets completo", "its completo", "completo de ets", "completo de its", "panel completo de ets", "panel de ets", "panel de its", "perfil de ets", "todas las ets", "todo de ets", "analisis completo de ets", "examen completo de ets"],
    quote: ["PANEL qPCR 12 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL"],
    extra: ["PANEL qPCR 12 PATOGENOS DE ITS + HIV 4ta GENERACION ELISA", "PANEL qPCR 17 PATOGENOS DE INFECCIONES DE TRANSMISION SEXUAL", "PANEL INTIMA PLUS 34 PATOGENOS"],
    note: "Si pregunta qué incluye, dile en una frase que el detalle de lo que detecta cada panel va en su nombre, abajo."
  },
  {
    name: "prenupcial",
    triggers: ["prenupcial", "prenupciales", "para casarme", "para casarnos", "matrimonio civil", "examenes para matrimonio", "para el matrimonio"],
    quote: ["grupo sanguineo y factor rh", "vdrl", "vih"],
    extra: ["hemograma completo"]
  },
  {
    name: "cansancio y vitaminas",
    triggers: ["cansancio", "cansada", "cansado", "fatiga", "debilidad", "sin energia", "vitaminas", "deficit de vitaminas", "falta de vitaminas", "caida del cabello", "se me cae el cabello"],
    quote: ["hemograma completo"],
    extra: ["ferritina", "vitamina d", "vitamina b12", "tsh", "glucosa"]
  },
  {
    name: "alergias",
    triggers: ["alergia", "alergias", "alergico", "alergica", "alergicos", "rinitis alergica"],
    quote: ["ige total"],
    extra: ["hemograma completo"]
  },
  {
    name: "próstata",
    triggers: ["prostata", "prostatico", "control de prostata", "chequeo de prostata"],
    quote: ["psa total"],
    extra: ["psa libre"]
  },
  {
    name: "fertilidad y hormonas femeninas",
    triggers: ["fertilidad", "quedar embarazada", "quiero embarazarme", "buscar embarazo", "ovulacion", "hormonas femeninas", "perfil hormonal femenino", "ovario poliquistico", "ovarios poliquisticos", "regla irregular", "menstruacion irregular", "ovarios", "ovario", "quistes en los ovarios"],
    quote: ["fsh", "lh"],
    extra: ["estradiol", "prolactina", "progesterona", "tsh"]
  },
  {
    name: "fertilidad masculina",
    triggers: ["fertilidad masculina", "fertilidad del hombre", "infertilidad masculina", "calidad del semen", "conteo de espermatozoides"],
    quote: ["espermograma"],
    extra: ["testosterona total"]
  },
  {
    name: "infección urinaria",
    triggers: ["infeccion urinaria", "infeccion de orina", "infeccion en la orina", "infeccion de vias urinarias", "ardor al orinar", "arde al orinar"],
    quote: ["examen general de orina"],
    extra: ["urocultivo"]
  },
  {
    name: "parásitos",
    triggers: ["parasitos", "parasito", "lombrices", "amebas", "desparasitar"],
    quote: ["coproparasitologico simple"],
    extra: ["coproparasitologico seriado"]
  },
  {
    // ¿Está embarazada? Es la PRUEBA de embarazo (hCG), no el control prenatal. Sus frases son más largas que «estoy embarazada», así que ganan.
    // Dueño, 01-dic (caso real: «¿hacen pruebas de embarazo?» recibió el aviso médico): «embarazo» a secas también es la prueba. Se cotiza la rápida (elección del laboratorio) y la cuantitativa va
    // debajo como opción, como lo responde recepción («prueba rápida 40 Bs, cuantitativa 130 Bs»).
    name: "prueba de embarazo",
    triggers: ["embarazo", "prueba de embarazo", "pruebas de embarazo", "test de embarazo", "examen de embarazo", "si estoy embarazada", "creo que estoy embarazada", "estare embarazada", "posible embarazo", "sospecha de embarazo", "atraso menstrual", "retraso menstrual", "no me baja la regla", "no me viene la regla"],
    quote: ["hcg"],
    extra: ["beta hcg cuantitativa"],
    note: "La de abajo (cuantitativa) NO se suma a la rápida: es la otra versión de la misma prueba, que mide la cantidad de la hormona. Dilo así, en una frase, como alternativa."
  },
  // ───── Dueño, 01-dic: «tenemos estudios para esto, hay que venderlo». Enfermedades y órganos que la gente nombra en vez del estudio; se cotiza directo el de base (el más barato de los que
  // la resuelven, como la regla de siempre) y los demás van debajo como opción. Armado con una revisión de ~170 términos contra el catálogo real (antes iban a la doctora o salían como lista).
  // Lo que el catálogo no tiene (brucelosis, test de Graham) no está aquí: lo sigue confirmando la doctora. Un nombre exacto del catálogo («sifilis igg») manda sobre esta tabla (tools.ts).
  {
    name: "sífilis",
    triggers: ["sifilis", "lues", "treponema", "treponema pallidum", "sifilis elisa", "elisa para sifilis", "elisas para sifilis", "pcr para sifilis", "elisa de sifilis", "examen de sifilis", "prueba de sifilis"],
    quote: ["TEST VDRL ( Semi Cuantitativo)"],
    extra: ["TEST DE RPR (Semi Cuantitativo)", "SIFILIS - IgG", "SIFILIS - IgM", "FTA-ABS PARA Treponema Pallidum - Sifilis Confirmatorio"]
  },
  {
    name: "VIH",
    triggers: ["sida", "virus del sida", "vih sida"],
    quote: ["HIV 1,2 (PRUEBA RAPIDA)"],
    extra: ["HIV 1,2 AG-AC 4ta GENERACION (Elisa)"]
  },
  {
    // «Hepatitis» sin letra: B y C (las de transmisión por sangre, pruebas rápidas); la A como opción. Con letra («hepatitis a») decide el catálogo.
    name: "hepatitis",
    triggers: ["hepatitis", "examen de hepatitis", "prueba de hepatitis"],
    unless: ["a", "b", "c", "d", "e", "autoinmune", "vha", "vhb", "vhc", "hbsag"],
    quote: ["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)", "HEPATITIS C (PRUEBA RAPIDA)"],
    extra: ["HEPATITIS A (PRUEBA RAPIDA)"]
  },
  {
    // El grupo «hepatitis b» (study-choice.ts) cotiza el antígeno de superficie; aquí, los otros marcadores como opción.
    name: "hepatitis B",
    triggers: ["hepatitis b", "hepatitis tipo b", "examen de hepatitis b", "virus de hepatitis b", "vhb", "hvb"],
    quote: ["HEPATITIS B ANTIGENO DE SUP. (PRUEBA RAPIDA)"],
    extra: ["HEPATITIS B ANTIGENO DE SUP. (ECLIA)", "HEPATITIS B ANTICORE TOTAL", "HEPATITIS B ANTICUERPO DE SUP. PRUEBA RAPIDA"]
  },
  {
    name: "gastritis",
    triggers: ["gastritis", "ulcera", "ulceras", "ulcera gastrica", "helicobacter", "helicobacter pylori", "h pylori", "pylori", "bacteria del estomago", "bacteria en el estomago"],
    quote: ["HELICOBACTER PYLORI (prueba rapida en heces)"],
    extra: ["HELICOBACTER PYLORI IgG (Clia)"]
  },
  {
    name: "covid",
    triggers: ["covid", "covid 19", "coronavirus", "sars cov 2", "sars cov2"],
    quote: ["ANTIGENO DEL VIRUS SARS-CoV-2 (COVID-19)"],
    extra: ["INFLUENZA A y B + COVID-19"]
  },
  {
    name: "gripe",
    triggers: ["gripe", "influenza", "resfrio", "resfriado"],
    quote: ["INFLUENZA A y B"],
    extra: ["INFLUENZA A y B + COVID-19"]
  },
  {
    name: "malaria",
    triggers: ["malaria", "paludismo", "plasmodium"],
    quote: ["INVESTIGACION DE PLASMODIUM (GOTA GRUESA)"],
    extra: ["MALARIA IgM"]
  },
  {
    name: "tifoidea",
    triggers: ["tifoidea", "fiebre tifoidea", "tifus", "salmonelosis", "salmonela", "salmonella"],
    quote: ["REACCION DE WIDAL"],
    extra: ["Salmonella tiphy IgG - IgM"]
  },
  {
    name: "virus del papiloma",
    triggers: ["vph", "hpv", "papiloma", "papiloma humano", "virus del papiloma", "virus del papiloma humano"],
    quote: ["HPV SCREENING 14 GENOTIPOS DE ALTO RIESGO HPV-16, 18, 31, 33, 35, 39, 45, 51, 52, 56, 58, 59, 66, 68"]
  },
  {
    name: "hongos",
    triggers: ["hongos", "hongo", "candidiasis", "candida", "micosis", "pie de atleta", "hongos en las unas", "hongos en la piel", "hongos en los pies", "onicomicosis"],
    quote: ["micologico"],
    extra: ["CULTIVO MICOLOGICO - CONVENCIONAL"]
  },
  {
    name: "tiroides",
    triggers: ["tiroides", "tiroideo", "tiroidea", "hipotiroidismo", "hipertiroidismo", "funcion tiroidea", "bocio", "nodulo tiroideo"],
    quote: ["TSH (ECLIA)"],
    extra: ["T4 LIBRE (ECLIA)", "T3 TOTAL (ECLIA)", "ANTICUERPOS ANTI-TPO (ECLIA)"]
  },
  {
    name: "perfil tiroideo",
    triggers: ["perfil tiroideo", "perfil de tiroides", "hormonas tiroideas", "pruebas tiroideas", "pruebas de tiroides"],
    quote: ["TSH (ECLIA)", "T4 LIBRE (ECLIA)", "T3 TOTAL (ECLIA)"],
    extra: ["ANTICUERPOS ANTI-TPO (ECLIA)"]
  },
  {
    name: "anemia",
    triggers: ["anemia", "anemico", "anemica", "hemoglobina baja", "falta de hierro", "deficiencia de hierro"],
    quote: ["hemograma completo"],
    extra: ["FERRITINA (CLIA)", "HIERRO SERICO"]
  },
  {
    name: "riñón",
    triggers: ["rinon", "rinones", "calculos renales", "piedras en el rinon", "insuficiencia renal"],
    quote: ["creatinina", "urea", "examen general de orina"],
    extra: ["acido urico"]
  },
  {
    name: "hígado",
    triggers: ["higado", "higado graso", "hepatico", "cirrosis"],
    quote: ["transaminasa got", "transaminasa gpt", "BILIRRUBINA TOTAL Y FRACCIONES", "FOSFATASA ALCALINA", "gama glutamil transferasa ggt"]
  },
  {
    name: "páncreas",
    triggers: ["pancreas", "pancreatico", "pancreatitis"],
    quote: ["AMILASA", "LIPASA"]
  },
  {
    name: "artritis",
    triggers: ["artritis", "artritis reumatoide", "reumatismo", "reuma", "reumatico", "articulaciones"],
    quote: ["factor reumatoide"],
    extra: ["ANTIESTREPTOLISINA (ASTO) CUALITATIVA", "proteina c reactiva", "acido urico"]
  },
  {
    name: "gota",
    triggers: ["gota", "acido urico alto", "hiperuricemia"],
    unless: ["gruesa", "plasmodium", "malaria"],
    quote: ["acido urico"]
  },
  {
    name: "lupus",
    triggers: ["lupus", "lupus eritematoso"],
    quote: ["ANA (ANTICUERPOS ANTINUCLEARES) Elisa"],
    extra: ["ANTI-DNA ds (Doble Cadena) IgG (Elisa)"]
  },
  {
    name: "celiaquía",
    triggers: ["celiaquia", "celiaco", "celiaca", "enfermedad celiaca", "intolerancia al gluten", "gluten"],
    quote: ["ANTICUERPOS ANTI-TRANSGLUTAMINASA IgA"],
    extra: ["ANTI-GLIADINA IgA (ELISA)"]
  },
  {
    name: "osteoporosis",
    triggers: ["osteoporosis", "osteopenia", "huesos", "descalcificacion"],
    quote: ["CALCIO SERICO", "vitamina d"],
    extra: ["FOSFORO (P)", "FOSFATASA ALCALINA"]
  },
  {
    name: "menopausia",
    triggers: ["menopausia", "climaterio", "premenopausia", "perimenopausia"],
    quote: ["FSH (ECLIA)", "ESTRADIOL (ECLIA)"],
    extra: ["lh"]
  },
  {
    // «Cáncer» sin órgano: no hay UN estudio; se muestran los marcadores para que elija (sin la doctora). Con órgano, el marcador de ese órgano.
    name: "marcadores tumorales",
    triggers: ["cancer", "marcadores tumorales", "marcador tumoral", "tumor", "tumores", "marcadores de cancer"],
    unless: ["mama", "seno", "ovario", "ovarios", "colon", "recto", "higado", "pancreas", "prostata", "cuello", "uterino", "utero", "brca", "genetico"],
    quote: [],
    note: "Sin decir el órgano no hay UN estudio: debajo van los marcadores con su precio. En una frase pregúntale de qué órgano es o cuál le pidió su médico, sin enumerarlos.",
    extra: ["CEA ( Antígeno Carcino Embrionario) (ECLIA)", "CA 125 (ECLIA)", "CA 15-3 (ECLIA)", "CA 19-9 (ECLIA)", "AFP ( Alfa Feto Proteínas ) (ECLIA)", "psa total"]
  },
  { name: "cáncer de mama", triggers: ["cancer de mama", "cancer de seno", "cancer mamario"], unless: ["brca", "genetico", "hereditario"], quote: ["CA 15-3 (ECLIA)"], extra: ["CEA ( Antígeno Carcino Embrionario) (ECLIA)"] },
  { name: "cáncer de ovario", triggers: ["cancer de ovario", "cancer de ovarios"], quote: ["CA 125 (ECLIA)"] },
  { name: "cáncer de colon", triggers: ["cancer de colon", "cancer de recto", "cancer colorrectal"], quote: ["CEA ( Antígeno Carcino Embrionario) (ECLIA)", "SANGRE OCULTA"] },
  { name: "cáncer de hígado", triggers: ["cancer de higado"], quote: ["AFP ( Alfa Feto Proteínas ) (ECLIA)"] },
  { name: "cáncer de páncreas", triggers: ["cancer de pancreas"], quote: ["CA 19-9 (ECLIA)"] },
  { name: "cáncer de cuello uterino", triggers: ["cancer de cuello uterino", "cancer de cervix", "cancer cervicouterino", "cancer de utero"], quote: ["papanicolaou"], extra: ["HPV SCREENING 14 GENOTIPOS DE ALTO RIESGO HPV-16, 18, 31, 33, 35, 39, 45, 51, 52, 56, 58, 59, 66, 68"] },
  {
    name: "embarazo en curso",
    // «prenatal» suelto: «control» se quita como palabra de pedido antes de llegar aquí (revisión de términos, 01-dic).
    triggers: ["prenatal", "prenatales", "examenes prenatales", "perfil prenatal", "control prenatal", "control de embarazo", "examenes del embarazo", "estudios del embarazo", "primer trimestre", "estoy embarazada"],
    quote: ["hemograma completo", "grupo sanguineo y factor rh", "glucosa", "vdrl", "vih", "examen general de orina"],
    extra: ["toxoplasma"]
  }
];

const tokensOf = (text: string): string[] => normalizeStudyKey(text.slice(0, 300)).split(" ").filter(Boolean);
const tokenMatches = (token: string, word: string): boolean =>
  token === word || (word.length >= 5 && token + "s" !== word && word + "s" !== token && isTypoOf(token, word) && typoDistance(token, word) === 1);
const containsPhrase = (tokens: readonly string[], phrase: string, exactOnly = false): boolean => {
  const words = normalizeStudyKey(phrase).split(" ").filter(Boolean);
  for (let start = 0; start + words.length <= tokens.length; start++) {
    if (words.every((word, offset) => exactOnly ? tokens[start + offset] === word : tokenMatches(tokens[start + offset]!, word))) return true;
  }
  return false;
};

// OTRA pregunta que solo MENCIONA la necesidad («¿puedo tomar alcohol antes del examen?», «soy diabética, ¿puedo ir sin ayuno?», «tomo alcohol, ¿afecta el resultado?»): es de preparación o de
// efecto, no un pedido de estudios. Si además pide estudios para la necesidad («qué examen me hago para la diabetes y cuántas horas de ayuno»), sí es necesidad.
const OTHER_QUESTION = /\b(antes de\w*|despues de\w*|ayun\w*|afecta\w*|altera\w*|influye\w*|interfiere\w*|puedo (?:tomar|comer|beber|ir|venir|fumar)|se puede (?:tomar|comer|beber)|cuantas horas|preparacion|medicament\w*|pastilla\w*|dosis)\b/;
const ASKS_FOR_NEED = /\b(?:(?:que|cual\w*) (?:examen\w*|estudio\w*|analisis|prueba\w*|laboratorio\w*)|(?:examen\w*|estudio\w*|analisis|prueba\w*|chequeo\w*|control\w*) (?:para|de|del|por)|que (?:me|le|nos) (?:hago|hacemos|puedo hacer|recomiendan?)|(?:me|le) (?:puedo|debo) hacer|cotiz\w*|precio\w*|cuanto (?:cuesta|cuestan|sale|vale))\b/;
// Estudios de imagen / gabinete (no son análisis de sangre del laboratorio): «¿hacen ecografía de próstata?» no debe cotizar un PSA.
const IMAGING_EXCLUSION = /\b(?:ecografia\w*|eco\b|ultrasonido\w*|radiografia\w*|rayos x|placa\w*|tomografia\w*|resonancia\w*|mamografia\w*|electrocardiograma\w*|ecg|endoscopia\w*|colonoscopia\w*)\b/;

// La necesidad que nombra un texto, o undefined. Una frase muy larga no es un pedido de estudios (se mira solo el comienzo).
export function needOf(text: string): StudyNeed | undefined {
  const tokens = tokensOf(text);
  if (tokens.length === 0 || tokens.length > 25) return undefined;
  const key = tokens.join(" ");
  if (IMAGING_EXCLUSION.test(key)) return undefined;
  if (OTHER_QUESTION.test(key) && !ASKS_FOR_NEED.test(key)) return undefined;
  // La frase más larga gana: «chequeo de próstata» es próstata, no «chequeo general». Coincidencia exacta siempre gana sobre errata.
  let best: { need: StudyNeed; words: number; exact: boolean } | undefined;
  for (const need of STUDY_NEEDS) {
    if ((need.unless ?? []).some((word) => tokens.includes(word))) continue;
    for (const trigger of need.triggers) {
      const words = trigger.split(" ").length;
      const exact = containsPhrase(tokens, trigger, true);
      if (!exact && !containsPhrase(tokens, trigger, false)) continue;
      if (!best || (exact && !best.exact) || (exact === best.exact && words > best.words)) best = { need, words, exact };
    }
  }
  return best?.need;
}

// Lo que queda del texto sin las palabras de la necesidad ni el relleno («glucosa por diabetes» → «glucosa»): si eso nombra un estudio, el paciente ya dijo cuál quiere.
const FILL = new Set(["de", "del", "la", "el", "los", "las", "para", "por", "un", "una", "unos", "unas", "mi", "mis", "y", "o", "en", "a", "al", "que", "me", "quiero", "quisiera", "necesito", "ver", "si", "tengo", "saber", "medir", "nivel", "niveles", "estudio", "estudios", "examen", "examenes", "analisis", "prueba", "pruebas", "test", "control", "sangre", "hacer", "hacerme"]);
export function restOfNeed(text: string, need: StudyNeed): string {
  // Solo las palabras de las frases que SÍ aparecen («glucosa por diabetes»: «diabetes»; la «glucosa» de «glucosa alta» no cuenta si no dijo «alta»).
  const tokens = tokensOf(text);
  const triggerWords = need.triggers.filter((trigger) => containsPhrase(tokens, trigger)).flatMap((trigger) => normalizeStudyKey(trigger).split(" "));
  return tokens.filter((token) => !triggerWords.some((word) => tokenMatches(token, word)) && !FILL.has(token)).join(" ");
}

// Síntomas de alarma: aunque nombre una necesidad, eso lo atiende la doctora (nunca se ofrece una lista de estudios ante una posible urgencia).
const RED_FLAG = /\b(dolor\w*|duele\w*|fiebre\w*|sangr(?:a|o|ado|ando)\w*|desmay\w*|convulsi\w*|emergencia\w*|urgencia\w*|urgente\w*|no puedo respirar|me falta el aire|vomit\w*|inconscien\w*|pecho)\b/;
export const hasRedFlag = (text: string): boolean => RED_FLAG.test(normalizeStudyKey(text.slice(0, 300)));
// ¿Pide un estudio para esa necesidad? («qué estudio me hago para…», «quiero un examen de…», «un chequeo»). También si pregunta si lo HACEN o lo TIENEN («¿hacen pruebas de embarazo?», «¿tienen
// algo para la alergia?»): es un pedido de estudio, no una consulta médica (dueño, 01-dic).
const ASKS_STUDY = /\b(estudio\w*|examen\w*|analisis|prueba\w*|test|chequeo\w*|check ?up|control\w*|laboratorio|que me (?:hago|puedo hacer|recomiendan?)|me puedo hacer|hacerme|medir|saber si|ver si|descartar|cotiz\w*|precio\w*|cuanto|hacen|realizan|realiza|tienen|ofrecen|manejan)\b/;

// Mensaje que habla de salud pero en realidad PIDE estudios para una necesidad conocida, sin síntomas de alarma: lo atiende el agente ofreciendo los estudios (no el modo esencial).
export function asksStudyForNeed(text: string): boolean {
  const key = normalizeStudyKey(text.slice(0, 300));
  return needOf(text) !== undefined && ASKS_STUDY.test(key) && !RED_FLAG.test(key);
}

// Palabras de «pedir» y de quién es el estudio: no cambian QUÉ se cotiza («qué examen le hago a mi mamá por la diabetes» = diabetes).
const ASK_WORDS = new Set(["que", "cual", "cuales", "hago", "hace", "hacen", "hacemos", "hacerle", "hacerse", "realizar", "realizarme", "le", "se", "nos", "su", "sus", "puedo", "puede", "pueden", "podria", "podrian", "debo", "deberia", "recomiendan", "recomienda", "recomiendas", "sirve", "cuanto", "cuesta", "cuestan", "sale", "vale", "precio", "precios", "valor", "costo", "costos", "cotizar", "cotizame", "cotizacion", "laboratorio", "tienen", "tiene", "hay", "ustedes", "estoy", "soy", "es", "esta", "creo", "descartar", "chequear", "revisar", "hola", "buenas", "buenos", "dias", "tardes", "noches", "porfa", "porfavor", "xfavor", "xfa", "pf", "favor", "gracias", "ok", "disculpe", "disculpa", "disculpen", "consulta", "consultita", "pregunta", "preguntar", "preguntarle", "realizan", "realiza", "ofrecen", "manejan", "atienden", "alguna", "algun", "algo", "gustaria", "necesitaria", "necesito", "requiero", "busco", "quisiera", "info", "informacion", "estudios", "analisis", "examenes",
  // Formas de preguntar qué estudio le toca (03-dic: «tengo diabetes, qué estudio me corresponde» no cotizaba directo).
  "estudio", "examen", "prueba", "pruebas", "corresponde", "corresponden", "corresponderia", "conviene", "convendria", "toca", "tocaria", "debe", "deben", "necesita", "necesitan", "hacer", "hacerme", "aconsejan", "aconseja", "sugieren", "sugiere", "recomendable", "indicado", "indicada", "mama", "papa", "madre", "padre", "hijo", "hija", "esposo", "esposa", "hermano", "hermana", "abuelo", "abuela", "bebe", "nino", "nina"]);

// Un tramo que solo PREGUNTA, sin nombrar nada («qué estudios me puedo hacer», tras la coma de «soy hipertenso, qué estudios me puedo hacer»): no es un estudio y no se le pasa a la doctora.
export function isOnlyAsking(text: string): boolean {
  const tokens = tokensOf(text);
  return tokens.length > 0 && tokens.every((token) => FILL.has(token) || ASK_WORDS.has(token));
}

// Cotización DIRECTA sin pasar por el modelo: solo cuando el mensaje es ÚNICAMENTE la necesidad («diabetes», «tengo diabetes», «qué examen me hago para la diabetes», «quiero saber si estoy embarazada»).
// Si además nombra un estudio («tengo diabetes, cuánto cuesta la glucosa»), hace otra pregunta o trae otro tema, decide el modelo (y la herramienta vuelve a aplicar esta misma tabla a cada pedido).
export function directQuoteNeed(text: string): StudyNeed | undefined {
  const need = needOf(text);
  if (!need) return undefined;
  if (RED_FLAG.test(normalizeStudyKey(text.slice(0, 300)))) return undefined;
  return restOfNeed(text, need).split(" ").every((word) => word === "" || ASK_WORDS.has(word)) ? need : undefined;
}
