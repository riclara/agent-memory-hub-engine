# Competencia — estado del arte y dónde gana Agent Memory Hub Engine

> Relevado en **diciembre de 2026** contra documentación oficial, repositorios
> y PyPI/npm de cada proyecto. Los precios y benchmarks cambian: lo que no
> cambia es la **arquitectura**, y ahí está el argumento.
>
> Este documento es deliberadamente incómodo: incluye dónde perdemos. Un
> análisis que sólo halaga al producto no sirve para decidir nada.

## 0. Método

Once ejes, elegidos porque son los que **cambian decisiones** (no "features"):

1. **Camino de escritura** — ¿quién decide qué se guarda: el agente, un hook,
   o el sistema solo?
2. **Captura retroactiva** — ¿puede aprender de conversaciones que ya
   ocurrieron, antes de instalarlo?
3. **Destilación** — ¿convierte conversación en hechos atómicos, o guarda
   turnos/chunks?
4. **Gobernanza** — ¿hay estados de verdad, auditoría y una cola de revisión
   humana?
5. **Provenance** — ¿se puede ir del hecho al turno que lo dijo?
6. **No perder** — ¿qué pasa con lo viejo/refutado: se borra, se olvida, se
   archiva?
7. **Infraestructura** — ¿qué hay que correr además del binario?
8. **Datos** — ¿sale algo de la máquina? ¿quién lo ve?
9. **Recuperación** — ¿cómo busca y con qué calidad medible?
10. **Operación** — servicio, health, backup, diagnóstico.
11. **Extensibilidad / ecosistema** — SDK, integraciones, comunidad.

Advertencia sobre números: **casi todos los benchmarks publicados son del
vendedor**, con su generador, su juez y sus prompts. Mem0 publica 92,5 en
LoCoMo y 94,4 en LongMemEval; Zep publica 71,2% en LongMemEval en su propio
paper; ninguno evalúa al otro. El único caso de este relevamiento con
números reproducibles en laptop y sin API key es `total-agent-memory`
(R@5 de retrieval, no accuracy end-to-end). Tratamos los del vendedor como
marketing y los de retrieval como evidencia.

## 1. El mapa: cuatro categorías, no una

Comparar todo contra todo es lo que hace ilegible este mercado. Son cuatro
problemas distintos:

| categoría | qué resuelve | quiénes |
|---|---|---|
| **A. Frameworks de memoria "pull"** | darle a *tu app* una API de memoria | Mem0, LangMem, Zep/Graphiti, Cognee |
| **B. Runtime de agente con memoria** | correr agentes con memoria nativa | Letta (MemGPT) |
| **C. Sidecars de captura por hooks** | capturar el trabajo de un agente concreto | claude-mem, plugin de Basic Memory, memory-bank |
| **D. Servidores MCP locales de memoria** | memoria para los agentes que ya usás, en tu máquina | **Agent Memory Hub Engine**, total-agent-memory, Basic Memory core, MCP knowledge-graph server |

**Agent Memory Hub Engine es D**, y dentro de D es el único que hace captura
involuntaria *y* curación con gobernanza. Ese cruce es la tesis del producto.

## 2. Matriz

`══` = diferencial fuerte · `─` = existe parcial · `·` = no existe

