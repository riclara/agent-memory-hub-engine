// Reranker (cross-encoder) en `search`.
//
// Lo que se fija (y por qué):
// 1. Sin rerank activo, el orden es el de RRF y no se paga nada.
// 2. Con rerank activo, `search` trae MÁS candidatos del repo que el límite
//    final y corta DESPUÉS. El bug que este test previene: reordenar los
//    mismos 5 que ya venían no cambia nada (medido en LoCoMo: 48,9% → 48,7%).
// 3. Si el modelo falla, `search` devuelve el orden de RRF (fail-open): un
//    modelo que no carga no puede tumbar la búsqueda de un agente.
// 4. `rerank_score` viaja en el hit para poder explicar el orden.
//
// El reranker se inyecta con un fake determinista: acá se testea el cableado,
// no la calidad del modelo (esa se mide con `npm run bench:recall`, docs/bench.md).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import type { RerankerProvider } from "../src/embeddings/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let embeddings: FakeEmbeddingProvider;

/** Reranker fake: elige el texto que contiene `preferido`. */
class FakeReranker implements RerankerProvider {
  readonly modelId = "fake-reranker";
  cursos: string[][] = [];
  constructor(private readonly preferido: string) {}
  async warmup(): Promise<void> {}
  async score(_query: string, docs: string[]): Promise<number[]> {
    this.cursos.push(docs);
    return docs.map((d) => (d.includes(this.preferido) ? 10 : 0));
  }
}

/** Reranker que explota: sirve para el test de fail-open. */
class BrokenReranker implements RerankerProvider {
  readonly modelId = "broken";
  async warmup(): Promise<void> {}
  async score(): Promise<number[]> {
    throw new Error("modelo no disponible");
  }
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-rerank-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function sembrar(): Promise<void> {
  const service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
  );
  // 8 records con el término común "despliegue" para que todos compitan.
  for (let i = 0; i < 8; i += 1) {
    await service.remember({
      texto: `despliegue nota ${i} ${i === 7 ? "kaniko buildkit" : "detalle"}`,
      tipo: "fact",
    });
  }
}

function conRerank(reranker: RerankerProvider | null) {
  return new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
    "test",
    reranker,
  );
}

async function activarRerank(candidates = 8): Promise<void> {
  await setConfig(store.pg, "search", {
    min_similarity: 0.3,
    rerank: { enabled: true, model_id: "ms-marco-MiniLM-L-6-v2", candidates },
  });
}

describe("search con reranker", () => {
  it("apagado: orden RRF y sin rerank_score", async () => {
    await sembrar();
    const hits = await conRerank(new FakeReranker("kaniko")).search({
      query: "despliegue",
      limite: 5,
    });
    expect(hits.hits).toHaveLength(5);
    expect(hits.hits.every((h) => h.rerank_score === undefined)).toBe(true);
  });

  it("encendido: trae `candidates` del repo y corta a `limite` después", async () => {
    await sembrar();
    await activarRerank(8);
    const ranker = new FakeReranker("kaniko");
    const hits = await conRerank(ranker).search({ query: "despliegue", limite: 3 });
    expect(hits.hits).toHaveLength(3);
    // Se re-puntuaron 8 candidatos, no 3 (el bug que esto previene).
    expect(ranker.cursos[0]).toHaveLength(8);
    // El preferido quedó primero, con su score.
    expect(hits.hits[0].texto).toContain("kaniko");
    expect(hits.hits[0].rerank_score).toBe(10);
  });

  it("un reranker que falla no rompe la búsqueda (fail-open)", async () => {
    await sembrar();
    await activarRerank(8);
    const hits = await conRerank(new BrokenReranker()).search({
      query: "despliegue",
      limite: 5,
    });
    expect(hits.hits).toHaveLength(5);
    expect(hits.hits.every((h) => h.rerank_score === undefined)).toBe(true);
  });

  it("el orden con rerank es por score y estable ante empates", async () => {
    await sembrar();
    await activarRerank(8);
    const hits = await conRerank(new FakeReranker("kaniko")).search({
      query: "despliegue",
      limite: 8,
    });
    const scores = hits.hits.map((h) => h.rerank_score ?? 0);
    expect(scores[0]).toBe(10);
    // El resto empata en 0 y conserva el orden previo (no se baraja).
    expect(scores.slice(1).every((s) => s === 0)).toBe(true);
  });
});

describe("config.search.rerank (validación)", () => {
  it("acepta el objeto completo y rechaza lo inválido", async () => {
    const { validateConfig } = await import("../src/config.js");
    const ok = await validateConfig(store.pg);
    expect(ok.ok).toBe(true);

    const { validateSearchValue } = await import("../src/config.js");
    expect(
      validateSearchValue({
        min_similarity: 0.3,
        rerank: { enabled: true, model_id: "ms-marco-MiniLM-L-6-v2", candidates: 20 },
      }),
    ).toEqual([]);
    expect(
      validateSearchValue({ min_similarity: 0.3, rerank: { enabled: "sí" } }),
    ).toEqual(["config.search.rerank.enabled inválido (booleano)"]);
    expect(
      validateSearchValue({
        min_similarity: 0.3,
        rerank: { enabled: true, model_id: "modelo-inventado" },
      }).join(),
    ).toMatch(/model_id desconocido/);
    expect(
      validateSearchValue({
        min_similarity: 0.3,
        rerank: { enabled: true, candidates: 0 },
      }).join(),
    ).toMatch(/candidates inválido/);
    // Una clave nueva sin validar no puede pasar en silencio.
    expect(
      validateSearchValue({
        min_similarity: 0.3,
        rerank: { enabled: true, umbral: 0.5 },
      }).join(),
    ).toMatch(/clave desconocida "umbral"/);
  });
});

describe("fail-open con aviso (el silencio ocultaba el problema)", () => {
  it("avisa una sola vez cuando el modelo falla, y sigue sirviendo", async () => {
    await sembrar();
    await activarRerank(8);
    const avisos: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => avisos.push(args);
    try {
      const svc = conRerank(new BrokenReranker());
      await svc.search({ query: "despliegue", limite: 3 });
      await svc.search({ query: "despliegue", limite: 3 });
      await svc.search({ query: "despliegue", limite: 3 });
    } finally {
      console.warn = original;
    }
    // Un aviso, no uno por request.
    const propios = avisos.filter((a) => String(a[0]).includes("rerank"));
    expect(propios).toHaveLength(1);
    expect(String(propios[0][0])).toContain("modelo no disponible");
  });
});
