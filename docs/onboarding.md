# Onboarding — de cero a memoria funcionando

Objetivo de este documento: que en ~15 minutos tengas el hub corriendo,
conectado a tu agente, con una memoria creada y recuperable. Cada paso trae
**la salida esperada**; si no coincide, pará ahí (hay tabla de diagnóstico al
final).

> **Estado real hoy.** La herramienta existe y funciona de punta a punta:
> el agente crea memoria con tools (`remember` / `capture`), la **captura
> automática de transcripts** corre sola al arrancar (lee los `.jsonl` que
> el agente ya escribe, sin hooks) y la convención de uso se genera con
> `amh memory-file` (o llega sola vía MCP `instructions`). Lo que falta
> para el "un comando y listo" está al final.

---

## 0. Qué vas a tener al final

| | |
|---|---|
| ✅ Hub local (PGlite) con UI y MCP en un proceso | `:8787` → `/ui`, `/mcp` |
| ✅ 12 tools MCP disponibles para el agente | `remember`, `capture`, `search`, `get`, `read`, `feedback`, `set_state`, `update_record`, `list_tracks`, `review_queue`, `resolve_review`, `run_curator` |
| ✅ Búsqueda híbrida (vector + texto) y UI de revisión | `/ui/records`, `/ui/search`, `/ui/review` |
| ✅ Curador (destilado, tracks, profile) — opcional, necesita un LLM | `/ui/config` |
| ✅ Captura automática de transcripts (sin hooks, `.jsonl` existentes) | corre al arrancar; `amh ingest --backfill` a demanda |
| ❌ Comando para escribir memoria desde la terminal | pendiente (`amh remember "..."`) |
| ✅ Paquete publicado en npm | `npm i -g agent-memory-hub-engine` |

---

## 1. Prerrequisitos (2 min)

```sh
node --version    # >= 22
```

Espacio: **~560 MB** para el modelo (bge-m3, se baja una vez). Red la primera vez, o
pre-sembrá `<dataDir>/models`.

---

### Sobre el modelo de embeddings

El default es **`bge-m3`** (1024 dimensiones), elegido por medición: da +6,1
puntos de R@5 y +10,4 de R@1 en español sobre el anterior
(`docs/bench.md`). El precio está en la **ingesta**, no en la búsqueda:
~4,3 s por raw largo contra 0,12 s del modelo chico. La primera ingesta de un
historial grande (3.700 raws) tarda ~4 h; corré en tandas si la máquina es
compartida (`amh reindex --limit 400`).

#### El goteo: el hub queda usable antes de terminar de indexar

Vectorizar la evidencia (raws) lleva horas; los hechos (records) llevan
segundos. El hub procesa en ese orden y completa el resto de a poco, en
background, sin bloquear el servicio:

| capa | qué es | cuándo |
|---|---|---|
| records | lo que usa la búsqueda | primero, segundos |
| tracks | contexto narrativo | después |
| raws | evidencia | goteo: 50 cada 5 min |

Todo esto se ajusta desde **`/ui/config` → Embeddings**: modelo, intervalo del
goteo (en minutos), vectores por tanda, y dónde se calculan.

Hay una distinción que el formulario respeta:

- **Cambiar dónde se calculan** (local ↔ servidor propio) con el **mismo
  modelo**: no requiere reindexar, los vectores son compatibles. El cambio
  se aplica **sin reiniciar** (el hub resuelve el provider de la config en
  cada uso).
- **Cambiar de modelo** con el hub **ya con datos**: queda *pendiente* y se
  aplica con `amh reindex` (hub parado). Hasta entonces el hub sigue con el
  modelo activo y la UI muestra el aviso.
- **Cambiar de modelo en la primera puesta en marcha** (hub vacío: sin
  records, raws ni tracks): se aplica **directo al guardar**, sin reindexar
  (no hay vectores que invalidar) y sin reiniciar. Es el camino pensado para
  elegir el modelo antes de la primera ingesta.

El progreso se ve en **`/ui/config` → Embeddings** (por capa, con lo que falta)
y el ritmo se ajusta con `config.embedding.vectorize_batch` (0 = apagado) y
`vectorize_interval_ms`. Para empujar una tanda a mano con el hub parado:
`amh vectorize --limit 200`.

