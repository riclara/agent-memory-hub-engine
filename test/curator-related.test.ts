// Gap 2.8 (dic 2026): links asociativos record→record (`related`).
// Un record nuevo que NO dispara señal fuerte (ni duplicado, ni contradicción,
// ni supersede, ni corroboración) queda enlazado al vecino más similar como
// `related`: no afirma verdad ni cambia estado, solo conecta para navegación.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { runCurator, type CuratorDeps } from "../src/curator/index.js";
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

function deps(): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    candidateThreshold: 0.3,
    autoSkipSimilarity: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-rel-"));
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

describe("gap 2.8: links asociativos record→record", () => {
  it("un record nuevo sin señal fuerte se enlaza al vecino como `related`", async () => {
    const viejo = await service.remember({
      texto: "La región de despliegue de valle es us-east-1.",
      tipo: "fact",
    });
    const raw = await service.capture({
      texto: "La región de despliegue de valle tiene un clúster de 3 nodos.",
    });
    llm.distilled = [
      {
        texto: "La región de despliegue de valle tiene un clúster de 3 nodos.",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    // Dictámenes agotados → confianza baja → sin señal fuerte.

    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(1);

    const rel = await store.pg.query<{ kind: string; from_id: string; to_id: string }>(
      "SELECT kind, from_id, to_id FROM record_relations WHERE kind = 'related'",
    );
    expect(rel.rows).toHaveLength(1);
    expect(rel.rows[0].to_id).toBe(viejo.id);

    // El link no cambia el estado de ninguno: ambos siguen en learning.
    const estados = await store.pg.query<{ state: string }>(
      "SELECT state FROM records",
    );
    for (const e of estados.rows) expect(e.state).toBe("learning");

    // Visible en `get` (navegación).
    const detalle = await service.get(rel.rows[0].from_id);
    expect(detalle.relaciones.some((r) => r.kind === "related")).toBe(true);
  });

  it("sin vecino similar, no se inventa un link `related`", async () => {
    const raw = await service.capture({
      texto: "receta de pan casero con harina y agua",
    });
    llm.distilled = [
      {
        texto: "Una receta de pan casero lleva harina y agua.",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    await runCurator(deps());

    const rel = await store.pg.query(
      "SELECT kind FROM record_relations WHERE kind = 'related'",
    );
    expect(rel.rows).toHaveLength(0);
  });
});
