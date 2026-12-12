# Investigación: mejora de la curación de raws — Agent Memory Hub Engine

> Fecha: dic 2026. Alcance: la **curación de raws** —destilación progresiva
> (4a `distill` + 4b `ground`), reconciliación (cascada
> duplicado→contradicción→supersede→corroboración) y promoción de estados—,
> es decir lo que corre entre el *watermark* y los `records`. No cubre las
> etapas 7/8 (tracks/profile), ya rediseñadas a consolidación incremental
> (ver `curator.md`, v0.4.3).
>
> Metodología: (1) *grounding* en el código actual (`pipeline.ts`,
> `providers.ts`, `repository.ts`); (2) evidencia externa de ~16 fuentes con
> rigor (peer-reviewed y preprints, con la calidad de cada una declarada).
> Propósito: mejoras **concretas, priorizadas y testeables**, con la misma
> disciplina que usamos en tracks/profile: *medir → cambiar → verificar*
> (hermético + validación contra `pico-agent` real).

## 0. Advertencia sobre la calidad de las fuentes

Para no sobre-vender la evidencia, se separa por nivel de rigor:

- **Peer-reviewed (alta confianza)**: Mem0 (ECAI 2025), Zep/Graphiti (2025),
  A-Mem (NeurIPS 2025), Dense X (EMNLP 2024), MemoryBank (AAAI 2024),
  HaluMem (EMNLP 2026), FActScore (EMNLP 2023), LongMemEval (ICLR 2025),
  LoCoMo (ACL 2024), AtomMem (EMNLP 2026), Gupta (AACL 2026), Knowledge
  Conflicts survey (EMNLP 2024), TAG (EACL 2026).
- **Preprints / síntesis 2026 (direccional, baja replicación)**: Sleep-time
  Compute (arXiv), StaleBench (arXiv), "Don't Ask the LLM to Track Freshness"
  (arXiv), "Rethinking How to Remember" (arXiv), BPMA (2026), y la síntesis
  de conflicto (Zenodo 22182350, que cita a Chao/Li/Zhao/Singh/Zhou 2026 —
  el propio documento advierte que "none has been through review"). Los
  números puntuales de esos preprints (55.2%, 52.8%, etc.) se citan como
  **dirección**, no como hecho establecido.

Cuando una recomendación se apoya solo en preprints, se dice.

## 1. Lo que AMH ya hace BIEN (validado por la literatura — no tocar)

| Práctica en AMH | Respaldo externo |
|---|---|
| Conservar `raw_entries` + provenance estricta (`raw_ids` del lote, `pipeline.ts:980-1010`) | "proposition-as-key, passage-as-value" (Dense X `arXiv:2312.06648`); episodios no-lossy ligados a hechos derivados (Zep `arXiv:2501.13956`); la fidelidad se pierde si solo se guarda el hecho extraído ("Rethinking", `arXiv:2605.19952`) |
| Curación incremental con watermark + checkpoint por lote | Paradigma incremental de Mem0 (extracción+actualización por par de mensajes, `arXiv:2504.19413`) |
| Tracks/profile = consolidación offline sobre la capa de records | *Sleep-time Compute* (`arXiv:2504.13171`); consolidación complementaria episódica+relacional (Gupta, AACL 2026) |
| Dictámenes auditados (`auditOp`) + `review_items` + `record_state_changes` | A-Mem pide versionado/auditoría antes de reescribir memorias de influencia (`arXiv:2502.12110`) |
| Fechas (`nuevaFecha`/`existenteFecha`) en los dictámenes | Razonamiento temporal / bi-temporalidad (Zep; BPMA) |
| "Preferimos ruido revisable a perder una contradicción" (`pipeline.ts:1178`) | Prior correcto ante conflicto (evita *first-write-wins* accidental) |
| Grounding con contexto dirigido acotado por N (`contextoGrounding`) | Evita el desborde de contexto que degrada a los monolitos (Zep: retrieve acotado + rerank) |
| Multi-granularidad: records (atómicos-ish) + tracks (narrativa) + profile (global) | "no single retrieval unit is universally optimal" (TAG, EACL 2026; Dense X) |

