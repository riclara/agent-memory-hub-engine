# Ingesta de transcripts (captura involuntaria, sin hooks)

El hub no le pide a cada harness que instale hooks: **lee los `.jsonl` que el
agente ya escribe en disco**. Eso evita el problema real de los hooks (un
adapter por agente, 12 eventos por adapter, rutas absolutas con versión que
se rompen en cada upgrade) y trae algo que los hooks no dan: **el historial
que ya existe**.

Estado: implementado **detección + medición + plan**, todo de solo lectura
(`amh ingest`, `amh ingest --scan`, y lo mismo en el dashboard:
[/ui/estado](ui-spec.md#estado--puesta-en-marcha-uiestado) con `?scan=1`).
La escritura (`--backfill`), la redacción efectiva y la retención son el paso
siguiente.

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
6. **Automatizar** — al arrancar `amh start` y al inicio de cada corrida del
   curador. Cero interacción.
7. **Retener** — a los 180 días se vacía el texto del raw y se guarda un
   digest: la provenance (`record_sources`) sobrevive, las claves no.

## 2. Qué se ingesta (y qué no)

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

## 6. Lo que falta (en orden)

1. **Redacción** — 7 patrones + bloques `<private>`, aplicada **antes** del
   INSERT (hoy solo se cuenta).
2. **`--backfill`** — migración con `ingest_state(adapter, path, inode, offset)`
   y `origin_event_id UNIQUE` en `raw_entries`; `origin = "<adapter>:<cwd>"`
   (reusa la columna existente: cero migración de schema para el scoping).
3. **Persistir la política** — clave `config.ingest` (ventana, dirs extra,
   retención) para que `--dir` y `--since` no se repitan en cada corrida.
4. **Ganchos** — ingesta al arrancar `amh start` y al inicio de `runCurator`.
5. **Retención** — truncado con digest (migración 008).
6. **`doctor`** — línea de estado de la ingesta (fuentes, último offset,
   archivos con drift).

## 7. Costo

`amh ingest` muestra la estimación antes de escribir:

```
costo: 179 lotes de 20 raws ≈ 179 llamadas de destilado + hasta 537 de dictamen
```

Es el costo del **curador**, no de la ingesta: ingerir es gratis (leer
archivos propios). Por eso la ventana y los filtros importan — y por eso el
plan se muestra antes de confirmar.
