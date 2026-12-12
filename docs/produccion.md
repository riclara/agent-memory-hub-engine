# Despliegue en producción

Este documento define **las dos cosas** que faltan para dejar el hub en
producción:

1. **Cómo se instala** (qué se instala, dónde, con qué usuario y versión).
2. **Cómo queda como servicio** (unit de systemd, política de reinicio,
   límites, operación diaria, upgrade y rollback).

Lo que corre hoy en la máquina de desarrollo
(`node dist/cli.js start` desde un shell, sobre `dist/` del repo) es la
**instancia de desarrollo**: no sobrevive a un cierre de terminal, no
reinicia sola y comparte código con el build de trabajo. No es un
despliegue.

> **¿Desarrollo y producción en la misma máquina?** Cómo aislarlos para que no
> choquen por el data dir ni por el puerto: ver **§5**.

---

### 0.1 Distribución: el paquete se llama `agent-memory-hub-engine`

El nombre `agent-memory-hub` en npm **pertenece a otro autor**, así que el
paquete se llama **`agent-memory-hub-engine`** (igual que el repo). Estado:

| Hecho | Comando / resultado |
|---|---|
| `agent-memory-hub` es de otro autor | `npm owner ls agent-memory-hub` → `lizhiwu`; su repo es `zhiwuli0228/agent-memory-hub`, `latest` = **1.0.5** |
| Nuestro usuario npm no es owner de ese nombre | `npm whoami` → nuestro usuario; publicar ahí daría **E403** |
| `agent-memory-hub-engine` está libre y **publicado** | `npm view agent-memory-hub-engine versions` → `0.0.0-stage`, `0.2.1` (publicado dic 2026); `latest` = 0.2.1 |
| El binario `amh` no colisiona | el paquete `amh` en npm es un placeholder `0.0.0` **sin `bin`** |

Consecuencias:

- **La instalación es `npm i -g agent-memory-hub-engine`** (lo que documenta
  §1); el tarball del repo queda como vía para versiones no publicadas.
- **El comando sigue siendo `amh`**: el nombre del binario sale del campo
  `bin` de `package.json`, no del nombre del paquete.
- El nombre ya está decidido y hay consumidores potenciales: una versión
  publicada es inmutable, así que nunca se republica ni se cambia el nombre.
- El pipeline de publicación vive en CI: `.github/workflows/release.yml`
  se dispara con un push de tag `v*`, valida tag↔versión, corre los gates
  de `ci.yml`, publica en npm con **Trusted Publishing (OIDC)** —sin
  `NPM_TOKEN`— y crea el GitHub Release desde el CHANGELOG. Setup único:
  npmjs.com → paquete → Settings → Trusted Publisher (workflow `release.yml`).

---

## 0.2 Estado actual y decisión pendiente

Verificado en el código (`src/cli.ts`, `src/systemd.ts`):

| Pieza | Estado |
|---|---|
| `amh init` | ✅ crea data dir, migra, siembra config, cachea el modelo (~130 MB) y valida |
| `amh start` | ✅ valida, precalienta embeddings, recupera jobs `running` huérfanos, arranca scheduler + HTTP |
| `amh doctor` | ⚠️ **no es read-only**: aplica migraciones pendientes |
| `amh install-service` | ✅ unit **de usuario** (`WantedBy=default.target`) o **de sistema** con `--system` (`User=`/`Group=`, `WantedBy=multi-user`); ambas con `Restart=always`. Opcionales: `--memory-max` (solo system), `--health-port` (ExecStartPost con curl a `/health`), `--out <archivo>` (sin root) |
| Parada ordenada | ✅ `SIGTERM`/`SIGINT` → cierra HTTP + scheduler + store (libera `hub.lock`) y sale con código 0 |
| Lock | ✅ un solo dueño; si el pid del lock está muerto, se reclama solo (reiniciar tras un crash es seguro) |
| `/health` | ✅ `GET /health`: `SELECT 1` + versión + uptime + stats MCP, sin token (chequeo barato para `ExecStartPost` y monitores) |

### Decisión que hay que tomar primero

**Dónde vive Node**: si la máquina **no** tiene Node del sistema
(`/usr/bin/node` no existe) y el único Node está en el home del usuario
(p. ej. `~/.local/node/bin/node`), eso condiciona el modelo de servicio:

