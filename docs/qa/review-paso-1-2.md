# Review — Pasos 1 y 2 (cambios requeridos)

- **Rama bajo review**: `fix/probe-ssrf` @ `443eb2e` (cadena: `af221b0` → `0e05944` Paso 1 → `4818eb2` follow‑up P2‑5 → `443eb2e` Paso 2)
- **Gates verificados**: `typecheck` OK · `lint` OK · `npx vitest run test/probe-ssrf.test.ts test/h9-config-ui.test.ts` = **59/59** · `npm test` = **301/301**
- **Método**: lectura completa de los 3 diffs + verificación empírica con `tsx` (stubs de `fetch`, `SettingsService` sobre PGlite temporal) para las hipótesis de bypass.

---

## Resumen

| Paso | Estado | Bloqueantes |
|---|---|---|
| **Paso 1** (P1‑1 + P2‑5 + F1/N1) | **Aprobado** | 1 hueco de test (F1 sin regresión), 2 nits |
| **Paso 2** (P1‑2: key/URL + SSRF) | **Cambios requeridos** | **B1** y **B2** (ambos P1) |

---

## Paso 1 — Aprobado

- `0e05944` implementa lo planeado; `4818eb2` aplica **F1** (draft en los 2 errores de `/ui/config/curator/models`, L711‑720 y L748‑757) y **N1** (`expect(hidden).toBe(d1)`).
- TDD verificado la vez anterior (los 2 tests fallan sin el fix). Gates verdes.

### Hallazgo residual (P2)

**F1 no tiene test de regresión.** El commit `4818eb2` solo endureció el assert existente; no agregó un caso para el camino `models` que falla. Si otro cambio vuelve a quitar el `draft` de esos `settingsView`, nada lo detecta.

**Test a agregar** (`test/h9-config-ui.test.ts`):

```ts
it("P2-5: el draft sobrevive si 'Ver modelos' falla", async () => {
  // 1) models OK con K1 → d1
  // 2) stub fetch que devuelve 500 (o lanza) y post /ui/config/curator/models
  //    con { url: URL_X, draft: d1 }
  // 3) expect(res.status).toBe(400)
  //    const hidden = DRAFT_RE.exec(await res.text())?.[1]
  //    expect(hidden).toBe(d1)
});
```

### Nits (opcionales)

- **N2**: `renderWithError` recibe `draftForForm(b)` como argumento, que se evalúa antes de validar `err.code === "validation"`. Mover la creación adentro del `if`.
- **N3**: `draftForForm` devuelve `b.draft` aunque la URL no coincida (no refresca TTL). Comentar que en save se persiste a propósito ("vacío = conservar").

---

## Paso 2 — Cambios requeridos

Lo implementado está bien en lo estructural: `assertProbeUrl`, `readCapped`, `redirect:"manual"`, política key/URL en los 3 métodos, `probe_allowed_hosts` validado y documentado. **Pero hay 2 formas de saltarse el guard**, ambas verificadas empíricamente.

### B1 (P1) — La allowlist anula el bloqueo de metadata

En `src/settings/probe.ts` L139:

```ts
if (allowed.has(host) || allowed.has(hostNoPort)) return;   // ← antes de checkIp
```

Y `SettingsService.probeAllowedHosts()` (`src/settings/service.ts` L374) agrega **automáticamente** los hosts de `config.curator.url` y `config.decision.url`. Como esas URLs se guardan desde `/ui/config` (sin fetch), la secuencia es:

1. `POST /ui/config/curator` con `url=http://169.254.169.254`, `model=x` → se guarda (no hay fetch).
2. `POST /ui/config/curator/test` sin body → `sameEndpoint` = true, `probeAllowedHosts` incluye `169.254.169.254`, el guard retorna temprano, y se hace `POST` **con la key guardada**.

Evidencia reproducible (`SettingsService` + PGlite temporal + `fetch` stubbeado):

```
curator guardado=metadata -> ok= true | fetch: 1 http://169.254.169.254/v1/chat/completions | auth: PRESENTE
```

Y a nivel unitario:

```
assertProbeUrl("http://169.254.169.254/", ["169.254.169.254"])  → PASA (no debería)
assertProbeUrl("http://100.100.100.200/", ["100.100.100.200"])  → PASA (no debería)
```

