// Destilador consciente de la memoria (causa raíz de los duplicados, dic
// 2026): antes de destilar, el pipeline recupera los records existentes más
// relevantes (búsqueda híbrida) y se los pasa al destilador, que puede
// marcar un hecho como CUBIERTO (`accion: "skip"` + `target_id`) en lugar de
// re-destilarlo. Esto evita el trabajo humano de la cola de duplicados.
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

// Pareja con prefijo compartido: el embedding fake les da similitud ~0.85,
// suficiente para que la recuperación híbrida (piso 0.3) encuentre el record.
const TEXTO_VIEJO = "LiteLLM de valle fijado por digest en v1.106.12";
const TEXTO_NUEVO = "LiteLLM de valle actualizado por digest a v1.109.5";
const UUID_CERO = "00000000-0000-0000-0000-000000000000";

function deps(candidateThreshold = 0.3): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    candidateThreshold,
    autoSkipSimilarity: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-distill-"));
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

async function countRecords(): Promise<number> {
  const res = await store.pg.query("SELECT count(*)::int AS n FROM records");
  return res.rows[0].n as number;
}

describe("destilador consciente de la memoria", () => {
  it("el destilador recibe los records existentes (recuperación híbrida)", async () => {
    const r1 = await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
    await service.capture({ texto: TEXTO_NUEVO });

    // candidateThreshold alto para que el flujo posterior no dependa del
    // dictamen: este test mira SOLO que la recuperación llegue al destilador.
    await runCurator(deps(0.99));

    // El destilador fue llamado y recibió el record existente (r1) como
    // contexto — es la causa raíz corregida: ya no es ciega a la memoria.
    expect(llm.distillExistingCalls.length).toBeGreaterThanOrEqual(1);
    const recibidos = llm.distillExistingCalls.flat();
    expect(recibidos.some((e) => e.id === r1.id)).toBe(true);
  });

  it("skip con target_id válido → no se inserta, no ensucia la cola y queda auditado", async () => {
    const r1 = await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
    const raw = await service.capture({ texto: TEXTO_NUEVO });

    // El destilador marca el hecho como CUBIERTO por el record existente.
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "skip",
        target_id: r1.id,
      },
    ];

    const { resumen } = await runCurator(deps());

    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0); // cero trabajo humano
    expect(await countRecords()).toBe(1); // solo el existente

    // Trazabilidad: el "ya estaba cubierto" queda auditado.
    const aud = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM curator_decisions WHERE kind = 'duplicate'",
    );
    expect(aud.rows.length).toBeGreaterThanOrEqual(1);
  });

  it("skip con target_id inexistente → cae al flujo normal (no explota)", async () => {
    const raw = await service.capture({ texto: TEXTO_NUEVO });

    // Memoria vacía + target que no existe: el skip no se aplica y el hecho
    // se procesa por el camino normal (sin candidatos → store).
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "skip",
        target_id: UUID_CERO,
      },
    ];

    const { resumen } = await runCurator(deps());

    expect(resumen.records_creados).toBe(1);
    expect(await countRecords()).toBe(1);
  });
});