| Modelo | Cuándo | Requisito |
|---|---|---|
| **A. Servicio de usuario** (`systemctl --user`) | Un solo humano, un solo host, uso personal multi-agente. **Recomendado** si el único Node vive en el home: no hay que instalar Node del sistema. | `loginctl enable-linger` para que arranque sin sesión abierta |
| **B. Servicio de sistema** (`/etc/systemd/system`, usuario dedicado `amh`) | Varios usuarios/hosts consumen el hub, o querés que no dependa de una cuenta humana. | **Instalar Node del sistema** (`/usr/local/bin/node`, LTS) y `npm i -g` con ese npm |

El resto del documento cubre **A** completo y **B** con sus diferencias.

---

## 1. Instalación

### 1.A Servicio de usuario (recomendado para uso personal)

```sh
# 1. Paquete global desde npm (versión latest; o fijar una con @<versión>).
#    Alternativa con versión fijada desde el repo (ver §0.1):
#    git clone … ~/amh-src && cd ~/amh-src && git checkout <tag> &&
#    npm ci && npm run build && npm pack && npm install -g ./…-*.tgz
npm i -g agent-memory-hub-engine
amh --version            # debe imprimir la versión instalada

# 2. Data dir + migraciones + config por defecto + modelo cacheado
amh init                 # default: ~/.local/share/agent-memory-hub

# 3. Config mínima de producción: bind, token, providers, schedule
amh config set server  '{"host":"127.0.0.1","port":8787,"token":"'"$(openssl rand -hex 24)"'"}'
amh config set curator   '{"url":"http://127.0.0.1:11434/v1","model":"qwen35b","timeout_ms":1800000}'
amh config set decision  '{"provider":"typesafe","url":"http://127.0.0.1:8080","model":"jev-latest"}'
amh config set schedule  '{"cron":"0 3 * * *","enabled":true}'

# 4. Verificación previa al servicio
amh doctor
```

Nota de instalación: npm ≥ 11.19 bloquea install scripts por defecto y
avisa por `onnxruntime-node` / `protobufjs`. **No es fatal**: los
binarios CPU de `onnxruntime-node` vienen dentro del paquete (verificado
con `require('onnxruntime-node')` después de una instalación con scripts
bloqueados); el script solo descarga providers opcionales (CUDA/TensorRT).
Si querés silenciar el aviso: `npm i -g … --allow-scripts=onnxruntime-node,protobufjs`.

Sin salida a internet, el modelo se pre-siembra copiando `<dataDir>/models`
(~130 MB) antes de `init`; verificado que `init` completa offline con el
modelo presente.

Reglas de bind que impone `resolveUiBind` (`src/config.ts`):

- **sin auth (ni token ni clave del operador) ⇒ el bind se fuerza a
  `127.0.0.1`** aunque pongas `0.0.0.0`;
- con auth (token `server.token` **o** clave asignada en `/ui/setup`)
  podés exponer a la LAN / Tailscale (`host: "0.0.0.0"`, editable en
  `/ui/config?tab=acceso`), y entonces conviene agregar las allowlists
  Host/Origin si entrás por un hostname propio:
  `amh config set server '{"host":"0.0.0.0","token":"…","allowed_hosts":["hub.local"]}'`.
  Con bind expuesto, `/mcp` exige token MCP aunque no haya ninguno
  (generalos en `/ui/config?tab=acceso`); la clave del operador solo
  protege la UI.
- para un proxy/TLS propio, `AMH_ALLOWED_HOSTS` / `AMH_ALLOWED_ORIGINS`
  (coma-separadas) se leen del entorno al arrancar.

### 1.B Servicio de sistema (usuario dedicado)

```sh
# 0. Node del sistema (si la máquina no lo tiene en /usr/bin):
#    instalación LTS por tarball o nodesource; verificar:
/usr/local/bin/node --version    # >= 22.9
/usr/local/bin/npm --version

# 1. Usuario de servicio sin login
sudo useradd --system --home-dir /var/lib/agent-memory-hub \
     --shell /usr/sbin/nologin amh

# 2. Paquete global con el npm del sistema (desde npm, o del tarball
#    compilado del repo si hace falta una versión no publicada)
sudo /usr/local/bin/npm install -g agent-memory-hub-engine
sudo -u amh /usr/local/bin/amh --version

# 3. Init con el data dir de sistema (requiere egress para el modelo)
sudo -u amh /usr/local/bin/amh init --data-dir /var/lib/agent-memory-hub

# 4. Misma config que 1.A, pero con --data-dir
sudo -u amh /usr/local/bin/amh config set server '{"host":"0.0.0.0","port":8787,"token":"…","allowed_hosts":["hub.local"]}'
```

