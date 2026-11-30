# Fotos de recetas: revisión de noviembre y plan de mejoras

Borrador del 29-nov-2026 para acordar entre **Lectura** y **Reglas**. Cubre las fotos del 1 al 24 de noviembre. Sin datos de pacientes ni de médicos; los casos se citan por los primeros 8 caracteres de `plusmedik_audit_runs.id`.

## 1. Qué se revisó

Se abrieron las 157 ejecuciones con análisis y se compararon con la auditoría. Las otras 32 fotos fallaron antes de analizarse.

| Grupo | Ejecuciones | Resultado |
|---|---|---|
| Cotizadas completas | 22 | Ningún estudio equivocado ni omitido |
| Cotizadas en parte | 55 | Ningún estudio equivocado; hay estudios pendientes y algunos sin leer |
| Recetas sin nada cotizado | 43 | Detalle en [revision-fotos-sin-cotizar-noviembre.md](revision-fotos-sin-cotizar-noviembre.md); 21 correctas |
| «No es un pedido» | 37 | Las 37 correctas |
| Fallaron sin analizarse | 32 | Límite de OpenAI (4 al 12-nov) |

**Límites de esta revisión:** una sola persona revisora (un asistente de IA) interpretó cada imagen; la auditoría no guarda lo que leyó el agente; no se volvió a analizar ninguna foto.

## 2. ¿Cotizó mal?

**No se encontró en las 77 cotizaciones ningún estudio cobrado que no estuviera pedido.** Quedan casos de precio o de criterio que debe confirmar el laboratorio (sección 5).

Estudios pedidos que **no se leyeron** (no aparecen ni como pendientes):

| Ejecución | Qué faltó | Certeza |
|---|---|---|
| `d7438462` | CMV IgG, escrito «CMV IG M / IG G» | Clara |
| `87a62601` | Tercera línea manuscrita (parece calcitonina) | Probable |
| `4b1ab406` | 6 de 9: solo leyó las tres líneas con flecha; la misma orden completa (`f790f81f`) se leyó entera | Depende de si la flecha indica selección |

## 3. Dónde se pierde cobertura

En las 55 parciales hubo 160 estudios cotizados y 123 pendientes.

| Causa del pendiente | Estudios | Estado |
|---|---|---|
| Duda entre opciones o sin opciones | 88 | **60 los resolverían las reglas actuales**; quedan 28 |
| Bloqueado por visibilidad o integridad del documento | 15 | 8 parecen excesivos, 6 tienen la casilla marcada cortada por el borde y 1 es correcto (sección 4.1) |
| Las dos pasadas de búsqueda no coinciden | 9 | Incluye «GLUCOSA» impresa igual que en el catálogo |
| Lectura con certeza baja | 7 | Varias líneas manuscritas legibles |
| Otros (paquete, transcripción parcial, servicio) | 4 | |

**Estimación, no medida:** del 1 al 24-nov se cotizaron 214 de 420 estudios (51%). Con las reglas desplegadas después serían unos 283 (67%), suponiendo que el agente lee el mismo texto y que las dos pasadas coinciden.

## 4. Plan

Cada arreglo se hace por causa, no por receta, y se prueba con casos positivos, negativos y variaciones.

### Fase 0 — Hoy

| # | Acción | Responsable | Se da por hecho cuando |
|---|---|---|---|
| 0.1 | **El agente está apagado a propósito desde el 24-nov** (webhook de la línea del laboratorio desactivado en Kapso) mientras se mejora la cotización. No reactivar hasta cumplir las condiciones de la sección 6 | Lectura | Decisión explícita de reactivarlo |
| 0.2 | Precio de *Clostridium difficile* A y B: el catálogo dice Bs 180 y el mismo contacto envió, 2 minutos después de cotizarle, una lista que dice Bs 160 (`d036fbcf`) | Laboratorio | Precio confirmado |
| 0.3 | «Alcoholemia en sangre» por texto ofrece pruebas de BAAR | Reglas | Responde que no está en el catálogo |

### Fase 1 — Que ninguna foto se pierda

