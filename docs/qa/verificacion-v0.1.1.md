# Verificación de release — v0.1.1 (N1–N4)

- **`main`** @ `81e2c0e` (merge `chore/v0.1.1`), **tag `v0.1.1` anotado** sobre el mismo commit, árbol limpio.
- **Hub**: pid `1541955` (SID propio, setsid), `GET /ui` 200, MCP `initialize` 200 con `serverInfo.version = "0.1.1"`, log sin errores.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **331/331**.

---

## Veredicto: N1–N4 cerrados. Sin P1/P2 abiertos.

| Ítem | Estado | Evidencia |
|---|---|---|
| **N1** versionado | **RESUELTO** | `src/version.ts` (fuente única), `package.json`/lock `0.1.1`, `amh --version` → `0.1.1`, MCP `serverInfo.version` → `0.1.1` |
| **N2** tag | **RESUELTO** | `git cat-file -t v0.1.1` → `tag` (anotado), apunta a `81e2c0e`, con mensaje |
| **N3** `--dim` | **RESUELTO** | `--dim abc` → `--dim inválido: abc` |
| **N4** CHANGELOG | **RESUELTO** | sección `## v0.1.1 (dic 2026)` con calibración + fuente única de versión |
| **F6** flake | **ABIERTO (infra)** | no reproducido; protocolo de captura anotado |

## Detalle

### N1 — fuente única de versión

- `src/version.ts`: camina desde `import.meta.url` hasta un `package.json` con `name: "agent-memory-hub"`; valida que `version` sea string no vacío. Funciona desde `src/`, `dist/` y `node_modules` de un consumidor (el test de pack lo cubre).
- Sin literales de versión en `src/`: `grep '"0\.1\.[01]"' src/ test/` → solo `package.json`.
- `test/pack-install.test.ts` compara el `amh --version` del tarball instalado contra `package.json` (sin literal).
- Hub reiniciado con la dist nueva: reporta `0.1.1` en MCP.

### N2/N3/N4

- Tag anotado (consistente con `v0.1.0`), mensaje de release presente.
- Error de `--dim` acotado al argumento.
- CHANGELOG con sección de versión; el bloque histórico "QA dic2026" queda debajo.

## Nits (no bloqueantes)

- `src/version.ts` quedó sin newline final (cosmético; lint no se queja).
- El reporte del autor dice "pid 1541954"; el `hub.lock` y el proceso `node` son **1541955** (1541954 es el wrapper de `setsid`). Sin impacto.
- F6: si reaparece el flake, correr `npx vitest run --reporter=verbose` y el archivo aislado.

## Estado del plan QA

- Pasos 1–4 cerrados, con reviews en `docs/qa/`.
- Post-release (no bloqueante): **Paso 5** — P2‑8 (auditoría de dictámenes), P2‑10 (acentos FTS), P2‑11 (gate narrativo), C3/C5 (`search.min_similarity` + `origen`). Deuda aceptada: R2/R3 y el flake F6.