Si el host de producción **no tiene salida a internet**, el modelo hay que
pre-sembrarlo: copiar `<dataDir>/models` (~130 MB) desde una máquina que
sí lo descargó. `init` avisa pero no falla si no puede bajarlo; el primer
embed lo volvería a intentar.

---

## 2. Servicio

### 2.A Unit de usuario

Se genera con el propio CLI (no inventar el archivo a mano):

```sh
amh install-service            # escribe ~/.config/systemd/user/agent-memory-hub.service
systemctl --user daemon-reload
systemctl --user enable --now agent-memory-hub

# Que arranque sin tener la sesión abierta:
loginctl enable-linger "$USER"

systemctl --user status agent-memory-hub
curl -fsS http://127.0.0.1:8787/ui -o /dev/null && echo UI-OK
```

Unit resultante (`src/systemd.ts`):

```ini
[Unit]
Description=Agent Memory Hub Engine (MCP + UI)
After=network.target

[Service]
Type=simple
ExecStart=<node> <prefix>/lib/node_modules/agent-memory-hub-engine/dist/cli.js start --data-dir <dataDir>
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
```

`Restart=always` (y no `on-failure`) porque un `process.exit(0)` no se
reinicia con `on-failure` y el hub quedaría muerto.

**Recomendado ajustar** (hoy no lo genera en la unit de usuario): `MemoryMax`,
porque el pico medido es **976 MB** (RSS 790 MB con el modelo cargado):

```sh
systemctl --user edit agent-memory-hub   # override sin tocar el unit
```
```ini
[Service]
Restart=always
MemoryHigh=1200M
MemoryMax=1536M
TimeoutStopSec=30
```

### 2.B Unit de sistema

También la genera el CLI (con `--system`), así no se desincroniza del binario:

```sh
sudo node "$(which amh)" install-service --system \
  --data-dir /var/lib/agent-memory-hub \
  --user-name amh --group amh \
  --memory-max 1536M \
  --health-port 8787

# El usuario del servicio y su data dir:
sudo useradd --system --home-dir /var/lib/agent-memory-hub \
     --shell /usr/sbin/nologin amh        # si no existe
sudo install -d -o amh -g amh -m 0750 /var/lib/agent-memory-hub

sudo systemctl daemon-reload
sudo systemctl enable --now agent-memory-hub
sudo systemctl status agent-memory-hub
curl -fsS http://127.0.0.1:8787/health
```

Sin root, `--system` se niega a escribir: generá la unit con `--out <archivo>`
y movela vos (o corré el comando con `sudo`).

Unit resultante:

```ini
[Unit]
Description=Agent Memory Hub Engine (MCP + UI)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=amh
Group=amh
ExecStart=<node> <prefix>/lib/node_modules/agent-memory-hub-engine/dist/cli.js start --data-dir /var/lib/agent-memory-hub
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
MemoryMax=1536M
ExecStartPost=/bin/sh -c 'curl -fsS http://127.0.0.1:8787/health >/dev/null'

[Install]
WantedBy=multi-user.target
```

`ExecStartPost` (con `--health-port`) hace que el arranque falle si `/health`
no responde: systemd reintenta en vez de dejar un servicio "activo" que no
sirve. Si preferís crash-loop protection explícita, agregá
`StartLimitIntervalSec=60` / `StartLimitBurst=3` con `systemctl edit`.

## 3. Operación (runbook)

| Tarea | Comando |
|---|---|
| Estado | `systemctl [--user] status agent-memory-hub` |
| Logs | `journalctl [--user] -u agent-memory-hub -f` (el hub loguea a stdout; journald rota) |
| Reiniciar | `systemctl [--user] restart agent-memory-hub` |
| Salud | `curl -fsS http://127.0.0.1:8787/health` (barato, sin token; §4.A) |
| Corrida manual del curador | `amh curate --tareas destilar,reconciliar --timeout-ms 1800000` |
| Backup | **con el servicio parado** (PGlite admite un solo dueño): `systemctl stop … && amh backup --out /var/backups/amh-$(date +%F).tar.gz && systemctl start …` |
| Restore | `systemctl stop … && amh restore --from <backup> && systemctl start …` (`--force` mueve el data dir viejo a un lado) |
| Diagnóstico read-only | `amh doctor --no-migrate` |

