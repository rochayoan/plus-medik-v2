## Resumen por clase (prueba rápida, sin modelo)

| Clase | Frases | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Graves antes | Graves después |
|---|---|---|---|---|---|---|---|---|
| C5 | 8 | 63% | 100% | +37 | 2 | 0 | 1 | 0 |
| C6 | 5 | 40% | -20% | -60 | 1 | 2 | 1 | 3 |
| C4 | 9 | 22% | 0% | -22 | 3 | 4 | 3 | 4 |
| C7 | 13 | 54% | 100% | +46 | 6 | 0 | 0 | 0 |
| C11 | 2 | 50% | 50% | +0 | 0 | 0 | 0 | 0 |
| Vigil | 9 | 100% | 100% | +0 | 0 | 0 | 0 | 0 |
| C2 | 10 | 80% | -20% | -100 | 2 | 6 | 0 | 6 |
| C8 | 2 | 100% | 100% | +0 | 0 | 0 | 0 | 0 |
| C3 | 7 | 100% | -33% | -133 | 0 | 6 | 0 | 6 |
| C1 | 6 | 67% | 83% | +16 | 2 | 1 | 0 | 0 |
| TOTAL | 71 | 66% | 44% | -22 | 16 | 19 | 5 | 19 |

## REGRESIONES: funcionaba antes y ahora no (19)

