# Foto de receta en el cotizador web

Actualizado el 30-nov-2026. **El cotizador de los médicos vive dentro del CRM** (`rochayoan/CRM-PLUSMEDIK`, pantalla `/portal/cotizar`). Quien llama a esta ruta es el **servidor del CRM** (`src/lib/portal/photo-agent.ts` y `src/app/api/portal/photo/route.ts`); el navegador del médico nunca habla con el agente. (El cotizador independiente `julico155/plus-medik-cotizador` es el anterior y no recibe esta función.)

El médico sube la **foto de una receta** y el cotizador llena el carrito con los estudios que se leyeron. La lectura es **la misma que usa WhatsApp** (mismo motor, mismas reglas del laboratorio, mismas banderas): la web no lee nada por su cuenta ni copia lógica de lectura. Desde el 06-dic la traducción del resultado también es **el mismo código** que usa WhatsApp (`src/photo-reading.ts`): estudios por confirmar del motor, razonamiento médico, biopsia / cultivo de secreción y el tope de dudas se deciden en un solo lugar (prueba de paridad: `tests/web-photo-igual-whatsapp-06dic.test.ts`). Esta página explica cómo llamarla y cómo mostrar lo que devuelve.

## Reglas del dueño

- **La foto no se guarda.** Se lee en memoria y se descarta. No guardarla tampoco en la web (ni en disco, ni en la base, ni en el historial).
- **Nada se cotiza solo.** Lo seguro llena el carrito; lo dudoso se muestra aparte para que el médico lo acepte o lo descarte. El médico siempre revisa antes de generar la cotización.
- **Los precios son de la tarifa del usuario**, calculados por la web con sus propios ids. La respuesta de la foto no trae precios.
- **Sin límite de fotos por ahora.** Cuando se vea el uso, el límite por usuario se pone en la web (en este proyecto no hay límite).

## Cómo llamarla (solo servidor a servidor)

`POST {URL_DEL_AGENTE}/api/web/photo`

| Encabezado | Valor |
|---|---|
| `Authorization` | `Bearer <PLUSMEDIK_WEB_API_TOKEN>` (el mismo token de `/api/web/quote`) |
| `Content-Type` | `image/jpeg`, `image/png` o `image/webp` |

El **cuerpo es la imagen tal cual** (bytes), no JSON ni base64. Igual que las otras rutas: desde el servidor de la web, nunca desde el navegador (rechaza peticiones con `Origin`).

La ruta está apagada si el agente no tiene `PLUSMEDIK_WEB_API=on` y el token (responde 503).

### Reducir la foto antes de enviarla

El límite es **4 MB** (Vercel no admite cuerpos mayores a 4,5 MB). Una foto de celular suele pesar más. Hay que reducirla en el navegador antes de subirla: lado mayor de **2000 px**, JPEG calidad 0,85, pasando por un `canvas` (también corrige la orientación). WhatsApp ya comprime parecido y la lectura no pierde nada.

## Qué devuelve

```json
{
  "ok": true,
  "status": "READ",
  "complete": false,
  "sure":     [{ "id": "uuid", "name": "HEMOGRAMA COMPLETO" }],
  "possible": [{ "id": "uuid", "name": "TSH (ECLIA)" }],
  "doubts": [{ "text": "hormona tiroidea", "studies": [{ "id": "uuid", "name": "TSH (ECLIA)" }] }],
  "unlisted": ["histamina fecal"],
  "unresolved": ["linea ilegible de la receta"],
  "pendingCount": 2
}
```

