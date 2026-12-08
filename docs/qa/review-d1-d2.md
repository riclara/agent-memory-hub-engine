# Review — D1/D2 + nits N1–N3 (QA dic2026)

- **Rama**: `fix/qa-d1-d2` @ `f84f341` (mergeada en `fix/qa-adversarial-dic2026`)
- **Commits**: `2b2c29b` (N3) · `7b427bf` (N1) · `30548be` (N2) · `f84f341` (D2 + docs)
- **Gates**: `typecheck` OK · `build` OK · `npm test` = **329/329** · **`npm run lint` FALLA** (ver L1)

---

## Veredicto

| Ítem | Estado |
|---|---|
| **D1** CHANGELOG/docs | **RESUELTO** |
| **D2** CLI `amh config set` | **IMPLEMENTADO, con 2 correcciones** (L1 bloqueante + D2‑1) |
| **N1** IPv6 expandida | **PARCIAL**: cubre expandida/case, pero no IPv4‑mapeada expandida (N1‑1) |
| **N2** test de R7 propio | **RESUELTO** |
| **N3** layering | **RESUELTO** (con nit N3‑1: re‑export muerto) |

No mergear/tag hasta resolver **L1** (gate rojo) y **D2‑1** (lock sucio).

> **Actualización (`docs/qa/review-faltantes.md`):** L1, D2‑1, D2‑2, D2‑3, N1‑1 y N3‑1 **resueltos** en `19e144c…3202366`; gates verdes (lint OK, 331/331). Este documento queda como historial del review.

---

## BLOQUEANTE

### L1 (P1) — `npm run lint` falla

```
/srv/.../src/net/probe-guard.ts
  105:9  error  The value assigned to 'normalized' is not used in subsequent statements  no-useless-assignment
✖ 1 problem (1 error, 0 warnings)
```

Causa: en `isBlockedProbeHost`, el inicializador `let normalized = h;` es código muerto porque el `try` asigna y el `catch` también. Fix de una línea:

```ts
// antes
let normalized = h;
try { normalized = new URL(`http://[${h}]/`).hostname… } catch { normalized = h; }

// después
let normalized: string;
try { normalized = … } catch { normalized = h; }
```

Es el único gate rojo: `typecheck`, `build` y los 329 tests pasan.

---

## D2 — `amh config set <key> <json>` (`f84f341`)

Lo bueno:

- Merge sobre la sección actual, validación por sección **antes** de persistir y `validateConfig` completo después con **revert** si falla.
- Con `data-dir` bloqueado por el hub, mensaje claro (probado: `StoreLockedError` → "detené el hub").
- Tests (`test/cli-config.test.ts`): merge válido, rango bloqueado no persiste, clave/JSON inválidos. **3/3 verdes.**
- Verificado a mano: `set server '{"probe_allowed_hosts":["10.0.0.5"]}'` persiste y preserva `port`; `set` con metadata sale 1 y no persiste.

### D2‑1 (P2) — Un set inválido deja `hub.lock` sucio

Reproducido con `dist/cli.js` sobre una copia del data dir:

```
$ node dist/cli.js config set server '{"probe_allowed_hosts":["169.254.169.254"]}' --data-dir /tmp/qa-amh/clitest
✗ Config inválida, no se guardó:
  - config.server.probe_allowed_hosts: "169.254.169.254" está en un rango bloqueado…
