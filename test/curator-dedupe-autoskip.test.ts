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
import {
  runCurator,
  type CuratorDeps,
  type Decision,
  type DecisionProvider,
  type DecisionQuestion,
} from "../src/curator/index.js";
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

// Gap 2.1 (fix dic 2026): el auto-skip no puede ser ciego. Un par ~85 %
// similar puede ser una ACTUALIZACIÓN («la playlist era X» → «ahora es Y»).
// Si el mismo par trae un dictamen de contradicción/supersede de confianza
// alta, skipear perdería la actualización: no se skipea y la cascada aplica
// la acción correcta (supersede = el viejo queda superseded).
describe("gap 2.1: auto-skip consciente de conflicto (supersede/contradicción)", () => {
  async function sembrarYDestilar(): Promise<string> {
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
    return rawId;
  }

  /** Provider con un único request por par (decideTriplet). */
  class QuadProvider implements DecisionProvider {
    readonly id = "quad";
    readonly triplets: number[] = [];
    constructor(private readonly quad: Record<string, Decision>) {}
    async decide(question: DecisionQuestion): Promise<Decision> {
      throw new Error(`decide() inesperado para kind=${question.kind}`);
    }
    async decideTriplet(): Promise<{
      duplicate: Decision;
      contradiction: Decision;
      corroboration: Decision;
      supersede: Decision;
    }> {
      this.triplets.push(1);
      const q = this.quad as {
        duplicate: Decision;
        contradiction: Decision;
        corroboration: Decision;
        supersede: Decision;
      };
      return q;
    }
  }

  it("duplicado mid + supersede high ⇒ NO se skipea: el viejo queda superseded", async () => {
    await sembrarYDestilar();
    const quad = new QuadProvider({
      duplicate: { yes: true, confidence: 0.7 }, // mid (paráfrasis)
      contradiction: { yes: false, confidence: 0.3 },
      corroboration: { yes: false, confidence: 0.1 },
      supersede: { yes: true, confidence: 0.95 }, // high: actualiza
    });

    const { resumen } = await runCurator({
      ...deps(0.5), // similitud ~0.85 > 0.5 → el auto-skip se dispararía
      decision: quad,
    });

    // El dictamen salió de UN solo request (peek no dispara llamadas).
    expect(quad.triplets).toHaveLength(1);
    // El nuevo entra y el viejo queda superseded (supersede aplicado).
    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(1);
    const recs = await store.pg.query<{ text: string; state: string }>(
      "SELECT text, state FROM records ORDER BY created_at",
    );
    expect(recs.rows.find((r) => r.text === TEXTO_VIEJO)?.state).toBe("superseded");
    expect(recs.rows.find((r) => r.text === TEXTO_NUEVO)?.state).toBe("learning");
  });

  it("duplicado mid + contradicción high ⇒ NO se skipea: ambos quedan disputed", async () => {
    await sembrarYDestilar();
    const quad = new QuadProvider({
      duplicate: { yes: true, confidence: 0.7 },
      contradiction: { yes: true, confidence: 0.95 },
      corroboration: { yes: false, confidence: 0.1 },
      supersede: { yes: false, confidence: 0.2 },
    });

    const { resumen } = await runCurator({ ...deps(0.5), decision: quad });

    expect(quad.triplets).toHaveLength(1);
    expect(resumen.records_creados).toBe(1);
    const recs = await store.pg.query<{ text: string; state: string }>(
      "SELECT text, state FROM records ORDER BY created_at",
    );
    for (const r of recs.rows) expect(r.state).toBe("disputed");
  });

  it("duplicado mid + supersede MID ⇒ el auto-skip se mantiene (solo high bloquea)", async () => {
    await sembrarYDestilar();
    const quad = new QuadProvider({
      duplicate: { yes: true, confidence: 0.7 },
      contradiction: { yes: false, confidence: 0.3 },
      corroboration: { yes: false, confidence: 0.1 },
      supersede: { yes: true, confidence: 0.7 }, // mid: no hay conflicto alto
    });

    const { resumen } = await runCurator({ ...deps(0.5), decision: quad });

    expect(quad.triplets).toHaveLength(1);
    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0);
    const c = await counts();
    expect(c.records).toBe(1); // solo el existente
  });

  it("camino legacy (sin decideTriplet): el memo evita consumir dos veces el dictamen", async () => {
    await sembrarYDestilar();
    // duplicate, CONTRADICTION (para el gate), SUPERSEDE (para el gate y la
    // rama). Si no hubiera memo, el gate consumiría el supersede y la rama
    // pediría otro → «mock agotado» y el supersede no se aplicaría.
    decision.script(
      { yes: true, confidence: 0.7 }, // duplicate: mid
      { yes: false, confidence: 0.3 }, // contradiction: no
      { yes: true, confidence: 0.95 }, // supersede: high
    );

    const { resumen } = await runCurator(deps(0.5));

    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(1);
    const recs = await store.pg.query<{ text: string; state: string }>(
      "SELECT text, state FROM records ORDER BY created_at",
    );
    expect(recs.rows.find((r) => r.text === TEXTO_VIEJO)?.state).toBe("superseded");
    // Una sola consulta por kind (memo), no dos.
    const kinds = decision.calls.map((c) => c.kind);
    expect(kinds.filter((k) => k === "supersede")).toHaveLength(1);
  });
});