Semántica que ya está resuelta en el código (no hay que hacer nada):

- **Parada ordenada**: `SIGTERM` cierra HTTP, scheduler y store → libera
  `hub.lock`. `systemctl stop` es limpio.
- **Crash**: el lock queda huérfano pero se reclama solo si el pid está
  muerto; los jobs que quedaron `running` se marcan `failed` en el
  siguiente arranque.
- **Migraciones**: corren en cada `openStore` (o sea, al arrancar). Un
  `CREATE INDEX` no bloqueante-pero-lento (007) retrasa el arranque en
  data dirs grandes: hacer el upgrade en ventana.

### Upgrade / rollback

```sh
# upgrade (desde npm, versión fijada; o el tarball correspondiente del repo)
systemctl [--user] stop agent-memory-hub
npm i -g agent-memory-hub-engine@<nueva>
systemctl [--user] start agent-memory-hub
journalctl [--user] -u agent-memory-hub -n 50     # ver "Hub listo", bind, schedule

# rollback
systemctl [--user] stop agent-memory-hub
npm i -g agent-memory-hub-engine@<anterior>    # o: npm i -g ./…-<anterior>.tgz
systemctl [--user] start agent-memory-hub
```

El rollback de 0.2.1 → 0.2.0 es seguro: la migración 007 solo agrega
índices y `migrate()` ignora filas de `schema_migrations` cuyo `.sql` ya
no está en disco. Nunca compilar sobre un servicio corriendo: `stop` →
`install` → `start`.

---

## 4. Operación: health, backup y diagnóstico

Las cinco brechas que tenía esta doc ya están en el código.

### 4.A `GET /health`

Chequeo barato (`SELECT 1` + versión + uptime), **sin token**: lo llama un
monitor externo o el `ExecStartPost` de la unit, que no tienen credenciales.
Sí pasa por la allowlist de `Host` (DNS rebinding) y no expone nada de la
memoria.

```sh
curl -fsS http://127.0.0.1:8787/health
# {"ok":true,"status":"ok","version":"0.3.0","uptime_s":42,"db":"ok",
#  "mcp":{"ever_connected":true,"active_sessions":2}}
```

`503` + `"status":"degraded"` si la base no responde: sirve para alertar.

### 4.B `amh backup` / `amh restore`

Snapshot consistente vía PGlite (`dumpDataDir`/`loadDataDir`), no un `tar`
casero: el tar de un directorio de Postgres abierto puede llevarse páginas a
medio escribir. **Requiere el servicio parado** (el data dir es de un solo
dueño); el CLI lo detecta y te lo dice.

```sh
sudo systemctl stop agent-memory-hub
amh backup --out /var/backups/amh-$(date +%F).tar.gz
sudo systemctl start agent-memory-hub
```

Medido en el data dir real (3.700 raws, 42 records): **154 MB y 10 s**, y el
restore **4 s** con conteos idénticos.

Qué incluye: la base, `archive/` (la **única** copia del texto de los raws
archivados) y `models/` (el modelo cacheado, ~130 MB; es un cache, si falta se
re-descarga). Al lado queda un manifiesto `<backup>.json` con sha256,
migraciones y conteos.

Restaurar:

```sh
sudo systemctl stop agent-memory-hub
amh restore --from /var/backups/amh-2026-12-09.tar.gz
# si el data dir tiene contenido: --force lo mueve a <dir>.bak-<fecha>
sudo systemctl start agent-memory-hub
```

Nada se borra: `--force` renombra el data dir anterior. Un backup cuyo sha256
no coincide con su manifiesto se rechaza.

### 4.D Cambiar de modelo de embeddings (`amh reindex`)

Cambiar de modelo no es cambiar una clave: la dimensión vive en el esquema y
los índices HNSW la asumen. `amh reindex` hace todo en orden, **idempotente y
reanudable** (un corte deja filas en NULL y la próxima corrida continúa):

```sh
sudo systemctl stop agent-memory-hub
amh reindex --model bge-m3 --dry-run     # ¿qué haría?
amh reindex --model bge-m3               # DDL + re-embebido + sellado
sudo systemctl start agent-memory-hub
```

**Memoria y tiempo** (medido en la máquina de desarrollo, CPU, corpus real de
3.714 raws con p50 3.709 caracteres):

