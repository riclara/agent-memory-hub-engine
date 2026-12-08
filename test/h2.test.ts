// 3f: test de INTEGRACIÓN — usa el modelo real y cache compartido en
// /tmp (la primera corrida descarga; requiere red). Para correr solo
// los herméticos: `npm run test:hermetic`.
import { describe, it, expect, beforeAll } from "vitest";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "../src/embeddings/index.js";
import { MODEL_CACHE_DIR, REAL_MODEL_ID, REAL_MODEL_DIM } from "./helpers/real-model.js";

// Cache compartido entre corridas del test (el modelo se descarga una
// sola vez por máquina; D3). Mismo dir que el helper de modelo real.
const CACHE_DIR = MODEL_CACHE_DIR;

let provider: EmbeddingProvider;

beforeAll(() => {
  provider = createEmbeddingProvider(
    { model_id: REAL_MODEL_ID, dim: REAL_MODEL_DIM },
    CACHE_DIR,
  );
});

describe("H2: EmbeddingProvider (transformers.js in-process)", () => {
  it("vectoriza textos mixtos es/en a 384 dims normalizados", async () => {
    const vectors = await provider.embed([
      "El agente debe recordar las decisiones de arquitectura",
      "The hub stores long-term memory for agents",
    ]);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) {
      expect(v).toBeInstanceOf(Float32Array);
      expect(v.length).toBe(384);
      // normalize: true → norma ~1
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      expect(norm).toBeCloseTo(1, 3);
    }
  }, 600_000); // la primera corrida descarga el modelo

  it("determinismo: mismo input → mismo vector", async () => {
    const a = await provider.embed(["texto de prueba"]);
    const b = await provider.embed(["texto de prueba"]);
    expect(Array.from(a[0])).toEqual(Array.from(b[0]));
  });

  it("latencia < 300 ms por texto en CPU (warm)", async () => {
    await provider.embed(["warmup"]); // calienta
    const textos = Array.from({ length: 8 }, (_, i) => `frase ${i} de prueba`);
    const t0 = performance.now();
    await provider.embed(textos);
    const perText = (performance.now() - t0) / textos.length;
    expect(perText).toBeLessThan(300);
  });

  it("lote vacío → lista vacía", async () => {
    const vectors = await provider.embed([]);
    expect(vectors).toEqual([]);
  });

  it("el modelo queda cacheado en el cache dir (arranques siguientes offline)", async () => {
    const files = await readdir(path.join(CACHE_DIR, "models"));
    expect(files.length).toBeGreaterThan(0);
  });

  it("segunda instancia con el mismo cache vectoriza sin re-descargar", async () => {
    const p2 = createEmbeddingProvider(
      { model_id: "paraphrase-multilingual-MiniLM-L12-v2", dim: 384 },
      CACHE_DIR,
    );
    const v = await p2.embed(["mismo texto"]);
    expect(v[0].length).toBe(384);
  });

  it("modelo desconocido → fail loud (D4)", () => {
    expect(() =>
      createEmbeddingProvider({ model_id: "modelo-inexistente", dim: 384 }, CACHE_DIR),
    ).toThrow(/desconocido/);
  });
});