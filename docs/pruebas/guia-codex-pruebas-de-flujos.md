# Guía para que Codex pruebe flujos de conversación del agente

Objetivo: que Codex simule conversaciones completas de pacientes con el agente de WhatsApp, como si fuera un paciente, **sin enviar nada por WhatsApp ni escribir en producción**, detecte dónde el flujo falla y proponga correcciones generales.

---

## 1. Prompt para pegar en Codex

```text
Trabajas en el repositorio plus-medik-v2 (agente de WhatsApp del laboratorio PlusMedik, TypeScript, vitest).
Lee primero AGENTS.md y docs/pruebas/guia-codex-pruebas-de-flujos.md (esta guía) y síguela al pie de la letra.

Tarea: probar flujos de conversación de punta a punta como si fueras un paciente y reportar los fallos.
1. Si no existe, crea scripts/simular-conversacion.ts siguiendo la sección 3 de la guía (simulador de varios turnos
   que usa processTurns con el agente real, el catálogo real en SOLO LECTURA y envíos falsos).
2. Escribe escenarios en scripts/data/flujos/*.json (sección 4): conversaciones de 3 a 10 mensajes con lo que se espera
   en cada respuesta. Cubre como mínimo las familias de la sección 5.
3. Corre todos los escenarios (sección 6) y arma un informe (sección 7) en analisis-local/flujos-<fecha>.md.
4. Por cada fallo, busca la CAUSA en el código y propone una corrección GENERAL (por tipo de caso, no por estudio ni por
   frase), con su prueba en tests/. No la apliques a main: déjala en una rama mejora/<tema>-<fecha> y un PR sin fusionar.

Reglas que no se rompen:
- Nunca enviar por WhatsApp (Kapso): el envío es una función falsa que guarda el texto.
- Supabase de producción: solo lectura (catálogo). Nada de escribir, borrar ni correr migraciones.
- Nunca subir .env, analisis-local/, NOTAS-MEJORA-AGENTE.md, conversaciones reales ni datos de pacientes.
- Nombres, teléfonos y carnets de los escenarios son inventados.
- Respuestas y comentarios en español sencillo. No fusionar ningún PR.
- Si algo de la guía no coincide con el código, gana el código: avísalo en el informe.
```

---

## 2. Cómo está armado el agente (lo que hay que conocer)

| Pieza | Archivo | Qué hace |
|---|---|---|
| Entrada | `api/kapso/webhook.ts` → `src/kapso-webhook.ts` | Recibe el lote de Kapso (agrupa ~20 s) y lo pasa a los turnos |
| Turnos | `src/turns.ts` (`processTurns`) | Decide el camino de cada lote: resultados, domicilio, persona, menú, agente |
| Menú | `src/greeting-menu.ts`, `src/agent/pilot.ts` | Saludo sin intención → menú fijo; número del menú → su camino; cambio de opción |
| Agente | `src/agent/pilot.ts`, `pipeline.ts`, `openai.ts` (instrucciones), `tools.ts` (cotizar) | Modelo + herramientas; los precios solo salen del catálogo |
| Resultados | `src/results-silence.ts` | Pide datos, agradece y deja a la Dra; detecta nombre/carnet/comprobante |
| Domicilio | `src/home-visit.ts` | Pide ubicación, estudios y datos |
| Cotización | `src/agent/tools.ts`, `src/study-choice.ts` (reglas del lab), `src/study-needs.ts` (necesidades) | Texto → estudios del catálogo |
| Formato | `src/quote-session.ts` (`chatQuote`), `src/quote-options.ts` | Cómo se ve la cotización y las opciones |
| Frenos | `src/daily-reply-cap.ts`, `src/reply-guard.ts`, pausa humana | Tope diario, antibucles, pausa |

Ejemplos que ya existen y sirven de base:
- `scripts/probar-agente.ts` y `scripts/probar-menu.ts`: modelo real, un mensaje por vez, sin WhatsApp.
- `tests/revision-23nov.test.ts` (bloque «de punta a punta», función `build`): `processTurns` con historial en memoria,
  envío falso y `resultsStage`/`menuChoice` leídos del historial. **El simulador debe copiar ese armado**, cambiando el
  agente falso por el real (`createAgentPilot` con `resolveAgentSettings`, como en `probar-menu.ts`).

