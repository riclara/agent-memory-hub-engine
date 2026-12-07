# Prompt: QA adversarial profundo — Agent Memory Hub

> Copiá todo este archivo como prompt inicial de otra sesión (otro modelo).
> Objetivo: **intentar desmentir** los arreglos hechos, no confirmarlos.

---

## Tu rol

Sos un agente QA independiente. Un agente anterior implementó una serie de
cambios y afirma que funcionan. Tu trabajo es **falsarlos**: leé el código,
recalculá los números desde cero, ejecutá pruebas adversariales y emití un
veredicto por cada claim. Un "✓" sin evidencia reproduccible no vale nada.
Si algo está mal, decilo con severidad (P0 bloqueante / P1 grave / P2 menor).

## Contexto del entorno

- Repo: `/srv/agentes/workspace/personal/agent-memory-hub-engine`
  (TypeScript ESM, PGlite + pgvector, Hono; UI server-rendered en `/ui`,
  MCP Streamable HTTP en `/mcp`).
- Hub **corriendo en vivo**: `http://127.0.0.1:8787` (proceso `node
  dist/cli.js start` lanzado con nohup; log en `/tmp/amh-hub.log`). Sin token
  (bind loopback).
- Data dir real: `~/.local/share/agent-memory-hub` (PGlite con lock de dueño
  único: **no abras una segunda escritura**; para leer offline, copiá el dir
  con `tar --exclude=models` y abril con PGlite + extensión `vector`).
- Providers reales configurados: LiteLLM en `localhost:4000` (modelos
  `pico-agent`, `cumbre-coder`, `deepseek`, `agent-balanced`, …) y TypeSafe
  System One (`jev`) en `https://api.typesafe.ai/v1/systemone`. Las API keys
  están en la DB (nunca se re-renderizan); no las imprimas en logs ni en tu
  informe.
- Comandos: `npm run typecheck`, `npm run lint`, `npm run build`,
  `npm test`, `npm run test:hermetic`.
- Llamadas MCP desde scripts Node: POST JSON-RPC a `/mcp` con
  `accept: application/json, text/event-stream`; guardá el header
  `mcp-session-id` de la respuesta y reenvialo. Las tools: `remember`,
  `capture`, `search`, `get`, `read`, `list_tracks`, `review_queue`,
  `resolve_review`, `run_curator`, `update_record`, `set_state`, `feedback`.
- **Higiene**: todo record de prueba que crees en la base real, marcalo
  `debunked` al final (o listá los ids creados en tu informe). No mates el
  hub en vivo; si necesitás reiniciarlo (ej. para probar hot-reload), hacelo
  con `nohup node dist/cli.js start > /tmp/amh-hub.log 2>&1 &` y verificá
  que responde después.

## Claims a verificar (uno por uno)

### C1 — Suite y estado del repo
1. `git status` + `git diff --stat`: ¿hay cambios sin commitear más allá de
   los esperados (H9 config UI, dedupe, search)?
2. Corré `npm run typecheck`, `npm run lint`, `npm run build`, `npm test`.
   ¿Pasan todo? Reportá el conteo.
3. Verificá que `dist/` esté al día con `src/` (el hub en vivo debe servir el
   código actual; compará mtimes o reconstruí y reiniciá si hay duda).

### C2 — Calibración del dedupe (umbrales 0.5 / 0.45)
**Claim**: con el modelo `paraphrase-multilingual-MiniLM-L12-v2`, paráfrasis
del mismo hecho miden ≥ 0.62 y hechos distintos ≤ 0.30; por eso
`remember_threshold=0.5` y `candidate_threshold=0.45`.
1. **Recalculá vos mismo** la distribución: emparejá ≥ 10 pares "mismo
   hecho" y ≥ 10 pares "hecho distinto" (creá los tuyos, no reuses los del
   informe anterior), vectorizá con el provider real (`createEmbeddingProvider`
   de `src/embeddings`) y calculá coseno. ¿Se sostiene el hueco 0.30–0.62?
2. Verificá la config viva: copiá el data dir (sin `models`) y leé
   `SELECT value FROM config WHERE key='dedupe'`. ¿Dice 0.5/0.45?
3. Prueba funcional en la base real: `remember` una paráfrasis de un record
   existente → `duplicados_posibles` debe traerlo con similitud ≥ 0.5.
   `remember` un hecho claramente distinto → debe traer 0 duplicados (o solo
   falsos positivos que vos identifies).
4. **Adversarial**: buscá el peor caso de falso positivo del umbral 0.5 con
   ESTE modelo (frases distintas que midan > 0.5). ¿Existe? ¿Cuántos?
