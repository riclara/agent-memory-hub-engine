# Medición de la extracción (destilación 4a) — línea de base 2026-12

> **Qué mide**: la calidad de la etapa 4a (`distill`) con el `raw` como gold,
> separando dos fallas (marco de HaluMem, `arXiv:2511.03506`):
> **integrity** (recall: ¿qué se perdió?) y **accuracy** (precisión: ¿qué se
> inventó?). Es la **guarda de regresión** del gap 2.4 de
> [`investigacion-curacion-raw.md`](./investigacion-curacion-raw.md): antes de
> cambiar el prompt o la granularidad (2.5) hay que saber de dónde se parte.

## Metodología

- **Arnés**: `src/curator/eval.ts` (`medirExtraccion`). Por cada muestra:
  1. un extractor (mismo modelo) propone los **hechos memorables atómicos** del
     raw → gold de recall;
  2. el pipeline real **destila** el raw (`distill`, batch de 1);
  3. un juez, con el raw a la vista, devuelve dos arreglos booleanos:
     **cobertura** (por hecho: ¿algún record lo conserva?) y **fidelidad**
     (por record: ¿se sigue del raw, sin inventar?).
- **Muestra**: 9 raws de producción, estratificados por longitud (3 cortos
  ≤900, 3 medios 900–2500, 3 largos >2500 chars). 8 válidos (1 descartado por
  formato del juez).
- **Modelo**: `pico-agent` real vía LiteLLM (el mismo de producción).
- **Resultados crudos**: [`qa/bench-extraccion-2026-12.json`](./qa/bench-extraccion-2026-12.json).

### Límites honestos

- **LLM-as-judge sobreestima**: FActScore (`arXiv:2305.14251`) muestra que el
  juez tiende a dar por bueno lo plausible. El número sirve como **comparación
  antes/después**, no como verdad absoluta.
- **Juez y destilador son el mismo modelo** (`pico-agent`): puede haber sesgo
  de auto-preferencia. Un juez de otro modelo sería más limpio.
- **Muestra chica (8)**: el intervalo de confianza es ancho; las tendencias por
  longitud son indicativas.
- **Destilado en batch de 1** (para atribuir hechos al raw); en producción se
  destila en lotes, donde el modelo además **fusiona** raws (ver
  §«Compresión»), lo que puede empeorar el recall real.
- **El error del caso 9** (`cobertura` 36 vs 37): el juez devolvió un elemento
  de menos. El arnés lo trata como muestra inválida (no inventa el dato).

## Resultados

| Raw (chars) | integrity (recall) | accuracy (fidelidad) |
|---|---|---|
| 679 | 0,89 (8/9) | 1,00 (4/4) |
| 786 | 1,00 (10/10) | 1,00 (4/4) |
| 482 | 0,83 (5/6) | 0,67 (2/3) |
| 1 954 | 0,94 (16/17) | 1,00 (5/5) |
| 2 005 | 0,86 (19/22) | 0,83 (5/6) |
| 1 356 | 0,86 (12/14) | 1,00 (3/3) |
| 6 000 | 0,84 (21/25) | 1,00 (6/6) |
| 6 000 | **0,74 (37/50)** | 1,00 (7/7) |
| **Agregado** | **0,87** (133/153) | **0,94** (36/38) |

- **Recall ~87 %** → se pierden **~1 de cada 8** hechos memorables.
- **Fidelidad ~94 %** → **~1 de cada 16** records agrega o distorsiona algo.
- El recall **cae con la longitud** (0,74 en un raw de 6 000 chars con 50
  hechos): más material → más pérdida por compresión.

Estos números están **alineados con la literatura**: «Rethinking How to
Remember» (`arXiv:2605.19952`) mide ~14,5 % de pérdida de información en la
extracción; acá es ~13 %.

## Patrones de pérdida (lo que el destilador tira)

Los 25 hechos perdidos se agrupan en tres patrones claros:

1. **Identificadores y valores concretos** (lo más grave: son irrecuperables):
   - «El dispatch ID del worker es `ctx_85160b6b1a44`…»
   - «El handle del terminal del coordinador es `term_f10513f8-…`»
   - «Subir de 3600 a 4800 MT/s recuperaría ~33 % de ancho de banda.»
2. **Requisitos y verificaciones de tareas** (en raws largos de orquestación):
   - «La tarea 7.3 exige verificar en `test/console-pages.test.ts` el caso con
     un `updated_at` viejo.»
   - «El rol de revisión prohíbe editar archivos, hacer commit o push.»
3. **Detalles operativos secundarios**:
   - «El arranque de las 23:38 fue el tercer arranque de esa noche.»
   - «Se planteó pasar a DeepSeek con la memoria en el estado actual.»

**Causa directa**: el prompt de `distill`(`providers.ts`) instruye *«preferir
POCOS records (3 a 8 como máximo)… NO destiles cada fragmento… agrupá y
resumí»*. Esa guarda (necesaria para no desbordar el JSON) **comprime** y
pierde lo granular. Es exactamente el trade-off que ataca el gap 2.5.

## Patrones de infidelidad (lo que el destilador agrega)

Solo 2 casos, ambos del tipo «plan/acción inferida»:

- «Tras correr `orca orchestration check`… **y confirmar todas las suites**…»
  (el raw no dice que se confirmaron todas).
- «Plan acordado para la BIOS, probando un paso y arrancando cada vez: …»
  (sintetiza un plan que el raw describe como propuesta, no como acuerdo).

Son **distorsiones de estado epistémico** (propuesta → acuerdo, ejecutado →
confirmado), no invenciones de hechos. Aun así, son el insumo del gap 2.2
(verificación de fidelidad record↔raw).

## Intento 2.5 (prompt atómico): no concluyente — revertido