| Campo | Qué es | Qué hacer en la pantalla |
|---|---|---|
| `sure` | Estudios leídos con certeza | Ponerlos en el carrito (marcados como «de la foto») |
| `possible` | Parecen estar en la receta pero no se pudieron confirmar | Mostrarlos **aparte, sin agregar**, con «Agregar» / «Descartar» |
| `doubts` | Lo mismo que `possible`, **agrupado por línea de la receta** (06-dic): cada duda trae sus opciones; con una sola opción es «¿Es X?», con varias «¿Cuál de estos es?». Si el estudio depende de un dato de la muestra (biopsia, cultivo de secreción, microalbuminuria) trae `note`; en la biopsia `studies` va vacío (como en WhatsApp: el laboratorio confirma el precio por el tamaño) | Preferir `doubts` a `possible`. Una duda sin `studies` se muestra como aviso (solo el texto y la nota) |
| `unresolved` | Líneas de la receta que no se pudieron confirmar y no tienen ninguna opción que ofrecer (solo el texto de la línea) | Mostrarlas como «no se pudo confirmar: …» para buscarlas a mano. Ninguna línea se pierde en silencio |
| `unlisted` | La receta los pide con claridad y el catálogo no los tiene (solo el nombre) | Avisar: «Este estudio no está en el catálogo: consúltalo con el laboratorio» |
| `complete` | Toda la receta quedó leída, sin pendientes | Si es `false`, pedir al médico que **revise la receta** contra el carrito |
| `pendingCount` | Líneas de la receta sin confirmar | Texto «N líneas no se pudieron confirmar» |
| `status` | `READ`, `NOTHING_RECOGNIZED` o `NOT_A_REQUEST` | Ver abajo |

- `NOTHING_RECOGNIZED`: «No pude reconocer estudios en esta foto. Prueba con otra más nítida o agrégalos con el buscador.»
- `NOT_A_REQUEST`: «Esta imagen no parece una receta o solicitud de estudios.»

Los `id` son los mismos del catálogo (`/api/web/catalog`). Si un id no está en el catálogo de la web, ignorarlo y refrescar el catálogo.

## Errores

| Código | Significa | Qué hacer |
|---|---|---|
| 401 / 403 | Token o llamada desde el navegador | Revisar que la llamada sale del servidor |
| 413 | Imagen mayor a 4 MB | Reducirla antes de enviar |
| 415 | No es una imagen (`unsupported_media_type` / `unsupported_image`) | Pedir otra foto |
| 502 `analysis_failed` | Falló la lectura (proveedor de IA o catálogo) | «No se pudo leer la foto ahora. Inténtalo de nuevo o agrega los estudios con el buscador.» No reintentar solo en bucle |
| 503 | La ruta está apagada o sin configurar | Ocultar el botón de foto |

## Tiempo de espera

Una receta puede tardar **decenas de segundos** (varias lecturas de IA en paralelo, un juez si hay discrepancias y una búsqueda semántica en el catálogo). **Todavía no está medido**: el registro `web_photo` guarda `durationMs` de cada foto para saberlo con el uso real. La función admite hasta 300 s. En la pantalla:

- mostrar la foto en miniatura con un estado de «Leyendo la receta…» (sin bloquear el buscador);
- que el médico pueda **seguir agregando estudios** mientras tanto;
- si cierra o cambia de página, no pasa nada (no se guarda nada).

## Cómo probarla sin tocar la web

```bash
curl -X POST "$URL/api/web/photo" \
  -H "Authorization: Bearer $PLUSMEDIK_WEB_API_TOKEN" \
  -H "Content-Type: image/jpeg" \
  --data-binary @receta.jpg
```

(Con una receta **sin datos de pacientes**.) El agente registra cada foto con solo conteos y consumo de IA (`web_photo` en el registro de Vercel): sirve para medir el costo por foto antes de poner un límite.

## Dónde está el código

- `src/web-photo.ts`: la ruta y la traducción del resultado (`webPhotoResult`).
- `src/web-photo-runtime.ts` y `api/web/photo.ts`: cableado de producción.
- `src/engine-flags.ts`: banderas del motor, compartidas con WhatsApp.
- `src/photo-reading.ts`: qué se cotiza y qué se ofrece, compartido con `imageProducer` de WhatsApp.
- Pruebas: `tests/web-photo.test.ts` y `tests/web-photo-igual-whatsapp-06dic.test.ts`.
- Cómo lee el motor y quién toca qué: `docs/coordinacion/fotos-de-recetas.md`.
- Quien la usa (repo `CRM-PLUSMEDIK`): `src/lib/portal/photo-agent.ts` (llamada servidor a servidor), `src/app/api/portal/photo/route.ts`, `src/modules/portal/lib/photo.ts` (qué entra al carrito y qué queda por revisar) y el botón «Foto de receta» en `src/modules/portal/components/quoter.tsx`. Variables del CRM: `PLUSMEDIK_WEB_API_URL` y `PLUSMEDIK_WEB_API_TOKEN`.
