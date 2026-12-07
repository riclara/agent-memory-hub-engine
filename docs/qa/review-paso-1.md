# Review — Paso 1 (P1‑1 draft de API key + P2‑5 draft en errores)

- **Rama revisada**: `fix/h9-draft-key` @ `4e769e1` (base `fix/qa-adversarial-dic2026` @ `5dc78e7`)
- **Diff**: `src/ui/server.ts` +80/−25, `test/h9-config-ui.test.ts` +94 (2 archivos)
- **Método**: lectura del diff completa, verificación de call sites, TDD invertido (revertir el fix y confirmar que los tests fallan), gates completos.

---

## Veredicto

**CORRECTO**, implementado según `docs/qa/ejecucion-fixes.md §Paso 1`. Aprobable con 2 follow-ups triviales (F1 y N1) y 1 advertencia de alcance (F2).

---

## Checklist

| Check | Resultado | Evidencia |
|---|---|---|
| Alcance respetado | OK | Solo los 2 archivos del plan; no tocó `src/settings/*` ni migraciones |
| `sameUrl` + `draftApiKey(id, url?)` | OK | El binding de URL corta **antes** de refrescar TTL |
| `draftForForm` prioriza la key tipeada | OK | `if (typed) return newDraft(url, typed)` (L492‑496) |
| `apiKeyForForm({ bindUrl })` | OK | `bindUrl:true` en L686 (`/curator/test`), L705 (`/curator/models`), L774 (`/decision/test`); **sin** bind en save L558/L594 (la key se persiste, no se envía) |
| `renderWithError` propaga draft | OK | `draft: opts?.draft` (L526); call sites en save curator (L564) y decision (L600) con `{ draft: draftForForm(b) }` |
| Tests reproducen el bug | OK | Ver §TDD invertido |
| Key nunca renderizada | OK | `expect(html2).not.toContain("K2")` en el test P1‑1 |
| Gates | OK | ver §Gates |

---

## TDD invertido (el test falla sin el fix)

```bash
git checkout 5dc78e7 -- src/ui/server.ts     # revierte solo el fix
npx vitest run test/h9-config-ui.test.ts -t "P1-1"
#   FAIL P1-1: la key tipeada en Probar pisa la del draft y se persiste
#   FAIL P2-5: el draft sobrevive al error de validación al guardar
git checkout HEAD -- src/ui/server.ts        # restaura
```

Los 2 tests nuevos fallaron con el código base y pasan con el fix: son regresiones reales, no tests complacientes.

## Gates (con el fix)

```
npm run typecheck   → OK
npm run lint        → OK
npm run build       → OK
npm test            → 288/288 (16 archivos; baseline 286 + 2 nuevos)
npx vitest run test/h9-config-ui.test.ts → 46/46
```

---

## Hallazgos

### F1 — P2: P2‑5 quedó a medias en `/ui/config/curator/models`

Los dos caminos de error de ese handler siguen re-renderizando **sin** draft:

- `src/ui/server.ts` L711‑720 (`if (!lookup.result.ok)`)
- `src/ui/server.ts` L748‑757 (catch de validación)

**Escenario**: "Ver modelos" OK (crea D1 con la key) → segundo "Ver modelos" con URL rota → 400 sin hidden `draft` → la key tipeada queda inalcanzable. Es el mismo síntoma que P2‑5, en el handler que faltó.

**Fix propuesto** (2 líneas, ambos `settingsView`):

```ts
settingsView(snapshot, {
  flash: { errors: [lookup.result.detail] },
  values: curatorValues(b),
  draft: draftForForm(b),   // ← agregar
  csrf: csrfToken,
})
```

### F2 — Advertencia de alcance: P1‑2 NO está cerrado en esta rama

El `bindUrl` descarta la key del draft si la URL no coincide, pero `probeCurator` cae a `cfg.api_key` (`resolveApiKey`). El PoC del informe (URL ajena + sin key → `Authorization: Bearer <key guardada>`) **sigue funcionando** hasta el Paso 2. No es un defecto del Paso 1, pero que no se mergee este PR como "P1‑2 resuelto".

### N1 — Nit de test

En P2‑5, `expect(hidden).toBeTruthy()` no verifica que sea **el mismo** D1. Más estricto:

```ts
expect(hidden).toBe(d1);
```

### N2 — Nit de código

`renderWithError` recibe `draftForForm(b)` como argumento, que se evalúa **antes** de validar `err.code === "validation"`. Si el error no es de validación, se crea un draft inútil y después se lanza. Inocuo (cap 50 + TTL), pero conviene mover la creación adentro del `if`.

### N3 — Comportamiento a documentar

`draftForForm` devuelve `b.draft` aunque la URL no coincida (no refresca TTL). En save (`apiKeyForForm` sin bind) esa key se persiste con la URL nueva: es el "campo vacío = conservar" documentado, pero conviene un comentario para que no se lea como bug.

---

## Recomendación

1. Agregar F1 + N1 en el mismo PR (commit `fix(ui): conservar el draft en errores de Ver modelos`).
2. Mergear `fix/h9-draft-key` a `fix/qa-adversarial-dic2026`.
3. Arrancar Paso 2 (`fix/probe-ssrf`), que es el que cierra P1‑2.

## Nota operativa

El gate corrió `npm run build`: `dist/` ya tiene el Paso 1, pero **el hub vivo sigue con el código previo en memoria**. Para dogfoodear hay que reiniciarlo:

```bash
nohup node dist/cli.js start > /tmp/amh-hub.log 2>&1 &
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/ui   # 200
```
