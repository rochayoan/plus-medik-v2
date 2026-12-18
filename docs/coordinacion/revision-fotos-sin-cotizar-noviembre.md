# Fotos de recetas sin nada cotizado: revisión de noviembre

Periodo: 1 al 24 de noviembre de 2026. Son las 43 ejecuciones clasificadas como receta en las que no se cotizó ningún estudio. Cada foto se abrió y se comparó con la auditoría. Sin datos de pacientes ni de médicos; el identificador es el de la ejecución (`plusmedik_audit_runs.id`, primeros 8 caracteres).

## Cómo se comprobó

- La lectura de cada foto la hizo quien revisó, mirando la imagen. La auditoría **no guarda** el texto que leyó el agente.
- «Hoy se resolvería» significa que las reglas actuales (`src/study-choice.ts`) lo deciden **si el agente lee ese mismo texto**, probado sin llamar a modelos, con el catálogo actual y las opciones que guardó la auditoría. No se volvió a analizar ninguna foto.

## Resumen

| Grupo | Ejecuciones |
|---|---|
| No era un pedido del paciente (órdenes pagadas, derivaciones, texto suelto): correcto no cotizar | 11 |
| El estudio no está en el catálogo: correcto no cotizar | 10 |
| Las reglas de hoy ya lo resolverían, entero o en parte | 7 |
| Fallo que sigue o por confirmar | 8 |
| Falta una decisión del laboratorio | 4 |
| Foto cortada | 2 |
| Límite de OpenAI | 1 |
| **Total** | **43** |

Hay reenvíos que inflan las cifras: una misma solicitud de biomarcadores llegó 4 veces, un hemocultivo 3, otro 2, una lista de derivación 3 y un formulario de biopsia 2.

## Fallos que siguen

| Ejecución | Fecha | La receta dice | Qué pasó y qué falta | De quién |
|---|---|---|---|---|
| `c498b8b4` | 10-nov | Toxoplasma Gondi Ig M y Ig G (casillas) | Las reglas no reconocen «Ig G» separado ni «Toxoplasma Gondi»; «Toxoplasma IgG» sí. | Reglas |
| `c4a0a74c` | 24-nov | PSA libre por quimioluminiscencia (casilla; el formulario sigue fuera del encuadre) | Probable causa: «por quimioluminiscencia» impide reconocer el nombre. Por texto pasa igual con TSH, T3, T4, FSH y prolactina. El laboratorio debe confirmar a qué método equivale. | Reglas |
| `3334bcc1` | 11-nov | Amonio sérico | Por texto se cotiza AMONIO; en la foto queda en duda con AMONIACO. | Reglas |
| `aa1651c2`, `ef365a7b` | 9-nov | Sol. hemocultivo | Con «Sol.» delante no se reconoce; «hemocultivo» sí. Falta confirmar si la lectura copia «Sol.». | Reglas (confirmar) |
| `cd81a30a` | 11-nov | Hemocultivo + Antibiograma | Sigue sin resolverse entero. Falta saber si el antibiograma va incluido. | Reglas y laboratorio |
| `c725bf37` | 3-nov | Formulario SUS con anti-HBc y HBsAg marcados y marcadores de hepatitis B escritos a mano | Documento clasificado como tipo desconocido, aunque es un pedido. | Lectura |
| `18b7d101` | 2-nov | Prueba rápida para VIH | La búsqueda no devolvió opciones. Hoy por texto se encuentra HIV 1,2 (prueba rápida). Falta confirmarlo en foto con el modelo. | Lectura (confirmar) |

## Sugerencia equivocada detectada

`bf3dcb0d` (1-nov): «Alcoholemia en sangre» no está en el catálogo. En la foto no se ofreció nada, pero **hoy la cotización por texto ofrece como opciones el BAAR** (bacilo ácido-alcohol resistente), un estudio sin relación. Reglas.

## Las reglas de hoy ya lo resolverían

| Ejecución | Fecha | La receta dice | Resultado esperado hoy |
|---|---|---|---|
| `2143262d` | 3-nov | TOXO IgG y TOXO IgM, Elisa | Las dos versiones ELISA |
| `9deca007` | 4-nov | Procalcitonina, factor reumatoide, anti-CCP | Factor reumatoide semicuantitativo y anti-CCP FIA; la procalcitonina quedó antes por lectura con baja certeza |
| `3a4deb28`, `bfa9ac3c`, `e07e9859` | 4-nov | Hemocultivo | Hemocultivo simple (Bs 150) |
| `4f684b2c` | 21-nov | Hepatitis B y hepatitis C | Hepatitis C prueba rápida; en hepatitis B se pregunta el marcador (así está definido) |
| `baed9353` | 22-nov | Hemocultivo y procalcitonina | Hemocultivo simple; la procalcitonina quedó antes por baja certeza |

## Falta una decisión del laboratorio

| Ejecución | La receta dice | Pregunta |
|---|---|---|
| `cf9e8fca` | Perfil multidrogas | ¿5 o 11 drogas por defecto, o se pregunta? |
| `7d367a4a` | Serología para chikungunya IgG, IgM | Solo hay prueba rápida y PCR: ¿cuál se ofrece? |
| `6b6d8ec1` | Cultivo micológico de directo de abdomen | ¿Directo, cultivo o ambos? |
| `fbca73b7` | Panel respiratorio mixto completo | La regla fija es 20 patógenos; «completo», ¿no debería ser 30? |

## Foto cortada

| Ejecución | Detalle |
|---|---|
| `b91eafe4` | Solo se ve una franja del formulario. Bloquear es correcto. |
| `b60304ee` | El borde derecho corta «Microalbuminuria de…». «Depuración de creatinina» está en esa misma línea que continúa fuera de la foto: bloquearla es correcto. |

## Límite de OpenAI

`2c9bfc9b` (11-nov): formulario con casillas legibles; 10 estudios quedaron sin catálogo porque la llamada falló por límite de la cuenta.

## No está en el catálogo (correcto no cotizar)

| Ejecución | Pedido |
|---|---|
| `bf3dcb0d` | Alcoholemia |
| `cc385386` | PCR para leptospirosis en sangre y orina (hay serología IgG-IgM y un panel de fiebre tropical) |
| `8e2be262` | CTX y P1NP |
| `083fadf6` | Cadenas ligeras kappa |
| `d197b98d` | Bandas oligoclonales en LCR |
| `b3c1a46f` | Serología para *Campylobacter* (solo aparece dentro de paneles) |
| `111d8625`, `cc0e63e4`, `55f79bb4`, `656b5fd2` | BRCA1, BRCA2, dMMR, TMB-H, AR-V7. Hay un BRCA1/BRCA2 de cáncer de mama hereditario: el laboratorio debe decir si sirve para esta solicitud (es de próstata). |

## No era un pedido del paciente (correcto no cotizar)

`ce49a9e1` (solo texto de diagnóstico), `731bb06f`, `badfc113`, `f00bf3bf` (órdenes pagadas de otro laboratorio), `d48ad449`, `4ce55427`, `53b95559` (lista de derivación), `a122dcdc` (orden de convenio del propio laboratorio), `4578fe86`, `6af6876a` (formulario de derivación de biopsia), `bced6a2a` (tarjetas de derivación de muestras).
