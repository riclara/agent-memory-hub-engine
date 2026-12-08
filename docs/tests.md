# Cómo escribir tests (guía para agentes y humanos)

Convenciones de la suite de `agent-memory-hub-engine`. Regla de oro:
**todo test debe ser hermético por default** (sin red, sin modelo real,
determinista). Los tests con el modelo real son la excepción y viven
fuera de `test:hermetic`.

## Comandos

```sh
npm test                 # suite completa (incluye modelo real; primera corrida descarga ~125 MB)
npm run test:hermetic    # sin red ni modelo — es lo que corre CI
npm run typecheck        # tsc src + test
npm run lint             # eslint
```

## Reglas por tipo de test

### 1. Tests de lógica/DB/escrituras → SIEMPRE fake embeddings

Usá `FakeEmbeddingProvider` (`test/helpers/fake-embedding.ts`):
determinista, sin red, sin modelo. Es el camino por default.

```ts
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

embeddings = new FakeEmbeddingProvider("fake-model", 384);
await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
```

### 2. Abrir el store → SIEMPRE `openTestStore`, nunca `openStore`

`test/helpers/store-template.ts` exporta `openTestStore()`, un drop-in de
`openStore` que arranca cada dataDir desde un template pre-migrado
(~450 ms en vez de ~2–8 s de initdb + 9 migraciones).

```ts
// BIEN
import { openTestStore } from "./helpers/store-template.js";
store = await openTestStore(dataDir);

// MAL: paga initdb + migraciones por test
import { openStore } from "../src/db/store.js";
store = await openStore(dataDir);
```

Detalles del template (ya resuelto, no lo reimplementes):

- El template se construye una vez y se cachea en
  `/tmp/amh-pglite-template-<checksum>.tar`. El checksum es SHA-256 de
  los `.sql` de `src/db/migrations`: **si cambiás una migración, el
  template se invalida y se reconstruye solo**. No hay que hacer nada.
- El template solo se aplica a dataDirs vacíos; un dir ya inicializado
  (p. ej. por un subprocess del CLI) abre sin template (fallback
  automático).
- Si la construcción del template falla, corre como `openStore` normal
  (más lento pero correcto).

Cada test debe seguir teniendo su **propio dataDir** (`mkdtemp` en
`beforeEach` + `rm -rf` en `afterEach`): el template da velocidad, no
comparte estado.

### 3. Tests que requieren el modelo real → singleton compartido

Solo si el test ejercita semántica de embeddings de verdad (calidad de
retrieval, cross-lingüística). Ejemplos: `h2`, `h3`, `h4-model`.

```ts
import { sharedRealProvider } from "./helpers/real-model.js";
provider = sharedRealProvider(); // UNA carga del ONNX por proceso
```

**Nunca** crees un `TransformersEmbeddingProvider` / `createEmbeddingProvider`
novo por test o por `beforeEach`: cada `pipeline()` recarga el modelo
(~5–11 s). El singleton paga esa carga una vez por proceso de vitest.

Estos tests van excluidos de `test:hermetic` (ver `package.json`): si
agregás uno nuevo con modelo real, sumalo al `--exclude` de ese script.

### 4. Tests de CLI (subprocess)

Ejecutan el CLI real con `--data-dir` propio. El store del subprocess no
usa template (es producción); los `openTestStore` del archivo de test
para verificar el resultado sí. Ejemplo: `test/cli-config.test.ts`.

### 5. Tests de empaquetado (`pack-install.test.ts`)

Casos especiales: hacen `npm pack` + install en dir limpio y usan
`openStore` real a propósito (verifican el artefacto publicado). No
convertir a `openTestStore` sin pensarlo.

## Timeouts

`vitest.config.ts` pone `testTimeout: 20 s` / `hookTimeout: 60 s`
(medido: el test más lento real es ~8 s, un subprocess de CLI con tsx).
Si tu test necesita más (p. ej. primera descarga del modelo), usá el
override por test con comentario del porqué (ver `h2.test.ts`, 600 s).

## Paralelismo y máquina

- Vitest corre con `maxForks: 4` (PGlite es WASM/CPU-bound; más
  paralelismo en máquinas chicas *empeora* el wall-clock).
- No corras la suite junto con el servidor AMH (`amh start`) o lint en
  la misma máquina: la contention degrada todo ~3x y los tiempos que
  ves no son representativos.

## Checklist para un test nuevo

- [ ] ¿Necesita el modelo real de verdad? Si la duda es sí → usá fake.
- [ ] `openTestStore` (no `openStore`) para stores de test.
- [ ] dataDir propio por test (`mkdtemp` + limpieza en `afterEach`).
- [ ] Si usa modelo real: `sharedRealProvider()` + exclusiones en
      `test:hermetic`.
- [ ] Sin `setTimeout` fijos para sincronización: esperá el evento/estado
      (los sleeps de 250–500 ms que existen son deuda conocida).
- [ ] `npm run typecheck` + `npm run lint` + suite verde antes de commit.
