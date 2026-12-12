// Gap 2.2 (dic 2026): verificación de FIDELIDAD record↔raw antes de store.
// La guarda de provenance solo valida que los raw_ids existan; esto valida
// que el contenido se siga del material. Lo no-fiel NO se descarta: entra
// como `learning` y va a revisión (`low_confidence`).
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
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-fid-"));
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

describe("gap 2.2: verificación de fidelidad record↔raw", () => {
  it("el record no-fiel entra como learning + revisión; el fiel sigue normal", async () => {
    const raw = await service.capture({
      texto: "El deploy de producción usa la región us-east-1 y el puerto 8787.",
    });
    llm.distilled = [
      {
        texto: "El deploy de producción usa la región us-east-1.",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
      {
        texto: "El deploy de producción usa la región eu-west-1 y TLS 1.3.", // inventa
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    llm.fidelityVerdicts = [
      { indice: 0, fiel: true, confidence: 0.95 },
      { indice: 1, fiel: false, confidence: 0.9, motivo: "región y TLS no están en el raw" },
    ];

    const { resumen } = await runCurator(deps());

    // Una sola llamada de verificación para todo el lote.
    expect(llm.fidelityCalls).toBe(1);
    expect(resumen.records_creados).toBe(2); // nada se pierde
    expect(resumen.review_items_creados).toBe(1);

    const recs = await store.pg.query<{ text: string; state: string }>(
      "SELECT text, state FROM records",
    );
    expect(recs.rows).toHaveLength(2);
    for (const r of recs.rows) expect(r.state).toBe("learning");

    const rev = await store.pg.query<{ kind: string; resumen: string }>(
      "SELECT kind, payload->>'resumen' AS resumen FROM review_items",
    );
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0].kind).toBe("low_confidence");
    expect(rev.rows[0].resumen).toMatch(/infidelidad/i);
  });

  it("fidelityCheck: false apaga la verificación (0 llamadas, 0 revisiones)", async () => {
    const raw = await service.capture({ texto: "Dato cualquiera del raw." });
    llm.distilled = [
      {
        texto: "Dato inventado que no está en el raw.",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    // Aunque el verificador marcaría infiel, no se llama.
    llm.fidelityVerdicts = [{ indice: 0, fiel: false, confidence: 0.99 }];

    const { resumen } = await runCurator({
      ...deps(),
      fidelityCheck: false,
    });

    expect(llm.fidelityCalls).toBe(0);
    expect(resumen.records_creados).toBe(1);
    expect(resumen.review_items_creados).toBe(0);
  });

  it("provider sin verificarFidelidad: retrocompatible (no rompe)", async () => {
    const raw = await service.capture({ texto: "Un hecho del raw." });
    const llmSinVerificar = {
      id: "sin-fidelidad",
      distill: async (batch: { id: string; text: string }[]) =>
        batch.map((b) => ({
          texto: b.text,
          tipo: "fact" as const,
          keywords: [],
          raw_ids: [b.id],
          accion: "store" as const,
          target_id: null,
        })),
      ground: async (c: { texto: string }[]) =>
        c.map((_, i) => ({ indice: i, accion: "store" as const, target_id: null })),
      groundTracks: async () => [],
      refreshProfile: async () => "",
    };
    void raw;
    const { resumen } = await runCurator({
      ...deps(),
      llm: llmSinVerificar,
    });
    expect(resumen.records_creados).toBe(1);
    expect(resumen.review_items_creados).toBe(0);
  });
});
