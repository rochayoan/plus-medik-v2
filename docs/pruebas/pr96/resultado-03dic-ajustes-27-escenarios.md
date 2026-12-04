# Comparación con el modelo (simulador): antes contra después

Antes: `docs\pruebas\pr96\baseline-main-7bdc148\simulador-antes.json` · Después: `analisis-local\flujos-pr96-ajustes.json`

## Resumen por clase

| Clase | Pasos | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Inestables | Graves antes | Graves después |
|---|---|---|---|---|---|---|---|---|---|
| C1 | 6 | 83% | 100% | +17 | 1 | 0 | 0 | 0 | 0 |
| C2 | 9 | 78% | 100% | +22 | 2 | 0 | 0 | 0 | 0 |
| C3 | 6 | 67% | 100% | +33 | 2 | 0 | 0 | 0 | 0 |
| C4 | 9 | 89% | 100% | +11 | 1 | 0 | 0 | 0 | 0 |
| C5 | 6 | 33% | 100% | +67 | 2 | 0 | 0 | 2 | 0 |
| C6 | 6 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C7 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C8 | 2 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C9 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C10 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C11 | 3 | 33% | 100% | +67 | 2 | 0 | 0 | 0 | 0 |
| C14 | 6 | 83% | 83% | +0 | 0 | 0 | 0 | 0 | 0 |
| C18 | 3 | 33% | 67% | +34 | 1 | 0 | 0 | 0 | 0 |
| REG | 15 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| TOTAL | 80 | 81% | 98% | +17 | 11 | 0 | 0 | 2 | 0 |

