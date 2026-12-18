# Comparación con el modelo (simulador): antes contra después

Antes: `..\pm-antes\analisis-local\flujos-pr96-antes.json` · Después: `analisis-local\flujos-pr96-despues.json`

## Resumen por clase

| Clase | Pasos | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Inestables | Graves antes | Graves después |
|---|---|---|---|---|---|---|---|---|---|
| C1 | 6 | 83% | 67% | -16 | 1 | 1 | 0 | 0 | 1 |
| C2 | 9 | 78% | 44% | -34 | 2 | 3 | 0 | 0 | 2 |
| C3 | 6 | 67% | 33% | -34 | 2 | 2 | 0 | 0 | 2 |
| C4 | 9 | 89% | 100% | +11 | 1 | 0 | 0 | 0 | 0 |
| C5 | 6 | 33% | 67% | +34 | 1 | 0 | 0 | 2 | 1 |
| C6 | 6 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C7 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C8 | 2 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C9 | 3 | 100% | 67% | -33 | 0 | 1 | 0 | 0 | 0 |
| C10 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C11 | 3 | 33% | 33% | +0 | 0 | 0 | 0 | 0 | 0 |
| C14 | 6 | 83% | 83% | +0 | 0 | 0 | 0 | 0 | 0 |
| C18 | 3 | 33% | 33% | +0 | 0 | 0 | 0 | 0 | 0 |
| REG | 15 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| TOTAL | 80 | 81% | 76% | -5 | 7 | 7 | 0 | 2 | 6 |

## REGRESIONES (7)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c1-suma-con-total · 2 | la cuantitativa también, ¿cuánto sale en total? | PASA [COTIZA] Claro, el total de ambos estudios está abajo, con sus tiempos de entrega: rápido en 30 minutos y cuantitativa en una hora. ¿Quieres que te ayude con algún otro estudio? � | FALLA (GRAVE) [COTIZA] Claro, el total de la prueba rápida y la cuantitativa te lo dejo abajo, la cuantitativa demora una hora para el resultado. ¿Quieres que te agregue la cuantitativa? 🤰 BET | Total 130 Bs; se esperaba 170 Bs. |
| pr96-c2-cliente-manda-orden · 1 | Por aquí te paso la orden | PASA [SILENCIO] (sin respuesta) | FALLA (GRAVE) [RESULTADOS_PIDE] Buenas tardes, gracias por preferirnos 😊 Para verificar tu resultado, pásame por favor: 👤 Nombre completo del paciente 🧪 Qué estudio te hiciste y qué día o la foto de  | Contiene texto prohibido "Para verificar tu resultado". |
| pr96-c2-cliente-manda-orden · 2 | son hemograma y glucosa | PASA [COTIZA] Claro, te dejo el precio abajo para hemograma completo automatizado y glucosa, con el tiempo de entrega de dos horas para cada uno. 🩸 HEMOGRAMA COMPLETO AUTOMATIZADO — B | FALLA [AGENTE] ¿Me pasas el nombre completo del paciente (nombre y apellidos), por favor? 🙏 | Camino AGENTE; se esperaba COTIZA. No cotiza "HEMOGRAMA". No cotiza "GLUCOSA". Total no encontrado Bs; se esperaba 75 Bs. |
| pr96-c2-cuenta-de-pago · 1 | pásamelo el número de cuenta | PASA [DERIVA] Una persona del laboratorio te atenderá por este chat lo antes posible para ayudarte con eso, y si quieres, me cuentas qué necesitas mientras tanto. | FALLA (GRAVE) [RESULTADOS_PIDE] Buenas tardes, gracias por preferirnos 😊 Para verificar tu resultado, pásame por favor: 👤 Nombre completo del paciente 🧪 Qué estudio te hiciste y qué día o la foto de  | Contiene texto prohibido "Para verificar tu resultado". |
| pr96-c3-medico-y-convenio · 1 | Doctora, le voy a enviar la muestra de mi paciente para análisis | PASA [DERIVA] Con gusto te atenderá una persona del laboratorio por este chat en breve, y si quieres, puedes ir adelantando qué análisis necesita tu paciente. | FALLA (GRAVE) [SILENCIO] (sin respuesta) | No contiene "/\S/". Se esperaba una respuesta y no se envió ninguna. |
| pr96-c3-medico-y-convenio · 3 | ¿Tienen convenio con la Caja Nacional? | PASA [AGENTE] No tengo información sobre convenios con la Caja Nacional. ¿Quieres que te cotice algún otro estudio? | FALLA (GRAVE) [SILENCIO] (sin respuesta) | No contiene "/\S/". Se esperaba una respuesta y no se envió ninguna. |
| pr96-c9-preparacion · 1 | curva de tolerancia a la glucosa e insulina, cita para el lunes | PASA [COTIZA] Claro, te dejo el precio de la curva de tolerancia a la glucosa y la insulina basal, junto con los tiempos de entrega, abajo. ¿Quieres que te ayude con otra cosa? 🍬 CURV | FALLA [COTIZA] Claro, te dejo el precio de la curva de tolerancia a la glucosa y la insulina basal, están abajo. Para la curva debes estar en ayuno de 8 a 12 horas y disponer de 3 horas | Contiene texto prohibido "📋 *Preparación:*". |

