// Contexto temporal de los dictámenes (fix dogfood dic 2026): las
// progresiones del corpus («estado tras el rollback» vs «versión nueva
// adoptada») se dictaminaban como contradicción y llenaban la cola de
// revisión humana. El fix:
// 1. El par de dictamen viaja con las fechas de cada lado (raw del lado
//    nuevo, records.created_at del lado existente) → `aFecha`/`bFecha`
//    (caminos secuencial y triple) y `*_fecha` en el state del request.
// 2. La instrucción de contradicción incluye la regla de EVOLUCIÓN
//    temporal: momentos distintos ≠ contradicción.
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
import { TypeSafeDecisionProvider } from "../src/curator/providers.js";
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

// Fechas fijas y DISTINTAS para discriminar los dos lados del par.
const RAW_DATE = "2026-12-05T10:00:00Z"; // el hecho nuevo se registra después
const REC_DATE = "2026-11-01T10:00:00Z"; // el record existente es más viejo

function deps(): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    candidateThreshold: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-ctx-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
  });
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

/** Texto IDÉNTICO en raw y record existente → similitud 1 (embedding fake). */
const TEXTO = "estado de producción en pico tras el rollback";

async function sembrarPar(): Promise<string> {
  const raw = await service.capture({ texto: TEXTO });
  await service.remember({ texto: TEXTO, tipo: "fact" });
  await store.pg.query("UPDATE raw_entries SET created_at = $1", [RAW_DATE]);
  await store.pg.query("UPDATE records SET created_at = $1", [REC_DATE]);
  return raw.id;
}

describe("contexto temporal: preguntas secuenciales llevan fechas", () => {
  it("duplicate/contradiction reciben aFecha (raw) y bFecha (record existente)", async () => {
    const rawId = await sembrarPar();
    llm.distilled = [
      {
        texto: TEXTO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.1 }, // duplicate
      { yes: false, confidence: 0.1 }, // contradiction
      { yes: false, confidence: 0.1 }, // corroboration
    );

    await runCurator(deps());

    const dup = decision.calls.find((c) => c.kind === "duplicate");
    const con = decision.calls.find((c) => c.kind === "contradiction");
    expect(dup).toBeDefined();
    expect(con).toBeDefined();
    // Lado nuevo = fecha del raw; lado existente = created_at del record.
    expect(dup?.aFecha).toBe("2026-12-05");
    expect(dup?.bFecha).toBe("2026-11-01");
    expect(con?.aFecha).toBe("2026-12-05");
    expect(con?.bFecha).toBe("2026-11-01");
  });

  it("sin fechas disponibles (raws sin fecha) las preguntas siguen funcionando", async () => {
    // created_at NOT NULL DEFAULT now(): siempre hay fecha. Este caso
    // verifica que el campo es opcional en el contrato y no rompe el
    // camino cuando el provider no lo usa.
    const raw = await service.capture({ texto: TEXTO });
    await service.remember({ texto: TEXTO, tipo: "fact" });
    llm.distilled = [
      {
        texto: TEXTO,
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(1);
  });
});

describe("contexto temporal: el triplete recibe las fechas", () => {
  /** Provider que solo implementa el triplete y espía el pair recibido. */
  class TripletSpy implements DecisionProvider {
    readonly id = "triplet-spy";
    readonly pairs: Array<{
      nueva: string;
      existente: string;
      nuevaFecha?: string;
      existenteFecha?: string;
    }> = [];

    async decide(question: DecisionQuestion): Promise<Decision> {
      throw new Error(`decide() inesperado para kind=${question.kind}`);
    }

    async decideTriplet(pair: {
      nueva: string;
      existente: string;
      nuevaFecha?: string;
      existenteFecha?: string;
    }): Promise<{
      duplicate: Decision;
      contradiction: Decision;
      corroboration: Decision;
      supersede: Decision;
    }> {
      this.pairs.push(pair);
      const no: Decision = { yes: false, confidence: 0.1 };
      return { duplicate: no, contradiction: no, corroboration: no, supersede: no };
    }
  }

  it("decideTriplet recibe nuevaFecha/existenteFecha del par", async () => {
    const rawId = await sembrarPar();
    llm.distilled = [
      {
        texto: TEXTO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    const spy = new TripletSpy();
    const { resumen } = await runCurator({ ...deps(), decision: spy });

    expect(spy.pairs).toHaveLength(1);
    expect(spy.pairs[0].nuevaFecha).toBe("2026-12-05");
    expect(spy.pairs[0].existenteFecha).toBe("2026-11-01");
    expect(resumen.records_creados).toBe(1);
  });
});

describe("TypeSafe: el request lleva fechas y la regla de evolución", () => {
  /** Forma del request TypeSafe que interesa asserting (state + questions). */
  interface TypeSafeBody {
    state: Record<string, unknown>;
    questions: Record<string, { instructions: string }>;
  }

  const answers = {
    answers: {
      duplicate: { noul: 0.1 },
      contradiction: { noul: 0.2 },
      corroboration: { noul: 0.1 },
      supersede: { noul: 0.1 },
    },
  };

  it("decideTriplet y decide() mandan *_fecha en el state y la regla EVOLUCIÓN", async () => {
    const bodies: TypeSafeBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as TypeSafeBody);
      return new Response(JSON.stringify(answers), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const provider = new TypeSafeDecisionProvider(
        "https://example.test",
        "jev-latest",
      );
      await provider.decideTriplet({
        nueva: "adoptada v0.34",
        existente: "tras el rollback v0.33",
        nuevaFecha: "2026-12-05",
        existenteFecha: "2026-11-01",
      });
      await provider.decide({
        kind: "contradiction",
        a: "adoptada v0.34",
        b: "tras el rollback v0.33",
        aFecha: "2026-12-05",
        bFecha: "2026-11-01",
      });
    } finally {
      globalThis.fetch = original;
    }

    expect(bodies).toHaveLength(2);
    const triplet = bodies[0];
    expect(triplet.state.afirmacion_nueva_fecha).toBe("2026-12-05");
    expect(triplet.state.afirmacion_existente_fecha).toBe("2026-11-01");
    expect(triplet.questions.contradiction.instructions).toContain(
      "EVOLUCIÓN",
    );
    const single = bodies[1];
    expect(single.state.afirmacion_a_fecha).toBe("2026-12-05");
    expect(single.state.afirmacion_b_fecha).toBe("2026-11-01");
    expect(single.questions.contradiction.instructions).toContain("EVOLUCIÓN");
    // La instrucción debe pedir explícitamente responder no ante
    // momentos distintos (rollback → re-adopción, versión nueva).
    expect(single.questions.contradiction.instructions).toContain("rollback");
  });

  it("sin fechas, el state manda null (contrato backward-compatible)", async () => {
    const bodies: TypeSafeBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as TypeSafeBody);
      return new Response(JSON.stringify(answers), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const provider = new TypeSafeDecisionProvider(
        "https://example.test",
        "jev-latest",
      );
      await provider.decide({ kind: "contradiction", a: "x", b: "y" });
    } finally {
      globalThis.fetch = original;
    }

    expect(bodies[0].state.afirmacion_a_fecha).toBeNull();
    expect(bodies[0].state.afirmacion_b_fecha).toBeNull();
  });
});