Contradice la doc (`docs/ui-spec.md`: "metadata ... nunca se permiten") y el propio objetivo de P1‑2.

**Cambios:**

1. **Los rangos bloqueados ganan siempre.** En `assertProbeUrl`, eliminar el early‑return del allowlist y evaluar `checkIp` primero. El allowlist solo habilita **privados** (10/8, 172.16/12, 192.168/16), nunca metadata/link-local/CGNAT. También quitar `if (allowed.has(a.address)) continue;` del loop de DNS.

```ts
const hostAllowed = allowed.has(host) || allowed.has(hostNoPort);

const checkIp = (ip: string, puedePrivado: boolean): void => {
  // ... IPv6 mapeada → v4 ...
  if (isBlockedIPv4(ip)) throw new Error(`destino de probe bloqueado (metadata/CGNAT): ${ip}`);
  if (isLoopbackIPv4(ip)) return;
  if (isPrivateIPv4(ip) && !puedePrivado) throw new Error(`destino de probe privado sin allowlist: ${ip}`);
};

if (isIPv4(host) || host.includes(":")) { checkIp(host, hostAllowed); return; }
if (host === "localhost" || host.endsWith(".localhost")) return;
const addrs = await lookup(host, { all: true });
for (const a of addrs) checkIp(a.address, hostAllowed);   // sin allowlist por IP resuelta
```

2. **No auto‑allowear los hosts guardados.** `probeAllowedHosts()` debe devolver **solo** `server.probe_allowed_hosts` (operador, CLI/DB). Motivo: la URL guardada es editable desde la UI; auto‑allowearla convierte el allowlist de privados en "cualquier URL que pueda guardar" (pivot a servicios internos y, con B1, a metadata). Esto ya es lo que promete la doc. Impacto en el deploy real: `curator.url=http://localhost:4000` (loopback, permitido igual) y `decision.url` público → sin regresión.

**Tests a agregar** (`test/probe-ssrf.test.ts` + `h9`):

```ts
await expect(assertProbeUrl("http://169.254.169.254", ["169.254.169.254"])).rejects.toThrow();
await expect(assertProbeUrl("http://100.100.100.200", ["100.100.100.200"])).rejects.toThrow();
await expect(assertProbeUrl("http://10.0.0.5", ["10.0.0.5"])).resolves.toBeUndefined();
// h9: guardar curator.url = metadata → POST /curator/test → 200, fetch NO llamado
// h9: guardar curator.url = 10.0.0.5 sin probe_allowed_hosts → 400, fetch NO llamado
// h9: con probe_allowed_hosts=["10.0.0.5"] → fetch sí
```

### B2 (P1) — El probe del decision provider no pasa por el guard

`probeDecision` (`src/settings/probe.ts` L364) delega en `createDecisionProvider(...).decide(...)`, que usa el `postJson` de `src/curator/providers.ts` (L39): **sin `assertProbeUrl`, sin `redirect:"manual"`, sin cap de body**. La política key/URL del servicio no alcanza: con una key tipeada (`clear_api_key` o cualquier texto) el request sale igual.

Evidencia:

```
probeDecision({url:"http://169.254.169.254/v1/systemone", provider:"jev", apiKey:"K"})
  -> fetch calls: 1  http://169.254.169.254/v1/systemone
SettingsService.probeDecision({url:"http://10.0.0.5/v1/systemone", apiKey:"K"})
  -> fetch: 1  http://10.0.0.5/v1/systemone
```

O sea: `POST /ui/config/decision/test` es SSRF pleno (y el body de la respuesta, truncado a 300 chars, se muestra en el flash).

**Cambio recomendado** (sin duplicar el contrato TypeSafe):

1. `src/curator/types.ts` — ampliar `ProviderCallOptions`:
   ```ts
   export interface ProviderCallOptions {
     signal?: AbortSignal;
     /** Solo probes: no seguir redirects. Default "follow". */
     redirect?: "follow" | "manual" | "error";
     /** Solo probes: cap de lectura del body. Default sin cap. */
     maxBytes?: number;
   }
   ```
