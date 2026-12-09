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

| configuración | R@5 | R@1 | MRR@5 | p50 | p95 |
|---|---|---|---|---|---|
| records, sin rerank ni stemming | 50,1% | 26,6% | 0,353 | 45 ms | 100 ms |
| records, con stemming (010) | 58,5% | 32,9% | 0,425 | 98 ms | 258 ms |
| records, con rerank | 64,3% | 47,1% | 0,539 | 532 ms | 908 ms |
| **records, con stemming + rerank** | **68,7%** | **50,1%** | **0,575** | 612 ms | 1.223 ms |
| raw (control, sin stemming) | 50,5% | 27,1% | 0,356 | 39 ms | 97 ms |

Por categoría:

| categoría | preguntas | base | +stemming | +rerank | **+ambos** |
|---|---|---|---|---|---|
| adversarial | 446 | 39,0% | 51,1% | 52,9% | **59,4%** |
| multi-hop | 282 | 44,3% | 51,8% | 56,7% | **65,2%** |
| open-domain | 92 | 29,3% | 35,9% | 40,2% | **45,6%** |
| single-hop | 841 | 55,1% | 62,7% | 71,5% | **74,0%** |
| temporal | 321 | 63,6% | 70,4% | 75,1% | **77,6%** |

Ingesta de 5.882 turnos: **150 s** (25 ms/turno, embebido en lotes de 32).

Resultados crudos: [`qa/bench-locomo-records.json`](qa/bench-locomo-records.json),
[`qa/bench-locomo-rerank.json`](qa/bench-locomo-rerank.json),
[`qa/bench-locomo-en.json`](qa/bench-locomo-en.json),
[`qa/bench-locomo-en-rerank.json`](qa/bench-locomo-en-rerank.json),
[`qa/bench-locomo-raw.json`](qa/bench-locomo-raw.json).

### Stemming en la rama de texto (010): +8,4 puntos sin gastar un modelo

`simple` no hace stemming: "moved" no matchea "move". La migración 010 agrega
un **índice GIN de expresión** con `to_tsvector('english', ...)` y una tercera
lista en la fusión RRF. Resultado: **R@5 50,1% → 58,5%** y MRR 0,353 → 0,425,
sin LLM, sin descargar nada, a cambio de 45 → 98 ms (el índice de expresión
recalcula el tsvector de las ≤50 filas candidatas).

No reemplaza a `simple`: el hub es bilingüe y el stemmer inglés degrada
palabras españolas (el test `fts-english` fija que el español con acentos
sigue funcionando). El índice va sin `amh_unaccent` porque al crear un índice
sobre una expresión Postgres inlinea la función y el cuerpo que resuelve
`'unaccent'::regdictionary` falla ("dictionary does not exist" — reproducido).
El stemmer inglés no necesita plegado de acentos.

Efecto colateral bueno: se agregaron stopwords inglesas al filtro de consulta,
así que el guard de "consulta sin tokens de contenido" (P2-9) también dispara
en preguntas vacías en inglés.

### El reranker: +14,2 puntos, y un bug que el benchmark encontró

`config.search.rerank` (cross-encoder `ms-marco-MiniLM-L-6-v2`, 23 MB en q8)
re-puntúa el top-N del ranking híbrido. Resultado: **R@5 50,1% → 64,3%**,
R@1 26,6% → 47,1%, MRR 0,353 → 0,539, a costa de 45 ms → 532 ms p50.

El primer intento dio **R@5 48,7%: sin mejora**. El diagnóstico estaba en el
arnés, no en el modelo: `search` pedía al repositorio `limite` filas y después
"reordenaba" esas mismas 5. Reordenar lo que ya tenés no cambia el recall.
El arreglo fue traer `max(limite, candidates)` candidatos y cortar **después**.
Sin este benchmark, ese bug se habría shippeado como "el reranker no sirve".

La palanca se puede prender por CLI o desde `/ui/config`:

```sh
amh config set search '{"min_similarity":0.3,"rerank":{"enabled":true,"model_id":"ms-marco-MiniLM-L-6-v2","candidates":20}}'
```

## Multi-representación: medido, no aporta (y no se shippeó)

La técnica de moda en el resto del mercado: vectorizar cada record **varias
veces** (texto, keywords, resumen, preguntas hipotéticas) y fusionar todas las
listas. `total-agent-memory` la declara como una de sus ventajas.

