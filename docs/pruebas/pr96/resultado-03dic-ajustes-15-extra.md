# Comparación con el modelo (simulador): antes contra después

Antes: `..\pm-antes\analisis-local\flujos-pr96-extra-main.json` · Después: `analisis-local\flujos-pr96-extra-ajustes.json`

## Resumen por clase

| Clase | Pasos | Antes % | Después % | Avance (pp) | Mejoras | Regresiones | Inestables | Graves antes | Graves después |
|---|---|---|---|---|---|---|---|---|---|
| C1 | 6 | 83% | 83% | +0 | 0 | 0 | 0 | 0 | 0 |
| C2 | 9 | 78% | 78% | +0 | 0 | 0 | 0 | 1 | 1 |
| C3 | 6 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C4 | 15 | 93% | 93% | +0 | 0 | 0 | 0 | 0 | 0 |
| C6 | 3 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| C9 | 6 | 100% | 100% | +0 | 0 | 0 | 0 | 0 | 0 |
| TOTAL | 45 | 91% | 91% | +0 | 0 | 0 | 0 | 1 | 1 |

## REGRESIONES (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## MEJORAS (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## INESTABLES (el modelo no responde siempre igual) (0)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|


## SIGUEN MAL en los dos lados (3)

| Escenario · paso | Mensaje | Antes | Después | Lo que falló después |
|---|---|---|---|---|
| pr96-c1-extra-pregunta-tiempo-opcion · 2 | y la cuantitativa, ¿sale el mismo día? | FALLA [COTIZA] La cuantitativa está lista en una hora el mismo día, como ves abajo. 🤰 HCG SUB UNIDAD BETA-CUALITATIVA (HCG) — Bs 40 (entrega: 30 minutos) 🤰 BETA HCG-CUANTITATIVA (FIA  | FALLA [COTIZA] Sí, la cuantitativa te entrega el resultado el mismo día, en aproximadamente una hora. Abajo tienes el detalle completo. 🤰 HCG SUB UNIDAD BETA-CUALITATIVA (HCG) — Bs 40  | Contiene texto prohibido "/Total de los estudios cotizados:\s*Bs\s*170\b/". |
| pr96-c2-extra-precio-por-medio · 2 | y el de glucosa también | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio de la glucosa, tarda unas 2 horas en entregarse. 🍬 GLUCOSA — Bs 30 (entrega: 2 horas) 💰 *Total de los estudios cotizados: Bs 30* | FALLA (GRAVE) [COTIZA] Claro, te dejo el precio de la glucosa y el tiempo de entrega: abajo tienes los detalles. 🍬 GLUCOSA — Bs 30 (entrega: 2 horas) 💰 *Total de los estudios cotizados: Bs 30 | Total 30 Bs; se esperaba 75 Bs. |
| pr96-c4-extra-toxo-igg-linea-siguiente · 3 | solo esa clase, gracias | FALLA [AGENTE] Perfecto, entonces con ese estudio estás listo. Si necesitas cotizar otro en cualquier momento, aquí estoy. ¿Quieres que te cuente la dirección y horarios del laboratorio | FALLA [AGENTE] Perfecto, entonces te queda ese estudio. ¿Quieres que te informe también la dirección y el horario para que puedas pasar a hacerte el examen? | No contiene "IgG". |
