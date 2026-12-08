# Review — Residuales R2–R7 (QA dic2026)

- **Rama**: `chore/qa-residuals` @ `d3465d8` (mergeada en `fix/qa-adversarial-dic2026`)
- **Commits**: `0c00d9a` (R4) · `eb51733` (R5) · `b63337a` (R7) · `d3465d8` (R6 + docs)
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` = **322/322**
- **Método**: lectura de diffs + TDD invertido + chequeos de comportamiento del guard y de la validación de config.

---

## Veredicto

| Residual | Estado |
|---|---|
| **R2** TOCTOU DNS | **ACEPTADO como deuda** (documentado en CHANGELOG + comentario en `assertProbeUrl`) |
| **R3** `readCapped` overshoot | **ACEPTADO como deuda** (documentado en CHANGELOG + comentario) |
| **R4** allowlist vs IPv4 mapeada | **RESUELTO** (`0c00d9a`) |
| **R5** test del catch de F1 | **RESUELTO** (`eb51733`) |
| **R6** nota de release | **PARCIAL**: la nota existe pero indica un lugar inexistente y hay un gap operativo (D1/D2) |
| **R7** validar `probe_allowed_hosts` | **RESUELTO** (`b63337a`) |

**Gates en verde**, sin regresiones. Quedan 2 correcciones de documentación/operación antes de cerrar (D1 y D2) y 3 nits.

---

## TDD invertido (test falla sin el fix)

| Fix | Archivo reverido | Resultado |
|---|---|---|
| R4 allowlist mapeada | `src/settings/probe.ts` + `src/config.ts` @ `fa54874` | **FAIL** `R4: la allowlist matchea IPv4 mapeada` |
| R5 test del catch | `src/ui/server.ts` @ `0e05944` (sin el draft en el catch) | **FAIL** `R5: el draft sobrevive al catch de validación` |
| R7 validación temprana | `src/config.ts` @ `0c00d9a` | **FAIL** `validateConfig acepta listas extra válidas y rechaza inválidas` |

---

## Detalle

### R4 — Allowlist vs IPv4 mapeada (`0c00d9a`) ✅

- Nuevo `mappedIPv4Dotted()` reutilizado por `hostAllowed`, por `checkIp` y por el loop de DNS.
- Verificado: `http://[::ffff:10.0.0.5]` con `["10.0.0.5"]` → acepta; con `["::ffff:a00:5"]` → acepta; sin allowlist → rechaza por privado; `[::ffff:169.254.169.254]` sigue bloqueado **con o sin** allowlist.

### R5 — Test del catch de validación (`eb51733`) ✅

- Cubre el camino `catch` de `/ui/config/curator/models` (ToolError de validación por URL ajena sin key): 400 + hidden `draft === d1`, sin fetch. Falla si se quita el draft de ese catch.

### R7 — Validación de `probe_allowed_hosts` (`b63337a`) ✅

- `validateServerValue` rechaza literales en rangos siempre bloqueados: `169.254.169.254`, `100.100.100.200`, `100.64.0.5`, `fe80::1`, `fd00:ec2::254`, `::ffff:169.254.169.254`.
- Sigue aceptando privados legítimos (`10.0.0.5`, `192.168.1.10`) y hostnames (`mi-llm.local`).
- El guard de probe no cambió: los bloqueados se siguen rechazando en runtime.

### R2/R3 — Deuda aceptada ✅ (documentación)

- CHANGELOG + comentarios en `assertProbeUrl` y `readCapped` describen la ventana TOCTOU y el overshoot. Suficiente para considerarlos cerrados como deuda.

---

## Hallazgos nuevos

> **Actualización (ver `docs/qa/review-d1-d2.md`):** D1 **resuelto** y D2 **implementado** (`amh config set`), pendiente de 2 correcciones (L1 lint y D2-1 lock sucio). N1/N2/N3 aplicados; queda N1-1 (IPv4-mapeada expandida).