---

## 3. El simulador: `scripts/simular-conversacion.ts`

Uso esperado:

```bash
npx tsx --env-file=.env scripts/simular-conversacion.ts                       # todos los escenarios
ESCENARIOS="resultados|menu" npx tsx --env-file=.env scripts/simular-conversacion.ts   # filtrar por id
```

Requisitos:
1. **Catálogo real en solo lectura**: `loadActiveCatalog()` una vez; guardarlo en memoria.
2. **Historial en memoria** por escenario: lista de `{ from: "PATIENT" | "ASSISTANT" | "STAFF", text, at }`. Cada mensaje del
   paciente se agrega antes de procesar y cada respuesta enviada se agrega después.
3. **Envío falso**: `sendText` guarda el texto (y `sendImage` el nombre de la imagen) en la lista de respuestas; nunca llama a Kapso.
4. **Auditoría falsa en memoria** (como en el test): `claim`, `reserveSend` («reserved»), `confirmSend` («proceed»), etc. Debe
   poder simular el **tope diario** si el escenario lo pide (`reserveSend` devuelve «limited» desde la respuesta N).
5. **Agente real**: `createAgentPilot` con el modelo de `.env` (`OPENAI_CONVERSATION_MODEL`), `recent` leído del historial en
   memoria, `contactKeyFor` fijo, derivación simulada (`crmHandoff.submit` falso que devuelve REGISTERED y queda anotado).
6. **Pasos de tiempo**: un escenario puede decir `"esperar": "2h"` para mover el reloj (afecta saludos y ventanas de 24 h).
7. **Lotes**: un paso puede traer varios mensajes juntos (`"lote": ["hola", "quiero cotizar"]`), como los agrupa Kapso.
8. **Mensajes de la recepción**: un paso `{ "staff": "..." }` agrega un mensaje humano al historial (para probar pausa y retomas).
9. Al final de cada paso, comprobar las expectativas (sección 4) y guardar: entrada, respuesta, camino tomado (logs
   `results_path`, `agent_menu`, `agent_pilot`), herramientas usadas, latencia y si pasó o falló.
10. Salida legible en consola y un JSON con todo en `analisis-local/flujos-<fecha>.json` (carpeta que no se sube).

Compatibilidad comprobada con el código: `QuoteDeps` solo expone `sendText`; `processTurns` no tiene una dependencia `sendImage`. Por eso el simulador debe interceptar `sendText` y puede representar una imagen entrante con bytes ficticios solo para rutas que no la analizan. No debe implementar ni invocar un envío de imagen.

Costo: cada paso que llega al agente es una llamada al modelo. Antes de correr todo, correr 2 escenarios y estimar.

---

## 4. Formato de un escenario

```json
{
  "id": "resultados-retoma-con-carnet",
  "descripcion": "Pide resultados, se desvía a ubicación y cotización, y vuelve con nombre y carnet",
  "pasos": [
    { "paciente": "hola buenas noches", "espera": { "contiene": ["1️⃣ Cotizar estudios"] } },
    { "paciente": "queria consultar mis resultados", "espera": { "contiene": ["Para verificar tu resultado"] } },
    { "paciente": "y si me pasas la ubicacion del lab", "espera": { "contiene": ["maps.app.goo.gl"] } },
    { "paciente": "cotizame la glucosa", "espera": { "contiene": ["GLUCOSA", "Bs"], "no_contiene": ["Para verificar tu resultado"] } },
    { "paciente": "te paso los datos del paciente para los resultados\nJUANA GARCIA 9988920sc",
      "espera": { "contiene": ["Enseguida la doctora revisa tu resultado"], "no_contiene": ["pásame por favor"] } }
  ]
}
```

