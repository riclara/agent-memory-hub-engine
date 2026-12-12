# Agent Memory Hub Engine — Propósito

> Este documento es el **porqué**. Qué problema resuelve, qué decidimos no
> resolver, con qué principios y con qué evidencia.
>
> - Cómo está hecho → [`diseno.md`](diseno.md) (decisiones D1-D15)
> - Qué componentes hay y cómo se depuran → [`arquitectura.md`](arquitectura.md)
> - Cómo se instala y se opera → [`onboarding.md`](onboarding.md), [`produccion.md`](produccion.md)
> - Las mediciones completas → [`qa/e2e-dic2026.md`](qa/e2e-dic2026.md), [`bench.md`](bench.md)

## 1. El problema

Un agente trabaja, aprende algo sobre tu proyecto, y al cerrar la sesión ese
aprendizaje **desaparece**. En la sesión siguiente vuelve a leer los mismos
archivos, a re-descubrir el mismo comando, a repetir el mismo error de
configuración. Lo que el agente aprendió no le pertenece a nadie: no queda
en ningún lado que otro agente —o el mismo, mañana— pueda consultar.

Cuatro formas concretas en que esto duele:

**1.1. El contexto muere con la ventana.**
La memoria del agente es su contexto. Se llena, se compacta, se pierde. Todo
lo que no cupo, o lo que quedó atrás en la compactación, no existe. No hay
una capa de memoria que sobreviva al proceso.

**1.2. La memoria queda pegada al harness.**
Cada agente escribe su historial a su manera: pi en `~/.pi/agent/sessions`,
Claude en `~/.claude/projects`, Codex en `~/.codex/sessions`. Lo aprendido
con uno no está disponible para el otro, aunque sea el mismo proyecto y el
mismo usuario. Cambiar de agente es empezar de cero.

**1.3. Las alternativas piden algo que no querés darles.**
Para tener memoria long-term hoy hay que aceptar alguna de estas:
infraestructura propia (Docker + Postgres gestionado + backups a mano), un
SaaS que se queda con tu memoria en su servidor, o un plugin atado a un
producto. La versión anterior de este proyecto intentó el camino de la
infraestructura y el costo fue concreto y medido: **~170 intervenciones de
permisos `setgid` y ~160 volcados de logs** para mantener un pipeline de
ingesta, sin contar el Postgres gestionado.

**1.4. La memoria "simple" no recupera.**
El atajo tentador es guardar los transcripts crudos y buscar por embeddings.
Se midió con el corpus real de este proyecto (120 raws ya curados en 440
records), con cinco consultas de control:

| consulta | buscando en raws | buscando en records |
|---|---|---|
| por qué PGlite y no Postgres | 0/3 | **2/3** |
| ingesta de transcripts | 0/3 | **1/3** |
| retención y archivo | 0/3 | **1/3** |
| el curador bloqueando el hub | 0/3 | **2/3** |
| Origin null | 0/3 | **2/3** |

Un transcript es una conversación: mezcla el tema con saludos, tool calls,
salidas de build y boilerplate inyectado. Su embedding apunta al promedio de
todo eso, así que no se parece a ninguna pregunta. El **record destilado**
—una frase, un hecho— es la unidad densa que el embedder sí puede comparar.
Esa medición es el corazón del diseño: **los records son la capa de
recuperación; los raws son la evidencia**.

## 2. Qué resuelve

Una memoria a largo plazo, **local y compartida**, para los agentes de una
persona:

- **Captura sin hooks**: lee los `.jsonl` que los agentes ya escriben. No hay
  que instrumentar nada, ni cambiar de agente, ni adoptar un SDK.
- **Destila**: convierte conversación en hechos atómicos, tipados y con
  provenance (qué raw lo dijo).
- **Recupera**: búsqueda híbrida (semántica + texto) en una sola llamada MCP.
- **Sostiene el conocimiento en el tiempo**: reconcilia duplicados y
  contradicciones, promueve lo corroborado, abre a revisión lo dudoso.
- **No pierde nada**: ni un raw, ni una contradicción, ni un texto archivado.
- **Se opera**: un proceso, sin Docker; dashboard, systemd, `/health`,
  backup/restore.

## 3. Qué NO resuelve (alcance explícito)

Decirlo es parte del diseño, porque define qué se puede prometer:

| no hace | por qué |
|---|---|
| Multi-usuario / permisos por usuario | Es la memoria **de una persona**. Un data dir = un dueño. |
| Sync entre máquinas | PGlite admite un solo proceso por directorio. Multi-hub es otro proyecto. |
| Memoria compartida en equipo | Requiere identidad, conflictos entre pares y merge distribuido. Fuera de alcance. |
| Borrar | El borrado no existe como operación. Como mucho, un record pasa a `debunked` y su texto puede archivarse (restaurable). |
| Watch en vivo (`fs.watch`) | El `.jsonl` es el spool: se ingesta al arrancar y antes de cada corrida del curador. Alcanza y no agrega un proceso que pueda perderse eventos. |
| Reemplazar al agente | El hub no razona ni responde: guarda, cura y sirve. El juicio lo pone el agente que consulta (o el LLM del curador al destilar). |
| Ser un vector store genérico | No es un RAG framework. La pirámide de 4 capas y los estados epistémicos son el producto. |

## 4. Principios

Los principios no son un manifiesto: cada uno tiene una consecuencia en el
código. Si un cambio los contradice, el cambio está mal.

### 4.1. Nada se pierde

Es el principio que más decisiones costó.

- La retención **no borra**: mueve el texto a un archivo gzip append-only y
  verifica con sha256 que se pueda reponer. La fila, el embedding y la
  provenance se quedan. Comando: `amh raw restore <id>`, o un botón en la UI.
- Los estados epistémicos no borran: un hecho refutado queda `debunked` y
  visible, con su historia. Una contradicción de baja confianza **también**
  va a la cola de revisión: preferimos ruido revisable a perder una
  contradicción.
- `amh restore --force` **renombra** el data dir anterior en vez de borrarlo.
- El curador no puede quitar evidencia que no vio: si un track se actualiza
  con los 100 records más recientes, los links a records viejos sobreviven.

### 4.2. No adivinar

El hub **descubre** y muestra; el usuario **decide**.

- Los filtros de ingesta son declarativos (`skip_patterns`,
  `exclude_origins`, `include_origins`) con valores por defecto vacíos. El
  único filtro automático es el de directorios temporales del SO, que es
  inequívoco y se reporta aparte.
- Se descubrió que el 33-44% del corpus era boilerplate inyectado por otro
  harness (mensajes `role:"user"` sin marcador). La respuesta no fue un
  heurístico escondido: el escaneo **muestra los prefijos repetidos** y el
  usuario declara cuáles son ruido.
- La heurística "el cwd ya no existe, descartalo" se evaluó y se descartó con
  datos: habría borrado **1.227 turnos**, incluido el proyecto más importante
  (que había sido renombrado).

### 4.3. Local-first, un proceso, cero infraestructura

Un binario, un data dir, un proceso dueño. Postgres embebido (PGlite +
pgvector) y embeddings in-process (ONNX, q8, 384 dims). Nada de Docker, nada
de servicios que se caen, nada de API de embeddings facturada por token.

### 4.4. Agnóstico del agente

La captura lee lo que cada harness ya escribe. Agregar un agente nuevo =
agregar un adapter en `src/ingest/adapters/`; el resto del pipeline no cambia.
El hub no le pide nada al agente para capturar.

### 4.5. Todo se ve en el dashboard

Lo que se configura por comando se configura en la UI. El onboarding no es un
README: es `/ui/estado`, con un checklist de 6 pasos, el paso siguiente
resaltado y los snippets MCP listos para copiar. La cola de revisión se
resuelve desde la UI (aceptar, descartar, elegir cuál contradicción vale), no
sólo se mira.

### 4.6. Medir antes de optimizar

Cada "fix" de rendimiento de este proyecto tiene un número antes y después, y
el script que lo mide queda en `tools/`. Tres ejemplos que cambiaron el
diseño:

- PGlite serializa **todas** las queries con un mutex: medido, un `SELECT 1`
  esperó **906 ms** con una transacción abierta. Conclusión: nunca hacer I/O
  de red dentro de una transacción → el curador se partió en dos fases.
- `listRawAfter` tardaba 93× de más sin índice compuesto; `listPromotableRecords`
  1.265 ms → 1,65 ms a 50k filas.
- La cascada de dictámenes costaba 2,6 llamadas al LLM por record. Se midió
  que el corpus es homogéneo (380 de 440 records con un vecino ≥0,60), así
  que subir umbrales no servía: la solución fue pedir los tres dictámenes en
  **una** llamada.

## 5. Cómo aborda cada problema