| eje | AMH | Mem0 | Zep/Graphiti | Letta | LangMem | Cognee | TAM | claude-mem | Basic Memory |
|---|---|---|---|---|---|---|---|---|---|
| Camino de escritura | **automático** (ingesta) + tools | el app llama `add()` | el app ingesta episodios | el agente se auto-edita | el agente llama tools | pipeline `cognify` | el agente llama `memory_save` | hooks del harness | hooks o tools |
| Captura retroactiva | ══ lee `.jsonl` existentes | · | · | · | · | parcial (documentos) | · | · (sólo desde que se instala) | `import` de conversaciones |
| Destilación a hechos | ══ curador con dictámenes | ══ extracción LLM | ─ entidades/edges | ─ el agente escribe bloques | ─ extracción | ══ grafo | · (guardás lo que el agente escribió) | ─ "observaciones" | · notas markdown |
| Estados de verdad | ══ 5 estados + matriz | · | ─ validez temporal | · | · | · | · | · | · |
| Auditoría de decisiones | ══ `curator_decisions` + `record_state_changes` | ─ historial | ─ historial de edges | · | · | · | ─ audit (team) | · | · |
| Cola de revisión humana | ══ `review_items` + UI | · | · | · | · | · | · | · | ─ edición manual de notas |
| Provenance hecho→turno | ══ `record_sources` + `get` | · (se descarta el turno) | ══ episodes | ─ recall memory | · | ─ | · | ─ session metadata | ══ el propio markdown |
| No perder (archivo restaurable) | ══ gzip + sha256 | · delete | · invalidate | ══ "nothing lost" en DB | · | · | · | ─ cola durable | ══ archivos |
| Infraestructura | ══ 1 proceso, 0 Docker | Docker + Qdrant/Postgres | Neo4j/FalkorDB/Neptune | server + runtime | librería | graph + vector | Python + 330 MB modelos | Node + Chroma | Python + SQLite |
| Datos fuera de la máquina | ══ nada (LLM opcional) | cloud por defecto | cloud por defecto | cloud opcional | según backend | local posible | local | local + cloud opcional | local + cloud opcional |
| Retrieval | híbrido vector+FTS (RRF) | vector(+grafo pago) | grafo+BM25+vector | agéntico | vector | grafo | ══ 5 etapas + cross-encoder | FTS5+Chroma | vector+BM25+rerank |
| Benchmark público | ✗ | 92,5 LoCoMo (vendor) | 71,2 LongMemEval (paper propio) | 79,8 LoCoMo (equipo Letta) | ✗ | ✗ | ══ R@5 95,1 LongMemEval (reproducible) | ✗ | ✗ |
| Dashboard de operación | ══ onboarding+review+config | cloud | cloud | ADE | ✗ | ✗ | ══ local | ✗ | ✗ |
| Servicio/health/backup | ══ systemd+/health+backup | — | — | — | — | — | ─ Docker, team server | ✗ | cloud |
| Licencia | MIT | Apache-2.0 | Apache-2.0 (Graphiti) | Apache-2.0 | MIT | open core | MIT | ? | AGPL-3.0 |
| Comunidad | nueva | ~65k★ | ~12k★ | ~23k★ | grande | media | chica | media | media |

## 3. Fichas

### 3.1 Mem0 — el estándar de facto, y sus dos techos

**Qué es**: capa de memoria que el *app* integra. `add()` extrae hechos con un
LLM, `search()` los recupera. Scopes por usuario/agente/sesión.

**Dónde gana**: ecosistema (Python/TS, 20+ vector stores, LangGraph, CrewAI,
Vercel AI, etc.), madurez, y métricas que publica. Para "mi SaaS recuerda a
cada usuario", es la respuesta por defecto.

**Techos para nuestro problema**:
1. **Requiere integración en el camino de escritura.** Si el agente no llama
   `add()`, no hay memoria. Un agente que ya corría ayer no tiene historia.
2. **Descarta el turno**: guarda el hecho extraído, no de dónde salió. Sin
   provenance no hay auditoría posible.
3. **Sin gobernanza**: el sistema decide (ADD/UPDATE/DELETE) y no hay cola de
   revisión ni estados de verdad. Un hecho mal extraído es indistinguible de
   uno bueno.
4. **El grafo está detrás de un pago** ($249/mo) y salió del SDK open source.
5. Su plan gratuito puede usar el contenido para entrenar (según su política,
   relevada en reseñas de nov 2026) — inaceptable para memoria personal.

*Fuentes*: docs.mem0.ai/open-source/overview; vectorize.io/articles/mem0-vs-zep;
mem0.ai/pricing.

### 3.2 Zep / Graphiti — el mejor grafo temporal, y el coste de tenerlo

**Qué es**: grafo de conocimiento **bi-temporal** (valid-time + transaction-time)
sobre Neo4j/FalkorDB/Kuzu/Neptune. Cada hecho es una arista con ventana de
validez; lo viejo se invalida, no se borra.

**Dónde gana**: preguntas temporales ("¿qué plan tenía antes de enero?"),
reasoning multi-hop, e ingesta de episodios con provenance. Es el diseño más
elegante del mercado para "los hechos cambian".

**Techos**:
1. **Hay que operar una base de grafos.** Neo4j no es un componente stateless.
   Zep discontinuó la Community Edition (abril 2025): self-host = correr
   Graphiti sobre tu propio grafo.
2. **Coste por escritura**: extracción con LLM en cada ingesta.
3. **Es una API para apps**, no un hub para los agentes que ya usás: el
   historial que existía antes no entra solo.