**Conclusión parcial**: AMH ya está alineado con el estado del arte en
provenance, incrementalidad, consolidación offline y auditoría. Los gaps
están en **fidelidad de extracción**, **semántica de conflicto** y
**retrieve consciente de validez**.

## 2. Gaps y mejoras priorizadas

### 🔴 Tier 1 — alto impacto, evidencia fuerte, esfuerzo acotado

#### 2.1 El gate de auto-skip puede descartar *actualizaciones* como duplicados

> **ESTADO: HECHO (dic 2026).** Implementado en `pipeline.ts`
> (`hayConflictoAlto` + `judge.peek`) y cubierto por
> `test/curator-dedupe-autoskip.test.ts` (4 tests: supersede high,
> contradicción high, supersede mid como no-regresión, y camino legacy con
> memo). TDD invertido verificado: 3 de esos tests fallan sin el fix.
>
> **Medición con el provider real de producción (Jev/TypeSafe, 8 pares):**
> el solapamiento temido (`duplicate:mid` + `supersede:high`) **no se
> reprodujo**: un par temporal típico («era X» → «ahora es Y») da
> `duplicate≈0,06` / `supersede≈0,97`; una actualización de valor da
> `duplicate≈0,07` / `supersede≈0,97`; un duplicado verdadero da
> `duplicate≈0,92`. Es decir, Jev ya separa identidad de hecho vs
> evolución temporal, y el bug es más teórico que frecuente. El gate queda
> como **defensa en profundidad de costo cero** (con `decideTriplet` los
> dictámenes ya están cacheados). No justifica por sí solo un release;
> viaja con el próximo cambio.
>
> Lo que sigue es el análisis original.

- **Hoy (código)**: `pipeline.ts:1148-1156`. En la rama `resDup === "mid"`,
  si `dup.yes && top.similitud >= autoSkipSimilarity` (default 0.85,
  `config.ts:77`) → **no se crea nada** (auto-skip). Pero esa rama **ignora
  los dictámenes de `contradiction` y `supersede`** que ya llegaron en el
  mismo `decideTriplet` (`providers.ts:839`, cacheado por `makeJudge`).
- **Evidencia**: la síntesis de conflicto 2026 (Zenodo 22182350, preprint —
  direccional) documenta que *"a synchronous near-duplicate gate can
  prematurely reject contradictory writes before the asynchronous
  contradiction detector can evaluate them"* → *first-write-wins por
  accidente*. Apoyo peer-reviewed indirecto: Zep usa **invalidación de
  aristas** (no skip) precisamente para no perder el estado viejo
  (`arXiv:2501.13956`); el survey de Knowledge Conflicts (EMNLP 2024)
  muestra que los detectores de contradicción por LLM fallan con frecuencia.
- **Riesgo real en AMH**: "la playlist era X" → "la playlist ahora es Y" son
  ~85% similares. Si Jev las etiqueta `duplicate` (confianza media), la
  actual se descarta y **se pierde el estado nuevo** — justo el caso
  *update* (el mundo cambió) que la literatura manda a ganar al registro
  nuevo conservando el viejo como historial.
- **Fix concreto**: en la rama de auto-skip, **consultar los dictámenes
  cacheados de `supersede`/`contradiction`**. Si `supersede.yes` (alta) →
  aplicar semántica de supersede (el nuevo entra, el viejo queda como
  historial, no `debunked` a secas — ver 2.3). Si `contradiction.yes` →
  mandar a revisión en vez de skipear. Solo auto-skitpear si duplicado **y**
  no-supersede **y** no-contradicción.
- **Costo/beneficio**: ~cero (el triplet ya trajo los dictámenes). Ataca una
  pérdida de datos silenciosa. **Mejor relación costo/beneficio de toda la
  lista.**
- **Test**: hermetico con `MockCuratorLLM` — par casi-duplicado donde el
  triplet dice `duplicate:mid` + `supersede:high` → el record nuevo DEBE
  crearse (no auto-skip) y linajarse.

#### 2.2 Falta verificación de fidelidad del record contra su raw

