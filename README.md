# Agent Memory Hub Engine

Hub de memoria a largo plazo para agentes. Un servicio que corre como
proceso único (MCP por Streamable HTTP + interfaz web) con **Postgres
embebido (PGlite + pgvector)** y **embeddings in-process** — cero Docker,
cero bases de datos gestionadas.

Diseño basado en [NapMem](https://arxiv.org/abs/2607.05794)
(navegación sobre pirámide de memoria) y el concepto
[Knowledge Engine](https://hex.tech/blog/knowledge-engine/)
(estados epistémicos + curador programado + cola de revisión).
Docs completos en [`docs/`](docs/).

- **Por qué existe y qué resuelve** → [`docs/proposito.md`](docs/proposito.md)
- **Mapa de componentes, diagramas y guía de depuración** → [`docs/arquitectura.md`](docs/arquitectura.md)
- **Competencia (relevamiento dic 2026) y por qué este hub** → [`docs/competencia.md`](docs/competencia.md)

## Características

- **Pirámide de 4 capas**: raw entries → records tipados → topic
  tracks → profile.
- **Retrieval híbrido**: pgvector + FTS combinados con RRF.
- **Estados epistémicos** por record: `learning`, `backed`, `verified`,
  `disputed`, `debunked` — nunca se borra, el conocimiento disputado
  se muestra con las dos caras.
- **Curador en background** (schedule o manual): destila, reconcilia y
  actualiza tracks/profile usando un LLM externo OpenAI-compatible
  (Qwen/DeepSeek) + decisiones tipadas (Jev) con umbrales de confianza.
  Cron **aparte** para las tareas narrativas (baratas, gateadas por
  novedad), cancelación cooperativa y trabajo en background visible en
  la UI (banner «Última corrida» + indicadores de ingesta/vectorización).
- **Interfaz web** para navegar las memorias como MD y **configurar los
  modelos y el horario del curador** desde `/ui/config` (URL, modelo,
  API key opcional, umbrales y cron), sin reiniciar el hub.
- **Cambios de embeddings sin reiniciar**: el provider se resuelve de la
  config en cada uso (local↔HTTP, URL o modelo). Con el hub vacío (primera
  puesta en marcha) elegir el modelo se aplica al instante y la ingesta
  automática queda en pausa hasta que elijas; con datos, el cambio queda
  pendiente hasta `amh reindex` (nunca se mezclan vectores de dos modelos).
- **Seguridad**: clave del operador con sesiones (hash scrypt, TTL
  deslizante), tokens MCP múltiples por agente (revocables sin reiniciar),
  bind LAN/Tailscale y protección anti-DNS-rebinding.

## Instalación

> **Distribución:** el paquete es **`agent-memory-hub-engine`** (el nombre
> `agent-memory-hub` en npm pertenece a otro autor; no lo uses). Está
> publicado en npm, así que la instalación es una línea. El comando es
> `amh`.

**¿Primera vez?** Seguí [`docs/onboarding.md`](docs/onboarding.md): va de cero
hasta una memoria creada y recuperable, con la salida esperada de cada paso.

```sh
npm i -g agent-memory-hub-engine

# crea data dir, aplica migraciones y cachea el modelo de embeddings
# (default: bge-m3, ~560 MB, se baja una vez). Para elegir otro modelo
# al instalar (antes de la primera ingesta):
amh init
# amh init --model paraphrase-multilingual-MiniLM-L12-v2

amh start     # arranca el hub (UI en /ui, MCP en /mcp)
# corrida manual del curador; --timeout-ms sobreescribe
# config.curator.timeout_ms para ESTA corrida (0 = sin timeout):
amh curate --tareas destilar,reconciliar --timeout-ms 60000
amh doctor    # diagnostica todo
```

Para instalar una versión **no publicada** (o desarrollar): desde el repo,
`git clone … && npm ci && npm run build && npm pack` e instalá el tarball
resultante (detallado en [`docs/onboarding.md`](docs/onboarding.md) §2).

Requiere Node >= 22.9 (`npm run dev` usa `--env-file-if-exists`; probado en
la LTS vigente). Para desarrollo con data dir aislado de producción: 
`cp .env.example .env` (ahí va, p. ej., `AMH_DATA_DIR=.data`).

La captura automática de transcripts (sin hooks, leyendo los `.jsonl` que
el agente ya escribe) **corre sola al arrancar**; el diseño y la política
de retención están en [`docs/ingesta.md`](docs/ingesta.md).

Para dejarlo **como servicio** (instalación de producción, systemd,
upgrade/rollback, backup): ver [`docs/produccion.md`](docs/produccion.md).

Un solo proceso (`amh start`) sirve dos superficies bajo `config.server`
(host/puerto/token, default `127.0.0.1:8787`):

- **`/mcp`** — transporte **MCP Streamable HTTP** con las 12 herramientas
  del contrato (`capture`, `remember`, `search`, `get`, `feedback`, …).
  `tools/list` publica el `inputSchema` completo (tipos, enums y
  `required`), y cualquier error de input vuelve como
  `{ error: { code: "validation", message } }`. Auth bearer: el token
  maestro (`config.server.token`) **o cualquiera de los tokens MCP**
  creados en `/ui/config?tab=acceso` (`config.server.mcp_tokens`, uno por
  agente, revocables sin reiniciar). Los clientes MCP envían
  `Authorization: Bearer <token>`. `config.server.maxSessions` (opcional,
  default 100) limita las sesiones concurrentes.
- **`/ui`** — **interfaz web**: navegar records, raws, topic tracks,
  profile, búsqueda híbrida y cola de revisión. `/ui/config` es la única
  superficie de escritura: modelos del curador (LLM OpenAI-compatible +
  decision provider, con `api_key` opcional y botón "Probar conexión"),
  horario (cron + enabled) y **Acceso** (clave del operador, duración de
  sesión, tokens MCP y bind).
  Los cambios de schedule se re-leen cada 30 s, sin reiniciar.

**Seguridad de la UI (clave del operador)**: la primera vez que se abre la
UI se muestra una pantalla de alta (`/ui/setup`) para asignar una clave
(mín. 8 caracteres, guardada como hash scrypt en la base; no hay
recuperación si se olvida). Después, cada acceso abre una **sesión**
(cookie HttpOnly con TTL deslizante, default 24 h, configurable); cuando
vence —o al cerrar el navegador o pulsar «Cerrar sesión»— la próxima
request vuelve a pedir la clave (`/ui/login`). Cambiar la clave cierra
todas las sesiones. El token maestro (`server.token`) sigue funcionando
como credencial legacy (bearer/cookie/`?token=`).

**Exposición en LAN / Tailscale**: el bind se configura en
`/ui/config?tab=acceso` (o `config.server.host/port`, requiere reiniciar).
`0.0.0.0` escucha en todas las interfaces (intranet, Tailscale); al
arrancar, el hub imprime las URLs alcanzables de cada interfaz.
**Sin auth (ni clave ni token), el bind se fuerza a `127.0.0.1`**
(loopback): ni `/ui` ni `/mcp` quedan expuestos en la red sin
autenticación. Con auth se respeta el host configurado, y un bind
expuesto exige credencial en `/mcp` aunque no haya tokens (la clave
protege la UI; los agentes necesitan su token MCP).

**Protección anti-DNS-rebinding**: `/mcp` y `/ui` validan `Host`/`Origin`
contra allowlists derivadas del bind resuelto (host configurado +
variantes loopback; IPv6 entre corchetes, como lo envía node http).
Un `Host` no listado o un `Origin` remoto ajeno reciben `403`; los
clientes no-browser (sin `Origin`) pasan. Un `Origin: null` (iframe
sandbox, webview, `file://`) se acepta solo en los POST de `/ui/config`,
que exigen un token CSRF embebido en el formulario. Para proxies/túneles se acepta
un `Origin` same-origin (mismo authority que el `Host`) o loopback en
cualquier puerto; si entrás por un hostname/TLS propio, agregá el origen
a `server.allowed_origins` (o `AMH_ALLOWED_ORIGINS=...` al arrancar).
Bind **wildcard** (`0.0.0.0`/`::`) con auth (token o clave): no hay
chequeo implícito de `Host`/`Origin` (enumerar los hosts LAN/Tailscale de
los clientes es frágil) — la protección es la auth bearer, que un rebinding
no puede forjar. Sin auth el bind se fuerza a loopback.

**Límites de la v1 (fase 2)**: sin TLS ni CORS (D2) — exponer en LAN exige
clave o token, y para cifrado conviene un proxy inverso delante (declará
su `Origin` en `server.allowed_origins`). `npm install`
ejecuta scripts de postinst de `onnxruntime-node` y `protobufjs`
(necesarios para transformers.js); si tu entorno restringe
`allowScripts`, habilita únicamente esos dos paquetes. El transporte
**stdio** de D2 queda como opción local/dev **no implementada** (el
transporte principal y único en v1 es Streamable HTTP).

### Core como servicio (systemd)

```sh
amh install-service   # genera ~/.config/systemd/user/agent-memory-hub.service
systemctl --user daemon-reload
systemctl --user enable --now agent-memory-hub
```

Para un servicio **de sistema** (corre como usuario dedicado del host):
`amh install-service --system` (opcionalmente `--memory-max 512M` y
`--health-port 8787`, que agrega un `ExecStartPost` con `curl` a `GET
/health` — endpoint barato sin token para monitores). Detalle completo,
override recomendado, backup y upgrade/rollback en
[`docs/produccion.md`](docs/produccion.md).

### Conectar un cliente MCP

Cualquier cliente MCP Streamable HTTP apunta a `http://<host>:<puerto>/mcp`
con el bearer token. La identidad del agente es el `clientInfo.name` que
declara el cliente (se usa para `creado_por` y la auditoría; si no se
identifica, `anonymous`).

## Desarrollo

```sh
npm install
npm run dev -- init --data-dir .data   # inicializar en dev
npm run dev -- start --data-dir .data
npm test                               # suite completa (h2/h3 usan el
                                       # modelo real; primera corrida
                                       # descarga el modelo; incluye el
                                       # test de empaquetado real de ~25 s)
npm run test:hermetic                  # solo tests sin red ni modelo
                                       # (fake embeddings); es lo que corre
                                       # CI
npm run typecheck                      # tsc src + test
npm run lint                           # eslint
```

Cómo escribir tests nuevos (openTestStore, fake embeddings, modelo real
compartido): ver [docs/tests.md](docs/tests.md).

## Estado

Fase inicial **cerrada (H1–H8)** más **H9** (configuración de modelos y
schedule desde la UI), el **endurecimiento de seguridad** (clave del
operador con sesiones, tokens MCP por agente, bind LAN/Tailscale) y la
capa de **operación en background** (horario narrativo del curador,
indicadores de ingesta/vectorización en vivo). Ver
[`docs/plan.md`](docs/plan.md) para el plan por hitos y
[`docs/diseno.md`](docs/diseno.md) para las decisiones (D1–D14).

## Licencia

MIT — ver [LICENSE](LICENSE).