Se implementó y se midió, con keywords **sintéticas** (TF de términos de
contenido por turno, determinista: el benchmark no puede llamar a un LLM) y una
cuarta rama vectorial sobre la vista:

| config | R@5 | R@1 | MRR@5 |
|---|---|---|---|
| base (stemming) | **58,5%** | **32,9%** | **0,425** |
| + vista de keywords | 53,2% | 22,9% | 0,339 |

**Empeora**: −5,3 puntos de R@5, −10 de R@1. No es un bug del arnés (mismas
condiciones, sólo se agregó la rama): es **dilución**. Con cuatro listas en el
RRF, una vista redundante con el texto —palabras frecuentes del mismo turno—
aporta candidatos que *parecen* parecidos y secuestran el top-1: el MRR cae
20%, que es la firma de "promueve ruido", no de "no encuentra".

Resultado crudo: [`qa/bench-locomo-views.json`](qa/bench-locomo-views.json).

### Qué implica para la versión completa (preguntas hipotéticas)

- **No se hace por ahora.** Lo medido dice que agregar listas redundantes al
  RRF cuesta caro; para que valga, la vista tiene que ser **abstractiva**
  (preguntas que el hecho responde, resumen comprimido), no una bolsa de
  palabras del propio texto.
- El proxy tiene un límite honesto: keywords TF ≠ keywords destiladas por un
  LLM. Pero la carga de la prueba quedó del lado de la técnica: hoy no hay
  evidencia de que sume, y sí de que el mecanismo puede restar.
- Si se retoma, el orden es: (1) generar las vistas con el curador sobre un
  corpus chico, (2) medir con `--views` sobre ese corpus **con las keywords
  reales**, (3) recién ahí decidir.

El código se revirtió entero (tabla `record_views`, rama, etapa del curador y
comando `amh index views`): no se shippea infraestructura sin evidencia.

## Comparación con el estado del arte

Misma métrica de retrieval (R@5, sin LLM en el camino de escritura):

| sistema | R@5 | latencia |
|---|---|---|
| AMH, base | 50,1% | 45 ms |
| AMH, con stemming | 58,5% | 98 ms |
| AMH, con rerank | 64,3% | 532 ms |
| **AMH, con ambos** | **68,7%** | 612 ms |
| total-agent-memory, sin reranker | 60,7% | ~50 ms |
| total-agent-memory, con cross-encoder | 74,6% | ~495–1.000 ms |

Leemos: con rerank estamos por encima de su configuración base y **~6 puntos
abajo** de la completa (74,6%), con latencia comparable. La diferencia que
queda está en lo que hay **antes del reranker**: ellos combinan 5 etapas con
BM25 + embeddings multi-representación + grafo y embeddings por variante;
nosotros, vector + dos ramas de texto + RRF. El próximo paso medible es
multi-representación (embeber también keywords y un resumen del record, que el
curador ya produce).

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
tocar los pesos de RRF no es la palanca. (Con rerank activo la foto cambia:
4146 slots sólo-vector, 1444 sólo-FTS y 814 dorados por ambas — el cross-encoder
reordena lo que RRF empataba.)

## Palancas, en orden de impacto esperado

| palanca | estado | evidencia |
|---|---|---|---|
| **Cross-encoder de rerank** | **hecho**: +14,2 pts (50,1% → 64,3%) | `--rerank 20` |
| **FTS con stemming** | **hecho** (010): +8,4 pts sin rerank, +4,4 con rerank | `bench:recall` con y sin |
| **Multi-representación** (embeber resumen y keywords del record) | pendiente: el curador ya produce keywords y hoy no se embeben | una corrida con el campo extra |
| **Ventana de candidatos más grande** | probado: con 50 candidatos y rerank de 50, R@1 52,3% y MRR 0,602 pero p50 983 ms | `--limite 50 --rerank 50` |
| **Pesos de RRF** | **descartado por datos**: las ramas coinciden (§5) | — |

Un techo medido, para no perseguir imposibles: **R@50 sin rerank es 82,8%**.
O sea, en el 83% de las preguntas la respuesta correcta ya está entre los 50
candidatos del RRF y lo que falla es el **orden** dentro de esos 50. Todo el
margen hasta ~83% es ranking, no recall.

Ninguna de estas se implementa sin antes/después con este runner. Ese es el
punto de tenerlo: convierte "creo que mejora" en una tabla.

---

