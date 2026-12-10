// H4 de integración — usa el modelo real (cache /tmp/amh-h2-model-cache).
// Criterio de aceptación: query ES encuentra record EN y viceversa (D3).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embeddings/index.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import {
  sharedRealProvider,
  REAL_MODEL_ID,
  REAL_MODEL_DIM,
} from "./helpers/real-model.js";

let dataDir: string;
let store: Store;
let provider: EmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h4-model-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  // ensureDefaults siembra el default de producción (bge-m3/1024), pero el
  // provider real de este test es MiniLM/384: alinear la config o
  // assertEmbedding tira embedding_mismatch (mismo patrón que los tests fake
  // con fake-model/384).
  await setConfig(store.pg, "embedding", {
    model_id: REAL_MODEL_ID,
    dim: REAL_MODEL_DIM,
  });
  // Singleton: el pipeline ONNX se carga una vez por proceso, no por test.
  provider = sharedRealProvider();
  service = new MemoryService(PgMemoryRepository.fromStore(store.pg), provider);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("H4: búsqueda cross-lingüística (D3)", () => {
  it("query ES encuentra record EN y viceversa", async () => {
    const en = await service.remember({
      texto: "The deployment pipeline runs every night at 3 AM",
      tipo: "fact",
    });
    const es = await service.remember({
      texto: "El pipeline de despliegue corre todas las noches a las 3 AM",
      tipo: "fact",
    });
    const ruido = await service.remember({
      texto: "Preferencia: el usuario odia las reuniones antes de las 9",
      tipo: "preference",
    });

    // Query en español encuentra el record en inglés (y el ruido se
    // queda fuera del top-2: es semánticamente ajeno).
    const resEs = await service.search({
      query: "a qué hora corre el pipeline de despliegue",
      limite: 2,
    });
    expect(resEs.hits.map((h) => h.id)).toContain(en.id);
    expect(resEs.hits.map((h) => h.id)).not.toContain(ruido.id);

    // Query en inglés encuentra el record en español.
    const resEn = await service.search({
      query: "when does the deployment pipeline run",
      limite: 2,
    });
    expect(resEn.hits.map((h) => h.id)).toContain(es.id);
    expect(resEn.hits.map((h) => h.id)).not.toContain(ruido.id);
  });

  it("mixto es/en en una misma query funciona", async () => {
    const rec = await service.remember({
      texto: "Usamos PGlite como embedded storage",
      tipo: "decision",
    });
    const res = await service.search({
      query: "what embedded storage does the hub use PGlite",
      limite: 5,
    });
    expect(res.hits.map((h) => h.id)).toContain(rec.id);
  });
});