2. `src/curator/providers.ts` — `postJson` acepta y aplica `redirect`/`maxBytes` (cap con un helper neutro `src/http/read-capped.ts`, para no crear ciclo `probe ↔ providers`). Los `decide()` pasan `opts` completo a `postJson` (hoy solo `opts?.signal`).
   - Un 3xx con `redirect:"manual"` → `ToolError("curator_unavailable", "HTTP N no seguido (redirect rechazado)")`.
   - El default para la curaduría sigue siendo `follow` y sin cap (no tocar el comportamiento del pipeline).
3. `src/settings/probe.ts` — `DecisionProbeConfig` gana `allowedHosts?: string[]`; `probeDecision` valida **antes** de construir el provider:
   ```ts
   const endpoint = cfg.provider === "jev" || cfg.provider === "typesafe"
     ? systemOneUrl(cfg.url) : cfg.url;
   try { await assertProbeUrl(endpoint, cfg.allowedHosts ?? []); }
   catch (err) { return { target: "decision", ok: false, latency_ms: 0,
     detail: `Destino rechazado: ${err instanceof Error ? err.message : String(err)}` }; }
   const d = await createDecisionProvider({...}).decide(question,
     { redirect: "manual", maxBytes: 8192, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
   ```
4. `src/settings/service.ts` — `probeDecision` pasa `allowedHosts: await this.probeAllowedHosts()`.

Alternativa más barata (no recomendada): hacer el POST del probe con el `postJson` de `settings/probe.ts` replicando el request de TypeSafe. Se evita tocar providers, pero duplica el contrato y se desincroniza con la curaduría.

**Tests a agregar**:

```ts
// probe-ssrf.test.ts
probeDecision({ url: "http://169.254.169.254/v1/systemone", provider: "jev", apiKey: "K" })
  → ok:false y fetch no llamado
probeDecision({ url: "http://10.0.0.5/v1/systemone", provider: "jev", apiKey: "K" })
  → ok:false y fetch no llamado
// redirect 302 → un solo fetch, ok:false
// h9: POST /ui/config/decision/test con url privada → 400/ok:false sin fetch
```

### P3 — Nits del Paso 2

- **Mensaje**: en `probeCurator`, un rechazo del guard (status 0) se reporta como "LLM inalcanzable". Distinguir: si el texto empieza con `destino de probe`/`protocolo no permitido`/`no se pudo resolver` → `Destino rechazado: …`.
- **`readCapped` cuenta caracteres, no bytes** (`out.length` UTF‑16). Cap real hasta ~4× en UTF‑8. Contar `value.byteLength` acumulado.
- **DNS TOCTOU**: se valida la IP resuelta y luego `fetch` vuelve a resolver. Un DNS controlado por el atacante puede devolver una IP pública en el check y metadata en el fetch. Mitigación robusta: `undici.Agent` con `connect.lookup` que devuelva la IP ya validada, o pinear la IP y mandar `Host`. Documentar como riesgo residual si no se implementa.
- **`probe_allowed_hosts`** solo valida "strings no vacíos"; opcional: rechazar en validación los rangos bloqueados (defensa en profundidad).

---

## Orden de commits sugerido (sobre `fix/probe-ssrf`)

```
fix(settings): los rangos bloqueados ganan a la allowlist y no se auto-permiten hosts guardados (B1)
fix(settings): guard SSRF + redirect/cap en el probe del decision provider (B2)
test(ui): regresión del draft en errores de Ver modelos (F1)
chore(settings): distinguir Destino rechazado y cap por bytes (nits)
```

## Criterios de aceptación

1. `assertProbeUrl(metadata, [metadata])` **rechaza**; `10.0.0.5` con allowlist **acepta**.
2. Guardar `curator.url`/`decision.url` = metadata y probar → **fetch no llamado**, sin `Authorization`.
3. Guardar una URL privada sin `probe_allowed_hosts` → rechazo; con el host en la lista → permitido.
4. `POST /ui/config/decision/test` a metadata/privado → `ok:false`, fetch no llamado; 302 no seguido.
5. Flujo legítimo intacto: `curator.url` guardada (loopback o pública) sin key → 200 y `Bearer saved`; "Ver modelos"/"Probar" con key tipeada → funciona.
6. Gates: `typecheck`, `lint`, `npm test` (301 + nuevos), `test:hermetic`.
