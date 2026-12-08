# Review — Faltantes L1 / D2 / N1‑1 / N3‑1 (cierre QA dic2026)

- **Rama**: `fix/qa-l1-d2-followup` @ `3202366` (mergeada en `fix/qa-adversarial-dic2026`)
- **Commits**: `19e144c` (L1) · `0301b9c` (D2‑2) · `eba9ed6` (D2‑1) · `f696a5e` (N1‑1) · `3202366` (N3‑1 + D2‑3)
- **Gates**: `typecheck` OK · `lint` **OK** · `build` OK · `npm test` = **331/331** (18 archivos)

---

## Veredicto: todo cerrado

| Ítem | Estado | Evidencia |
|---|---|---|
| **L1** lint rojo | **RESUELTO** (`19e144c`) | `npm run lint` sin errores (`let normalized: string;`) |
| **D2‑1** lock sucio | **RESUELTO** (`eba9ed6`) | set inválido → exit 1 y `hub.lock` **no** queda |
| **D2‑2** tests faltantes | **RESUELTO** (`0301b9c`) | lock limpio, revert cruzado, data dir lockeado |
| **D2‑3** docs | **RESUELTO** (`3202366`) | CHANGELOG con sección "Nuevo" + "Requiere detener el hub" |
| **N1‑1** IPv4‑mapeada expandida | **RESUELTO** (`f696a5e`) | re‑chequeo de `mappedIPv4Dotted(normalized)` |
| **N3‑1** re‑export muerto | **RESUELTO** (`3202366`) | import/re‑export y comentario falso eliminados |

No quedan hallazgos abiertos. La deuda aceptada (R2 TOCTOU, R3 overshoot) sigue documentada en `CHANGELOG.md` y en los comentarios de `assertProbeUrl` / `readCapped`.

---

## Verificación

### L1 — lint

```
npm run lint   → sin salida de error (antes: 1 error no-useless-assignment en probe-guard.ts:105)
```

### D2‑1 — exits y lock

Reproducido con `dist/cli.js` sobre una copia del data dir:

```
config set server '{"probe_allowed_hosts":["169.254.169.254"]}'
  → exit 1, mensaje de rango bloqueado, hub.lock AUSENTE   ✅
config set server '{"probe_allowed_hosts":["10.0.0.5"]}'
  → exit 0, "config.server actualizada", hub.lock AUSENTE  ✅
```

Los dos exits dentro del `try` ahora hacen `process.exitCode = 1; return;`, así corre el `finally { store.close() }`.

### D2‑2 — tests nuevos

- `set inválido … deja el lock limpio`: agrega `expect(existsSync(hub.lock)).toBe(false)` (falla con el bug de D2‑1).
- `revert del camino validateConfig cruzado`: siembra `index_meta` y prueba `set embedding` con model/dim distintos → exit 1 y config previa **intacta**.
- `data dir lockeado por un hub vivo`: abre el store en el test y verifica exit 1 + mensaje "detené/lock".

### N1‑1 — IPv4‑mapeada expandida

```
isBlockedProbeHost("::ffff:169.254.169.254")                  → true
isBlockedProbeHost("0:0:0:0:0:ffff:169.254.169.254")          → true   (antes false)
isBlockedProbeHost("0000:…:ffff:a9fe:a9fe")                   → true   (antes false)
isBlockedProbeHost("0:0:0:0:0:ffff:10.0.0.5")                 → false  (privado allowlistable, correcto)
isBlockedProbeHost("fd00:0ec2:0:0:0:0:0:254")                 → true
```

### N3‑1 / D2‑3

- `src/settings/probe.ts` ya no importa/re‑exporta `isBlockedProbeHost`; el único hogar es `src/net/probe-guard.ts` (config y tests importan de ahí).
- CHANGELOG: sección **Nuevo** con `amh config set`, requisito de detener el hub, semántica de merge y `[]` para limpiar. La nota de rangos bloqueados ahora incluye formas IPv6 expandidas/mapeadas.

---

## Estado global del plan QA

| Bloque | Estado |
|---|---|
| Paso 1 (P1‑1, P2‑5, F1, N1/N2/N3 UI) | cerrado |
| Paso 2 (P1‑2: key/URL + SSRF, B1/B2) | cerrado |
| Paso 3 (P2‑1..P2‑4, P2‑7, P2‑9, P2‑2) | cerrado |
| Residuales R1, R4, R5, R7 | cerrados |
| D1 / D2 / N1‑1 / N3‑1 / L1 / D2‑1..3 | cerrados |
| R2 TOCTOU / R3 overshoot | deuda aceptada y documentada |

**Siguiente**: tag/release y smoke test sobre el hub real con la `dist` nueva (reiniciar el proceso; `dist/` la tiene). Después del reinicio: `curl /ui` y `/mcp` 200, y probar un `amh config set` sobre una copia del data dir (nunca con el hub vivo).