Si preferís velocidad de indexado sobre calidad de recuperación, cambiá a
`paraphrase-multilingual-MiniLM-L12-v2` (384d) con
`amh config set embedding '{"model_id":"paraphrase-multilingual-MiniLM-L12-v2","dim":384}'`
y reindexá con `amh reindex`.

## 2. Instalar el binario (1 min)

El paquete se llama **`agent-memory-hub-engine`** (el nombre
`agent-memory-hub` en npm pertenece a otro autor) y está publicado:

```sh
npm i -g agent-memory-hub-engine
amh --version
```

Requiere Node >= 22.9 y habilitar los postinst de `onnxruntime-node` y
`protobufjs` si tu entorno restringe `allowScripts` (ver README).

**Versión no publicada** (tarball de un tag o de desarrollo): se compila
desde el repo:

```sh
git clone git@github.com:riclara/agent-memory-hub-engine.git ~/amh-src
cd ~/amh-src && git checkout <tag>       # p. ej. v0.3.0
npm ci && npm run build
npm pack                                  # → agent-memory-hub-engine-<versión>.tgz
npm install -g ./agent-memory-hub-engine-*.tgz

amh --version
```

---

## 3. Crear el hub (2 min)

```sh
amh init
```

```
Hub inicializado en /home/<vos>/.local/share/agent-memory-hub
Modelo paraphrase-multilingual-MiniLM-L12-v2 cacheado en .../models
```

Verificá el estado:

```sh
amh doctor
```

```
✓ Data dir: /home/<vos>/.local/share/agent-memory-hub
✓ Tablas: 17 (schema aplicado)
· Índice de embeddings: sin datos aún (se sella en la primera escritura)
✓ Config válida
✓ Migraciones al día
✓ Jobs: sin pendientes ni fallidos
✓ Modelo paraphrase-multilingual-MiniLM-L12-v2 cacheado en .../models
· Curador sin configurar (configuralo en /ui/config)
· Decision provider sin configurar (la curaduría de decisiones no correrá)
· Schedule del curador desactivado (cron: 0 3 * * *) — activalo en /ui/config
```

**Los tres `·` son normales y no son errores**: sin LLM configurado la memoria
funciona igual; lo que no corre es el destilado. Se enciende en el paso 8.

---

## 4. Arrancar (30 s)

En primer plano, para ver los logs:

```sh
amh start
```

```
Hub listo en /home/<vos>/.local/share/agent-memory-hub (UI /ui + MCP /mcp)
Schedule del curador desactivado (activalo en /ui/config)
Hub HTTP en http://127.0.0.1:8787 — UI /ui, MCP /mcp (sin auth: bind loopback)
· Primer acceso: abrí la UI para asignar la clave del operador (/ui/setup)
Ctrl-C para salir.
```

Abrí `http://127.0.0.1:8787/ui`: la primera vez te va a pedir **asignar una
clave** (pantalla de alta). Después, cada sesión vence (default 24 h) o se
cierra y vuelve a pedirla.

En otra terminal:

```sh
curl -fsS http://127.0.0.1:8787/ui/setup -o /dev/null && echo UI-OK
```

> Sin clave ni token el hub **fuerza** `127.0.0.1`. Para exponerlo a la LAN
> o Tailscale, asigná la clave en la UI y poné `host: "0.0.0.0"` en
> `/ui/config?tab=acceso` (o `amh config set server '{"host":"0.0.0.0"}'`)
> y reiniciá. Los agentes se conectan al MCP con sus propios tokens
> (`/ui/config?tab=acceso` → «Tokens de autenticación»).
> Si ya tenés otro hub corriendo sobre el mismo data dir, el arranque falla con
> `StoreLockedError` (un solo dueño por directorio).

---

## 5. Verificar el MCP sin ningún agente (1 min)

Este es el paso que evita la confusión "¿tengo la herramienta o no?".
Si esto funciona, el hub está bien y cualquier problema posterior es del
**cableado del harness**, no del hub.

```sh
U=http://127.0.0.1:8787/mcp
H=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')

# 1) handshake
curl -s -D /tmp/h.txt "${H[@]}" -X POST $U \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
SID=$(grep -i '^mcp-session-id:' /tmp/h.txt | tr -d '\r' | awk '{print $2}')

# 2) listar tools
curl -s "${H[@]}" -H "mcp-session-id: $SID" -X POST $U \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | head -c 400
```

