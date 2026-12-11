// Contexto de grounding (etapa 4b de la destilación progresiva): cada
// candidato se juzga contra SU vecindario dirigido (top-3 records por
// candidato, texto completo, requisito vectorial). Estos tests verifican la
// composición de ese contexto: texto completo, requisito vectorial (sin
// ruido léxico solo-FTS), presupuesto y la regla "el primer record entra
// siempre". Más la regresión de tokens largos en la consulta FTS (que
// tiraba la búsqueda completa).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { runCurator, type CuratorDeps } from "../src/curator/index.js";
import { buildFtsTsquery } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import {
  MockCuratorLLM,
  MockDecisionProvider,
} from "./helpers/curator-mocks.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let embeddings: FakeEmbeddingProvider;
let llm: MockCuratorLLM;
let decision: MockDecisionProvider;

// Prefijo compartido: los embeddings fake hacen similares a los textos que
// comparten prefijo (mismo criterio que curator-distill-aware.test.ts).
const PREFIJO = "LiteLLM de valle fijado por digest en v1.106.12";

function deps(overrides: Partial<CuratorDeps> = {}): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    // Umbral alto: el dictamen no interfiere — estos tests miran SOLO el
    // contexto que llegó a ground().
    candidateThreshold: 0.99,
    autoSkipSimilarity: 0.85,
    ...overrides,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-grounding-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
    "pi",
  );
  llm = new MockCuratorLLM();
  decision = new MockDecisionProvider();
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("tokens largos en la consulta FTS", () => {
  // Regresión: un token >2000 chars (hash, base64, código minificado en
  // transcripts reales) hacía fallar `to_tsquery` con "word is too long" y
  // tiraba la consulta COMPLETA de searchRecords → la curación procedía sin
  // contexto de memoria (fuente de duplicados).
  it("buildFtsTsquery trunca tokens largos (la consulta sigue siendo válida)", () => {
    const q = buildFtsTsquery(`deploy ${"a".repeat(3000)} ok`);
    expect(q).toBe(`'deploy' | '${"a".repeat(200)}' | 'ok'`);
    expect(q).not.toContain("a".repeat(201));
  });
});

describe("contexto de grounding (etapa 4b)", () => {
  it("el record entra al contexto con texto COMPLETO (sin truncado)", async () => {
    const largo = `${PREFIJO} ${"x".repeat(3000)}`;
    const r1 = await service.remember({ texto: largo, tipo: "fact" });
    // Raw idéntico al record: la recuperación queda garantizada (self-match).
    await service.capture({ texto: largo });

    await runCurator(deps());

    expect(llm.groundCalls.length).toBeGreaterThanOrEqual(1);
    const contexto = llm.groundCalls[0].contexto;
    const entrado = contexto.find((e) => e.id === r1.id);
    expect(entrado).toBeDefined();
    expect(entrado!.texto).toBe(largo); // completo, sin "…"
  });

  it("requisito vectorial: los hits solo-FTS (ruido léxico) no entran", async () => {
    // Patrón probado en h4-hermetic: similitud vectorial baja pero match FTS
    // exacto → origen "fts". El candidato solo comparte un término raro con
    // el record: no debe entrar al contexto dirigido.
    await service.remember({
      texto: "El usuario corre LiteLLM proxy en localhost:4000",
      tipo: "fact",
    });
    await service.capture({ texto: "litellm modelos" });

    await runCurator(deps());

    expect(llm.distillCalls).toBeGreaterThan(0); // el raw se extrajo igual
    // Sin vecinos válidos el contexto queda vacío → fast-path (sin ground).
    expect(llm.groundCalls.length).toBe(0);
  });

  it("el presupuesto grounding_chars acota el tamaño del contexto", async () => {
    // 8 records casi duplicados (~620 chars c/u): con K=3 por candidato
    // entrarían hasta 3; el presupuesto debe cortar antes.
    for (let i = 0; i < 8; i++) {
      await service.remember({
        texto: `${PREFIJO} ${"y".repeat(560)} variante ${i}`,
        tipo: "fact",
      });
    }
    await service.capture({ texto: `${PREFIJO} ${"y".repeat(560)} novedad` });

    await runCurator(deps({ groundingChars: 1500 }));

    expect(llm.groundCalls.length).toBeGreaterThanOrEqual(1);
    const recibidos = llm.groundCalls[0].contexto;
    expect(recibidos.length).toBeGreaterThan(0);
    const total = recibidos.reduce((a, e) => a + e.texto.length, 0);
    // El presupuesto corta al primer record que desborda (el primero entra
    // siempre): el total no puede superar el presupuesto.
    expect(total).toBeLessThanOrEqual(1500);
    expect(recibidos.length).toBeLessThanOrEqual(3);
  });

  it("el presupuesto no vacía el contexto: el primer record entra siempre", async () => {
    const r1 = await service.remember({
      texto: `${PREFIJO} ${"z".repeat(2000)}`,
      tipo: "fact",
    });
    await service.capture({ texto: `${PREFIJO} ${"z".repeat(2000)}` });

    // Presupuesto menor que un solo record: el contexto no puede quedar vacío.
    await runCurator(deps({ groundingChars: 100 }));

    expect(llm.groundCalls.length).toBeGreaterThanOrEqual(1);
    expect(llm.groundCalls[0].contexto.some((e) => e.id === r1.id)).toBe(true);
  });
});