Se probó reemplazar «POCOS records (3–8)… agrupá y resumí» por
**proposiciones atómicas auto-contenidas** (preservar identificadores y
valores exactos, separar hechos distintos, tope 12). Se re-midió sobre **la
misma muestra** y con el **gold fijo** del bench 2.4 (mismos hechos, solo se
re-destiló) — apples-to-apples. Crudo:
[`qa/bench-extraccion-2026-12-intento-atomicidad.json`](./qa/bench-extraccion-2026-12-intento-atomicidad.json).

| Raw (chars) | records | integrity | accuracy |
|---|---|---|---|
| 679 | 4→5 | 0,89→0,89 | 1,00→1,00 |
| 786 | 4→6 | 1,00→0,90 | 1,00→1,00 |
| 482 | 3→5 | 0,83→0,83 | 0,67→0,80 |
| 1 954 | 5→12 | 0,94→0,88 | 1,00→1,00 |
| 2 005 | 6→12 | 0,86→0,86 | 0,83→1,00 |
| 1 356 | 3→11 | 0,86→**1,00** | 1,00→1,00 |
| 6 000 | 6→12 | 0,84→**0,72** | 1,00→1,00 |
| **Agregado (7)** | **31→63** | **0,889→0,870** | **0,929→0,971** |

**Lectura**: el prompt atómico **mejora la fidelidad** (0,93→0,97) pero
**no mejora el recall** (baja 1,9 pp) y **duplica los records** (31→63), sin
bajar la latencia. En el raw más largo (6 000 chars, 50 hechos gold) el
tope de 12 records **empeora** el recall (0,84→0,72): más records no
garantizan cubrir más hechos si el destilador elige mal qué es memorable.

**Advertencia metodológica (importante)**: el arnés tiene un **sesgo de
granularidad**. El gold son hechos «resumidos» y la cobertura es **binaria
por hecho** («¿algún record lo afirma?»), así que un record que resume
cubre un hecho gold de una vez, mientras que varios records atómicos pueden
dejar el hecho a medias → se penaliza la atomicidad con independencia de su
calidad. Por eso el resultado **no prueba** que la atomicidad sea peor; prueba
que **este arnés no sirve para decidir sobre granularidad**.

**Decisión**: se **revirtió** el prompt (se conserva el de 2.4). Para
reintentar 2.5 hace falta primero un **arnés neutral en granularidad**:
gold de proposiciones **finas** y cobertura **parcial** (fracción del hecho),
o medir información conservada por unidad de contenido en vez de
cobertura binaria. Alternativas a evaluar: segundo pase de extracción sobre
lo no cubierto, o budget de records mayor para los raws largos.

## Arnés neutral en granularidad + veredicto 2.5 (dic 2026)

Para decidir sobre granularidad sin el sesgo del arnés original se construyó
uno **neutral**: gold de **proposiciones finas** (un dato verificable cada una)
+ **cobertura parcial 0..1** por proposición (`extraerProposicionesFinas`,
`juzgarCoberturaParcial`, `medirExtraccionFina`). Un resumen puede cubrir
varias proposiciones y varios atómicos pueden cubrir una entre todos, así
que ninguno se ve favorecido por su forma.

Se comparó, sobre la **misma muestra**, el prompt **agrupado** (2.4) contra
el **atómico** experimental (2.5), con el **mismo gold fino** y cobertura
parcial. Crudo: [`qa/bench-granularidad-2026-12.json`](./qa/bench-granularidad-2026-12.json).

| Raw (chars) | integrity agrupado→atómico | records |
|---|---|---|
| 679 | 0,94→0,83 | 4→5 |
| 786 | 0,96→0,72 | 4→8 |
| 482 | 0,92→0,89 | 3→5 |
| 1 954 | 0,85→0,79 | 5→10 |
| 2 005 | 0,83→0,73 | 6→12 |
| 1 356 | 0,74→**0,99** | 3→11 |
| **Agregado (6)** | **0,872→0,824** | **25→51** |

- **Accuracy**: agrupado 0,97 · atómico 1,00.
- 2 raws de 6 000 chars se descartaron: el juez devolvió cobertura con
  longitud distinta (120 vs 124, 111 vs 113) — límite del juez en listas
  muy largas (caveat registrado).

**Veredicto**: con un arnés neutral, el prompt atómico **sigue sin mejorar
el recall** (baja 5 pp) y **duplica los records**. La granularidad NO era
la palanca: el recall depende de **qué se elige destilar** (selección de
“memorable”), no de si un hecho va en uno o en varios records. El prompt
atómico se mantiene **revertido**.

**Implicación para el próximo intento de 2.5**: atacar la SELECCIÓN —p. ej.
un segundo pase que extraiga lo no cubierto, o un presupuesto de records
adaptativo a la longitud del raw— en vez de cambiar la forma del record.

## Uso como guarda de regresión

`medirExtraccion` es hermético-testeable (`test/curator-eval.test.ts`, 8 tests)
y re-ejecutable sobre una copia de producción:

```
# copia del data dir (sin models/, los embeddings son HTTP)
PROBE_DIR=~/.local/share/amh-eval-24 npx tsx scripts/eval-extraccion.mts
```

El script está versionado en [`scripts/eval-extraccion.mts`](../scripts/eval-extraccion.mts)
(muestreo estratificado, escribe el crudo a `docs/qa/bench-extraccion-2026-12.json`).

Cualquier cambio de prompt/granularidad (2.5) se compara contra esta línea
base: **el recall no debe bajar de 0,87** y la fidelidad no debe bajar de 0,94.
La meta razonable de 2.5 es subir el recall de los raws largos sin degradar la
fidelidad ni disparar el desborde del JSON.