| modelo | RSS pico | por raw | corpus de 3.714 raws |
|---|---|---|---|
| MiniLM 384d | ~600 MB | ~0,12 s | **~8 min** |
| bge-m3 1024d | **1,8 GB** | **4,35 s** | **~4,5 h** |

El costo de bge-m3 no es la búsqueda (226 ms): es la **ingesta**. Afecta al
reindex inicial y a la ingesta incremental (un día de sesiones ≈ 50 raws ≈
3,6 min en vez de 6 s). Es el precio de +6,1 puntos de R@5 y +10,4 de R@1 en
el corpus en español.

Para máquinas compartidas, cortá en tandas con `--limit` y lote chico: cada
corrida continúa donde quedó.

```sh
for i in $(seq 1 10); do amh reindex --model bge-m3 --batch 4 --limit 400; done
```

**Texto largo**: embeber un raw de 6.000 caracteres en UN vector pierde
información por definición. El provider parte el texto en hasta **4 ventanas
contiguas** (cubren todo, sin huecos) y promedia los vectores, renormalizando.
Cuesta ~4× más que truncar, pero no descarta evidencia. Los records no se ven
afectados: p50 76 caracteres, máximo 269.

### 4.C `amh doctor --no-migrate`

Diagnóstico de **solo lectura**: no aplica migraciones pendientes, las
reporta y sale con código 1. Es el modo para un chequeo en producción.

```sh
amh doctor --no-migrate
```

---

## 5. Separación de ambientes: desarrollo + producción en la misma máquina

Las dos instancias comparten los **defaults** (data dir
`~/.local/share/agent-memory-hub` + puerto `8787`), así que levantarlas sin
aislar choca: el `hub.lock` es de **dueño único** (un segundo hub no abre el
mismo data dir) y el puerto no bindea dos veces. Además la receta de §1.A hace
`amh init` sobre el default —o sea que producción "de entrada" pisaría el data
dir de desarrollo.

**El aislamiento** — producción se queda con los defaults; desarrollo se muda:

| | Desarrollo (repo) | Producción (npm) |
|---|---|---|
| Código | `dist/` del repo | `npm i -g agent-memory-hub-engine` → `amh` |
| Data dir | `~/.local/share/agent-memory-hub-dev` | `~/.local/share/agent-memory-hub` (default) |
| Puerto | `8788` | `8787` (ahí conectan los agentes) |
| Cómo corre | `AMH_DATA_DIR=… node dist/cli.js start` (a mano) | `amh` como servicio (§2) |

Producción conserva los defaults a propósito: los agentes conectan al puerto
canónico `8787` y `amh init`/el servicio (§1.A, §2) funcionan "de entrada", sin
flags. Desarrollo va etiquetado (`-dev`) + puerto raro → cero ambigüedad.

### 5.A `AMH_DATA_DIR`

Fija el data dir por defecto de **todos** los comandos (el default de
`--data-dir`), así no hay que pasarlo comando por comando:

```sh
export AMH_DATA_DIR=~/.local/share/agent-memory-hub-dev   # shell de dev
amh start          # → usa …-hub-dev + el puerto de ESA config (8788)
amh curate         # ídem
amh config set …   # ídem
```

- `--data-dir` explícito **gana** sobre la variable (útil para operar la otra
  instancia desde el mismo shell).
- Se lee al arrancar el proceso: cambiarla requiere re-abrir el CLI.
- Sin la variable, todo comando cae al default (producción).

### 5.B Estado actual (ya migrado)

El data dir de desarrollo se movió a `~/.local/share/agent-memory-hub-dev` y su
`server.port` quedó en `8788`. El default (`~/.local/share/agent-memory-hub`)
queda **libre** para que producción haga su `amh init` limpio (§1.A). Desarrollo
se lanza con `AMH_DATA_DIR` puesto (ver §5.A).

### 5.C Notas

- **Cache de modelos**: vive *dentro* del data dir (`<dataDir>/models`), así que
  cada instancia cachea su modelo. Para que producción no re-descargue, se
  pre-siembra copiando el cache (ver §1, "Sin salida a internet").
- **Servidores externos compartidos**: el servidor de embeddings (LiteLLM) y el
  LLM del curador son stateless — desarrollo y producción los comparten sin
  problema (tené en cuenta la carga compartida).
- **RAM**: cada hub pico ~976 MB (ver §2); dos instancias ≈ ~2 GB.
