// Supersede (opción 2, dogfood dic 2026): cuando la contradicción NO
// dispara porque el par es evolución temporal, el curador pregunta si el
// record nuevo REEMPLAZA al existente. Con confianza alta aplica la misma
// semántica que la resolución humana «keep» de review-actions: el nuevo
// entra como record y el existente pasa a `superseded` con relación
// `supersedes`. Sin confianza alta, comportamiento previo (conviven).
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

// Par de evolución temporal (similitud ~0.85 con el embedding fake):
// el viejo queda desactualizado por el nuevo.
const TEXTO_VIEJO = "LiteLLM de valle fijado por digest en v1.106.12";
const TEXTO_NUEVO = "LiteLLM de valle actualizado por digest a v1.109.5";

function deps(): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    // Bajo a propósito: con el embedding fake, textos que comparten
    // prefijo dan ~0.85 y el default 0.85 quedaría al borde.
    candidateThreshold: 0.3,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-sup-"));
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

/** Raw nuevo (destilado) + record existente viejo → hay candidato. */
async function sembrarPar(): Promise<string> {
  const raw = await service.capture({ texto: TEXTO_NUEVO });
  await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
  return raw.id;
}

async function records() {
  const res = await store.pg.query<{
    id: string;
    text: string;
    state: string;
  }>("SELECT id, text, state FROM records ORDER BY created_at");
  return res.rows;
}

describe("supersede con confianza alta: el viejo queda superseded", () => {
  it("camino secuencial: inserta el nuevo, debunkea el viejo y enlaza supersedes", async () => {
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
    decision.script(
      { yes: false, confidence: 0.2 }, // duplicate: no son el mismo hecho
      { yes: false, confidence: 0.3 }, // contradiction: no (es evolución)
      { yes: true, confidence: 0.95 }, // supersede: el nuevo reemplaza
    );

    const { resumen } = await runCurator(deps());

    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(1);

    const recs = await records();
    expect(recs).toHaveLength(2);
    const viejo = recs.find((r) => r.text === TEXTO_VIEJO);
    const nuevo = recs.find((r) => r.text === TEXTO_NUEVO);
    expect(viejo?.state).toBe("superseded"); // el viejo NO se borra ni se modifica
    expect(nuevo?.state).toBe("learning"); // el nuevo entra tentativo

    // Relación supersedes: del nuevo hacia el viejo (linaje visible).
    const rel = await store.pg.query<{ kind: string; from_id: string; to_id: string }>(
      "SELECT kind, from_id, to_id FROM record_relations",
    );
    const sup = rel.rows.find((r) => r.kind === "supersedes");
    expect(sup).toBeDefined();
    expect(sup!.from_id).toBe(nuevo!.id);
    expect(sup!.to_id).toBe(viejo!.id);

    // Provenance del nuevo: cita su raw.
    const prov = await store.pg.query<{ raw_id: string }>(
      "SELECT raw_id FROM record_sources WHERE record_id = $1",
      [nuevo!.id],
    );
    expect(prov.rows.map((r) => r.raw_id)).toContain(rawId);

    // Auditoría: el dictamen supersede quedó registrado (con sus pares).
    const aud = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM curator_decisions",
    );
    const kinds = aud.rows.map((r) => r.kind);
    expect(kinds).toContain("supersede");

    // Gap 2.3 fase 2: intervalos de validez (event-time).
    const fechas = await store.pg.query<{
      text: string;
      t_valid: Date;
      t_invalid: Date | null;
    }>("SELECT text, t_valid, t_invalid FROM records");
    const v = fechas.rows.find((r) => r.text === TEXTO_VIEJO)!;
    const n = fechas.rows.find((r) => r.text === TEXTO_NUEVO)!;
    expect(v.t_invalid).not.toBeNull();
    expect(n.t_invalid).toBeNull();
    // El viejo se invalida cuando empieza a regir el nuevo.
    expect(new Date(v.t_invalid!).getTime()).toBe(new Date(n.t_valid).getTime());
    expect(kinds).toContain("duplicate");
    expect(kinds).toContain("contradiction");
  });

  it("camino decideTriplet: mismo efecto y el pair lleva las fechas", async () => {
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

    class QuadSpy implements DecisionProvider {
      readonly id = "quad-spy";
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
        return {
          duplicate: { yes: false, confidence: 0.2 },
          contradiction: { yes: false, confidence: 0.3 },
          corroboration: { yes: false, confidence: 0.1 },
          supersede: { yes: true, confidence: 0.95 },
        };
      }
    }

    const spy = new QuadSpy();
    const { resumen } = await runCurator({ ...deps(), decision: spy });

    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(1);
    expect(spy.pairs).toHaveLength(1);
    const recs = await records();
    expect(recs.find((r) => r.text === TEXTO_VIEJO)?.state).toBe("superseded");
    expect(recs.find((r) => r.text === TEXTO_NUEVO)?.state).toBe("learning");
  });

  it("confianza media: NO se aplica — conviven los dos (comportamiento previo)", async () => {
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
    decision.script(
      { yes: false, confidence: 0.2 }, // duplicate
      { yes: false, confidence: 0.3 }, // contradiction
      { yes: true, confidence: 0.7 }, // supersede: sí, pero confianza MEDIA
      { yes: false, confidence: 0.2 }, // corroboration
    );

    const { resumen } = await runCurator(deps());

    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(0);
    const recs = await records();
    expect(recs).toHaveLength(2);
    // El viejo sigue como estaba (learning): nada se retira en silencio.
    expect(recs.find((r) => r.text === TEXTO_VIEJO)?.state).toBe("learning");
    const rel = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM record_relations WHERE kind = 'supersedes'",
    );
    expect(rel.rows).toHaveLength(0);
    // Pero el dictamen igual se audita (preferimos ruido auditable).
    const aud = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM curator_decisions WHERE kind = 'supersede'",
    );
    expect(aud.rows).toHaveLength(1);
  });
});