> **ESTADO: HECHO (dic 2026).** `CuratorLLMProvider.verificarFidelidad?`
> (opcional, retrocompatible) + implementación en `OpenAICompatibleLLM`
> (una llamada por LOTE, no por record) + integración en `runLotes` y en
> `prepareDistilled` (rama `infiel`: el record entra como `learning` y va a
> revisión `low_confidence`; no se descarta). Controlable con
> `config.curator.fidelity_check` (ausente = on). Tests:
> `test/curator-fidelity.test.ts` (3).
>
> **Validado con el modelo real:** el juez marcó correctamente fiel/infiel
> (conf 0,97–0,98, 2 s) y una corrida real de 2 raws no generó falsos
> positivos (0 reviews). Costo: 1 llamada por lote.
>
> Lo que sigue es el análisis original.

- **Hoy (código)**: `ground` (4b, `providers.ts:423`) decide
  store/skip/merge/update contra el **vecindario de memoria**. La guarda
  "prohibido inventar" (`pipeline.ts:980-1010`) solo valida que los
  `raw_ids` **existan en el lote** — nunca verifica que el **contenido** del
  record se siga de ese raw.
- **Evidencia (peer-reviewed)**: HaluMem (`arXiv:2511.03506`, EMNLP 2026) —
  primer benchmark **por operación**; las alucinaciones nacen en **extracción
  y actualización** y se propagan al QA. En Mem0/Zep/Memobase: **recall de
  extracción <60%** (omisiones) y **precisión <62%** (fabricaciones), y la
  cobertura colapsa en entradas largas. FActScore (`arXiv:2305.14251`, EMNLP
  2023): la práctica estándar es descomponer en hechos atómicos y
  **verificar cada uno contra la fuente** (retrieve→LM "¿true o false?");
  además advierte que un LLM judge *sobreestima* (marca como soportado lo no
  soportado) → conviene retrieval + ensemble, no solo judgment.
- **Gap**: AMH valida *provenance* (ids reales) pero no *fidelidad* (¿el
  hecho se sigue del raw?). Una fabricación bien-provenanceada pasa.
- **Fix concreto**: agregar un paso de **verificación de fidelidad** antes de
  store: dado el record + sus `raw_ids` (texto completo del raw), preguntar
  "¿este record se sigue del material citado?" (retrieve→verify, estilo
  FActScore). Lo **no-fiel** o de **baja confianza** → `review_items` (no se
  descarta en silencio; se conserva como `learning` + evidencia). Usar el
  `DecisionProvider` (Jev) para el dictamen tipado + confianza.
- **Riesgo**: costo (una llamada por record o por lote) y el sobre-estimado
  del judge (FActScore) → calibrar con la confianza de Jev + umbral, y
  auditar (ya existe `auditOp`). Empezar en **muestra** (ver 2.4) antes de
  activarlo en todas las corridas.
- **Test**: hermetico — raw que NO sostiene el record → va a revisión
  (`low_confidence`/`unfaithful`), no se storea como `learning` limpio.

#### 2.3 `debunked` hace doble trabajo + falta intervalo de validez (bi-temporalidad)

> **ESTADO: HECHO (dic 2026), fases 1 y 2.** Se separó la semántica:
> **`superseded`** (verdadero-antes, conservado como historial) vs
> **`debunked`** (falso). Migración `015` (enum) + `016` (backfill: los
> `debunked` con relación `supersedes` entrante pasan a `superseded` y se
> registra el cambio). El curador y la resolución humana «keep» ahora usan
> `superseded`; el retrieve default excluye ambos (`debunked`/`superseded`),
> consultables con filtro `estados` explícito. **Validado en copia de prod:**
> 15 records migrados (39 quedan `debunked` legítimos), 0 huérfanos.
> **Fase 2 (HECHA)**: columnas `t_valid`/`t_invalid` de **event-time**
> (migración `017`, backfill derivado del `t_valid` del reemplazo) y modo
> temporal en el retrieve (`search({ asOf })`), validado en copia de prod
> (15 superseded con intervalo correcto).
>
> Lo que sigue es el análisis original.