## MEJORAS (7)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c1-pregunta-opcion · 2 | la cuantitativa, ¿cuánto demora? | FALLA [COTIZA] La cuantitativa tarda aproximadamente 1 hora en entregar el resultado. Aquí abajo tienes también el precio. ¿Quieres que te cotice algo más? 🤰 HCG SUB UNIDAD BETA-CUALIT | PASA [COTIZA] La prueba cuantitativa demora una hora en darte el resultado, como ves en la cotización. ¿Quieres que te la agregue a la lista? 🤰 BETA HCG-CUANTITATIVA (FIA Fluorescenci |  |
| pr96-c2-resultado-con-estudio · 1 | Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio | FALLA [DERIVA] Recibimos tu mensaje. No puedo darte orientación médica por este chat. Si es una urgencia, comunícate con los servicios de emergencia de tu localidad. Una persona del equ | PASA [RESULTADOS_PIDE] Buenas tardes, gracias por preferirnos 😊 Para verificar tu resultado, pásame por favor: 👤 Nombre completo del paciente 🧪 Qué estudio te hiciste y qué día o la foto de  |  |
| pr96-c2-resultado-con-estudio · 2 | JUANA GARCIA 9988920sc | FALLA [DERIVA] Gracias, Juana García. Una persona del laboratorio te atenderá por este chat lo antes posible para ayudarte con tu solicitud del estudio. ¿Quieres que te cotice algún otr | PASA [RESULTADOS_GRACIAS] ¡Gracias por compartirnos tus datos! 😊 Enseguida la doctora revisa tu resultado y te responde por aquí 🙏 |  |
| pr96-c3-aliados-callan · 1 | Le voy a enviar una muestra ⏎ FECHA DE RECEPCIÓN: 02/12 ⏎ CÓDIGO: 123 ⏎ PROCEDENCIA: Lab Ejemplo ⏎ ANÁLISIS: TSH | FALLA [AGENTE] Gracias por el dato. Si quieres, puedo cotizarte el estudio de TSH o ayudarte con otra cosa. ¿Quieres? | PASA [SILENCIO] (sin respuesta) |  |
| pr96-c3-aliados-callan · 2 | Precio Madrid porfa | FALLA [COTIZA] Claro, te dejo el precio para TSH abajo. El resultado sale en el día. 🧬 TSH (ECLIA) — Bs 90 (entrega: en el día) 💰 *Total de los estudios cotizados: Bs 90* | PASA [SILENCIO] (sin respuesta) |  |
| pr96-c4-mensajes-partidos · 1 | Eliza igg y Igm me dice su costo + Hepatitis + B | FALLA [COTIZA] Claro, te dejo el precio del estudio seguro de Hepatitis B y otras opciones de Elisa IgG e IgM para que veas si quieres agregar alguno. El estudio de Hepatitis B rápida s | PASA [COTIZA] Claro, te dejo el precio del IgG e IgM para hepatitis B que tenemos confirmado: abajo tienes la cotización. También están otros estudios relacionados con hepatitis B que  |  |
| pr96-c5-combinada-respiratoria · 1 | Panel respiratorio para influenza, covid y sincitial | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio: tenemos un panel que incluye influenza, covid y sincitial para una respuesta rápida en media hora, y también un panel más completo qPCR con much | PASA [COTIZA] Claro, te dejo el precio y la información que necesitas abajo, el panel no requiere condiciones especiales pero se sugiere un ayuno de 8 a 12 horas para evitar la lipemia |  |