4. Sus números son de su propio paper y no evalúan a la competencia.

**Lo que deberíamos robarle**: `valid_from`/`valid_to` en
`record_relations`. Nosotros hoy tenemos `supersedes`/`contradicts` sin
ventana temporal; agregarla es barato y responde "¿qué era verdad en marzo?".

*Fuentes*: raw.githubusercontent.com/Snseam/awesome-agent-memory (ficha
Graphiti); vectorize.io/articles/zep-vs-cognee; thoughtworks.com/radar (Graphiti
en Trial).

### 3.3 Letta (MemGPT) — memoria excelente, pero te mudás a su runtime

**Qué es**: runtime de agentes con memoria por niveles (bloques core en
contexto, recall, archival) que el propio agente edita con tools.

**Dónde gana**: los agentes *viven* en Letta y administran su memoria; tiene
"sleep-time compute" para consolidar en reposo y un ADE para inspeccionar el
estado. "Nada se pierde" está en su diseño.

**Techos**:
1. **No es una capa que se agrega: es el stack.** Adoptarla implica reescribir
   el loop del agente, la ejecución de tools y el manejo de estado.
2. **Si el modelo no guarda, se perdió.** La calidad depende del juicio del
   agente en el momento, no de un proceso de curación.
3. Sus agentes no leen el historial de *otros* harnesses.

**Lo que deberíamos robarle**: la idea de **briefing al inicio de sesión**. Hoy
tenemos `profile` y `tracks` on-demand; un `briefing` (o un hook opcional) que
inyecte el estado del proyecto al abrir sesión ahorra el primer turno de
contexto.

*Fuentes*: vectorize.io/articles/mem0-vs-letta; docs.letta.com (memory
management); github.com/letta-ai/letta.

### 3.4 LangMem / LangChain — primitivas, no producto

**Qué es**: tools (`remember`, `search_memory`) y un *background memory
manager* para agentes LangGraph.

**Dónde gana**: si ya estás en LangChain, es el camino de menor fricción.

**Techos**: es una librería; no hay servicio, ni UI, ni gobernanza, ni
captura. El "background manager" es exactamente lo que nosotros hacemos como
producto (curador), pero sin estados, revisión ni provenance.

### 3.5 Cognee — pipelines de conocimiento para documentos

**Qué es**: `cognify` convierte documentos (PDF, Slack, Notion, audio… 30+
conectores) en un grafo consultable, sobre SQLite+LanceDB+Kuzu.

**Dónde gana**: razonar sobre un **corpus documental** grande y multimodal. No
es memoria de conversaciones: es ETL de conocimiento.

**Techos**: nuestro problema no es ingerir documentos, es capturar lo que pasa
en las sesiones de los agentes sin pedirles nada.

### 3.6 total-agent-memory (TAM) — el competidor más cercano, y el más honesto

**Qué es**: servidor MCP local para agentes de código (Claude Code, Codex,
Cursor…), SQLite + FTS5 + FastEmbed local + cross-encoder, grafo con intervalos
de validez, 79 tools, team server con Postgres, MIT, paper en revisión (JOSS).

**Dónde gana, y hay que decirlo**: **publica benchmarks reproducibles** (R@5
95,1% en LongMemEval; 0,607–0,746 en LoCoMo según reranker), tiene reranker, y
tiene una superficie de tools y un ecosistema de instalación mucho más amplios
que los nuestros. Es el proyecto al que le creería un número.

**Techos**:
1. **Es pull**: el agente tiene que llamar `memory_save`. El default no hace
   ninguna llamada al LLM al escribir, así que **no destila**: guarda lo que el
   agente decidió escribir.
2. **Sin gobernanza**: no hay estados de verdad, ni cola de revisión, ni
   auditoría de por qué un hecho cambió.
3. **No captura historia previa**: lo que pasó antes de instalarlo no existe.
4. Requiere Python + ~330 MB de modelos en el primer arranque.

**Lo que deberíamos robarle**: (a) cross-encoder como etapa opcional de
rerank; (b) un runner de benchmark propio, reproducible, para dejar de decir
"medimos 2/3 en cinco consultas".

*Fuente*: pypi.org/project/total-agent-memory (README de v15.0.2).

### 3.7 claude-mem — el mejor diseño de captura por hooks