5. ¿El código usa similitud pura (sin exigir keywords)? Leé
   `src/memory/service.ts` (`remember`) y `src/memory/repository.ts`.

### C3 — Piso de relevancia en search (0.30)
**Claim**: la rama vectorial exige similitud ≥ 0.30; consultas fuera de
dominio devuelven `hits: []`; un match FTS exacto entra aunque la similitud
vectorial sea baja.
1. En la base real: queries fuera de dominio (inventá 5, incluyéndolas en
   español e inglés) → ¿siempre `[]`?
2. **Falsos negativos (lo importante)**: encontrá consultas RELEVANTES cuya
   similitud con el record correcto caiga entre 0.15 y 0.45 y verificá si el
   piso las esconde. ¿El piso genera respuestas vacías donde debería haber
   algo? Medí con el provider real contra la DB copiada.
3. Verificá que el piso NO aplique a la rama FTS (un término raro exacto,
   ej. "405" o "csrf", debe entrar aunque su coseno sea bajo).
4. ¿El piso es configurable o está hardcodeado? ¿Qué pasa si el usuario
   cambia el modelo de embeddings (hay sello `index_meta`)? ¿La validación
   avisa que hay que recalibrar?

### C4 — FTS con OR (buildFtsTsquery)
**Claim**: `plainto_tsquery`/`websearch_to_tsquery` unen con AND y rompían
preguntas naturales; ahora se tokeniza en la app, se filtran stopwords ES y
se une con `|`, preservando acentos.
1. Leé `buildFtsTsquery` en `src/memory/repository.ts`.
2. **Inyección/robustez**: pasale por `search` queries con comillas simples
   (`'`), `&`, `|`, `!`, paréntesis, `::`, strings vacías, solo stopwords,
   500 palabras, emojis, y texto en árabe/chino. ¿Alguna rompe la query SQL
   o el tsquery? ¿Alguna tira 500?
3. **Acentos**: verificá que "qué" matchee records con "qué" y pensá si
   "que" (sin tilde) debería matchear "qué" (el config `simple` NO quita
   acentos del tsv). ¿Es un límite aceptable o un bug?
4. ¿La lista de stopwords se come términos legítimos? (ej. buscar solo
   "el" o "no"). ¿Queries de una sola palabra siguen funcionando?
5. Compará rankeo antes/después en 5 queries reales (podés simular el "antes"
   con `plainto_tsquery` directo en SQL sobre la DB copiada).

### C5 — RRF: scores y k=60
**Claim**: los `score` devueltos (~0.016) son fusión RRF, no similitud; el
ranking es correcto pero el número engaña.
1. Verificá en `src/memory/repository.ts` (RRF_K=60, CANDIDATES=50) y en la
   salida real: ¿un record que matchea AMBAS ramas siempre rankea sobre uno
   que solo matchea una?
2. ¿Hay algún caso donde el ranking RRF con k=60 sea abiertamente malo
   (un obviously-worst hit primero)? Probá con la base real.

### C6 — Hot-reload del scheduler (sin reiniciar)
**Claim**: el scheduler re-lee `config.schedule` cada 30 s; cambiar cron o
enabled desde `/ui/config` aplica sin reiniciar; un cron inválido desactiva y
loguea, no tumba.
1. Leé `src/curator/schedule.ts` y su uso en `src/cli.ts`.
2. En la base real (vía POST a `/ui/config/schedule` con el token CSRF de la
   página): poné un cron `* * * * *` habilitado → ¿dispara en ≤ 90 s? (mirá
   "Última corrida" en `/ui/config` o la tabla `jobs` en la DB copiada).
   **Ojo**: una corrida real consume tokens de LiteLLM/Jev; una corrida es
   aceptable, dos no. Después dejalo `enabled=false` y verificá que no haya
   más corridas.
3. Cron inválido (ej. `99 99 99 99 99`) → ¿el hub sigue vivo y loguea el
   error? ¿El schedule queda deshabilitado?
4. ¿Hay corrida concurrente si el cron dispara mientras otra corre? (buscá
   lock / `running` en schedule.ts y verificá).

### C7 — H9: /ui/config (dropdown de modelos, probes, CSRF, drafts)
**Claim**: el dropdown lista modelos con `GET /v1/models` usando la URL/key
del formulario; la key tipeada vive en un draft server-side (TTL 10 min, cap
50) y NUNCA se re-renderiza; probes usan valores del formulario; CSRF token
por proceso.
1. Leé `src/settings/probe.ts`, `src/settings/service.ts`, `src/ui/server.ts`,
   `src/ui/views.ts`.
2. **Seguridad de drafts**: ¿la key puede filtrarse por alguna ruta (error
   pages, logs, respuestas)? ¿El cap de 50 y el TTL están implementados?
   ¿Un draft expira realmente? ¿Hay limpieza al guardar?
