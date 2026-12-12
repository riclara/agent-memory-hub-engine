# Review — Paso 3 (P2 de código) + residual R1

- **Rama**: `fix/p2-curator-ui` @ `2f259ef` (base `49dfa71`)
- **Commits revisados**: `49dfa71` (R1) · `e7f93f2` (P2‑1) · `21ebdb0` (P2‑3) · `8b3c364` (P2‑4) · `21e355a` (P2‑9/P2‑7) · `2f259ef` (P2‑2)
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · targeted (`probe-ssrf` + `h4-hermetic` + `h6` + `h9`) = **150/150** · `npm test` = **320/320**
- **Método**: lectura de cada diff + **TDD invertido** (revertir el fix y confirmar que el test nuevo falla) + repetición de los checks de red del review anterior.

---

## Veredicto

**APROBADO.** Los 5 fixes del Paso 3 y el residual R1 están implementados como se pidió, con tests que reproducen el bug (fallan sin el fix). No hay regresiones en los gates.

Pendientes del review anterior: **R2–R7** (ninguno bloqueante; detalle abajo).

---

## TDD invertido (test falla sin el fix)

| Fix | Archivo reverido | Resultado sin fix |
|---|---|---|
| P2‑9 stopword-only | `src/memory/service.ts` @ `49dfa71` | **FAIL** `P2-9: query stopword-only devuelve []` |
| P2‑7 desempate | `src/memory/repository.ts` @ `8b3c364` | **FAIL** `P2-7: empate RRF → orden determinista` |
| P2‑1 tracks | `src/curator/pipeline.ts` @ `49dfa71` | **FAIL** `3 propuestas con el mismo id → tracks_actualizados === 1` |
| P2‑3 log-once | `src/curator/schedule.ts` @ `21ebdb0^` | **FAIL** `cron inválido loguea una sola vez` |
| P2‑4 no-store | `src/ui/server.ts` @ `21ebdb0` | **FAIL** `las páginas HTML llevan Cache-Control: no-store` |
| P2‑2 default 0.45 | `src/curator/service.ts` + `src/config.ts` @ `2f259ef^` | **FAIL** `fallback es el default real (0.45)` |
| R1 IPv6 ULA | `src/settings/probe.ts` @ `b0692ce` | **FAIL** `IPv6 ULA fc00::/7 y site-local fec0::/10` |

---

## Detalle por fix

### R1 — IPv6 ULA/site‑local (`49dfa71`)

- `checkIp` rama IPv6: `fc00::/7` (`(first & 0xfe00) === 0xfc00`) y `fec0::/10` (`(first & 0xffc0) === 0xfec0`) exigen allowlist (`puedePrivado`), igual que los privados IPv4.
- `fd00:ec2::254` (metadata AWS) se sigue rechazando **siempre**, antes de la rama ULA, con o sin allowlist.
- Verificado:

```
RECHAZA http://[fc00::1]/   → privado sin allowlist
RECHAZA http://[fd12::1]/   → privado sin allowlist
RECHAZA http://[fec0::1]/   → privado sin allowlist
PASA    http://[fd12::1]/ con ["fd12::1"]
RECHAZA http://[fe80::1]/   → link-local (sin cambios)
RECHAZA http://[::ffff:10.0.0.5]/ → privado mapeado (sin cambios)
```

- Nit: `parseInt(ip.split(":")[0], 16)` cubre las formas comprimidas que normaliza `new URL`; IPv6 global/multicast sigue permitido (fuera del alcance de R1).

### P2‑1 — Dedupe de propuestas de tracks (`e7f93f2`)

- `Map<id, TrackProposal>`: gana la última propuesta; `actualizaciones` ya no repite ids; `tracks_actualizados` no se infla. Los ids inexistentes siguen ignorándose sin contar. *(v0.4.3: `TrackProposal` y `consolidateTracks` eliminados — reemplazados por `groundTracks`, dedupe por dictamen localizado; ver `docs/curator.md` § Tracks.)*
- Test: 3 propuestas al mismo id → `tracks_actualizados === 1` y `narrative === "n3"` (última).

### P2‑2 — Fallback `candidate_threshold` (`2f259ef`)

- `DEFAULT_DEDUPE` en `src/config.ts` (única fuente) y `buildCuratorDeps` usa `DEFAULT_DEDUPE.candidate_threshold` (0.45) en vez del 0.85 hardcodeado.
- Test: borra `config.dedupe` → `deps.candidateThreshold === 0.45`.

### P2‑3 — Log-once del scheduler (`21ebdb0`)

- `lastLogged` + `logOnce(msg)`; se resetea cuando `apply` tiene éxito, así un error nuevo con el mismo mensaje se vuelve a loguear.
- Test: 3 ticks inválidos → 1 log; config válida → reset; vuelve a romperse → 2.º log.