**Qué es**: sidecar para Claude Code. Seis hooks (SessionStart,
UserPromptSubmit, PreToolUse/Read, PostToolUse, Stop, SessionEnd) escriben a
una cola durable; un worker comprime en "observaciones" con hechos y narrativa;
SQLite canónico + FTS5 + Chroma best-effort; inyecta timeline al abrir sesión.

**Dónde gana**: el camino de captura es *no bloqueante y durable* (spool en
disco, reintentos, degradación sin perder), y la inyección de contexto al
arrancar es exactamente lo que un agente necesita. Es el trabajo de ingeniería
de captura más cuidadoso que relevamos.

**Techos**:
1. **Depende de los hooks de un harness.** Claude Code sí; otro agente, otro
   plugin; los transcripts de ayer, no.
2. **No hay estado de verdad**: sus observaciones tienen metadata de sesión
   pero no "candidato / verificado / refutado" (lo dice el propio atlas de
   sistemas de memoria que lo audita).
3. La compresión es un resumen de trabajo, no una reconciliación con lo que ya
   se sabía: no detecta duplicados ni contradicciones contra la memoria previa.

**Lo que deberíamos robarle**: el spool durable con reintentos. Nuestra ingesta
es idempotente por offset, pero no tiene una cola de trabajo fallido
reintentable.

### 3.8 Basic Memory — el mejor "sin lock-in", en otra categoría

**Qué es**: notas markdown en disco + grafo de wikilinks + búsqueda semántica +
MCP; el humano y el agente escriben los mismos archivos (Obsidian incluido);
hooks para Claude Code; importadores de conversaciones; cloud opcional desde
$19/mo (equipos $99/$249), AGPL-3.0.

**Dónde gana**: interoperabilidad y confianza. Si mañana desaparece, tus notas
siguen ahí en texto plano. Tiene equipo, cloud, sync, y una comunidad real.

**Techos**:
1. **Es una base de conocimiento, no un curador**: nadie destila, reconcilia
   ni decide qué es verdad. El markdown crece y el humano ordena.
2. **Requiere que alguien escriba**: hooks o tools; no hay captura involuntaria
   de todo el historial.
3. Sin estados epistémicos ni cola de revisión (la "revisión" es leer y editar).

*Fuente*: github.com/basicmachines-co/basic-memory (README v1.1.0).

### 3.9 El resto (para completitud)

- **MCP knowledge-graph memory server** (referencia oficial): JSONL local con
  entidades y relaciones, sin embeddings ni curador. Sirve como juguete.
- **memory-bank / claude-remember**: archivos markdown por convención; cero
  infraestructura, cero gobernanza, cero retrieval semántico.
- **Supermemory / Memobase / Hindsight**: APIs gestionadas de memoria; mismas
  limitaciones que Mem0 en captura y datos, con menos control local.

## 4. Los ocho diferenciales

Ninguno de los relevados combina estos ocho puntos. Por separado, varios
tienen mejores piezas; **el cruce es lo que no existe en otro lado**.

### 4.1 Captura involuntaria, retroactiva y agnóstica

Es el diferencial más grande y el más difícil de copiar, porque no es una
feature: es una decisión de arquitectura.

| modelo | qué necesita del agente | qué pasa con tu historia previa |
|---|---|---|
| Mem0 / LangMem / TAM | que llame `add()`/`memory_save` | se pierde |
| Letta | que corra dentro de Letta | se pierde |
| claude-mem / Basic Memory | que instales hooks en *ese* harness | se pierde |
| Zep | que integres la ingesta de episodios | se pierde |
| **AMH** | **nada**: lee los `.jsonl` que el agente ya escribe | **se ingesta completa** |

Medido en este proyecto: **3.666 raws** de historia real en 25 minutos, sin
tocar un solo agente. El mismo pipeline recorre pi, Claude, Codex y cualquier
formato nuevo con un adapter; la segunda pasada tardó 16 s y no duplicó nada.
Ningún competidor puede hacer eso sin que el usuario adopte algo primero.

### 4.2 Curación con dictámenes auditables

El curador no "resume": pregunta tres cosas por cada par de afirmaciones
(¿duplicado?, ¿contradicción?, ¿corroboración?) contra un provider de
decisiones, con umbrales de confianza, y **deja el dictamen en
`curator_decisions`** (pregunta, respuesta, confianza, umbral). 1.149
dictámenes sobre 120 raws en el E2E.

Los demás o no curan (TAM, Basic Memory, LangMem) o curan sin dejar rastro
(Mem0 auto-decide, Letta auto-edita). Si mañana una memoria está mal, acá se
puede responder **por qué**.

