// Una corrida del curador a la vez (fail-fast).
//
// El scheduler ya serializa sus propias corridas y dispara como máximo una por
// minuto, así que un cron corto NO duplica la curación. Lo que faltaba era el
// caso `run_curator` por MCP mientras el cron corre: antes la segunda corrida
// ESPERABA en el mutex (un agente quedaba colgado minutos, hasta el timeout de
// su cliente). Ahora falla al instante con `curator_busy`.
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
  CuratorStore,
  type CuratorDeps,
} from "../src/curator/index.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import { MemoryService } from "../src/memory/index.js";
import { PgMemoryRepository } from "../src/memory/repository.js";
import { MockCuratorLLM, MockDecisionProvider } from "./helpers/curator-mocks.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let llm: MockCuratorLLM;
let decision: MockDecisionProvider;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-busy-"));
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

describe("una corrida a la vez", () => {
  it("la segunda corrida falla al instante con curator_busy", async () => {
    await service.capture({ texto: "material único" });
    // La primera se queda en vuelo dentro de `distill` hasta que la liberemos.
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
    const lento = new LLMLento();
    const primera = runCurator({ ...deps(), llm: lento });
    try {
      // Esperar a que la corrida esté en vuelo (sin sleep a ciegas).
      for (let i = 0; i < 100 && curatorEnCurso() === null; i += 1) {
        await new Promise((ok) => setTimeout(ok, 10));
      }
      expect(curatorEnCurso()).toBeInstanceOf(Date);

      const t0 = Date.now();
      const segunda = await runCurator(deps()).catch((e) => e);
      // Falla YA, no espera a que termine la primera.
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(segunda).toMatchObject({ code: "curator_busy" });
      expect(segunda.message).toMatch(/desde \d{4}-/);
    } finally {
      lento.liberar();
    }
    const r = await primera;
    expect(r.jobId).toBeTruthy();
    // Terminada la primera, el candado queda libre.
    expect(curatorEnCurso()).toBeNull();
    const siguiente = await runCurator(deps());
    expect(siguiente.jobId).toBeTruthy();
  }, 30_000);

  it("el candado se libera aunque la corrida falle", async () => {
    await service.capture({ texto: "material" });
    llm.failDistill = true;
    await expect(runCurator(deps())).rejects.toBeTruthy();
    expect(curatorEnCurso()).toBeNull();
    // Una corrida sana entra después del fallo.
    llm.failDistill = false;
    const r = await runCurator(deps());
    expect(r.jobId).toBeTruthy();
  });
});

describe("corrida sin material (cron corto)", () => {
  it("no llama al LLM y deja el resumen vacío", async () => {
    await service.capture({ texto: "material único" });
    await runCurator(deps()); // procesa el raw
    const antes = {
      d: llm.distillCalls,
      t: llm.trackCalls.length,
      p: llm.profileCalls.length,
    };
    const r = await runCurator(deps()); // nada nuevo
    expect(r.resumen).toEqual({
      raw_procesados: 0,
      records_creados: 0,
      records_actualizados: 0,
      transiciones_estado: 0,
      tracks_actualizados: 0,
      profile_refrescado: false,
      review_items_creados: 0,
    });
    // Cero gasto de LLM: las tres etapas están gateadas por "nada nuevo".
    expect(llm.distillCalls - antes.d).toBe(0);
    expect(llm.trackCalls.length - antes.t).toBe(0);
    expect(llm.profileCalls.length - antes.p).toBe(0);
  });
});

describe("poda de jobs", () => {
  it("deja los últimos N y borra el resto", async () => {
    const root = new CuratorStore(store.pg as unknown as SqlExecutor);
    for (let i = 0; i < 12; i += 1) {
      const id = await root.createJob("curate");
      await root.markJobDone(id, {
        raw_procesados: 0,
        records_creados: 0,
        records_actualizados: 0,
        transiciones_estado: 0,
        tracks_actualizados: 0,
        profile_refrescado: false,
        review_items_creados: 0,
      });
    }
    expect(await root.pruneJobs(5)).toBe(7);
    const n = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs",
    );
    expect(n.rows[0].n).toBe(5);
  });
});
