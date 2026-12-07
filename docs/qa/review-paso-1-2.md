# Review — Pasos 1 y 2 (con re‑review post‑ajuste)

- **Rama**: `fix/probe-ssrf` @ `dd2013c`
- **Cadena revisada**: `0e05944` (Paso 1) → `4818eb2` (F1/N1) → `443eb2e` (Paso 2) → `f8aa4c2` (B1) → `2ca09e4` (B2) → `c8a13e9` (F1 test) → `a88ffe8` (nits) → `dd2013c` (N2/N3)
- **Gates (re‑review)**: `typecheck` OK · `lint` OK · `build` OK · targeted `test/probe-ssrf.test.ts` + `test/h9-config-ui.test.ts` = **69/69** · `npm test` = **311/311**
- **Método**: lectura completa de los 5 commits del ajuste + repetición de los exploits originales (unit `assertProbeUrl`, `SettingsService` sobre PGlite temporal, `fetch` stubbeado).

---

## Resumen

| Paso | Estado | Detalle |
|---|---|---|
| **Paso 1** (P1‑1 + P2‑5 + F1/N1) | **APROBADO** | F1 y N1 aplicados; test de regresión de F1 agregado en `c8a13e9`; N2/N3 en `dd2013c` |
| **Paso 2** (P1‑2 key/URL + SSRF) | **APROBADO con residuales** | B1 y B2 resueltos y verificados; quedan 6 residuales P3/P2 (abajo) |

---

## Re‑review post‑ajuste: qué se verificó

### B1 — RESUELTO (`f8aa4c2`)

- `assertProbeUrl` ya no hace early‑return por allowlist: `hostAllowed` **solo** habilita privados (`isPrivateIPv4(ip) && !puedePrivado`), y los bloqueados (metadata/link‑local/CGNAT) se evalúan primero.
- `probeAllowedHosts()` ya **no** auto‑agrega los hosts de `curator.url`/`decision.url`; devuelve solo `server.probe_allowed_hosts`.
- Tests nuevos: `assertProbeUrl(metadata, [metadata])` rechaza; guardar `curator.url` de metadata y probar no llama a `fetch`; `10.0.0.5` sin allowlist rechaza y con allowlist permite.

**Exploits originales, repetidos ahora:**

```
assertProbeUrl("http://169.254.169.254", ["169.254.169.254"])  → RECHAZA ✅
assertProbeUrl("http://100.100.100.200", ["100.100.100.200"])  → RECHAZA ✅
assertProbeUrl("http://[::ffff:a9fe:a9fe]")                    → RECHAZA ✅
assertProbeUrl("http://2852039166") / "http://0xA9FEA9FE"      → RECHAZA ✅ (URL los normaliza a 169.254.169.254)

probeCurator (guardado = metadata)  → ok=false | fetch: 0 | "Destino rechazado: destino de probe bloqueado…"
probeCurator (guardado = loopback)  → ok=true  | fetch: 1 | "Bearer saved-key"   ← flujo legítimo intacto
```

### B2 — RESUELTO (`2ca09e4`)

- `probeDecision` valida con `assertProbeUrl` **antes** de construir el provider (endpoint normalizado con `systemOneUrl` para `jev`/`typesafe`/`systemone`; URL cruda para legacy).
- `ProviderCallOptions` gana `redirect` y `maxBytes`; `postJson` de `src/curator/providers.ts` los aplica (3xx con `manual` → `ToolError`; `readCapped` si hay `maxBytes`). Default de la curaduría intacto: `follow`, sin cap.
- `readCapped` movido a `src/http/read-capped.ts` (sin ciclo `probe ↔ providers`) y re‑exportado desde `probe.ts`.
- Tests nuevos: metadata/privado sin allowlist → fetch 0; privado con allowlist → fetch 1; 302 → un solo fetch.

**Exploits originales, repetidos ahora:**

```
probeDecision (10.0.0.5, sin allow)     → ok=false | fetch: 0
probeDecision (10.0.0.5, con allow)     → ok=true  | fetch: 1
probeDecision (169.254.169.254)         → ok=false | fetch: 0
```

### F1 — TEST AGREGADO (`c8a13e9`)

- `P2-5: el draft sobrevive si "Ver modelos" falla`: D1 → `/models` devuelve 500 → 400 con hidden `draft === d1`.

### Nits — APLICADOS

- **N1**: `expect(hidden).toBe(d1)` (`4818eb2`).
- **N2**: `renderWithError` recibe un thunk y no evalúa `draftForForm` si el error no es de validación (`dd2013c`).
- **N3**: comentario en `draftForForm` explicando el "vacío = conservar" (`dd2013c`).
- **Mensaje**: rechazo del guard → `Destino rechazado: …` en vez de "LLM inalcanzable" (`a88ffe8`).
- **Cap por bytes**: `readCapped` cuenta `byteLength` y decodifica al final; test con "é" (2 bytes) (`a88ffe8`).