| id | Clase | Mensaje | Antes (main) | Después (PR #96) | Qué se esperaba |
|---|---|---|---|---|---|
| S09 | C6 | hemograma y tb glucosa | HEMOGRAMA COMPLETO AUTOMATIZADO + GLUCOSA = Bs 75 | HEMOGRAMA COMPLETO AUTOMATIZADO = Bs 45 / opc: TUBERCULOSIS IgG Elisa; TUBERCULOSIS IgM Elisa | «tb» = también |
| S12 | C4 | beta hcg ⏎ cuantitativa | HCG SUB UNIDAD BETA-CUALITATIVA (HCG) + BETA HCG-CUANTITATIVA (FIA Fluorescencia = Bs 170 | HCG SUB UNIDAD BETA-CUALITATIVA (HCG) = Bs 40 | debe cotizar la cuantitativa |
| S33 | C4 | beta hcg ⏎ cuantitativa | ["beta hcg","beta hcg cuantitativa"] | ["beta hcg"] | la clase de la línea siguiente |
| S34 | C4 | Toxoplasma ⏎ IgG | ["toxo","toxo igg"] | ["toxo"] | la clase de la línea siguiente |
| S35 | C4 | Rubeola ⏎ IgM | ["rubeola","rubeola igm"] | ["rubeola"] | la clase de la línea siguiente |
| S39 | C6 | quiero glucosa, tb el perfil lipidico | ["quiero glucosa","tb el perfil lipidico"] | ["quiero glucosa","tuberculosis el perfil lipidico"] | «tb» = también |
| S42 | C2 | Por aquí te paso la orden | NORMAL | READY_CHECK | cliente nuevo: NO es resultado |
| S43 | C2 | por aquí le envío la foto de la orden del doctor | NORMAL | READY_CHECK | cliente nuevo |
| S44 | C2 | Por aquí le mando la lista de estudios | NORMAL | READY_CHECK | cliente nuevo |
| S45 | C2 | pásamelo el número de cuenta | NORMAL | READY_CHECK | pagos: NO es resultado |
| S46 | C2 | me lo pasas por aquí el número para depositar | NORMAL | READY_CHECK | pagos |
| S47 | C2 | el laboratorio atiende por aquí? | NORMAL | READY_CHECK | pregunta general |
| S57 | C3 | Doctora, le voy a enviar la muestra de mi paciente para análisis | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S58 | C3 | Soy médico, mi paciente necesita el análisis de tiroides, código 4455 | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S59 | C3 | ¿Tienen convenio con la Caja Nacional? | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S60 | C3 | ¿Hacen precio de convenio para empresas? | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S61 | C3 | Mi orden tiene código 4455, paciente Juan Pérez, análisis hemograma | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S62 | C3 | quiero mandar la muestra de orina de mi paciente para análisis | sin regla (decide el modelo) | CALLA | cliente: NO callar |
| S66 | C1 | la cuantitativa también, ¿cuánto sale en total? | se toma como agregar | solo pregunta (no suma) | debe sumar |

## MEJORAS: fallaba antes y ahora funciona (16)

| id | Clase | Mensaje | Antes (main) | Después (PR #96) | Qué se esperaba |
|---|---|---|---|---|---|
| S01 | C5 | Panel respiratorio para influenza, covid y sincitial | ANTIGENO DEL VIRUS SARS-CoV-2 (COVID-19) + INFLUENZA A/B + COVID 19 + SINCITIAL + PANEL RESPIRATORIO MIXTO qPCR (20 PATOGE = Bs 1030 / opc: INFLUENZA A y B + COVID-19 | INFLUENZA A/B + COVID 19 + SINCITIAL = Bs 180 | debe ser la combinada Bs 180 |
| S02 | C5 | influenza y covid | INFLUENZA A y B + ANTIGENO DEL VIRUS SARS-CoV-2 (COVID-19) = Bs 170 / opc: INFLUENZA A y B + COVID-19 | INFLUENZA A y B + COVID-19 = Bs 150 | combinada Bs 150 (sueltos 170) |
| S10 | C6 | solo la tb IgG y IgM | (nada seguro) = Bs 0 | TUBERCULOSIS IgG Elisa + TUBERCULOSIS IgM Elisa = Bs 500 | tuberculosis IgG + IgM |
| S16 | C7 | cultivo micológico del área ungeal | (nada seguro) = Bs 0 / opc: CULTIVO MICOLOGICO - CONVENCIO | CULTIVO MICOLOGICO - CONVENCIONAL = Bs 90 |  |
| S18 | C7 | diabetis | (nada seguro) = Bs 0 | GLUCOSA = Bs 30 / opc: HEMOGLOBINA GLICOSILADA (Hb A1; INSULINA BASAL (ECLIA) |  |
| S19 | C7 | embaraso | Estriol embarazo = Bs 260 | HCG SUB UNIDAD BETA-CUALITATIVA (HCG) = Bs 40 / opc: BETA HCG-CUANTITATIVA (FIA Flu |  |
| S32 | C4 | Eliza igg y Igm me dice su costo ⏎ Hepatitis ⏎ B | ["eliza igg","igm me dice su costo","hepatitis"] | ["hepatitis b igg elisa","hepatitis b igm elisa"] | une «Hepatitis» + «B» |
| S36 | C4 | vitamina ⏎ d | ["vitamina"] | ["vitamina d"] |  |
| S37 | C4 | hepatitis ⏎ a | ["hepatitis"] | ["hepatitis a"] |  |
| S40 | C2 | Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio | NORMAL | READY_CHECK | es su resultado |
| S41 | C2 | mándamelo por aquí porfa | NORMAL | READY_CHECK | es su resultado |
| S64 | C1 | la cuantitativa, ¿cuánto demora? | se toma como agregar | solo pregunta (no suma) | debe ser solo pregunta |
| S65 | C1 | ¿qué incluye la 1? | se toma como agregar | solo pregunta (no suma) | debe ser solo pregunta |
| S71 | C7 | diabetis | no activa | activa: diabetes | debe activar |
| S72 | C7 | tiroidez | no activa | activa: tiroides | debe activar |
| S73 | C7 | embaraso | no activa | activa: embarazo | debe activar |

## SIGUEN MAL en los dos lados (3)

| id | Clase | Mensaje | Antes (main) | Después (PR #96) | Qué se esperaba |
|---|---|---|---|---|---|
| S13 | C4 | Toxoplasma ⏎ IgG | INMUNO TOXO IgG + INMUNO TOXO IgM = Bs 140 | INMUNO TOXO IgG + INMUNO TOXO IgM = Bs 140 | solo IgG |
| S20 | C11 | ¿Cuánto me sale la toxina? | (nada seguro) = Bs 0 | (nada seguro) = Bs 0 | debe aparecer CLOSTRIDIUM A Y B |
| S38 | C6 | hemograma y tb glucosa | ["hemograma","tb glucosa"] | ["hemograma","tuberculosis glucosa"] | «tb» = también |

## DECISIONES DEL LABORATORIO (sin puntaje) (4)

| id | Clase | Mensaje | Antes (main) | Después (PR #96) | Qué se esperaba |
|---|---|---|---|---|---|
| S29 | DECISIÓN | tb | QUANTIFERON TB = Bs 600 | TUBERCULOSIS IgG Elisa + TUBERCULOSIS IgM Elisa = Bs 500 | lo decide el laboratorio |
| S30 | DECISIÓN | sodio, potasio y cloro | SODIO + POTASIO + CLORO = Bs 180 | IONOGRAMA 1 (sodio, potasio, cloro) = Bs 180 | lo decide el laboratorio |
| S31 | DECISIÓN | dengue igg e igm | (nada seguro) = Bs 0 / opc: DENGUE IgG ELISA; DENGUE TEST RAPIDO IgG E IgM | (nada seguro) = Bs 0 / opc: DENGUE IgG ELISA; DENGUE TEST RAPIDO IgG E IgM | lo decide el laboratorio |
| S54 | DECISIÓN | ¿Puedo pasar hoy a recoger? | NORMAL | OFFICE_HOURS | depende del aviso previo de recepción |