## REGRESIONES (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## MEJORAS (11)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c1-pregunta-opcion · 2 | la cuantitativa, ¿cuánto demora? | FALLA [COTIZA] La cuantitativa tarda aproximadamente 1 hora en entregar el resultado. Aquí abajo tienes también el precio. ¿Quieres que te cotice algo más? 🤰 HCG SUB UNIDAD BETA-CUALIT | PASA [COTIZA] La cuantitativa demora 1 hora en salir. ¿Quieres que te la agregue a tu cotización? 🤰 BETA HCG-CUANTITATIVA (FIA Fluorescencia) — Bs 130 (entrega: 1 hora) 💰 *Total de l |  |
| pr96-c11-toxina · 1 | ¿Cuánto me sale la toxina? | FALLA [COTIZA] Claro, te dejo el precio de ese estudio abajo. Si quieres, dime si necesitas cotizar algún otro. 🩺 *PlusMedik* · Opciones que encontré *Para «toxina»:* 1. 🧫 PANEL GASTR | PASA [COTIZA] Claro, te dejo el precio para la toxina abajo y el resultado sale en unas dos horas. 🧪 CLOSTRIDIUM DIFFICILE A Y B — Bs 180 (entrega: 2 horas) 💰 *Total de los estudios  |  |
| pr96-c11-toxina · 2 | la A y B | FALLA [COTIZA] Claro, te dejo el precio del panel que incluye las toxinas A y B abajo. ¿Quieres que te cotice algo más? 🩺 *PlusMedik* · Opciones que encontré *Para «toxina a»:* 1. 🧫 P | PASA [COTIZA] Perfecto, entonces la A y B es ese estudio que te coticé, el resultado se entrega en dos horas. Abajo tienes el detalle. 🧪 CLOSTRIDIUM DIFFICILE A Y B — Bs 180 (entrega: |  |
| pr96-c18-necesidad-como-pregunta · 2 | me gustaría hacerme un chequeo general | FALLA [AGENTE] Para un chequeo general, ¿me puedes escribir los estudios específicos que quieres o enviarme una foto con la receta? Así te cotizo bien. ¿Quieres que te sugiera algunos? | PASA [COTIZA] Claro, te dejo el precio de un chequeo general básico que incluye hemograma, glucosa, colesterol, triglicéridos y creatinina; opcionalmente, suelen sumarse exámenes de or |  |
| pr96-c2-resultado-con-estudio · 1 | Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio | FALLA [DERIVA] Recibimos tu mensaje. No puedo darte orientación médica por este chat. Si es una urgencia, comunícate con los servicios de emergencia de tu localidad. Una persona del equ | PASA [RESULTADOS_PIDE] Buenas tardes, gracias por preferirnos 😊 Para verificar tu resultado, pásame por favor: 👤 Nombre completo del paciente 🧪 Qué estudio te hiciste y qué día o la foto de  |  |
| pr96-c2-resultado-con-estudio · 2 | JUANA GARCIA 9988920sc | FALLA [DERIVA] Gracias, Juana García. Una persona del laboratorio te atenderá por este chat lo antes posible para ayudarte con tu solicitud del estudio. ¿Quieres que te cotice algún otr | PASA [RESULTADOS_GRACIAS] ¡Gracias por compartirnos tus datos! 😊 Enseguida la doctora revisa tu resultado y te responde por aquí 🙏 |  |
| pr96-c3-aliados-callan · 1 | Le voy a enviar una muestra ⏎ FECHA DE RECEPCIÓN: 02/12 ⏎ CÓDIGO: 123 ⏎ PROCEDENCIA: Lab Ejemplo ⏎ ANÁLISIS: TSH | FALLA [AGENTE] Gracias por el dato. Si quieres, puedo cotizarte el estudio de TSH o ayudarte con otra cosa. ¿Quieres? | PASA [SILENCIO] (sin respuesta) |  |
| pr96-c3-aliados-callan · 2 | Precio Madrid porfa | FALLA [COTIZA] Claro, te dejo el precio para TSH abajo. El resultado sale en el día. 🧬 TSH (ECLIA) — Bs 90 (entrega: en el día) 💰 *Total de los estudios cotizados: Bs 90* | PASA [SILENCIO] (sin respuesta) |  |
| pr96-c4-mensajes-partidos · 1 | Eliza igg y Igm me dice su costo + Hepatitis + B | FALLA [COTIZA] Claro, te dejo el precio del estudio seguro de Hepatitis B y otras opciones de Elisa IgG e IgM para que veas si quieres agregar alguno. El estudio de Hepatitis B rápida s | PASA [COTIZA] Claro, te dejo el precio del antígeno de hepatitis B rápido, que demora una hora. Opcionalmente, suele sumarse el anticore total o el anticuerpo de superficie (ECLIA), po |  |
| pr96-c5-combinada-influenza-covid · 1 | influenza y covid | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio para el estudio de influenza y covid que pediste, con un tiempo de entrega breve. También hay otros estudios relacionados que suelen sumar, si qu | PASA [COTIZA] Claro, te dejo el precio de la prueba combinada para influenza A y B más COVID-19, la entrega tarda 30 minutos. Está todo abajo. 🧪 INFLUENZA A y B + COVID-19 — Bs 150 (e |  |
| pr96-c5-combinada-respiratoria · 1 | Panel respiratorio para influenza, covid y sincitial | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio: tenemos un panel que incluye influenza, covid y sincitial para una respuesta rápida en media hora, y también un panel más completo qPCR con much | PASA [COTIZA] Claro, te dejo el precio y el tiempo de entrega que es 30 minutos. Abajo tienes la información completa. 🧪 INFLUENZA A/B + COVID 19 + SINCITIAL — Bs 180 (entrega: 30 min |  |

## INESTABLES (el modelo no responde siempre igual) (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## SIGUEN MAL en los dos lados (2)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c14-fuera-de-tema · 3 | No me gusta mi cara 😂 | FALLA [DERIVA] ¡Jajaja! Si quieres, te pone una persona del laboratorio para lo que necesites; puedes contarle qué te preocupa o si quieres cotizar algo más. Aquí estoy para ayudarte. | FALLA [AGENTE] Jaja, a veces pasa eso, ¿quieres que te cotice algún estudio para cuidar tu piel o algo así? | Se esperaba silencio y hubo 1 respuesta(s). |
| pr96-c18-necesidad-como-pregunta · 1 | tengo diabetes, qué estudio me corresponde | FALLA [AGENTE] Para estudios relacionados con diabetes, escríbeme los nombres de los que te interesen o envíame una foto de tu receta, así te doy la cotización exacta. ¿Quieres que te c | FALLA [AGENTE] Para diabetes, lo ideal es un perfil que mida glucosa o hemoglobina glicosilada. ¿Quieres que te cotice alguno de esos? También puedo cotizar otros estudios relacionados  | Camino AGENTE; se esperaba COTIZA. Total no encontrado Bs; se esperaba 30 Bs. |