### P2‑4 — `Cache-Control: no-store` (`8b3c364`)

- Agregado a `SECURITY_HEADERS`, aplicado a todas las respuestas de la UI (incluye 303 y páginas de error).
- Test: `/ui`, `/ui/records`, `/ui/config` devuelven `cache-control: no-store`.

### P2‑9 — Stopword-only devuelve `[]` (`21e355a`)

- En `search`, después de `assertEmbedding()`, si `buildFtsTsquery(query) === ""` → `{ hits: [] }` (no se llega a vector-only). Aplica a `records`/`raw`/`all`.
- Tests: `search("que")` → `[]` (aunque exista un record "que"); `search("no")` sigue devolviendo (no es stopword).

### P2‑7 — Desempate determinista (`21e355a`)

- `records`: `ORDER BY f.score DESC, rec.updated_at DESC, rec.id`.
- `raw`: `ORDER BY f.score DESC, raw.created_at DESC, raw.id`.
- Test: empate RRF exacto (rank cruzado) 10 iteraciones → mismo orden, `updated_at DESC` (B más nuevo primero).

---

## Residuales pendientes (sin cambios desde el review anterior)

> **Actualización (ver `docs/qa/review-residuals.md`):** R4, R5 y R7 **resueltos**; R2 y R3 **aceptados como deuda documentada**. La tabla de abajo queda como historial del estado en este review.

| # | Sev | Estado | Detalle |
|---|---|---|---|
| **R2** | P3 | Abierto (documentado) | TOCTOU DNS en `assertProbeUrl`: se valida la IP resuelta y `fetch` re-resuelve. Comentario en el código lo acepta. Cerrar con pinning (undici `connect.lookup`). |
| **R3** | P3 | Abierto | `readCapped` puede leer hasta un chunk de más (acota el retorno, no la lectura). |
| **R4** | P3 | Abierto (**confirmado**) | Allowlist no matchea IPv4 mapeada: `http://[::ffff:10.0.0.5]` se rechaza incluso con `["10.0.0.5"]` **y** con `["::ffff:10.0.0.5"]`. Comparar la v4 subyacente contra el allowlist en `checkIp`. |
| **R5** | P3 | Abierto | El test de F1 (`c8a13e9`) cubre solo `!lookup.result.ok`; el `catch` de validación de `/models` no tiene test propio. |
| **R6** | P2 (docs) | Abierto | Falta nota de release: un LLM privado (10/8, 172.16/12, 192.168/16, ULA) ahora exige `server.probe_allowed_hosts`. |
| **R7** | P3 | Abierto | `validateServerValue` acepta cualquier string en `probe_allowed_hosts`; rechazar rangos bloqueados es defensa en profundidad. |

**Recomendación**: mergear `fix/p2-curator-ui` a `fix/qa-adversarial-dic2026` (la rama base ya tiene `49dfa71`). R2/R3 pueden aceptarse como deuda documentada; R4–R7 son mejoras acotadas para un PR `chore/qa-residuals` si se quiere cerrar el 100 %.

---

## Observaciones / nits (no bloqueantes)

- **P2‑9** es deliberadamente agresivo: cualquier query sin tokens de contenido (solo stopwords, signos o emojis) devuelve `[]`, incluso si existe un record cuyo texto sea exactamente esa stopword. Es el comportamiento pedido y está testeado; conviene que quede dicho en `docs/mcp-contract.md` (hoy no lo menciona).
- **P2‑7** usa `updated_at DESC`: en empates gana el record actualizado más recientemente. Determinista y documentado en el comentario, pero es una política arbitraria; si se prefiere “más antiguo primero”, es un one‑liner.
- **P2‑4** `no-store` global en la UI también aplica a páginas de error; correcto para HTML con CSRF, sin impacto medible.
- **P2‑3** el “once” es por mensaje: si la DB falla con mensajes variables (p. ej. con timestamps) se loguea cada tick; aceptable para el caso cron inválido.
- **P2‑1** `nuevas` (id `null`) no se deduplica por título: si el LLM propone el mismo track nuevo dos veces se crean dos; fuera del alcance de P2‑1.

## Commits

```
49dfa71 fix(settings): IPv6 ULA fc00::/7 y site-local fec0::/10 cuentan como privados allowlistables (residual review)
e7f93f2 fix(curator): dedupe de propuestas de tracks (P2-1)
21ebdb0 fix(schedule): loguear el error de cron una sola vez (P2-3)
8b3c364 fix(ui): Cache-Control no-store en la UI (P2-4)
21e355a fix(search): stopword-only devuelve vacío y desempate determinista (P2-9, P2-7)
2f259ef fix(curator): el fallback de candidate_threshold usa el default real (P2-2)
```
