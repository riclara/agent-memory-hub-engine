// Auto-skip de duplicados por similitud (fix dic 2026): un corpus
// repetitivo (p.ej. CSS re-destilado por sesión) generaba muchos
// duplicados de confianza MEDIA que iban a revisión humana. Si el texto
// nuevo es casi idéntico al candidato (similitud vectorial >=
// `auto_skip_similarity`, default 0,9) y Jev confirmó duplicado, no se
// crea record ni va a revisión: el existente ya lo captura.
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

// Par casi idéntico (similitud ~0.85 con el embedding fake, medida en
// curator-supersede): el nuevo re-destila el mismo hecho que ya está
// recordado. El dictamen se scriptea, así que la semántica no importa;
// lo que brackets los umbrales 0.5/0.99 es la similitud.
const TEXTO_VIEJO = "LiteLLM de valle fijado por digest en v1.106.12";
const TEXTO_NUEVO = "LiteLLM de valle actualizado por digest a v1.109.5";

function deps(autoSkipSimilarity: number): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    candidateThreshold: 0.3,
    autoSkipSimilarity,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-dup-"));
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

/** Raw nuevo (casi idéntico al record existente) → hay candidato ~0.85. */
async function sembrarPar(): Promise<string> {
  await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
  const raw = await service.capture({ texto: TEXTO_NUEVO });
  return raw.id;
}

async function counts() {
  const recs = await store.pg.query("SELECT count(*)::int AS n FROM records");
  const rev = await store.pg.query(
    "SELECT count(*)::int AS n FROM review_items",
  );
  return { records: recs.rows[0].n as number, review: rev.rows[0].n as number };
}

describe("auto-skip por similitud (duplicado de confianza media)", () => {
  it("similitud >= umbral + Jev confirma duplicado → no se crea ni se revisa", async () => {
    const rawId = await sembrarPar();
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    // Duplicado de confianza MEDIA (0.7 → banda mid) con yes=true.
    decision.script({ yes: true, confidence: 0.7 });

    // Umbral 0.5: la similitud ~0.85 del par lo supera → auto-skip.
    const { resumen } = await runCurator(deps(0.5));

    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0);
    const c = await counts();
    expect(c.records).toBe(1); // solo el existente
    expect(c.review).toBe(0); // no ensucia la cola

    // El dictamen de Jev igual queda auditado (trazabilidad).
    const aud = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM curator_decisions WHERE kind = 'duplicate'",
    );
    expect(aud.rows).toHaveLength(1);
  });

  it("umbral alto (no alcanzado) → comportamiento previo: se crea y va a revisión", async () => {
    const rawId = await sembrarPar();
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: true, confidence: 0.7 });

    // Umbral 0.99: la similitud ~0.85 NO lo alcanza → mid band normal.
    const { resumen } = await runCurator(deps(0.99));

    expect(resumen.records_creados).toBe(1);
    expect(resumen.review_items_creados).toBe(1);
    const c = await counts();
    expect(c.records).toBe(2);
    expect(c.review).toBe(1);
  });

  it("Jev dice que NO es duplicado (mid) → no se auto-salte aunque la similitud sea alta", async () => {
    const rawId = await sembrarPar();
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    // yes=false con confianza media: el guard `dup.yes` evita el skip
    // silencioso (preferimos ruido revisable a perder un record).
    decision.script({ yes: false, confidence: 0.7 });

    const { resumen } = await runCurator(deps(0.5));

    expect(resumen.records_creados).toBe(1);
    expect(resumen.review_items_creados).toBe(1);
    const c = await counts();
    expect(c.records).toBe(2);
    expect(c.review).toBe(1);
  });
});