### 4.3 Cola de revisión humana, resoluble desde la UI

Lo dudoso **no se decide solo**: va a `review_items` con evidencia, y se
resuelve en `/ui/review` — aceptar, descartar, elegir cuál de las dos caras de
una contradicción vale, o pedir un `update`. 91 items en el E2E, con la regla
explícita de que una contradicción de baja confianza **también** va a revisión.

Ningún competidor tiene esto. Es gobernanza epistémica, no enterprise RBAC.

### 4.4 Estados de verdad con auditoría obligatoria

`learning → backed → verified` (solo con ≥2 corroboraciones independientes),
más `disputed`, `superseded` y `debunked`. La matriz de transiciones se valida **dentro** de
la transacción y cada cambio exige justificación y deja actor + motivo en
`record_state_changes`. Desrefutar es posible y queda auditado.

claude-mem tiene observaciones sin estado de verdad (lo audita el atlas de
memoria); Mem0 y Letta no distinguen "creo" de "verifiqué".

### 4.5 Nada se pierde, de verdad

- Retención = **tiering**, no borrado: el texto emigra a
  `archive/raw-AAAA-MM.jsonl.gz` con `text_sha256`, fsync antes de truncar, y
  se restaura por id (CLI o botón). Probado con 2.074 raws: 3,36 s, archivo de
  1,9 MB, restore verificado por hash.
- `restore --force` **renombra** el data dir viejo, no lo borra.
- El curador no puede quitar evidencia que no vio.

Contraste: Mem0 borra y su plan gratuito puede entrenar con tu contenido; Letta
tiene olvido explícito; Zep invalida (bien) pero en su grafo, sin archivo
restaurable.

### 4.6 Provenance navegable: del hecho al turno

`get` devuelve el record **con los raws que lo dicen**, sus relaciones y su
historial de estados. Se puede auditar cualquier afirmación hasta la
conversación exacta. Mem0 descarta el turno al extraer el hecho; TAM y Basic
Memory guardan lo que el agente escribió, no el transcript del que salió.

### 4.7 Cero infraestructura y cero cuenta

Un proceso `amh start`: Postgres embebido (PGlite+pgvector), embeddings
in-process (ONNX q8), UI y MCP en el mismo binario. Sin Docker, sin cuenta, sin
API de embeddings facturada. Medido: RSS 790 MB con el modelo cargado; backup
154 MB / 10 s; restore 4 s.

Comparación de pisos de instalación: Zep → Neo4j/FalkorDB; Mem0 → Docker +
Qdrant/Postgres; Letta → server + runtime; TAM → Python + 330 MB de modelos;
Basic Memory → Python + `uv`. Ninguno arranca con un binario y cero
dependencias externas.

### 4.8 Todo se opera desde el dashboard

`/ui/estado` (onboarding con checklist y snippets reales), `/ui/review`
(resolver), `/ui/config` (modelos, cron, ingesta con probadores de conexión),
`/ui/raw/:id` (recuperar archivado). Y en el binario: `install-service`
(usuario y sistema), `/health`, `doctor --no-migrate`, `backup`/`restore`.

Los competidores tienen dashboard **cloud** (Mem0, Zep, Basic Memory) o ninguno
(TAM tiene dashboard local, hay que reconocerlo). Ninguno tiene onboarding que
guíe la puesta en marcha de una memoria personal.

## 5. Dónde perdemos (sin adornos)

| punto | quién gana | por qué importa | qué haría |
|---|---|---|---|
| **Benchmark público** | TAM (74,6% R@5 con cross-encoder) | **medido: 68,7% con stemming + reranker** (`bench.md`): por encima de su modo base (60,7%), ~6 puntos abajo del completo | multi-representación, medida con el mismo runner |
| **Reranker** | ~~TAM~~ | **resuelto**: +14,2 pts medidos (50,1% → 64,3%), activable desde `/ui/config` | — |
| **Temporalidad** | Zep/Graphiti | "¿qué era verdad en marzo?" | `valid_from`/`valid_to` en `record_relations` |
| **Multi-usuario / scopes** | Mem0 (user/agent/session) | apps SaaS con muchos usuarios | fuera de alcance por diseño; sí conviene `agent_id` más explícito |
| **Ecosistema e integraciones** | Mem0 (LangGraph, CrewAI, Vercel…), Basic Memory (Obsidian) | adopción | MCP ya cubre clientes; falta export markdown para Obsidian |
| **Cloud / equipos** | Basic Memory ($19/99/249), Zep, Mem0 | trabajo compartido | no: single-process es la decisión |
| **Comunidad y madurez** | todos | confianza, issues resueltos | tiempo y releases estables |
| **Ingesta de documentos** | Cognee (30+ conectores) | corpus PDF/Slack/Notion | no es el problema; no copiar |