| problema (§1) | mecanismo | evidencia medida |
|---|---|---|
| **El contexto muere con la ventana** | Pirámide de 4 capas: `raw_entries` → `records` tipados → `topic_tracks` → `profile`. Recuperación híbrida pgvector + FTS con RRF sobre records; `get` para la evidencia y `read` para la narrativa. | Records 2/3 vs raws 0/3 en las consultas de control. |
| **La memoria queda pegada al harness** | Adapters de ingesta por harness (pi, Claude, Codex, genérico) + `origin` (`<adapter>:<cwd>`) como scope de la memoria. | 3.666 raws capturados en 25 min; la segunda pasada, idempotente, tardó 16 s y no duplicó nada. |
| **Las alternativas piden infra** | Un proceso, PGlite embebido, embeddings in-process, unit de systemd generada por el CLI, `/health`, backup/restore. | Backup 154 MB / 10 s y restore 4 s sobre el data dir real; RSS 790 MB con el modelo cargado. |
| **La memoria simple no recupera** | Destilación a hechos atómicos (p50 298 chars) con provenance obligatoria; los raws quedan como evidencia, no como capa de búsqueda. | La tabla de §1.4. Y **no** se troceó los raws: se probó y no mejora. |
| **La memoria se degrada** (duplicados, contradicciones) | Curador con dictámenes tipados (`duplicate`, `contradiction`, `corroboration`) y umbrales de confianza; lo dudoso va a `review_items` en vez de decidirse solo. | 1.149 dictámenes y 91 items a revisión sobre 120 raws; 471 transiciones de estado auditadas. |
| **No se sabe qué creer** | Estados epistémicos (`learning` → `backed` → `verified`, más `disputed`/`superseded`/`debunked`) con matriz de transiciones y auditoría obligatoria (justificación). `verified` sólo con ≥2 corroboraciones independientes. | Matriz D9 + `record_state_changes` con actor y motivo en cada cambio. |
| **El LLM es caro y lento** | Dos fases (preparar sin transacción / aplicar en transacción corta), tres dictámenes en una llamada, reserva de tiempo para las etapas narrativas, y no llamar al LLM si no hay records nuevos. | 2,6 → 1 llamada por record; segunda corrida de tracks/profile: 0,97 s sin tocar el LLM. |
| **El hub se congela mientras cura** | Pipeline en dos fases; los embeddings se calculan antes de abrir la transacción; transacciones de sólo escritura. | `SELECT 1` esperando 906 ms fue el disparador; hoy el hub sigue respondiendo durante una corrida. |
| **Retención sin pérdida** | Tiering: el texto se mueve a `archive/raw-AAAA-MM.jsonl.gz` (fsync antes de truncar), con `text_sha256` y `archive_ref`. | 2.074 raws archivados en 3,36 s; archivo de 1,9 MB (≈7:1); restore verificado por sha256. |

## 6. La pirámide, en una frase por capa

Es el modelo mental mínimo para entender el producto.

| capa | qué es | quién la escribe | para qué sirve |
|---|---|---|---|
| **raw** | un turno de conversación, tal como se dijo | la ingesta (automática) | evidencia: de dónde salió un hecho |
| **record** | un hecho atómico, tipado, con estado | el curador (o `remember`) | **la capa de recuperación** |
| **track** | un hilo temático con narrativa | el curador (consolida records) | contexto de un tema sin leer 40 records |
| **profile** | quién sos y cómo trabajás | el curador (con budget de 8 KB) | contexto que el agente debería tener siempre |

Sube destilando, baja expandiendo: `search` devuelve records, `get` abre un
record con su evidencia y su historia, `read` devuelve la capa narrativa (un
track o el profile) y `list_tracks` es el índice de temas. La búsqueda vive
en la capa de records a propósito: es la que recupera (§1.4).

## 7. Límites conocidos

Honestidad sobre lo que todavía no está resuelto (con su consecuencia):

- **Ventana narrativa fija**: tracks mira los 100 records más recientes y
  profile los 50. En el corpus de prueba, 344 de 440 records quedaron fuera.
  No es un bug (el lazo de continuidad con los tracks existentes se mantiene,
  y la evidencia vieja ya no se borra), pero en un hub de años los tracks
  describirían sobre todo lo reciente.
- **La retención no achica la base**: el espacio se reutiliza (deja de
  crecer), pero para devolverlo al disco hace falta un `VACUUM FULL`, que
  bloquea.
- **Un proceso por data dir**: es la restricción de PGlite, y se eligió
  aceptarla a cambio de cero infraestructura.
- **El curador depende de un LLM externo** (OpenAI-compatible): sin él, el
  hub guarda, recupera y sirve, pero no destila.

## 8. Cómo saber si está funcionando

Criterios observables, no aspiracionales:

1. `amh doctor` en verde y `/health` en `ok`.
2. Un agente hace `search` y encuentra un hecho que **no** estaba en su
   contexto.
3. La cola de revisión se puede vaciar: cada item se resuelve con una
   decisión, no con una duda.
4. Después de archivar, `amh raw restore <id>` devuelve el texto exacto.
5. Una segunda corrida del curador sin material nuevo no gasta LLM.