### D1 (P2, docs) — La nota de release indica un lugar que no existe

`CHANGELOG.md`:

> "agregá su host a esa lista en `/ui/config` → sección server"

`/ui/config` **no expone `server`** (D11): el snapshot de settings solo tiene embedding/curator/decision/schedule/dedupe. Lo mismo aplica a "desde R7 la config también los rechaza **al guardar**" (la validación corre al arrancar/`validateConfig`, no al guardar desde la UI).

**Texto sugerido**:

```md
- **LLMs privados ahora exigen `server.probe_allowed_hosts`** (B1, review P1-2):
  ... Si tu LLM vive en una red privada, agregá su host a
  `config.server.probe_allowed_hosts` **en la base** (la UI no expone
  `server`; ver `docs/schema.md §2`). Los rangos SIEMPRE bloqueados
  (metadata, CGNAT, link-local) no se pueden allowlistear: la validación
  de arranque (`amh start`) los rechaza.
```

Nit en el mismo archivo: "P2‑3: el scheduler loguea el **skip de curación** una sola vez" → es el **error de configuración del cron**, no un skip de curación.

### D2 (P2, operación) — No hay CLI para setear `probe_allowed_hosts`

`docs/schema.md` y `docs/ui-spec.md` dicen "solo CLI/DB", pero `amh` no tiene subcomando de config (`init`, `start`, `install-service`, `curate`, `doctor`). Un operador sin acceso a la DB no puede habilitar su LLM privado.

**Opciones** (elegir una):

1. **`amh config set <key> <json>`** (recomendado): valida con `validateServerValue`/`validateConfig` antes de persistir y reinicia el hub (o avisa). Cubre también otros ajustes de `server`.
2. Comando acotado `amh server allow-probe <host> [--remove]` que lea/modifique `server.probe_allowed_hosts`.
3. Documentar un procedimiento DB explícito (script con PGlite sobre el data dir con el hub detenido) — aceptable como parche, peor UX.

### N1 (P3) — R7 no normaliza IPv6 expandida

`isBlockedProbeHost("fd00:0ec2:0:0:0:0:0:254")` → `false` (no matchea el literal exacto), aunque el guard de probe lo bloquea al normalizar la URL. Defensa en profundidad incompleta; opcional: normalizar con el parser de `URL` antes de comparar.

### N2 (P3) — Las aserciones de R7 viven en un test ajeno

Se agregaron al `it("validateConfig acepta listas extra válidas y rechaza inválidas")`. Conviene un `it("R7: probe_allowed_hosts rechaza rangos bloqueados")` propio para atribución de fallos.

### N3 (P3) — Layering: `config.ts` → `settings/probe.ts`

`config.ts` importa `isBlockedProbeHost` de `settings/probe.ts`, que a su vez importa `curator/providers.ts`. No hay ciclo hoy, pero invierte la dependencia (config es el módulo más bajo) y acerca el riesgo de ciclo futuro. Mover `mappedIPv4Dotted` / `isBlockedIPv4` / `isBlockedProbeHost` a un módulo neutro (p. ej. `src/net/probe-guard.ts`) y que ambos lo importen.

---

## Recomendación

1. **Antes de cerrar**: corregir D1 (texto del CHANGELOG) y decidir D2 (CLI de config o procedimiento documentado).
2. N1–N3 pueden ir en el mismo PR de docs/CLI o quedar como deuda menor.
3. Tag/release cuando D1/D2 estén resueltos; el resto del plan QA (Pasos 1–3 + R1/R4/R5/R7) está cerrado y con gates verdes.

## Commits

```
0c00d9a fix(settings): la allowlist matchea IPv4 mapeada por su v4 dotted (R4)
eb51733 test(ui): regresión del draft en el catch de validación de Ver modelos (R5)
b63337a feat(config): validar probe_allowed_hosts contra rangos bloqueados (R7)
d3465d8 docs: nota de release QA dic2026 (R6), P2-9 en mcp-contract, deuda R2/R3 documentada
```