- **Hoy (código)**: supersede (alta confianza) transiciona el viejo a
  **`debunked`** (`pipeline.ts:1281-1290`), y el retrieve excluye **solo**
  `debunked` (`repository.ts:519,625`: `state <> 'debunked'`). Los `records`
  tienen `created_at`/`updated_at` (transaction-time) pero **no** guardan
  *event-time* (cuándo el hecho era verdadero).
- **Evidencia**: BPMA / *Who Knew What, When, and Why* (2026, preprint) —
  *"UPDATE and DELETE destroy prior state: the store cannot say what it
  believed last month or why the belief changed"*; propone sustrate
  **bi-temporal** (event-time vs transaction-time) y *derive, never replace*.
  Zep (peer-reviewed) opera con **intervalos de validez** `t_valid`/`t_invalid`
  + timestamps de auditoría separados (`arXiv:2501.13956`). La síntesis 2026
  (direccional): *update* (el mundo cambió → gana el nuevo, el viejo queda
  como historial) y *revision* (cuál es correcto → **no** ganar por
  recencia) tienen **respuestas correctas opuestas**; la memoria agéntica las
  mezcla. StaleBench (`arXiv:2611.19752`, preprint): el retrieve por defecto
  que no filtra lo invalidado contamina (contaminación@5 0.94 → 0.10 al
  rankear válidas primero, **sin llamadas al modelo**).
- **Gap semántico**: "la playlist *era* X" **no es falsa** — fue verdadera y
  luego cambió. Marcarla `debunked` (= falsa) y excluirla del retrieve
  pierde la historia temporal y mezcla dos conceptos distintos. Además los
  `disputed` (contradicción viva) **sí** siguen en el retrieve → contaminan
  consultas "vigentes" con hechos en disputa.
- **Fix concreto**:
  1. Separar la semántica: **supersedido** (verdadero-antes, conservado como
     historial) vs **debunked** (falso). Estado nuevo (ej. `superseded`) o un
     flag `invalidated_by` + `valid_until`, en vez de re-usar `debunked`.
  2. Guardar **intervalo de validez** por record (event-time), aproximado del
     raw más reciente que lo cita (hoy ya se calcula `ultimoRaw` en
     `pipeline.ts:1015-1030` — materializarlo).
  3. **Retrieve consciente de validez**: en consultas "vigentes" excluir /
     de-priorizar `disputed` y superseded; conservar una ruta separada para
     consultas temporales ("¿qué creía antes?").
- **Riesgo**: toca el schema (estado nuevo / columnas) + el retrieve → es el
  gap más invasivo. Hacelo después de 2.1/2.2 y con migración cuidadosa
  (`schema.md`, compatible hacia atrás).

### 🟠 Tier 2 — alto valor, más esfuerzo

#### 2.4 Medir la calidad de extracción ANTES de tocarla (línea de base)

> **ESTADO: HECHO (dic 2026).** Arnés en `src/curator/eval.ts`
> (`medirExtraccion`), 8 tests herméticos en `test/curator-eval.test.ts`, y
> método público `OpenAICompatibleLLM.askJson` para el juez. Metodología y
> resultados en [`medicion-extraccion.md`](./medicion-extraccion.md) +
> [`qa/bench-extraccion-2026-12.json`](./qa/bench-extraccion-2026-12.json).
>
> **Línea base (9 raws de producción, 8 válidos, `pico-agent` real):**
> **integrity 0,87** (recall: 133/153 hechos) y **accuracy 0,94**
> (fidelidad: 36/38 records). El recall **cae con la longitud** (0,74 en un
> raw de 6 000 chars). Patrones de pérdida: identificadores/valores
> concretos, requisitos de tareas y detalles operativos — la compresión del
> prompt («POCOS records, agrupá y resumí») los tira. Coincide con la
> literatura (~14,5 % de pérdida).
>
> **Guarda de regresión:** cualquier cambio de 2.5 debe mantener
> recall ≥ 0,87 y fidelidad ≥ 0,94. Lo que sigue es el planteo original.