# Recuperación en ESPAÑOL (corpus real del operador)

Todo lo anterior está medido en LoCoMo, que es **inglés**. El corpus de
producción de este proyecto es español, así que faltaba la pregunta que más
importa: ¿el reranker `ms-marco` (entrenado en inglés) ayuda o lastima en
español?

## Método

```sh
npx tsx tools/bench-recall-es.mts --data-dir ~/.local/share/amh-coherent
npx tsx tools/bench-recall-es.mts --data-dir ... --rerank 20 --rerank-model bge-reranker-base
```

- **Dataset**: se genera del data dir real en el momento — `query` = el turno
  del usuario, `gold` = todos los records destilados de ese turno (vía
  `record_sources`). **No se commitea**: es el corpus personal del operador.
  115 pares sobre el data dir de 440 records.
- Openo una **copia** del data dir (PGlite escribe al abrir) y comparto
  `models/` por symlink.
- Las queries se recortan a 160 caracteres (`--query-cap`): un agente busca con
  frases, no con turnos enteros, y así las latencias de los rerankers son
  comparables entre sí.
- **Caveat honesto**: el record se destila del turno, así que comparten
  vocabulario por construcción. Es un régimen **fácil** (base R@5 85%). No se
  puede fabricar un subconjunto difícil con este corpus: con "≤2 tokens en
  común" sobrevive 1 par de 115. Los números absolutos no son comparables con
  LoCoMo; las **comparaciones entre configuraciones** sí son válidas.

## Resultados (2026-12-09)

| configuración | R@5 | R@1 | MRR | p50 |
|---|---|---|---|---|
| sin rerank | 85,2% | 57,4% | 0,690 | 108 ms |
| rerank `ms-marco-MiniLM-L-6-v2` ×20 (inglés) | 83,5% | 53,9% | 0,654 | 1.489 ms |
| rerank `bge-reranker-base` ×8 (multilingüe) | 89,6% | 66,1% | 0,758 | 2.033 ms |
| **rerank `bge-reranker-base` ×20 (multilingüe)** | **93,0%** | **68,7%** | **0,789** | 5.690 ms |

Resultados crudos: [`qa/bench-es-*.json`](qa/) (los archivos se generan localmente
porque el dataset es personal).

## Qué dicen estos números

**1. El reranker inglés perjudica al español.** `ms-marco` baja R@5 −1,7 y R@1
−3,5 sobre el corpus real. Es exactamente el riesgo que se intuía: el modelo
está entrenado en MS MARCO (inglés) y no tiene señal para el español. Que en
LoCoMo diera +14 puntos no lo hacía una mejora universal.

**2. Con un modelo multilingüe el español mejora fuerte: +7,8 de R@5 y +11,3
de R@1.** O sea: el problema era **el modelo**, no la técnica de reranking.

En **inglés** el orden se invierte: con 8 candidatos, `bge` da 61,6% de R@5 y
el `ms-marco` con 20 da 66,7% (3 conversaciones de LoCoMo, mismas condiciones).
Cada modelo gana en su idioma, y por eso la UI los ofrece con el número al lado
en vez de recomendar uno solo.

**3. El precio es latencia.** `bge-reranker-base` es 12× más grande que
`ms-marco` (267 MB vs 23 MB en q8) y por eso cuesta ~10× más por consulta. Con
8 candidatos son ~2 s; con 20, ~5,7 s. Inaceptable para una tool que un agente
llama en cada turno, aceptable para una búsqueda "profunda" ocasional.

## Decisión

- El reranker sigue **apagado por defecto** (como estaba).
- `/ui/config` ofrece los dos modelos con su número medido al lado, y aclara
  para qué idioma se midió cada uno: recomendar `ms-marco` a alguien con un
  hub en español sería una trampa.
- `bge-reranker-base` queda como la opción para corpus en español, con
  `candidates: 8` como compromiso razonable (89,6% de R@5 a 2 s).

## ¿Con qué modelo vectorizamos?

El reranker no vectoriza: eso lo hace el modelo de **embeddings**, que está
sellado en `index_meta` y afecta *todas* las búsquedas. `--embed-model` en los
dos bancos permite comparar modelos re-vectorizando una copia del corpus (si
la dimensión cambia, ajusta la columna en la copia: pgvector solo permite el
`ALTER` con los valores en `NULL`).

### Tabla completa

