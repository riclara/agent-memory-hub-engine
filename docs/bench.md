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
