// Detener una corrida del curador (cancelación cooperativa).
//
// `cancelCuratorRun` aborta el AbortController de la corrida en curso; el
// pipeline lo chequea en el próximo checkpoint (y las llamadas al provider en
// vuelo reciben el signal). El job queda `cancelled` —estado terminal propio
// (migración 014)—, distinto de `failed`: detener es una acción válida del
// usuario, no una falla. Lo commiteado conserva su watermark (reintentable).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import {
  runCurator,
  curatorEnCurso,
  cancelCuratorRun,
  type CuratorDeps,
} from "../src/curator/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import { MemoryService } from "../src/memory/index.js";
import { PgMemoryRepository } from "../src/memory/repository.js";
import {
  MockCuratorLLM,
  MockDecisionProvider,
} from "./helpers/curator-mocks.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let llm: MockCuratorLLM;
let decision: MockDecisionProvider;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-cancel-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  const emb = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(PgMemoryRepository.fromStore(store.pg), emb);
  llm = new MockCuratorLLM();
  decision = new MockDecisionProvider();
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

const deps = (): CuratorDeps => ({
  pg: store.pg as never,
  embeddings: new FakeEmbeddingProvider("fake-model", 384),
  decision,
  llm,
  thresholds: { high: 0.9, low: 0.5 },
  candidateThreshold: 0.45,
  maxBatchSize: 10,
  batchSize: 10,
});

/** LLM que se queda en vuelo dentro de `distill` hasta que lo liberamos. */
class LLMLento extends MockCuratorLLM {
  private soltar!: () => void;
  private readonly espera = new Promise<void>((ok) => {
    this.soltar = ok;
  });
  liberar(): void {
    this.soltar();
  }
  override async distill(
    batch: Parameters<MockCuratorLLM["distill"]>[0],
    existing: Parameters<MockCuratorLLM["distill"]>[1],
    opts?: Parameters<MockCuratorLLM["distill"]>[2],
  ) {
    await this.espera;
    return super.distill(batch, existing, opts);
  }
}

describe("detener una corrida", () => {
  it("cancelar una corrida en curso la detiene y deja el job cancelled", async () => {
    await service.capture({ texto: "material para cancelar" });
    const lento = new LLMLento();
    const primera = runCurator({ ...deps(), llm: lento });
    try {
      // Esperar a que la corrida esté en vuelo (sin sleep a ciegas).
      for (let i = 0; i < 200 && curatorEnCurso() === null; i += 1) {
        await new Promise((ok) => setTimeout(ok, 10));
      }
      expect(curatorEnCurso()).toBeInstanceOf(Date);
      // Hay una corrida detenable.
      expect(cancelCuratorRun()).toBe(true);
    } finally {
      // Liberar el distill para que la corrida llegue al próximo checkpoint
      // (aunque un assert de arriba haya fallado, no dejar la corrida colgada).
      lento.liberar();
    }

    // La corrida rechaza con curator_cancelled (no con un error genérico).
    await expect(primera).rejects.toMatchObject({ code: "curator_cancelled" });

    // El job queda `cancelled` y SIN error (detener no es fallar).
    const { rows } = await store.pg.query<{
      status: string;
      error: string | null;
    }>("SELECT status, error FROM jobs WHERE status = 'cancelled'");
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBeNull();

    // El lock se liberó y ya no hay corrida detenable.
    expect(curatorEnCurso()).toBeNull();
    expect(cancelCuratorRun()).toBe(false);
  }, 30_000);

  it("cancelCuratorRun sin corrida en curso devuelve false", () => {
    expect(cancelCuratorRun()).toBe(false);
  });
});