| modelo | dims | ES R@5 | ES R@1 | ES MRR | EN R@5 | EN R@1 | EN MRR | consulta p50 | embebido |
|---|---|---|---|---|---|---|---|---|---|
| `paraphrase-multilingual-MiniLM-L12-v2` (actual) | 384 | 85,2% | 57,4% | 0,690 | 58,4% | 33,7% | 0,429 | 108 ms | 1× |
| `multilingual-e5-small` | 384 | 87,8% | 60,9% | 0,712 | 56,2% | 34,5% | 0,425 | 111 ms | 2× |
| `paraphrase-multilingual-mpnet-base-v2` | 768 | 87,0% | 63,5% | 0,737 | — | — | — | 137 ms | 2,6× |
| **`bge-m3`** | 1024 | **91,3%** | 67,8% | 0,774 | 58,8% | 37,6% | 0,456 | 226 ms | 8× |
| `Qwen/Qwen3-Embedding-0.6B` | 1024 | 88,7% | 63,5% | 0,737 | **59,4%** | **38,6%** | **0,464** | 492 ms | 13× |

`embebido` = tiempo relativo contra el actual (ES: 440 records; EN: 1.451
unidades de LoCoMo). Absolutos: MiniLM 10 s / 41 s · bge-m3 340 s / 347 s ·
Qwen3 538 s / 639 s.

### Qwen3-Embedding 0.6B: el más fuerte en inglés, no en español

Era la duda razonable — es el modelo nuevo y más citado. Medido, en **este**
corpus:

- **Español: pierde con `bge-m3`** (88,7% vs 91,3% de R@5; 63,5% vs 67,8% de
  R@1). Es el idioma de producción.
- **Inglés: gana por poco** (59,4% vs 58,8% de R@5, 38,6% vs 37,6% de R@1).
  La diferencia entra en el ruido de una muestra de 495 preguntas.
- **Cuesta el doble por consulta** (492 ms vs 226 ms) y **1,9× más embebido**.

Detalles que importan si alguna vez se adopta: usa **last-token pooling** (no
mean: con mean degrada en silencio) y una **instrucción de tarea en la
consulta**. Ambas cosas están implementadas en el provider
(`POOLING`/`EMBED_PREFIXES`), no en el arnés.

Esto cierra la nota de [`diseno.md`](diseno.md) D3, que lo había descartado
"por 1-3 s por embed": medido, **1,2 s por texto**. La intuición era correcta.

### Combinaciones con reranker (español, 115 pares)

| configuración | R@5 | R@1 | MRR | p50 |
|---|---|---|---|---|
| MiniLM (solo) | 85,2% | 57,4% | 0,690 | 108 ms |
| **bge-m3 (solo)** | **91,3%** | 67,8% | 0,774 | **226 ms** |
| MiniLM + bge-reranker ×8 | 89,6% | 66,1% | 0,758 | 2.033 ms |
| MiniLM + bge-reranker ×20 | 93,0% | 68,7% | 0,789 | 5.690 ms |
| **bge-m3 + bge-reranker ×8** | **93,0%** | **72,2%** | **0,810** | 2.228 ms |

Leemos: `bge-m3` **sin reranker** ya supera a MiniLM con reranker en R@5
(91,3% vs 89,6%) y llega en 226 ms. Con reranker encima, es la mejor calidad
absoluta (R@1 72,2%, MRR 0,810) al mismo costo que MiniLM + reranker ×8.

### Decisión (sin cambiar el default)

Nada se cambió: migrar a 1024d es una decisión de producto (migración +
`amh reindex` que hoy no existe + 8× más tiempo de ingesta), no de tuning.
Los caminos, ordenados por costo:

| camino | R@5 ES | latencia | costo de implementación |
|---|---|---|---|
| quedarse con MiniLM | 85,2% | 108 ms | cero |
| MiniLM + reranker bge ×8 | 89,6% | 2,0 s | cero (ya está, es config) |
| bge-m3 solo | 91,3% | 226 ms | migración + `amh reindex` + modelo 1,2 GB |
| bge-m3 + reranker bge ×8 | 93,0% | 2,2 s | lo anterior + config |

## Pendiente que este banco deja abierto

Un dataset español **difícil** (preguntas formuladas por alguien que no vio el
record, no el turno de origen) daría el número absoluto real. Requiere
preguntas escritas a mano o por un LLM sobre una muestra, y esas preguntas
también contendrían el corpus personal, así que vivirían fuera del repo.