$ echo $?  → 1
$ cat /tmp/qa-amh/clitest/hub.lock → 1504786   ← lock con pid muerto
```

Causa: los `process.exit(1)` dentro del `try` **no ejecutan** el `finally { await store.close(); }`. PGlite no se cierra limpio y el lock queda hasta que otro proceso lo reclame (el reclaim funciona: el siguiente `config set` válido entró y dejó el lock limpio).

**Fix**: en los exits que ocurren después de `openStore` usar `process.exitCode = 1; return;` (o `throw` controlado) para que corra el `finally`. Aplica a: errores de sección y revert de `validateConfig`.

### D2‑2 (P2, tests) — Faltan coberturas del CLI

- Lock limpio después de un set inválido (hoy el test pasa porque `readServer` reclaima el lock muerto).
- Revert del camino `validateConfig` cruzado (p. ej. `set embedding '{"dim":768}'` → mismatch con `index_meta` → exit 1 + config previa intacta).
- Mensaje/exit cuando el data dir está lockeado por el hub vivo.

### D2‑3 (P3, docs) — La nota de release no dice que hay que detener el hub

`amh config set` falla si el hub está arriba (lock). El CHANGELOG explica el comando pero no el requisito; agregar "detené el hub (`Ctrl-C`/servicio) antes de correrlo" y una sección "Nuevo" para el subcomando. Menor: el merge no borra campos; para limpiar `probe_allowed_hosts` hay que setear `[]` (válido).

---

## N1 — IPv6 expandida (`7b427bf`)

Cubre `FD00:EC2::254`, `fd00:0ec2:…:254`, `FE80:0:…:1` y no marca `fd00:0:…:1` (ULA legítima). Bien.

### N1‑1 (P3) — IPv4‑mapeada **expandida** sigue sin detectarse en config

```
isBlockedProbeHost("::ffff:169.254.169.254")                 → true
isBlockedProbeHost("0:0:0:0:0:ffff:169.254.169.254")         → false   ← debería true
isBlockedProbeHost("0000:0000:0000:0000:0000:ffff:a9fe:a9fe")→ false   ← debería true
```

`mappedIPv4Dotted` se evalúa **antes** de normalizar y solo matchea la forma `::ffff:…`. El guard de runtime sí lo bloquea (normaliza la URL), así que es un agujero solo de la validación temprana. Fix: después de normalizar, re‑chequear `mappedIPv4Dotted(normalized)` y `isBlockedIPv4`. Test en el `it` de N1.

---

## N2 — Test de R7 propio (`30548be`) ✅

`it("R7: probe_allowed_hosts rechaza rangos bloqueados")` separado, con el caso expandido. Atribución correcta.

## N3 — Layering (`2b2c29b`) ✅ (nit)

`src/net/probe-guard.ts` sin dependencias de runtime; `config.ts` importa de ahí y `settings/probe.ts` lo usa. Bien.

### N3‑1 (P3) — Re‑export muerto y comentario incorrecto

En `src/settings/probe.ts`:

```ts
import { …, isBlockedProbeHost } from "../net/probe-guard.js";
// Re-export de isBlockedProbeHost: consumers existentes (config.ts) lo
// siguen importando de acá; …
export { isBlockedProbeHost };
```

Nadie lo importa desde `probe.ts` (config y tests van a `net/probe-guard`). Quitar el import/re‑export y el comentario (que además es falso).

---

## D1 — CHANGELOG/docs ✅

- Corregido: ahora indica `amh config set server '{"probe_allowed_hosts":["<host>"]}'`, aclara que la UI no expone `server` y que la validación corre al arrancar o al usar `config set`.
- Corregido "skip de curación" → "error de configuración del cron".
- `docs/schema.md` y `docs/ui-spec.md` actualizados a "solo CLI — `amh config set`".

---

## Recomendación

1. **Bloqueante**: L1 (lint) y D2‑1 (lock sucio) en un commit de fix.
2. D2‑2: tests de lock limpio + revert cruzado.
3. N1‑1 y N3‑1: mismo PR de nits o deuda menor.
4. D2‑3: una línea en el CHANGELOG.
5. Con eso, tag/release: Pasos 1–3 + R1/R4/R5/R7 + D1/D2 quedan cerrados con gates verdes.

## Commits

```
2b2c29b refactor(net): helpers del guard SSRF a src/net/probe-guard.ts (N3, layering)
7b427bf fix(net): isBlockedProbeHost normaliza IPv6 expandida vía URL parser (N1)
30548be test(config): aserciones R7 en un it propio (N2) + caso IPv6 expandida
f84f341 feat(cli): amh config set <key> <json> valida antes de persistir (D2, op.1)
```