---

## Residuales (para el otro agente)

> Nada de esto reabre B1/B2. Son mejoras de completitud, documentación o tests.

### R1 (P2) — IPv6 privado no se trata como privado

> **Estado: RESUELTO en `49dfa71`.** Se trata `fc00::/7` y `fec0::/10` como privados allowlistables (sin allowlist se rechazan; `fd00:ec2::254` sigue bloqueado siempre). Ver `docs/qa/review-paso-3.md`. El texto de abajo queda como historial.

`src/settings/probe.ts` L86 (`isPrivateIPv4`) y L133 (`checkIp`): las ULA `fc00::/7` y las site‑local `fec0::/10` **pasan** sin allowlist.

```
PASA   http://[fc00::1]/
PASA   http://[fd12::1]/
PASA   http://[fec0::1]/
RECHAZA http://[fe80::1]/  (link-local, correcto)
```

**Cambio**: agregar un `isPrivateIPv6(ip)` (`/^f[cd]/` para `fc00::/7`; `/^fe[c-f]/` para `fec0::/10`) y usarlo en la rama IPv6 de `checkIp` con `puedePrivado` (allowlistable, **no** bloqueado permanente). Tests en `test/probe-ssrf.test.ts`.

### R2 (P3) — TOCTOU de DNS

Ya está documentado en el comentario de `assertProbeUrl` (aceptado). Si se quiere cerrar: pinear la IP validada con un `undici.Agent` cuyo `connect.lookup` devuelva la IP ya chequeada (o conectar a la IP y mandar `Host`). No bloqueante.

### R3 (P3) — `readCapped` puede leer un chunk de más

`src/http/read-capped.ts` L18‑23: el loop corta cuando `bytesRead >= max`, pero el último `reader.read()` puede aportar hasta un chunk completo (acota el retorno con `slice`, no la lectura). Opcional: recortar el último chunk a `max - bytesRead` antes de `merged.set`.

### R4 (P3) — Allowlist no matchea IPv4 mapeada

`http://[::ffff:10.0.0.5]` con `probe_allowed_hosts=["10.0.0.5"]` se rechaza (el host “permitido” es la forma mapeada). Mejor comparar la IPv4 subyacente contra el allowlist en `checkIp` (pasar también el conjunto). Test nuevo.

### R5 (P3) — F1 cubre un solo camino de error

El test cubre `!lookup.result.ok` (L711‑720). El `catch` de validación (L748‑757) tiene el mismo `draft: draftForForm(b)` pero sin test propio. Agregar un caso (URL inválida) o extraer un helper común para ambos.

### R6 (P2, docs/ops) — Nota de release del cambio de comportamiento

Un LLM legítimo en `10/8`, `172.16/12` o `192.168/16` **ya no se puede probar** hasta agregarlo a `server.probe_allowed_hosts` (CLI/DB, no UI). `docs/schema.md` y `docs/ui-spec.md` ya lo dicen, pero conviene una línea en el README/CHANGELOG de release para que no sorprenda en el deploy.

### R7 (P3, opcional) — Validar `probe_allowed_hosts` contra rangos bloqueados

`validateServerValue` solo exige strings no vacíos. Hoy es inofensivo (los bloqueados ganan), pero rechazar entradas de metadata/link‑local en la validación es defensa en profundidad y evita configuraciones confusas.

---

## Criterios de aceptación (re‑review)

- [x] `assertProbeUrl(metadata, [metadata])` rechaza.
- [x] Guardar `curator.url`/`decision.url` de metadata y probar → `fetch` no llamado, sin `Authorization`.
- [x] URL privada sin `probe_allowed_hosts` → rechazo; con el host en la lista → permitido.
- [x] `POST /ui/config/decision/test` a metadata/privado → `ok:false`, `fetch` no llamado; 302 no seguido.
- [x] Flujo legítimo intacto: URL guardada (loopback/pública) sin key → 200 y `Bearer saved`; key tipeada → funciona.
- [x] Gates: `typecheck`, `lint`, `build`, `npm test` 311/311.

## Commits del ajuste

```
f8aa4c2 fix(settings): los rangos bloqueados ganan a la allowlist y no se auto-permiten hosts guardados (B1)
2ca09e4 fix(settings): guard SSRF + redirect/cap en el probe del decision provider (B2)
c8a13e9 test(ui): regresión del draft en errores de Ver modelos (F1)
a88ffe8 chore(settings): distinguir Destino rechazado y cap por bytes (nits)
dd2013c chore(ui): nits N2/N3 del draft (thunk en renderWithError, comentario en draftForForm)
```
