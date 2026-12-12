// Gap 2.7 (dic 2026): olvido suave + refuerzo al recordar.
//  - Refuerzo: cada retrieve incrementa access_count y last_accessed_at.
//  - Decaimiento suave OPT-IN (recency_weight > 0): lo viejo/nunca accedido
//    se de-prioriza en el orden, NUNCA se borra.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig, validateSearchValue } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import { vecToSql } from "../src/memory/types.js";

let dataDir: string;
let store: Store;
let provider: FakeEmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-forget-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  await store.pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
     ON CONFLICT (id) DO UPDATE SET model_id = EXCLUDED.model_id, dim = EXCLUDED.dim`,
  );
  provider = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(PgMemoryRepository.fromStore(store.pg), provider);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function insertRecord(
  text: string,
  lastAccessedDaysAgo?: number,
): Promise<string> {
  const id = crypto.randomUUID();
  const [vec] = await provider.embed([text]);
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by, last_accessed_at)
     VALUES ($1, 'fact', 'learning', $2, ARRAY['k'], $3, 'test',
             CASE WHEN $4::int IS NULL THEN NULL ELSE now() - ($4::int * interval '1 day') END)`,
    [id, text, vecToSql(vec), lastAccessedDaysAgo ?? null],
  );
  return id;
}

describe("gap 2.7: refuerzo al recordar", () => {
  it("un retrieve incrementa access_count y setea last_accessed_at", async () => {
    const id = await insertRecord("litellm proxy gateway valle");
    await service.search({ query: "litellm proxy", limite: 5 });

    const row = await store.pg.query<{ access_count: number; last_accessed_at: Date | null }>(
      "SELECT access_count, last_accessed_at FROM records WHERE id = $1",
      [id],
    );
    expect(row.rows[0].access_count).toBe(1);
    expect(row.rows[0].last_accessed_at).not.toBeNull();

    // Segundo retrieve → refuerzo acumulado.
    await service.search({ query: "litellm proxy", limite: 5 });
    const row2 = await store.pg.query<{ access_count: number }>(
      "SELECT access_count FROM records WHERE id = $1",
      [id],
    );
    expect(row2.rows[0].access_count).toBe(2);
  });
});

describe("gap 2.7: decaimiento suave (opt-in, nunca borra)", () => {
  it("con recency_weight=1, lo accedido hace poco rankea por encima de lo viejo", async () => {
    const texto = "región de despliegue us-east-1";
    const viejo = await insertRecord(texto, 400); // hace 400 días
    const fresco = await insertRecord(texto, 1); // ayer
    await setConfig(store.pg, "search", {
      min_similarity: 0.3,
      recency_weight: 1,
    });

    const res = await service.search({ query: texto, limite: 10 });
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain(viejo); // NO se borra ni se filtra
    expect(ids).toContain(fresco);
    expect(ids.indexOf(fresco)).toBeLessThan(ids.indexOf(viejo));
  });

  it("con recency_weight=0 (default), ambos siguen visibles (sin decaimiento)", async () => {
    const texto = "config del hub puerto 8787";
    const viejo = await insertRecord(texto, 400);
    const fresco = await insertRecord(texto, 1);

    const res = await service.search({ query: texto, limite: 10 });
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain(viejo);
    expect(ids).toContain(fresco);
  });

  it("validateSearchValue rechaza recency_weight fuera de 0..1", () => {
    expect(
      validateSearchValue({ min_similarity: 0.3, recency_weight: 2 }),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/recency_weight/)]));
    expect(
      validateSearchValue({ min_similarity: 0.3, recency_weight: 0.5 }),
    ).toEqual([]);
  });
});