describe("TypeSafe: el dictamen supersede viaja en el request", () => {
  interface TypeSafeBody {
    state: Record<string, unknown>;
    questions: Record<string, { instructions: string }>;
  }

  it("decideTriplet pregunta las CUATRO (incluido supersede con su regla)", async () => {
    const bodies: TypeSafeBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as TypeSafeBody);
      return new Response(
        JSON.stringify({
          answers: {
            duplicate: { noul: 0.2 },
            contradiction: { noul: 0.3 },
            corroboration: { noul: 0.1 },
            supersede: { noul: 0.95 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    let decision4: Decision | undefined;
    try {
      const provider = new TypeSafeDecisionProvider(
        "https://example.test",
        "jev-latest",
      );
      const t = await provider.decideTriplet({
        nueva: TEXTO_NUEVO,
        existente: TEXTO_VIEJO,
        nuevaFecha: "2026-12-09",
        existenteFecha: "2026-11-20",
      });
      decision4 = t.supersede;
    } finally {
      globalThis.fetch = original;
    }

    expect(bodies).toHaveLength(1);
    const body = bodies[0];
    expect(Object.keys(body.questions).sort()).toEqual(
      ["contradiction", "corroboration", "duplicate", "supersede"].sort(),
    );
    expect(body.questions.supersede.instructions).toContain("REEMPLAZA");
    expect(body.state.afirmacion_nueva_fecha).toBe("2026-12-09");
    expect(body.state.afirmacion_existente_fecha).toBe("2026-11-20");
    expect(decision4?.yes).toBe(true);
    expect(decision4?.confidence).toBe(0.95);
  });

  it("decide({kind: supersede}) manda el state con fechas (camino legacy/secuencial)", async () => {
    const bodies: TypeSafeBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as TypeSafeBody);
      return new Response(
        JSON.stringify({ answers: { supersede: { noul: 0.95 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const provider = new TypeSafeDecisionProvider(
        "https://example.test",
        "jev-latest",
      );
      await provider.decide({
        kind: "supersede",
        a: TEXTO_NUEVO,
        b: TEXTO_VIEJO,
        aFecha: "2026-12-09",
        bFecha: "2026-11-20",
      });
    } finally {
      globalThis.fetch = original;
    }

    expect(bodies).toHaveLength(1);
    expect(bodies[0].state.afirmacion_a_fecha).toBe("2026-12-09");
    expect(bodies[0].state.afirmacion_b_fecha).toBe("2026-11-20");
    expect(bodies[0].questions.supersede.instructions).toContain("REEMPLAZA");
  });
});