Esperado: `"tools":[...]` con las 12. Las respuestas llegan como SSE
(`event: message` + `data: {...}`), eso es correcto.

**Crear la primera memoria:**

```sh
curl -s "${H[@]}" -H "mcp-session-id: $SID" -X POST $U \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"remember","arguments":{"texto":"Usamos PGlite para no depender de un Postgres gestionado.","tipo":"decision","keywords":["arquitectura","pglite"]}}}'
```

```
{"id":"01cdbd64-...","tipo":"decision","estado":"learning","duplicados_posibles":[]}
```

**Recuperarla:**

```sh
curl -s "${H[@]}" -H "mcp-session-id: $SID" -X POST $U \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"por qué no usamos postgres gestionado","limite":3}}}'
```

Esperado: un hit con `"origen":"ambas"` (coincidió vector y texto).

Y en la UI: `http://127.0.0.1:8787/ui/records` → ahí está.

---

## 6. Conectar tu agente (2 min)

**pi** (conecta al arrancar cada sesión):

```sh
pi mcp add amh --url http://127.0.0.1:8787/mcp
pi mcp list          # → amh: connected, 12 tools
```

Con token (recomendado si el hub no es solo loopback):

```sh
export AMH_TOKEN='<config.server.token>'
pi mcp add amh --url http://127.0.0.1:8787/mcp --bearer-token-env-var AMH_TOKEN
```

**Claude Code:**

```sh
claude mcp add --transport http amh http://127.0.0.1:8787/mcp
claude mcp list
```

**Cualquier otro cliente MCP**: entrada `url` + header
`Authorization: Bearer <token>` en su `mcpServers`.

> El harness **no** se conecta al instalar: conecta al iniciar cada sesión,
> en background. Las tools aparecen como `mcp__amh__search`, etc.
> Si editás la config con una sesión abierta, hace falta `/reload`.

---

## 7. Dejarlo como servicio (2 min)

Cuando estés conforme con el arranque manual:

```sh
amh install-service
systemctl --user daemon-reload
systemctl --user enable --now agent-memory-hub
loginctl enable-linger "$USER"     # arranca sin sesión abierta

systemctl --user status agent-memory-hub
journalctl --user -u agent-memory-hub -f
```

Override recomendado (`systemctl --user edit agent-memory-hub`):
`Restart=always`, `MemoryHigh=1200M`, `MemoryMax=1536M` (pico medido: 976 MB).
Detalle y variante de servicio de sistema: [`produccion.md`](produccion.md).

---

## 8. Encender el curador (opcional, 5 min)

Sin esto la memoria **se llena pero no se destila**: los records quedan en
`learning` y no hay tracks ni profile.

1. Abrí `/ui/config`.
2. LLM generativo (OpenAI-compatible): `url`, `model`, `api_key` → **Probar conexión** → Guardar.
3. Decision provider (Jev/TypeSafe): `url`, `model` → Probar → Guardar.
4. Schedule: `0 3 * * *`, `enabled` → Guardar.

Corrida manual para ver el resumen sin esperar al cron:

```sh
amh curate --tareas destilar,reconciliar --timeout-ms 600000
```

---

## 9. Uso diario (esto es todo)

| cuándo | qué |
|---|---|
| El agente aprende algo estable | `remember` (record directo, `learning`) |
| Material crudo que después se destila | `capture` (capa raw) |
| Antes de responder algo del pasado del proyecto | `search` |
| Necesita el detalle y la evidencia de un record | `get` (record + provenance) |
| Un record le sirvió | `feedback` con `veredicto: "useful"` |
| Encontró algo que lo contradice | `feedback` con `contradicts` + `contradice_id` |
| Vos, 30 segundos al día | `/ui` → badge "Pendiente de revisión" → `/ui/review` |

### La convención de uso que le das al agente (generada, no a mano)

La genera un único punto (`src/mcp/agent-rules.ts`) desde las tools y los
enums **reales** del contrato, y tres superficies lo consumen:

1. **MCP `instructions`**: el `initialize` del servidor lleva el bloque —
   Claude Code y Codex lo inyectan al modelo solos. **pi no** lo inyecta,
   por eso existe 2.