| # | Acción | Casos | Responsable | Verificación |
|---|---|---|---|---|
| 1.1 | Límite de OpenAI: subir el límite de la cuenta, reintentar con espera y, si falla, avisar a recepción | 32 fotos (17%), ninguna cotizada por el agente en 24 h | Lectura / infraestructura | Prueba con error simulado; cero `AI_PROCESSING_FAILED` sin aviso |
| 1.2 | Alerta si pasan varias horas sin ejecuciones en horario de atención | Corte del 24-nov | Infraestructura | La alerta llega al simular el corte |

### Fase 2 — Medir lo ya desplegado antes de cambiar más

Las reglas del 25 al 29-nov y la lectura del 27-nov no se han probado con fotos reales.

| # | Acción | Responsable | Verificación |
|---|---|---|---|
| 2.1 | Convertir esta revisión en un conjunto de referencia: unas 40 fotos variadas con lo que debe cotizarse | Lectura | Archivo local, fuera de git |
| 2.2 | Pasarlas por el código actual con modelos reales. **Requiere autorizar gasto** (referencia de octubre: US$0,05 a 0,10 por foto; se estima antes con `scripts/spend.ts`) | Lectura | Informe: cobertura, equivocados, omitidos, comparado con esta línea base |

### Fase 3 — Reglas y nombres (sin gasto de modelos)

| # | Arreglo | Casos |
|---|---|---|
| 3.1 | Reconocer «Ig G» / «Ig M» separados y «Toxoplasma Gondi» | `c498b8b4`, formularios con «Elisa Ig M» |
| 3.2 | Ignorar «por quimioluminiscencia» (PSA, TSH, T3, T4, FSH, prolactina); el laboratorio confirma el método | `c4a0a74c` |
| 3.3 | En fotos, si la búsqueda no devuelve opciones, usar la decisión por texto | IgE `60f461e7`, tiempo de sangría `08bd2489`, VIH rápida `18b7d101` |
| 3.4 | Quitar en fotos las palabras de muestra, como ya hace el texto | «Amonio sérico» `3334bcc1` |
| 3.5 | «Sol.» delante y «+ antibiograma» (según respuesta 5.3) | `aa1651c2`, `cd81a30a`, `44f86606`, `5faca9db` |
| 3.6 | VSR: hoy no se reconoce; el catálogo solo tiene combinados | `64d4437d` |

### Fase 4 — Lectura de la imagen

| # | Arreglo | Casos |
|---|---|---|
| 4.1 | **Bloqueos por visibilidad** (diagnóstico abajo) | `5fc2ed0d`, `c7519a06`, `670a1ad6`, `623c2820`, `aa29edde`, `02d083ce` |
| 4.2 | No partir ni perder «IgG – IgM» | `e8e5804c`, `3f8de66f` (queda «IgM» suelto), `d7438462` |
| 4.3 | Si la línea es exactamente un nombre del catálogo, que las pasadas en desacuerdo no la bloqueen | «GLUCOSA» en `07edce77`, `9444a01b`, `76634048` |
| 4.4 | Pedidos reales clasificados como desconocidos | `c725bf37` |
| 4.5 | Criterio único para flechas y marcas | `4b1ab406` frente a `f790f81f` |
| 4.6 | No leer el diagnóstico como estudio | `909436d4` («tuberculosis?») |

`src/analyze.ts` es compartido: avisar antes de cambiarlo.

### Diagnóstico de 4.1 (29-nov, ampliando las fotos y leyendo el código; sin llamar a modelos)

`src/visual-risk.ts` y `src/study-impact.ts` no cambiaron desde antes de estos casos. Cuando el documento tiene alguna zona sin ver, cada estudio pasa por dos lecturas de «impacto» y **basta que una lo ponga en duda** para dejarlo pendiente.

