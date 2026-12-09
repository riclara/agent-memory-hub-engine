# Medición de latencia — embeddings in-process (H2)

Criterio de aceptación de H2: "latencia < 300 ms por texto en CPU".

## Metodología

- Modelo: `paraphrase-multilingual-MiniLM-L12-v2` (q8, ONNX vía
  transformers.js), 384 dims, normalizado.
- Máquina de desarrollo: Node v24.21.0 (LTS vigente), CPU x86-64.
- Cold: primer `embed()` del proceso (incluye carga del pipeline ONNX).
- Warm: lote de 20 textos tras un embed de calentamiento.

## Resultados (2026-12-05)

| Métrica | Valor |
|---|---|
| Cold start (carga del pipeline + primer embed) | ~3.600 ms |
| Warm, por texto (lote de 20) | ~1.8 ms |
| Tamaño del modelo en disco (q8) | ~130 MB |

## Conclusiones

- El criterio (< 300 ms/texto) se cumple con margen amplio en warm.
- El cold start (~3.6 s) ocurre una vez por proceso; por eso
  `amh init` cachea el modelo y `amh start` precalienta el provider
  (review M8): la primera query de un hub en marcha no paga la carga.
- El tamaño (~130 MB) confirma la decisión q8 sobre fp32 (~470 MB),
  documentada en D3.
# Escala del curador — mediciones (dic 2026)

Pregunta que responde: ¿el costo de curar crece de forma exorbitante con
la memoria acumulada? Método: `tools/bench-scale.mts` (PGlite in-memory,
migraciones reales, datos sintéticos) y `tools/bench-lock.mts`. Reproducir
con `npm run bench:scale`.

## 1. Bloqueo del hub durante la tx (el "cuelgue")

PGlite envuelve **todas** las queries en un mutex único
(`_runExclusiveTransaction`), o sea que hay una sola conexión por
proceso. Si un `transaction()` está abierto, cualquier otra query espera.

| Escenario | `SELECT 1` externo |
|---|---|
| tx abierta con un `sleep(1000)` adentro | **906 ms** |

Antes, el pipeline metía 1–3 llamadas al `DecisionProvider` + embeddings
por record **dentro** de la tx del lote → el hub quedaba congelado ~2 min
por lote de 20 raws. **Corregido**: el I/O de red corre en una fase previa
sin tx y la tx solo aplica escrituras (test de regresión en `h6.test.ts`,
"escala: el I/O de red del curador corre FUERA de la transacción").

## 2. Índices faltantes (migración 007)

`npm run bench:scale -- 50000` (50.000 raws + 50.000 records + 300 feedback):

| Query | sin índice 007 | con índice 007 | plan sin índice | plan con índice |
|---|---|---|---|---|
| `listRawAfter` (por lote) | **41.65 ms** | **0.45 ms** (93×) | Seq Scan de toda la tabla | Index Only Scan `raw_created_id_idx` |
| `listRecordsForCurator` | **31.75 ms** | **0.65 ms** (49×) | Seq Scan de 50.000 filas para devolver 100 | Index Scan Backward, corta en 100 |
| `countRecordsSince` | 15.9 ms | 15.9 ms | Seq Scan | Seq Scan (el `OR` no usa índice) |

`listRawAfter` escala lineal en N **por lote**: drenar un backlog de B
lotes costaba O(B·N) → cuadrático. Es el hallazgo de escala más caro y el
motivo de `raw_created_id_idx`.

`listPromotableRecords` (etapa `estados`, corre en cada corrida) era un
`count(DISTINCT …)` correlacionado ejecutado una vez por record:

| records | forma vieja (subplan/fila) | actual (`GROUP BY` + JOIN) |
|---|---|---|
| 10.000 | 246.9 ms | **1.6 ms** |
| 50.000 | **1.265 s** | **1.65 ms** |

O sea: constante respecto del tamaño de `records` (depende solo de
`feedback`) en vez de lineal.

## 3. Lo que NO crece (verificado)

- **Embeddings:** el provider **trunca en silencio a ~512 tokens**. Coseno
  = **1.0000** entre un texto de 1.802 tokens y el mismo + 16.000 tokens
  de cola distinta; 256 KB → 527 ms. El costo por texto está acotado,
  pero lo que pase de ~2–3 KB **no influye en la búsqueda vectorial**
  (el texto del record sí se conserva).
- **Prompts del LLM:** `distill` ≤ 20 raws, tracks ≤ 20, profile ≤ 8000
  chars, records que ve el curador 100/50. No crecen con el historial.
  El riesgo residual es un único `capture` gigante (sin cap de longitud).
- **`search` (recall):** 23.5 ms a 30k records y 36.5 ms a 50k (RRF con
  HNSW + FTS, 50 candidatos por rama); `findSimilarRecords` 1.5 ms.
  Sublineal: es la ruta de los agentes y no necesita tuning todavía.

## 4. Techo práctico de PGlite

Insertar 50k raws/records con HNSW tardó 128 s (≈390 filas/s en WASM), y
todo el hub comparte una conexión. Estimación: cómodo hasta ~100–300k
raws; por encima de ~500k conviene Postgres gestionado.

---

# Recuperación sobre un dataset público (LoCoMo)

