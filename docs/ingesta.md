# Ingesta de transcripts (captura involuntaria, sin hooks)

El hub no le pide a cada harness que instale hooks: **lee los `.jsonl` que el
agente ya escribe en disco**. Eso evita el problema real de los hooks (un
adapter por agente, 12 eventos por adapter, rutas absolutas con versión que
se rompen en cada upgrade) y trae algo que los hooks no dan: **el historial
que ya existe**.

Estado: implementado **detección + medición + plan + escritura**
(`amh ingest`, `amh ingest --backfill` y el botón «Ingestar» de
[/ui/estado](ui-spec.md#estado--puesta-en-marcha-uiestado)), con redacción de
secretos e idempotencia. Falta **retención** (truncado con digest a los 180
días), los **ganchos automáticos** y persistir la política en `config`.

---

## 1. El proceso para cualquier usuario

```
detectar → medir → proponer → confirmar (1 vez) → ingerir → automatizar → retener
 sin CFG   read-only  con costo   [a]ceptar      idempotente  start+curate   180 d
```

1. **Detectar** — el registry corre en **cada** corrida (no solo en `init`),
   así que un harness nuevo aparece solo. Si el directorio no es de un
   adapter conocido, no se adivina: se usa el fallback `generic` cuando el
   usuario lo apunta con `--dir`.
2. **Medir** (`amh ingest --scan`) — tabla por origen: turnos, KB, secretos.
3. **Proponer** (`amh ingest`) — plan con defaults, costo estimado y
   advertencias. **No escribe nada.**
4. **Confirmar** — una vez. Después de eso la política queda aprobada.
5. **Ingerir** — idempotente por `(archivo, inode, offset)` + `origin_event_id`.
6. **Automatizar** — al arrancar `amh start`, y en **toda** corrida del
   curador (cron, `amh curate` y `run_curator` por MCP): la ingesta corre
   antes de destilar y la retención después de aplicar. Cero interacción.
7. **Retener** — a los 180 días el texto sale de la base y se mueve a un
   **archivo restaurable** (`<dataDir>/archive/raw-AAAA-MM.jsonl.gz`). La fila,
   la provenance y el embedding quedan; `amh raw restore <id>` o el botón de
   `/ui/raw/:id` lo repone. Ver §8.

## 2. Qué se ingesta (y qué no)

Adapters incluidos: **pi**, **Claude Code**, **Codex CLI** y el fallback
**genérico** (para cualquier harness que el usuario apunte con `--dir`).

**1 raw por turno = texto del usuario + texto del asistente.**

- **Fuera**: `thinking`, salidas de tools (`read`, `grep`, `bash`), y las
  tools del propio hub (auto-ruido).
- **Por qué**: en el corpus real el 93% de los bytes son salidas de tools, y
  ahí viven todas las claves privadas detectadas (18 PEM, 59 `sk-…`).
  Excluirlas baja el volumen ~98% **y** elimina el grueso del riesgo.
- **Orden**: el texto del usuario va primero. El embedder trunca a ~512
  tokens (~2 KB); si el tool output va adelante, el vector no ve la
  intención.

## 3. Defaults (y por qué son universales)

| decisión | default | por qué |
|---|---|---|
| ventana | **90 días** | un knob único y predecible; no exige saber qué es ruido en la máquina ajena |
| filtro por paths | **ninguno** | cualquier heurística por ruta pierde historia real (ver §4) |
| filtro automático | **solo temporales del SO** (`/tmp`, `$TMPDIR`, `%TEMP%`, `/var/folders`) | inequívoco por definición; se reporta en el plan, no es silencioso |
| salidas de tools | fuera | aplica a todos los adapters |
| redacción | siempre | nunca opcional sin advertencia explícita |
| watch (`fs.watch`) | off | el `.jsonl` **es** el spool: si el hub está parado, igual se recupera |
| retención | 180 días | protege a quien no pensó en el tema |

## 4. Por qué la ventana es temporal y no por paths

Medido sobre un corpus real: el filtro que parecía más elegante —*descartar
proyectos cuyo `cwd` ya no existe*— habría borrado **1.227 turnos**, entre
ellos los 585 del proyecto más importante: su carpeta ya no existe porque
se **renombró**.

```
cwd existe              37 orígenes  2.346 turnos
cwd ya no existe        28 orígenes  1.227 turnos   ← proyectos movidos/renombrados
ruta temporal del SO     7 orígenes     52 turnos   ← el único descartable
```

Un `cwd` que no existe no es ruido: es un proyecto que se movió, y esa es
justo la memoria que sirve. La asimetría manda: **mejor ingerir de más que
perder historia**. Por eso el plan **avisa** cuántos orígenes tienen cwd
inexistente y los ingesta igual.

## 5. Si el usuario empieza a usar otro harness

| caso | qué pasa | acción del usuario |
|---|---|---|
| **Con adapter** (pi, Claude Code, o uno que agreguemos) | la detección corre en cada corrida: aparece solo en la próxima ingesta, con la misma ventana y la misma redacción | **ninguna** |
| **Sin adapter** | no adivinamos rutas. El plan lo dice y el usuario apunta el directorio | **una vez**: `amh ingest --dir <path>` (usa el adapter `generic`) |
| **El formato cambió** (drift) | el plan muestra "N archivos sin turnos" y `doctor` lo marca | esperar adapter nuevo, o apuntar con `--dir` |
| **Dos harness a la vez** | cada uno aporta su `origin` (`pi:<cwd>`, `claude:<cwd>`): dos narrativas del mismo proyecto | **ninguna** (medido: solo 0,4% de prompts idénticos entre harness) |

Nada de esto falla en silencio: un harness desconocido, un formato roto o un
archivo vacío siempre aparecen como advertencia en el plan.

### Agregar un adapter

```ts
// src/ingest/adapters/<agente>.ts
export const miAdapter: IngestAdapter = {
  id: "mi-agente",                       // va en `origin`: "<id>:<cwd>"
  label: "Mi Agente",
  root: (home) => path.join(home, ".mi-agente", "sessions"),
  async parse(file, opts) {
    // Devolver FileStats: cwd, turns, chars, cappedChars, secrets, rango.
    // Usar los helpers de ../format.ts (visibleText, flushTurn, tsOf…).
  },
};
```

Y registrarlo en `src/ingest/registry.ts` (`ADAPTERS`). Nada más del pipeline
cambia. Los adapters se exportan desde el paquete (`ingest.piAdapter`, …)
para que un tercero pueda escribir el suyo.

## 6. Escritura: `--backfill` y el botón del dashboard

Reglas que hacen que se pueda correr cuantas veces sea necesario:

| Regla | Cómo |
|---|---|
| **Idempotencia** | `raw_entries.origin_event_id` UNIQUE (pi: `message.id`; Claude: `uuid`; Codex: `payload.id`; genérico: archivo+offset) + offset por archivo. Reintentar no duplica |
| **Reanudable** | `ingest_state(source_id, offset_bytes, turns, redacted, window_since)`; la próxima corrida lee desde ese byte (`createReadStream({start})`) |
| **Atómico** | **una transacción por turno**: insert del raw + avance del offset. Si el proceso muere, retoma exactamente ahí |
| **Sin I/O en la tx** | el embedding se calcula **antes** de abrir la transacción (misma lección que el fix de escala del curador) |
| **Redacción** | `redactText()` antes de embeber y de guardar: bloques `<private>` descartados, 6 patrones de secretos, y una clave PEM partida se corta desde el `BEGIN` |
| **Ventana** | los turnos fuera de ventana no avanzan el offset… y si después se pide una ventana **más amplia** (o ninguna), el offset se reinicia y se reprocesa (el UNIQUE evita duplicar) |
| **Rotación** | si el archivo encogió, el offset se reinicia |
| **`--limit N`** | corta la corrida; la siguiente continúa |
| **`--dry-run`** | cuenta sin embeber ni escribir |

Dónde corre:

- **Automático**: al arrancar el hub (en background) y en **cada** corrida del
  curador, vía los ganchos `beforeRun`/`afterRun` de las deps del curador
  (`buildCuratorDeps(..., { dataDir })`). El mismo camino cubre cron, CLI y
  MCP. Si un gancho falla, se loguea y **la curación sigue**.
  **Excepción de primera puesta en marcha**: con el hub vacío (sin records,
  raws ni tracks) la ingesta automática al arrancar queda **en pausa**, para
  elegir el modelo de embeddings antes de indexar (cambiarlo después exige
  `amh reindex`); `/ui/estado` avisa cómo reanudarla.
- **Dashboard** (`POST /ui/estado/ingest`, con CSRF): dentro del proceso del
  hub, que ya es dueño del data dir. Corre **en segundo plano** y la respuesta
  manda al dashboard con el banner «Ingesta en curso» (progreso + auto-refresco
  vía `/ui/estado/ingesta`); una segunda pasada en paralelo se rechaza.
- **CLI** (`amh ingest --backfill`): necesita el hub **parado** (PGlite admite
  un solo dueño). Si está corriendo, el comando lo dice y sugiere el botón.

Efecto de una corrida: los raws entran a la capa 1 con
`origin = "<adapter>:<cwd>"`, `source = "session"`, `session_id` = nombre del
archivo. El curador los destila en la próxima corrida sin hacer nada especial
(consume desde el watermark).

## 7. La política: `config.ingest`

Todo lo anterior se maneja desde una sola clave persistida, así el
dashboard, el CLI y la automatización usan los mismos valores:

```json
{
  "enabled": true,          // captura automática al arrancar y antes de curar
  "window_days": 90,        // ventana temporal (0 = todo el historial)
  "retention_days": 180,    // edad para archivar el texto (0 = nunca)
  "archive_dir": "",        // "" = <dataDir>/archive; o /mnt/nas/...
  "dirs": [],               // directorios extra (harness sin adapter)
  "cap_chars": 6000         // tope por turno
}
```

Se edita desde **`/ui/config` → Ingesta y retención**, o por CLI:

```sh
amh config set ingest '{"retention_days": 365, "archive_dir": "/mnt/nas/amh"}'
amh doctor            # línea de estado de ingesta y de retención
```

`retention_days: 0` desactiva el archivado; `enabled: false` apaga la captura
automática (el botón del dashboard sigue disponible). Son **independientes**:
podés apagar la captura y seguir archivando lo viejo.

## 8. Retención: tiering con archivo restaurable (nada se borra)

`amh raw archive --older-than 180` (o `--dry-run`) mueve el **texto** de los
raws viejos a un archivo y lo vacía en la base. No borra la fila:

| qué | dónde queda |
|---|---|
| `text` | **archivo** `raw-AAAA-MM.jsonl.gz` (append-only, un miembro gzip por tanda) |
| `id`, `agent_id`, `session_id`, `source`, `origin`, `origin_event_id`, `created_at` | base (y también en el archivo: es un **export completo**) |
| `embedding` | base → la búsqueda vectorial sigue encontrando el raw |
| `text_sha256` | base → integridad al restaurar |
| `archive_ref` | base → de qué archivo recuperarlo |
| provenance (`record_sources`), relaciones, estados | intactos (la fila nunca se borra) |

**Recuperar** (dos vías, la misma lógica):

```sh
amh raw restore <id>            # CLI (hub parado)
```
o el botón **«Recuperar texto»** en `/ui/raw/:id` (corre dentro del hub).

La restauración verifica `sha256(text)` contra `raw_entries.text_sha256`: si el
archivo fue manipulado o está corrupto, **falla** en vez de devolver texto
dudoso. Después re-vectoriza con el provider actual.

Dónde vive el archivo: por defecto `<dataDir>/archive/`, y es **configurable**
para apuntarlo a otro disco/NAS:

```sh
amh raw archive --older-than 365 --dir /mnt/nas/amh-archive
amh raw restore <id> --dir /mnt/nas/amh-archive
```

Detalles de implementación que importan:

- **fsync antes de truncar**: si escribir el archivo falla, la base **no se
  toca** (nunca se pierde texto por un error de I/O).
- **Idempotente**: una segunda corrida no archiva nada; y si el proceso muere
  entre el archivo y el UPDATE, la próxima corrida rearchiva (línea repetida,
  inofensiva: la restauración busca por `id` + sha).
- **Gzip multi-miembro**: appendear no reescribe el histórico (verificado con
  `gunzip`/`zcat`).
- **Lo que se pierde mientras está archivado**: el FTS del raw (la columna
  `tsv` se genera desde `text`) y ver el texto en la UI. Recuperable en un
  click, y el vector sigue ahí.
- **El archivo NO achica la base**: medido con 2.074 raws → `base` 103 MB →
  110 MB (el UPDATE deja tuplas muertas). Un `VACUUM FULL raw_entries` la
  dejó en **32 MB**. En régimen normal autovacuum reutiliza ese espacio (la
  base deja de crecer), pero no lo devuelve al disco: si necesitás achicar,
  hace falta un `VACUUM FULL` en ventana (lo bloquea).
- **Scan incremental**: el escaneo guarda un cache por archivo
  (`size`+`mtime`+parámetros de parseo), así que un segundo click en
  `/ui/estado?scan=1` no re-parsea lo que no cambió. Medido con 1.607
  transcripts: **3.869 ms → 57 ms (68×)**. Un archivo que crece se re-parsea
  solo. `--since`/`--until` se redondean a la hora únicamente para la clave
  del cache (el parseo usa el valor exacto): sin eso, un `since` recalculado
  en cada llamada invalidaría todo.
- **`enabled` NO apaga la retención**: `config.ingest.enabled` gatea solo la
  captura; el archivado depende de `retention_days`. (Bug encontrado en el
  E2E: con `enabled:false` la retención quedaba muda.)

## 9. Lo que falta (y lo que ya no)

Ya está (v0.2.2): política persistida en `config.ingest` (editable en
`/ui/config`), automatización al arrancar **y en las tres vías del curador**
(cron, `amh curate`, `run_curator` por MCP), y `amh doctor` reportando ingesta
(fuentes, raws ingeridos, última pasada) y retención (archivados, archivos, MB).
También está la **medición incremental** (`ScanCache` en `src/ingest/scan.ts`):
la medición relee solo los archivos que cambiaron (cache derivado y
reconstruible por `(ruta, tamaño, mtime)`).

Pendiente, en orden de valor:

1. **Watch en vivo** (`fs.watch`) — opcional y por ahora innecesario: el
   `.jsonl` **es** el spool (si el hub está parado no se pierde nada), el
   consumidor de los raws es el curador (que corre por horario) y `run_curator`
   por MCP ya ingiere antes de destilar.

## 10. Prompts inyectados y orígenes ruidosos

Algunos harnesses **inyectan** prompts de sistema como mensajes `role:"user"`
normales, sin marcador (medido: 1.229 de 3.706 turnos de un corpus real eran el
mismo boilerplate de dispatch de workers). Eso envenena el espacio vectorial y
la memoria destilada.

El hub **no adivina**. Hace dos cosas:

1. **Descubre**: el scan agrupa los primeros 60 caracteres de cada turno y
   muestra los prefijos repetidos:

   ```
   prefijos repetidos (posible boilerplate / prompts inyectados):
      1229 × «You are working inside Orca, a multi-agent IDE. You are »
       201 × «Please carry out this task from my Orca coordinator by f»
   ```

   Con el texto a la vista, el usuario decide. (Limitación conocida: solo
   detecta boilerplate cuyo **prefijo de 60 caracteres** sea idéntico.)

2. **Filtra por declaración** (`config.ingest`, vacío por defecto):

   ```json
   {
     "skip_patterns": ["^You are working inside Orca", "<system-reminder>"],
     "exclude_origins": ["/home/me/.orca/bots"],
     "include_origins": ["/home/me/proyectos"]
   }
   ```

   `skip_patterns` son **regex** (contra el texto del turno; se validan al
   guardar la config); `exclude_origins` e `include_origins` son **substrings**
   del `origin` (si `include_origins` no está vacío, solo se ingesta lo que
   matchea).
   Los turnos filtrados no avanzan el offset (cambiar los patrones reprocesa) y
   se cuentan como `filtered` en el resumen de la ingesta.

## 11. Costo

`amh ingest` muestra la estimación antes de escribir:

```
costo: 179 lotes de 20 raws ≈ 179 extracciones (4a) + hasta 179 groundings (4b) + hasta 537 dictámenes
```

Es el costo del **curador**, no de la ingesta: ingerir es gratis (leer
archivos propios). Por eso la ventana y los filtros importan — y por eso el
plan se muestra antes de confirmar.