2. **`amh memory-file`**: escribe el bloque en `AGENTS.md` (`--harness ag`)
   o `CLAUDE.md` (`--harness claude`), idempotente por marcadores
   `<!-- amh:memory:start/end -->` (no pisa el resto del archivo).
   `--check` sale 1 si quedó desactualizado (para CI). No necesita el hub
   prendido.
3. **La UI**: `/ui/estado` paso 3 muestra la guía + el comando.

El bloque (inglés, porque así se escriben las reglas de agente) es este:

```markdown
## Project memory (MCP: `amh`)

This project has a long-term memory hub, exposed as MCP tools by the `amh`
server. Use them to recall and persist knowledge across sessions:

- `search` before answering anything about past decisions, conventions, or
  bugs, and before editing a file that has history. `capa: "records"` for
  distilled knowledge, `"raw"` for original material, `"all"` when unsure.
- `get` when a search hit is not enough: full record plus provenance (the raw
  entries it came from) and its state history.
- `list_tracks` / `read` for the narrative layer: list the topic tracks, then
  `read` one (`destino: "track"` with its `id`) or the whole profile
  (`destino: "profile"`) when you want synthesis, not individual records.
- `remember` for durable conclusions. Pick the closest `tipo`: `decision`
  (design/architecture choices), `preference` (user or team tastes),
  `instruction` (rules to follow), `fact` (stable project facts), `event`
  (things that happened), `link` (references). Prefer few, well-written
  records over many fragments.
- `capture` for raw material (logs, excerpts, notes) that should be distilled
  later. It is cheap and does not promote anything.
- `feedback` after using a record: `veredicto: "useful"` when it helped;
  `veredicto: "contradicts"` plus `contradice_id` when you find something
  that contradicts it.

Records carry an epistemic state, and it is not decoration:

- `learning` — tentative. Do not present it as established fact; say it is
  tentative if it matters.
- `backed` / `verified` — corroborated by independent uses. Safe to assert.
- `disputed` — two sources disagree. Show both sides and do not pick one.
- `debunked` — retracted. Never assert it.

If you cannot find a record for something you are about to assert, say so
instead of inventing it.
```

Los nombres `search`, `get`, `remember`, `capture`, `feedback`, `list_tracks` y
`read`, los `tipo` (`fact`/`event`/`instruction`/`preference`/`decision`/`link`)
y los estados `learning`/`backed`/`verified`/`disputed`/`superseded`/`debunked` son los
reales del contrato (`src/mcp/tools.ts` y `src/memory/types.ts`): el bloque
se **genera** de ahí, así que no se desactualiza cuando cambia el contrato.

---

## 10. Diagnóstico

| Síntoma | Causa | Arreglo |
|---|---|---|
| `pi mcp list` → disconnected | el hub no está corriendo / otro puerto | `amh start`, verificar el puerto en `/ui/config` |
| `401 Unauthorized` | hay token configurado y el cliente no lo manda | `--bearer-token-env-var` con la env var seteada |
| `curl /mcp` → 406 | falta `Accept: application/json, text/event-stream` | agregar el header |
| `StoreLockedError` | otro proceso con el mismo data dir | pararlo (es un solo dueño) o usar otro `--data-dir` |
| `Validación fallida, el hub no arranca` | `index_meta` no matchea el modelo de `config.embedding` | `amh doctor`; no mezclar modelos en un índice |
| El agente "no se acuerda" | nunca llamó `search`/`remember` | ver §6 (¿está conectado?) y §9 (convención de uso: `amh memory-file`) |
| El curador no corre | `schedule.enabled=false` o falta `curator.url` | `/ui/config` |
| Record creado pero no aparece en tracks/profile | el curador no corrió todavía | `amh curate --tareas tracks,profile` |
| `search` trae lo correcto pero abajo en la lista | el ranking híbrido no desempata por relevancia | prender el rerank en `/ui/config` → Búsqueda (medido: R@5 50,1% → 64,3%, `docs/bench.md`) |

---

## 11. Lo que falta para el "3 comandos"

Desde que el paquete está en npm, el onboarding ya es `npm i -g
agent-memory-hub-engine` + `amh init` + `amh start`. Lo que queda:

1. **`amh remember "texto"`** — probar la memoria sin ningún agente.
2. **`amh up`** — `init` + `start` + servicio en un paso.