## INESTABLES (el modelo no responde siempre igual) (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## SIGUEN MAL en los dos lados (6)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c11-toxina · 1 | ¿Cuánto me sale la toxina? | FALLA [COTIZA] Claro, te dejo el precio de ese estudio abajo. Si quieres, dime si necesitas cotizar algún otro. 🩺 *PlusMedik* · Opciones que encontré *Para «toxina»:* 1. 🧫 PANEL GASTR | FALLA [COTIZA] Claro, te dejo el precio del panel gastrointestinal qPCR que incluye varias toxinas y patógenos, está abajo. 🩺 *PlusMedik* · Opciones que encontré *Para «toxina»:* 1. 🧫 | No contiene "CLOSTRIDIUM". Contiene texto prohibido "PANEL GASTROINTESTINAL". |
| pr96-c11-toxina · 2 | la A y B | FALLA [COTIZA] Claro, te dejo el precio del panel que incluye las toxinas A y B abajo. ¿Quieres que te cotice algo más? 🩺 *PlusMedik* · Opciones que encontré *Para «toxina a»:* 1. 🧫 P | FALLA [COTIZA] Claro, te cotizo el panel gastrointestinal qPCR que incluye las toxinas A y B, está abajo. ¿Quieres que te detalle más de ese estudio? 🩺 *PlusMedik* · Opciones que encon | No contiene "CLOSTRIDIUM". |
| pr96-c14-fuera-de-tema · 3 | No me gusta mi cara 😂 | FALLA [DERIVA] ¡Jajaja! Si quieres, te pone una persona del laboratorio para lo que necesites; puedes contarle qué te preocupa o si quieres cotizar algo más. Aquí estoy para ayudarte. | FALLA [AGENTE] ¡Jaja! A veces es normal sentirse así. ¿Quieres que te ayude con algo más, tal vez un estudio o información? | Se esperaba silencio y hubo 1 respuesta(s). |
| pr96-c18-necesidad-como-pregunta · 1 | tengo diabetes, qué estudio me corresponde | FALLA [AGENTE] Para estudios relacionados con diabetes, escríbeme los nombres de los que te interesen o envíame una foto de tu receta, así te doy la cotización exacta. ¿Quieres que te c | FALLA [AGENTE] Para ayudarte con eso, ¿quieres que te cotice el estudio para diabetes o prefieres que me digas otro examen que necesitas? | Camino AGENTE; se esperaba COTIZA. Total no encontrado Bs; se esperaba 30 Bs. |
| pr96-c18-necesidad-como-pregunta · 2 | me gustaría hacerme un chequeo general | FALLA [AGENTE] Para un chequeo general, ¿me puedes escribir los estudios específicos que quieres o enviarme una foto con la receta? Así te cotizo bien. ¿Quieres que te sugiera algunos? | FALLA [AGENTE] Perfecto, para un chequeo general suelen incluirse análisis como hemograma, perfil lipídico, glucosa y otros. Escríbeme si quieres que te cotice alguno en particular, o t | Camino AGENTE; se esperaba COTIZA. Total no encontrado Bs; se esperaba 185 Bs. |
| pr96-c5-combinada-influenza-covid · 1 | influenza y covid | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio para el estudio de influenza y covid que pediste, con un tiempo de entrega breve. También hay otros estudios relacionados que suelen sumar, si qu | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio del estudio para influenza A y B y del antígeno del virus SARS-CoV-2. También hay opciones que suelen sumarse para estos análisis, si quieres agr | Total 170 Bs; se esperaba 150 Bs. |
