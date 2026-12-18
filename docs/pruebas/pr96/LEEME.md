# Pruebas del PR #96: antes y después

Sirven para comprobar, con números, si un cambio de reglas del agente **avanza o retrocede** frente a `main`. Los datos son inventados: no hay pacientes, claves ni teléfonos reales.

## Qué hay aquí

| Archivo | Para qué |
|---|---|
| `scripts/data/flujos/pr96-*.json` | 27 conversaciones de 3 pasos (una por regla C1 a C11, C14 y C18, más las de vigilancia `pr96-reg-*`) |
| `scripts/sonda-pr96.mts` | Prueba rápida **sin modelo** (gratis): 77 frases por las reglas, con el catálogo real en solo lectura |
| `scripts/comparar-sonda.mjs` | Compara dos resultados de la prueba rápida |
| `scripts/comparar-simulador.mjs` | Compara dos resultados del simulador (con modelo) |
| `docs/pruebas/pr96/baseline-main-7bdc148/` | Resultados de `main` (commit `7bdc148`), para no tener que correrlo otra vez |
| `docs/pruebas/pr96/resultado-02dic-*.md` | Comparación del 02-dic: `main` contra el PR #96 en el commit `68a31dc` |

## Cómo correr «después» (tu rama) y comparar con el «antes» guardado

Desde la raíz del proyecto, con `.env` completo (no lo muestres ni lo subas):

```bash
# 1. Prueba rápida (gratis)
npx tsx --env-file=.env scripts/sonda-pr96.mts despues
node scripts/comparar-sonda.mjs docs/pruebas/pr96/baseline-main-7bdc148/sonda-antes.json analisis-local/sonda-despues.json

# 2. Conversaciones con el modelo (unos centavos de dólar)
ESCENARIOS="pr96" npx tsx --env-file=.env scripts/simular-conversacion.ts
# El simulador escribe analisis-local/flujos-<fecha>.json: renómbralo antes de correr otra vez, o se pisa.
mv analisis-local/flujos-<fecha>.json analisis-local/flujos-pr96-despues.json
node scripts/comparar-simulador.mjs docs/pruebas/pr96/baseline-main-7bdc148/simulador-antes.json analisis-local/flujos-pr96-despues.json
```

Los dos comparadores imprimen la tabla por clase (porcentaje antes y después, mejoras, regresiones, graves) y guardan el detalle en `analisis-local/` (esa carpeta no se sube).

Si cambias algo que afecte a `main` o quieres un «antes» nuevo, créalo así: `git worktree add ../pm-antes origin/main`, copia ahí `.env` y estos scripts, y corre los mismos comandos con `antes`.

## Cómo leer el resultado

- **Graves** (el comparador los marca): dejar a un cliente sin respuesta, mandar un pedido de cotización a «resultados», un total en Bs equivocado, una opción sumada que el paciente no eligió. Meta: **0**.
- **Regresión**: pasaba en `main` y ahora falla. Se corrige antes que cualquier mejora nueva.
- El simulador usa un modelo y puede variar entre corridas: un paso que falla se repite hasta 3 veces (falla 2 o más = falla; solo 1 = inestable).
- **La prueba rápida y el simulador miden cosas distintas.** El modelo a veces reescribe lo que escribió el paciente antes de llamar a las reglas y tapa un error de la regla. Un caso que pasa en el simulador pero falla en la prueba rápida sigue siendo un error de la regla: se arregla igual, porque otro mensaje lo mostraría.
- Los casos de la clase `DECISIÓN` no se puntúan: dependen de cómo quiere atender el laboratorio. Se anotan como pregunta para el Excel de pendientes; no se resuelven adivinando.

## Reglas al correr

- Nada de WhatsApp real ni escritura en Supabase (el simulador usa un envío falso y el catálogo solo se lee).
- No subir `.env`, `analisis-local/` ni conversaciones o datos de pacientes.
- Al agregar o ajustar una regla, agregar también una prueba de lo que **sí** debe activarla y de lo que **no**, con nombres reales del catálogo.

## Escenarios extra (03-dic)

`scripts/data/flujos/pr96-extra-*.json` son 15 conversaciones más con variantes (errores de tipeo, mayúsculas, audio transcrito, varios mensajes seguidos, médicos, pagos). Su «antes» está en `baseline-main-7bdc148/simulador-extra-antes.json`; se comparan igual con `scripts/comparar-simulador.mjs`. Los resultados del 03-dic están en `resultado-03dic-*.md`.

Fallos que ya existían en `main` y siguen (no son de este PR, son tareas aparte): agregar un estudio a la cotización con «y el de glucosa también» depende de que el modelo repita lo anterior; «y la cuantitativa, ¿sale el mismo día?» muestra el total de las dos; «tengo diabetes, qué estudio me corresponde» no cotiza directo; un mensaje fuera de tema se contesta en lugar de callar.