**Actualización (2026-12-09): ya hay benchmark, reranker y stemming.** El
runner `tools/bench-recall.mts` sobre LoCoMo da **R@5 68,7%** con stemming +
reranker (612 ms), 58,5% sólo con stemming (98 ms) y 50,1% en la base (45 ms)
— [`bench.md`](bench.md). Contra `total-agent-memory` (60,7% sin reranker,
74,6% con) quedamos por encima de su modo base y ~6 puntos abajo del completo.
La afirmación honesta es: *"mejor gobierno y captura sin fricción; retrieval
competitivo, con un arnés propio para cerrar la brecha y medirla"*.

## 6. Qué robar, en orden de retorno

1. **`valid_from`/`valid_to` en relaciones** (de Graphiti): convierte
   `supersedes` en una línea de tiempo consultable. Migración + `search` con
   filtro temporal. Barato, alto impacto.
2. **Reranker opcional** (de TAM): cross-encoder local sobre el top-20 de RRF.
   Se mide antes/después con `tools/bench-*.mts`, como todo lo demás.
3. **Benchmark reproducible** (de TAM): R@5 sobre un dataset público, script
   en `tools/`, resultado en `docs/bench.md` con la versión y la fecha.
4. **Briefing de sesión** (de Letta/claude-mem): tool `briefing` que devuelva
   profile + tracks relevantes + últimos cambios, para que el agente empiece
   sabiendo. Opcionalmente, un ejemplo de hook para quien lo quiera.
5. **Export markdown** (de Basic Memory): volcar records/tracks a `.md` con
   wikilinks. No para operar, para no tener lock-in.
6. **Spool durable de ingesta fallida** (de claude-mem): una cola de archivos
   que fallaron, con reintento, en vez de sólo loguear.

## 7. Posicionamiento

No competimos con Mem0 en "memoria para apps SaaS" (ahí gana, y está bien).
No competimos con Zep en grafos temporales enterprise. No competimos con Letta
en runtime de agentes.

**Competimos por el operador que tiene varios agentes en su máquina y quiere
que la memoria sea suya, con reglas y sin infraestructura.** En ese cuadrante
la comparación honesta es contra TAM (captura pull), claude-mem (un solo
harness, sin gobernanza) y Basic Memory (notas, sin curador) — y ahí la
diferencia no es de features: es que **ninguno de los tres aprende de lo que
ya pasó, y ninguno sabe distinguir un hecho verificado de uno que sólo se dijo
una vez.**

Eso es defendible: no se copia agregando un endpoint. Se copia reescribiendo
el camino de escritura, el modelo de datos y la gobernanza.

## 8. Fuentes

- Mem0: `docs.mem0.ai/open-source/overview`, `mem0.ai/pricing`,
  `vectorize.io/articles/mem0-vs-zep`
- Zep/Graphiti: `github.com/getzep/graphiti`, `arxiv.org/abs/2501.13956`,
  `vectorize.io/articles/zep-vs-cognee`, `thoughtworks.com/radar` (Graphiti)
- Letta: `docs.letta.com` (memory management), `vectorize.io/articles/mem0-vs-letta`
- LangMem: `github.com/langchain-ai/langmem`
- Cognee: `vectorize.io/articles/zep-vs-cognee`
- total-agent-memory: `pypi.org/project/total-agent-memory` (README v15.0.2),
  `docs/benchmarks.md` del repo
- claude-mem: `docs.claude-mem.ai/architecture/hooks`,
  `github.com/neoneye/agent-memory-atlas` (ficha de auditoría)
- Basic Memory: `github.com/basicmachines-co/basic-memory` (README v1.1.0)
- Benchmarks de memoria: LOCOMO (Maharana et al.), LongMemEval, BEAM

Los números propios citados (3.666 raws, 2.074 archivados, 1.149 dictámenes,
154 MB de backup, 2/3 de retrieval) salen de
[`qa/e2e-dic2026.md`](qa/e2e-dic2026.md) y [`bench.md`](bench.md).