Hasta acá, la afirmación "los records recuperan y los raws no" se apoyaba en
**cinco consultas de control** sobre nuestro propio corpus. Con eso se justifica
un diseño; no se publica un número. Este apartado es el número, y es
reproducible: el runner está en `tools/bench-recall.mts` y el dataset se baja
con un comando.

## Método

```sh
npm run bench:recall -- --download --capa records --out /tmp/locomo.json
```

- **Dataset**: LoCoMo (`snap-research/locomo`, `data/locomo10.json`,
  sha256 `79fa87e9…`). 10 conversaciones, 5.882 turnos, 1.986 preguntas; se
  evalúan las **1.982 con evidencia** (las 4 sin evidencia no son evaluables y
  contarlas como fallo sería trampa).
- **Unidad = un turno**. **Sin destilar con LLM.** Se mide la *capa de
  recuperación* (embed + FTS + RRF), no el curador. Es el único modo de que el
  resultado sea reproducible sin API keys, y es lo que miden los demás.
- La fecha de la sesión va en el texto del turno (`[7 May 2023] Caroline: …`):
  321 de las preguntas son temporales y sin la fecha no son respondibles por
  ninguna capa.
- `dia_id` se namespacea por conversación (`conv0:D1:3`): en LoCoMo los ids se
  repiten en cada conversación.
- **Camino de producción**: `MemoryService.search` con el `config.search` real
  (piso de similitud 0.3 incluido; bajarlo a 0 no cambió nada: 43,1% vs 43,1%
  en la primera conversación).
- Métrica principal **R@5 (recall_any)** — la misma que reporta
  `total-agent-memory` — más R@1, MRR@5, latencia y desglose por categoría.
- Máquina: la misma de desarrollo (CPU x86-64, Node 24). Modelo
  `paraphrase-multilingual-MiniLM-L12-v2` q8.

## Resultados (2026-12-09)

| capa | R@5 | R@1 | MRR@5 | p50 | p95 |
|---|---|---|---|---|---|
| **records** (capa de recuperación) | **50,1%** | 26,6% | 0,353 | 45 ms | 100 ms |
| raw (control) | 50,5% | 27,1% | 0,356 | 39 ms | 97 ms |

Por categoría (records):

| categoría | preguntas | R@5 | MRR@5 |
|---|---|---|---|
| adversarial | 446 | 39,0% | 0,248 |
| multi-hop | 282 | 44,3% | 0,296 |
| open-domain | 92 | 29,3% | 0,183 |
| single-hop | 841 | 55,1% | 0,397 |
| temporal | 321 | 63,6% | 0,485 |

Ingesta de 5.882 turnos: **150 s** (25 ms/turno, embebido en lotes de 32).

Resultados crudos: [`qa/bench-locomo-records.json`](qa/bench-locomo-records.json),
[`qa/bench-locomo-raw.json`](qa/bench-locomo-raw.json).

## Qué dicen estos números

**1. El control raw ≈ records es una validación del método, no un problema.**
Con la misma unidad (un turno), la tabla no cambia el resultado: manda el
**texto** de la unidad, no dónde se guarda. Que la destilación ayuda se midió
en nuestro corpus (records 2/3 vs raws 0/3), y es lo que LoCoMo *no* puede
medir sin un LLM en el camino de escritura.

**2. No estamos a la altura del mejor número público de retrieval.** El
proyecto `total-agent-memory` reporta en LoCoMo, con su stack (SQLite FTS5 +
FastEmbed + grafo), **R@5 60,7% sin reranker y 74,6% con cross-encoder**
(medido por ellos sobre la misma métrica de retrieval). Nosotros: **50,1%**.
La diferencia es de 10 a 24 puntos, y es real.

**3. El desglose dice dónde está el agujero.** single-hop (55%) y temporal
(64%) están bien; **open-domain (29%) y adversarial (39%) son el lastre**. Son
justo las preguntas que no comparten vocabulario con el turno dorado: las que
dependen de entender la pregunta, no de matchear palabras. Un reranker ataca
exactamente eso.

**4. La latencia es una ventaja clara.** 45 ms p50 contra los ~495 ms–1 s del
stack con cross-encoder de TAM (y ~50 ms sin él). Cualquier mejora de calidad
que agreguemos tiene que pagarse en este número, y ahora se puede medir.

**5. La fusión no es el cuello de botella.** De 990 hits dorados, 820 salieron
por **ambas** ramas, 83 sólo por vector y 90 sólo por FTS. Las dos ramas
coinciden casi siempre: no hay una rama "envenenando" el ranking, así que
tocar los pesos de RRF no es la palanca.

## Palancas, en orden de impacto esperado

| palanca | por qué | cómo se mide |
|---|---|---|
| **Cross-encoder de rerank** sobre el top-20 de RRF | ataca open-domain/adversarial, donde falla el matching léxico; TAM reporta +14 puntos en su stack | mismo runner, `--rerank` |
| **FTS con stemming** (`english` en vez de `simple`) | "moved" no matchea "move"; LoCoMo es inglés | ablated: migración + dos corridas |
| **Multi-representación** (embeber también un resumen y keywords del record) | el curador ya produce keywords; hoy no se embeben | una corrida con el campo extra |
| **Pesos de RRF** | **descartado por datos**: las ramas coinciden (§5) | — |

Ninguna de estas se implementa sin antes/después con este runner. Ese es el
punto de tenerlo: convierte "creo que mejora" en una tabla.