- **Hoy**: no existe métrica de *integrity* (recall) ni *accuracy*
  (anti-fabricación) de `distill`. No se puede mejorar lo que no se mide.
- **Evidencia**: HaluMem (`arXiv:2511.03506`) da el marco: **Memory
  Integrity** (recall de los puntos de memoria que deberían extraerse) y
  **Memory Accuracy** (precisión anti-alucinación), por operación. "Rethinking"
  (`arXiv:2605.19952`) mide la **pérdida de información** de la extracción
  (14.5% más que el diálogo original) y muestra que prompts fijos no mantienen
  granularidad consistente entre estilos de diálogo.
- **Fix concreto**: construir una **muestra etiquetada** (o usar
  LLM-as-judge tomando el `raw` como gold: "¿qué hechos memorables contiene
  este raw?") y medir, por corrida de `distill`:
  - **Recall/integrity**: ¿qué fracción de los hechos memorables del raw
    pasó a records?
  - **Precisión/accuracy**: ¿qué fracción de los records creados se sigue del
    raw (fiel)?
  Esto da una **línea de base + guarda de regresión** para 2.2 y 2.5.
- **Por qué primero**: es el paso riguroso; sin él, cualquier cambio de
  prompt/granularidad es a ciegas.

#### 2.5 Granularidad: hechos atómicos auto-contenidos + anclaje temporal + coreference

> **INTENTADO (dic 2026) — no concluyente, revertido.** Se cambió el prompt
> de `distill` a proposiciones atómicas auto-contenidas (preservar
> identificadores, separar hechos, tope 12) y se re-midió con el gold fijo de
> 2.4 (7 muestras): **integrity 0,889→0,870**, **accuracy 0,929→0,971**,
> **records 31→63**. No mejoró el objetivo (recall) y duplicó el volumen.
> **Caveat**: el arnés 2.4 tiene sesgo de granularidad (gold resumido +
> cobertura binaria), así que no decide esta pregunta — ver
> [`medicion-extraccion.md`](./medicion-extraccion.md) §«Intento 2.5». Para
> reintentar hace falta un arnés neutral (gold de proposiciones finas +
> cobertura parcial) o una estrategia distinta (segundo pase, budget mayor).
> El prompt volvió al de 2.4. Lo que sigue es el análisis original.

> **DESBLOQUEADO Y RE-MEDIDO (dic 2026) — el prompt atómico no mejora.**
> Se construyó el arnés neutral (proposiciones finas + cobertura parcial,
> `medirExtraccionFina`) y se re-midió agrupado vs atómico con el mismo gold
> fino (6 muestras válidas): **integrity 0,872 vs 0,824**, **accuracy 0,97 vs
> 1,00**, **records 25 vs 51**. Con el sesgo eliminado, la atomicidad **sigue
> sin mejorar el recall**: la palanca no es la granularidad sino la
> **selección** de qué se considera memorable. Prompt atómico **no adoptado**.
> Próximo intento: segundo pase sobre lo no cubierto o presupuesto de records
> adaptativo a la longitud. Ver
> [`medicion-extraccion.md`](./medicion-extraccion.md) §«Arnés neutral».

- **Hoy (código)**: el prompt de `distill` (`providers.ts:390-403`) instruye
  *"preferir POCOS records (3 a 8 como máximo)… NO destiles cada fragmento…
  agrupá y resumí"*. Es una guarda contra desborde (post-0.4.1, medida) pero
  **empuja a la compresión lossy** y **no** resuelve pronombres ni fechas
  relativas.
- **Evidencia (peer-reviewed)**: Dense X (`arXiv:2312.06648`, EMNLP 2024) —
  las **proposiciones** (atómicas, mínimas, auto-contenidas, ~11.2 palabras;
  principios *Distinct/Minimal/Contextualized* de Min et al. 2023) superan
  pasajes/sentencias (+10.1 Recall@20 en retrievers no-supervisados). AtomMem
  (EMNLP 2026) y SozoGraph: extraer hechos **con resolución de coreference y
  anclaje temporal al escribir** ("el viernes pasado" → fecha de calendario);
  la capa de observaciones atómicas **duplicó** la accuracy sobre el
  belief-state solo. *Caveat* honesto de Dense X: la ventaja se reduce con
  presupuesto de contexto grande, los errores del "propositionizer" se
  componen (1.3-3.1% no-fiel), y en multi-hop la co-ocurrencia de varios
  hechos en una unidad favorece al pasaje → **mantener budget por caracteres
  + back-pointer al raw** (no partir en pedazos que rompan el contexto).
- **Fix concreto**: reenfocar el prompt hacia **hechos atómicos
  auto-contenidos** (resolver pronombres/nombres, fechas relativas → absolutas,
  cada record una proposición coherente), **con back-pointer al raw**,
  acotado por el budget de caracteres existente (`batchChars`). Medir con 2.4
  antes/después (recall y precisión).
- **Riesgo**: más records por lote → más llamadas de grounding/reconciliación
  y riesgo de desborde (el que ya combatimos). Por eso: medir primero (2.4) y
  mantener las guardas anti-desborde.

#### 2.6 Retrieve consciente de estado/validez

> **ESTADO: HECHO (dic 2026), parcial.** `searchRecords` ahora **de-prioriza**
> `disputed` (×0,5 en el orden, constante `DISPUTED_RANK_PENALTY`) sin
> excluirlo: sigue visible (puede ser el único que hable del tema) pero baja.
> El `score` devuelto sigue siendo el RRF puro. Tests:
> `test/retrieve-validity.test.ts` (3). Falta el modo temporal explícito y la
> de-priorización de lo superseded, que depende de 2.3.
>
> Lo que sigue es el análisis original.

- **Hoy**: `searchRecords` excluye solo `debunked` (`repository.ts:625`);
  `disputed` y (hoy) superseded-como-debunked conviven con lo vigente.
- **Evidencia**: StaleBench (`arXiv:2611.19752`, preprint, direccional) —
  rankear/filtrar lo inválido **primero, sin modelo**, baja la contaminación
  de 0.94 a 0.10. Knowledge Conflicts survey (EMNLP 2024) — los modelos se
  sesgan a evidencia que confirma y a la más reciente; sin filtro de validez,
  lo en-disputa contamina.
- **Fix concreto**: en el retrieve por defecto, de-priorizar/excluir
  `disputed` (y, tras 2.3, lo superseded) para consultas "vigentes"; agregar
  un modo temporal explícito. Es barato (orden/filtro SQL) y de alto retorno.
- **Depende de**: 2.3 (semántica superseded vs debunked).

### 🟡 Tier 3 — menor / especulativo para el caso de uso de AMH

#### 2.7 Olvido suave + refuerzo al recordar

> **ESTADO: HECHO (dic 2026), conservador.** Migración `018`: `access_count` +
> `last_accessed_at`; cada retrieve **refuerza** lo devuelto (best-effort).
> El decaimiento es **opt-in** (`config.search.recency_weight`, 0..1, default
> **0 = off**): de-prioriza en el orden lo viejo/nunca accedido, **nunca
> borra**. Se deja off por el caveat de G-Memory (la curva sola pierde
> información en memoria operativa); activarlo es una decisión de operación
> tras medir. Tests: `test/forgetting.test.ts` (4).

- **Evidencia**: MemoryBank (`arXiv:2305.10250`, AAAI 2024) — curva de
  Ebbinghaus `R = e^{-t/S}`, refuerzo al recordar (`S += 1`, `t = 0`). Gupta
  (AACL 2026) — consolidación complementaria episódica+relacional (90.2%
  LoCoMo, 85.5% LongMemEval-S).
- **Caveat fuerte (direccional)**: G-Memory (2026) muestra que **la curva de
  Ebbinghaus sola es insuficiente** para contextos multi-turna complejos; y
  AMH es un **hub de memoria operativa** (DIM-1529, brightsign, AMH mismo),
  no un companion — el decaimiento puede perder información valiosa de
  auditoría. Tracks/profile ya consolidan.
- **Posible fix** (solo después de medir): decaimiento **blando** =
  de-priorizar en retrieve por antigüedad/falta de acceso, **nunca borrar**;
  refuerzo al ser recuperado. Baja prioridad.

#### 2.8 Links asociativos record→record

> **ESTADO: HECHO (dic 2026), acotado.** Migración `019`: `relation_kind`
> agrega `related`. Al guardar un record **sin señal fuerte** se enlaza al
> vecino más similar como `related` (no afirma verdad ni cambia estado; un
> link por record). La *memory evolution* de A-Mem (reescribir viejos) **no**
> se implementa — exigiría versionado y riesgo de hornear; el caveat se
> respeta. Tests: `test/curator-related.test.ts` (2).

- **Hoy**: AMH tiene record→track (`track_evidence`) pero no parece tener
  links record→record.
- **Evidencia**: A-Mem (`arXiv:2502.12110`, NeurIPS 2025) — Zettelkasten:
  links generados por LLM entre notas + *memory evolution* (una memoria nueva
  actualiza atributos de memorias viejas). AtomMem (EMNLP 2026) — grafo
  asociativo sobre hechos atómicos. Gupta (AACL 2026) — lo episódico y lo
  relacional son **complementarios**.
- **Caveat (A-Mem)**: la *evolution* reescribe memorias viejas → **exige
  versionado/auditoría** (no reescribir en silencio memorias de alta
  influencia). AMH ya tiene `record_state_changes` + `auditOp` → base lista.
- **Posible fix**: links record→record con evolución **versionada**. Media
  prioridad; explorar tras Tier 1/2.

#### 2.9 Sleep-time Compute — validación del diseño actual

> **ESTADO: CERRADO (dic 2026) — validado, sin cambios de código.** El curador
> de AMH **ya es** el *sleeper agent*: destila/reconcilia/estados/tracks/
> profile **offline** (por schedule o manual) y el hub solo sirve lecturas.
> El paper (`arXiv:2504.13171`) valida el diseño. **No se implementa**
> pre-computación de queries frecuentes: el propio paper advierte que un
> error del sleeper se hornea en la memoria, y ya tenemos verificación de
> fidelidad (2.2) para atajarlo; pre-computar respuestas multiplicaría ese
> riesgo sin beneficio medido.

- **Evidencia**: *Sleep-time Compute* (`arXiv:2504.13171`, Letta/Berkeley,
  2025) — razonar offline sobre el contexto antes de las queries reduce el
  compute en test-time 2.5-5× y lo amortiza entre queries; arquitectura
  *sleeper agent* (offline/cron) → memory store → *serve agent*.
- **Lectura**: el curador de AMH **ya es** el *sleeper agent* (destilar /
  reconciliar / estados / tracks / profile offline, por schedule o manual).
  El paper **valida** el diseño. Extensión posible: anticipar queries
  frecuentes y pre-computar; **cuidado con la propagación de alucinaciones**
  (un error del sleeper se hornea en la memoria) → refuerza la prioridad de
  2.2 (verificación de fidelidad).

## 3. Orden de arranque recomendado (disciplina medir→cambiar→verificar)

1. **2.4 Medir** la calidad de extracción actual → línea de base de
   recall/precisión sobre una muestra. **HECHO (dic 2026)**: ver §2.4;
   línea base integrity 0,87 / accuracy 0,94 en
   [`medicion-extraccion.md`](./medicion-extraccion.md).
2. **2.1 Arreglar el gate de auto-skip** → costo ~cero, pérdida de datos
   silenciosa. **HECHO (dic 2026)**: ver §2.1. La medición real mostró que
   Jev casi no solapa duplicate-mid con supersede-high, así que el impacto
   era menor al estimado; el gate quedó como defensa en profundidad.
   silenciosa, dictámenes ya disponibles. (Hermetico + prueba en copia.)
3. **2.2 Verificación de fidelidad** (empezar en muestra) + **2.6 retrieve
   consciente de validez** (barato). **HECHO (dic 2026)**: ver §2.2 y §2.6;
   fidelidad por lote validada con el modelo real, retrieve de-prioriza
   `disputed`.
4. **2.5 Granularidad atómica** (post línea de base, con guardas anti-desborde).
   **INTENTADO Y RE-MEDIDO (dic 2026), no adoptado**: con el arnés neutral,
   el prompt atómico no mejora el recall (0,872→0,824) y duplica records; el
   gap de recall es de **selección**, no de granularidad (ver §2.5).
5. **2.3 Bi-temporalidad / superseded-vs-debunked** (el más invasivo: schema
   + retrieve; con migración backward-compatible). **HECHO (dic 2026), fases 1
   y 2**: estado `superseded` + backfill + `t_valid`/`t_invalid` + `asOf` (ver
   §2.3).

Cada ítem es testeable de forma hermetica (como los 704 actuales) y
validable contra `pico-agent` real + copia de producción, como en v0.4.3.

## 4. Referencias

**Peer-reviewed (alta confianza)**
- Chhikara et al. *Mem0: Building Production-Ready AI Agents with Scalable
  Long-Term Memory*. arXiv:2504.19413, ECAI 2025.
- Rasmussen et al. *Zep: A Temporal Knowledge Graph Architecture for Agent
  Memory*. arXiv:2501.13956, 2025. (Graphiti.)
- Xu et al. *A-Mem: Agentic Memory for LLM Agents*. arXiv:2502.12110,
  NeurIPS 2025.
- Chen et al. *Dense X Retrieval: What Retrieval Granularity Should We Use?*.
  arXiv:2312.06648, EMNLP 2024.
- Zhong et al. *MemoryBank: Enhancing Large Language Models with Long-Term
  Memory*. arXiv:2305.10250, AAAI 2024.
- Chen et al. *HaluMem: Evaluating Hallucinations in Memory Systems of
  Agents*. arXiv:2511.03506, EMNLP 2026.
- Min et al. *FActScore: Fine-grained Atomic Evaluation of Factual Precision
  in Long Form Text Generation*. arXiv:2305.14251, EMNLP 2023.
- Wu et al. *LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive
  Memory*. ICLR 2025. · Maharana et al. *LoCoMo: Evaluating Very Long-Term
  Conversational Memory*. ACL 2024.
- *AtomMem: Building Simple and Effective Memory System for LLM Agents via
  Atomic Facts*. EMNLP 2026 (2026.emnlp-main.2387).
- Gupta et al. *Long-Term Agent Memory through Complementary Curation and
  Consolidation*. Findings of AACL 2026 (2026.findings-aacl.218).
- *Knowledge Conflicts for LLMs: A Survey*. EMNLP 2024 (2024.emnlp-main.486).
- *Tailoring Memory Granularity for Multi-Hop Reasoning over Long Contexts*
  (TAG). Findings of EACL 2026 (2026.findings-eacl.189).

**Preprints / síntesis (direccional, baja replicación)**
- Lin, Snell et al. *Sleep-time Compute: Beyond Inference Scaling at Test-time*.
  arXiv:2504.13171, Letta/UC Berkeley, 2025.
- Murshed. *StaleBench: Isolating Stale Retrieval in Agent Memory, and Pricing
  the Fix*. arXiv:2611.19752, 2026.
- *Don't Ask the LLM to Track Freshness: A Deterministic Recipe for Memory
  Conflict Resolution*. arXiv:2606.01435, 2026.
- *Rethinking How to Remember: Beyond Atomic Facts in Lifelong LLM Agent
  Memory*. arXiv:2605.19952, 2026.
- *Who Knew What, When, and Why: A Replayable, Bitemporal Memory Substrate for
  AI Agents* (BPMA), 2026.
- Síntesis de conflicto de memoria, Zenodo 22182350, 2026 (cita a Chao, Li,
  Zhao, Singh, Zhou, Yang, Shi 2026 — preprints sin revisión por pares).
- *Confidence as Control: A Survey of Confidence Utilization in LLMs*, CMU,
  2025/2026.

---
*Doc de investigación — no describe comportamiento actual sino un plan de
mejora propuesto. Los ítems de Tier 1/2 deben implementarse con test
hermetico + validación en copia de producción antes de desplegar.*