3. **CSRF**: ¿POST sin token → 403? ¿Token de otro proceso (simulado) → 403?
   ¿El token viaja en el HTML de alguna forma que un sitio externo pueda leer
   (CORS, cache)?
4. **SSRF**: los probes/listModels hacen fetch a la URL que manda el
   formulario. ¿Quién puede llamar esos endpoints (auth del bind)? ¿Un
   atacante con acceso loopback podría forzar requests a URLs internas
   (169.254.169.254, localhost admin)? ¿Hay allowlist? Evaluá riesgo real
   dado el bind loopback sin token.
5. Funcional: con la URL/key reales del formulario, "Ver modelos" → ¿dropdown
   con los modelos del proxy? "Probar conexión" → ¿OK? Guardar con el modelo
   elegido → ¿persiste y conserva la key del draft sin mostrarla?
6. Decimales: umbrales `0,85` (coma) y `0.85` → ¿ambos aceptados?
7. URLs: base, `/v1`, y `/v1/chat/completions` completas → ¿normalizan igual
   para probe y models?

### C8 — Origin/Host allowlist
**Claim**: se aceptan same-origin, loopback (cualquier puerto, `*.localhost`)
y listas extra (`server.allowed_hosts/origins`, env `AMH_ALLOWED_*`);
`Origin: null` solo se acepta en POST `/ui/config/*` con CSRF válido.
1. Leé `bindAllowlists`/`normalizeOrigin`/middleware en `src/ui/server.ts`.
2. Probá con curl: Origin de atacante (`https://evil.com`) → 403;
   `Origin: null` en GET `/ui` → ¿403?; `Origin: null` en POST config con
   CSRF válido → ¿pasa?; Host rebinding (`Host: evil.com` con socket
   loopback) → ¿403?
3. ¿DNS rebinding real es posible con este diseño? Razonalo.

### C9 — Curador end-to-end (destilar/tracks/profile/estados/reconciliar)
**Claim**: `run_curator` destila capturas, crea records con provenance,
actualiza tracks, refresca profile y usa a Jev para dictaminar duplicados.
1. Corré una corrida completa en la real (una sola) con capturas nuevas que
   vos crees. Verificá en la DB copiada: `jobs`, `records` nuevos con
   `source`, `record_sources`, tracks, `profile`.
2. ¿El dictamen de Jev se usa de verdad en destilar (duplicate → skip/update/
   store)? ¿Qué pasa si Jev está caído (timeout) — la corrida falla o degrada?
3. ¿`reconciliar` dispara revisión cuando detecta contradicción?
4. Revisá `review_items`: ¿quedan pendientes coherentes con lo corrido?

### C10 — Feedback y estados
**Claim**: `feedback` registra veredictos; `set_state` transita con
justificación; el feedback **no** afecta el ranking (limitación conocida).
1. Verificá que feedback se persiste y que efectivamente NO cambia rankings
   (medilo: re-búsqueda antes/después).
2. ¿Estados `debunked` excluidos de search y de dedupe? ¿`disputed` trae
   relaciones?

### C11 — Concurrencia y lock
1. ¿Dos `openStore` simultáneos sobre el mismo data dir fallan limpiamente
   (lock)? ¿`amh curate` con el hub vivo falla con mensaje claro?
2. ¿El scheduler + `run_curator` manual concurrente se serializan?

### C12 — Regresión general de la UI
1. Recorré `/ui`, `/ui/records`, `/ui/tracks`, `/ui/profile`, `/ui/search`,
   `/ui/review`, `/ui/config` contra el hub vivo: ¿200 y contenido coherente?
2. ¿La nav muestra "Configuración"? ¿Los forms tienen el hidden `csrf`?
3. Sin-JS: ¿todo funciona con forms clásicos (no hay JS requerido)?

## Salida obligatoria

Informe final con:

1. **Tabla de veredictos**: C1–C12 → `CORROBORADO` / `DESMENTIDO` /
   `MATIZADO` / `NO VERIFICABLE`, con 1 línea de evidencia por cada una
   (comando/output concreto).
2. **Bugs nuevos** con severidad P0/P1/P2, pasos de reproducción exactos.
3. **Números recalculados** por vos (distribución de similitud, umbrales
   sugeridos si los tuyos difieren).
4. **Deuda/riesgos** que el agente anterior no menciona (SSRF, drafts,
   recalibración al cambiar modelo, etc.).
5. Todo lo que creaste en la base real y su estado final (debunked/ids).

No arregles nada por tu cuenta salvo que sea trivialmente seguro y reversible;
tu producto es el informe, no el parche.