Expectativas posibles por paso (todas opcionales):
- `contiene` / `no_contiene`: textos (sin distinguir mayúsculas ni tildes) o expresiones `/.../`.
- `camino`: `MENU`, `RESULTADOS_PIDE`, `RESULTADOS_GRACIAS`, `SILENCIO`, `AGENTE`, `COTIZA`, `DERIVA`.
- `cotiza`: lista de estudios que deben ir en la cotización (nombre del catálogo), y `total` en Bs.
- `sin_respuesta: true` cuando lo correcto es no contestar.
- `max_lineas`: para vigilar que la respuesta no sea larga.

---

## 5. Familias de flujos que hay que cubrir (mínimo)

Reglas del dueño que valen para todo (ver también la memoria del proyecto):
- Saludo o apertura **sin intención clara → siempre el menú**, aunque ya hayan conversado. Con intención clara → se atiende directo.
- El paciente escribe libre (números, nombres, «el más barato», listas con comas, errores de tipeo). Nunca exigir un formato.
- Sin especificar método/versión → **la más barata** (o la elección fija del laboratorio). No hacer elegir si ya hay regla.
- Una necesidad sin nombre de estudio («diabetes», «chequeo general», «alcoholemia») → se cotiza directo el estudio que corresponde.
- **Derivar a una persona lo menos posible**; nunca decir «no lo realizamos» ni «no lo tenemos».
- No repetir lo ya dicho ni volver a pedir datos que el paciente ya dio.

| Familia | Ejemplos de lo que hay que probar |
|---|---|
| Menú | «hola», «buenas noches cómo están», «Dra», «?», saludo tras conversación previa, saludo + intención en el mismo lote |
| Elegir del menú | número, palabra («resultados»), número con texto («la 2 porfa»), número inválido («7») |
| Cambiar de camino | en resultados manda «3» → ofrece cambio → «sí»; en cotización pasa a ubicación y vuelve |
| Resultados | datos completos de una vez, por partes (primero el nombre, después el estudio), con carnet, con foto, «¿puede recoger otra persona?», volver con los datos tras desviarse, cortesía después del agradecimiento |
| Cotizar | un estudio, lista, con erratas, con método («pcr cualitativa»), «en sangre» de estudios de heces/orina, perfiles por nombre, estudios que no están en el catálogo |
| Necesidades | diabetes, chequeo general, alcohol, alergia, próstata, ITS, embarazo; con síntoma de alarma («me duele el pecho») → doctora |
| Domicilio | pedir domicilio, mandar datos por partes, internado (piso, cama) |
| Persona | «quiero hablar con alguien», «agente», «la doctora» |
| Recepción interviene | mensaje humano en medio → el agente se calla (pausa) |
| Frenos | tope diario alcanzado → no responde y avisa al CRM; ráfaga de mensajes |
| Información | horario, «¿atienden el domingo a las 3am?», otra ciudad, pagos (no debe hablar de pagos), preparación/ayuno |

Para cada familia: el camino feliz, una variante con desvío y vuelta, y una variante «escrita mal».

---

## 6. Cómo correr

1. `npm install` (si falta) y verificar que `.env` tiene `OPENAI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y las
   banderas del agente (`PLUSMEDIK_TURNS=on`, `PLUSMEDIK_TEXT_HANDLER=on`, `PLUSMEDIK_LLM_CONVERSATION=on`, `OPENAI_CONVERSATION_MODEL`).
   **No** imprimir ni copiar sus valores.
2. `npx vitest run` debe pasar antes de empezar (si no pasa, reportarlo y no seguir).
3. Correr 2 escenarios, revisar costo y tiempo, y luego todos.
4. Un escenario que falla por algo **aleatorio del modelo** se repite 3 veces: si falla 2 o más, es un fallo real.

---

## 7. Informe (en `analisis-local/flujos-<fecha>.md`, no se sube)

1. Resumen: escenarios corridos, pasados, fallados, costo aproximado.
2. Tabla de fallos: escenario, paso, lo que escribió el paciente, lo que respondió, lo esperado, **causa** (archivo y línea).
3. Agrupar los fallos por **tipo** (no por frase): p. ej. «se pierde el pedido pendiente tras un desvío», «no reconoce el dato
   cuando viene junto a otra frase».
4. Para cada tipo: corrección general propuesta, riesgo, y la prueba nueva que la cubre.
5. Lo que no se pudo probar y por qué.