| Casos | Qué se ve en la ampliación | Valoración | Causa en el código |
|---|---|---|---|
| `5fc2ed0d` (4 estudios) | Las líneas están enteras; el borde solo corta las viñetas «-» | Probablemente excesivo | La instrucción de impacto no dice que una viñeta o margen cortado no cuenta (la verificación de ocultamientos sí lo distingue). **Hipótesis** |
| `c7519a06`, glucosa | Su encabezado «Química sanguínea» se ve entero | Excesivo | `qualifierRisk` es una sola respuesta para todo el documento: bloquea los estudios sensibles al contexto aunque su título se vea (`visual-risk.ts`). **Comprobado en el código** |
| `c7519a06`, creatinina | El trazo de la marca llega casi al borde; parece entero | Probablemente excesivo | Sin confirmar |
| `670a1ad6`, `623c2820`, T4 libre | La fila está entera; la captura termina justo debajo | Probablemente excesivo | Sin confirmar |
| `aa29edde`, `02d083ce` (6; es la misma foto) | Los nombres se leen, pero el borde corta las casillas marcadas | Cumple la regla actual; cambiarla es una decisión | La marca debe verse entera |
| `10ba0833`, glucosa | Se leyó del papel que está detrás | Correcto | — |
| `b60304ee` (sin nada cotizado) | La línea continúa fuera de la foto | Correcto | — |

**Lo que impide confirmarlo:** la auditoría guarda solo el código del bloqueo. No guarda cuál de las dos lecturas lo puso en duda ni por qué (las notas de `study-impact.ts` se descartan al auditar).

**Siguientes pasos:**

1. Volver a analizar `5fc2ed0d`, `c7519a06`, `670a1ad6` y `aa29edde` con el código actual y registrar las notas de impacto (requiere autorizar gasto, tope propuesto US$0,50).
2. Con las notas, ajustar la instrucción (viñetas y márgenes) y limitar `qualifierRisk` a estudios sin título visible propio, con pruebas positivas y negativas.
3. Guardar en la auditoría el motivo del impacto por estudio.

### Fase 5 — Poder revisar sin abrir fotos

| # | Acción | Responsable |
|---|---|---|
| 5.1 | Guardar en la auditoría el texto de cada estudio leído y lo que se envió (sin nombres de pacientes). Requiere migración y revisión de privacidad | Lectura y Reglas |
| 5.2 | Usar las órdenes pagadas que llegan como foto para contrastar lo cotizado con lo cobrado | Reglas |

## 5. Preguntas para el laboratorio

1. **Derivaciones y convenios:** a órdenes de otros laboratorios o centros se les cotizó precio público (`904daaba`, `d914a355`), y sus órdenes muestran precios distintos. ¿Se cotizan, con qué precio, o las atiende una persona?
2. **Factor reumatoide y PCR sin decir «cuantitativo»:** en un caso real (`dc688359`) la orden pagada al día siguiente (`f7b50205`) cobró las **cuantitativas**; la regla actual elegiría la semicuantitativa.
3. **Hemocultivo + antibiograma:** ¿va incluido?
4. **Galactomanano:** la regla elige ELISA (Bs 400); una orden pagada del 10-nov cobró Bs 430 (`c2508918`).
5. **Cariotipo:** el único del catálogo se llama «células germinales» y se cotizó para una sospecha de trisomía 21 (`a5c1d113`). ¿Es correcto?
6. ¿Qué se ofrece para perfil multidrogas, serología de chikungunya, «micológico directo», panel respiratorio «completo» y BRCA de próstata?
7. A veces envían capturas de la lista de precios o de paneles (`050bbbfc`, `1f3ea1a6`, `2b041087`): ¿debe contestar el agente?

## 6. Cómo saber si mejoró

Medir sobre el mismo conjunto de referencia:

- **Estudios cobrados que no se pidieron: deben seguir en cero.** Es la condición para aceptar cualquier cambio.
- Estudios cotizados sobre estudios pedidos.
- Estudios no leídos.
- Fotos que fallan sin análisis.

### Condiciones propuestas para volver a encender el agente (por acordar)

Sobre el conjunto de referencia: ningún estudio cobrado sin estar pedido, al menos 80% de los estudios disponibles en el catálogo cotizados o preguntados correctamente, y ninguna foto que falle sin avisar a recepción.
