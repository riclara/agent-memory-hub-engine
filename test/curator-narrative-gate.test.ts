// P2-11 (QA dic2026): gate narrativo — la capa narrativa (tracks +
// profile) excluye `disputed`/`debunked` y recibe el `state` de cada
// record para marcar `learning` como tentativo en el prompt.
// TDD: estos tests fallan sobre main (listRecordsForCurator solo
// excluía debunked y el input del LLM no llevaba state).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import {
  runCurator,
  CuratorStore,
  type CuratorDeps,
} from "../src/curator/index.js";
import { OpenAICompatibleLLM } from "../src/curator/providers.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import type { RecordState } from "../src/memory/types.js";
import { vecToSql } from "../src/memory/types.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import {
  MockCuratorLLM,
  MockDecisionProvider,
} from "./helpers/curator-mocks.js";

let dataDir: string;
let store: Store;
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
    candidateThreshold: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-5c-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
  });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
  llm = new MockCuratorLLM();
  decision = new MockDecisionProvider();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Inserta un record con estado explícito (directo, sin pipeline). */
async function insertRecordWithState(
  text: string,
  state: RecordState,
): Promise<string> {
  const id = crypto.randomUUID();
  const [vec] = await embeddings.embed([text]);
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
     VALUES ($1, 'fact', $2, $3, '{}', $4::vector, 'test')`,
    [id, state, text, vecToSql(vec)],
  );
  await store.pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
     ON CONFLICT (id) DO NOTHING`,
  );
  return id;
}

describe("P2-11: listRecordsForCurator — gate narrativo en el store", () => {
  it("excluye disputed y debunked; incluye learning/backed/verified", async () => {
    const ids = {
      learning: await insertRecordWithState("dato en aprendizaje", "learning"),
      backed: await insertRecordWithState("dato respaldado", "backed"),
      verified: await insertRecordWithState("dato verificado", "verified"),
      disputed: await insertRecordWithState("dato en disputa", "disputed"),
      debunked: await insertRecordWithState("dato refutado", "debunked"),
    };
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const rows = await cur.listRecordsForCurator(10);
    const got = rows.map((r) => r.id);
    expect(got).toContain(ids.learning);
    expect(got).toContain(ids.backed);
    expect(got).toContain(ids.verified);
    expect(got).not.toContain(ids.disputed);
    expect(got).not.toContain(ids.debunked);
    expect(rows.every((r) => r.state !== "disputed" && r.state !== "debunked")).toBe(true);
  });

  it("con estados explícitos ['backed','verified'] devuelve solo esos (gate estricto futuro)", async () => {
    const learning = await insertRecordWithState("aprendizaje", "learning");
    const backed = await insertRecordWithState("respaldo", "backed");
    const verified = await insertRecordWithState("verificado", "verified");
    const disputed = await insertRecordWithState("disputa", "disputed");
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const rows = await cur.listRecordsForCurator(10, ["backed", "verified"]);
    const got = rows.map((r) => r.id);
    expect(got.sort()).toEqual([backed, verified].sort());
    expect(got).not.toContain(learning);
    expect(got).not.toContain(disputed);
  });
});

describe("P2-11: pipeline — el input del LLM lleva state y sin disputed", () => {
  it("profile: el mock recibe learning/backed/verified con state; disputed afuera", async () => {
    const learning = await insertRecordWithState("el usuario usa nix", "learning");
    const verified = await insertRecordWithState("el usuario vive en rosario", "verified");
    const disputed = await insertRecordWithState("afirmación en disputa", "disputed");

    const { resumen } = await runCurator(deps(), { tareas: ["profile"] });
    expect(resumen.profile_refrescado).toBe(true);

    const received = llm.profileCalls.at(-1)!;
    const gotIds = received.map((r) => r.id);
    expect(gotIds).toContain(learning);
    expect(gotIds).toContain(verified);
    expect(gotIds).not.toContain(disputed);
    // El state viaja con cada record.
    expect(received.find((r) => r.id === learning)?.state).toBe("learning");
    expect(received.find((r) => r.id === verified)?.state).toBe("verified");
  });

  it("tracks: el mock recibe los records con state; disputed afuera", async () => {
    await insertRecordWithState("tema alpha en curso", "learning");
    await insertRecordWithState("tema alpha en duda", "disputed");

    const { resumen } = await runCurator(deps(), { tareas: ["tracks"] });
    expect(resumen.tracks_actualizados).toBe(0);

    // Etapa 7 v2: groundTracks recibe los candidatos del grupo con state
    // (los ids no viajan: la evidencia la arma el pipeline desde el grupo).
    const received = llm.trackCalls.at(-1)!;
    expect(received.candidatos).toHaveLength(1); // solo learning; disputed afuera
    expect(received.candidatos[0].state).toBe("learning");
    expect(received.candidatos[0].texto).toContain("tema alpha en curso");
  });
});

describe("P2-11: prompt real (fetch stub) — state en el JSON y tentativa en system", () => {
  it("refreshProfile manda state en los records e instruye 'learning = tentativo'", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "profile nuevo" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const llmReal = new OpenAICompatibleLLM("http://llm.local/v1", "m");
    // Etapa 8 v2: refreshProfile(current, tracks, records_frescos, …).
    await llmReal.refreshProfile(null, [], [
      { id: "a", text: "tentativo", type: "fact", state: "learning" },
    ]);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string }[];
    const system = messages.find((m) => m.role === "system")!.content;
    expect(system).toMatch(/tentativo/i);
    expect(system).toMatch(/learning/);
    const user = JSON.parse(messages.find((m) => m.role === "user")!.content);
    expect(user.records_frescos[0]).toMatchObject({ state: "learning" });
  });

  it("groundTracks manda state en los records e instruye no afirmar learning", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"dictamenes":[]}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const llmReal = new OpenAICompatibleLLM("http://llm.local/v1", "m");
    await llmReal.groundTracks(
      [{ texto: "tentativo", tipo: "fact", state: "learning" }],
      [],
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string }[];
    const system = messages.find((m) => m.role === "system")!.content;
    expect(system).toMatch(/tentativo/i);
    const user = JSON.parse(messages.find((m) => m.role === "user")!.content);
    expect(user.records[0]).toMatchObject({ state: "learning" });
  });
});

describe("ventana narrativa determinista (E2E dic2026)", () => {
  it("con `updated_at` empatados, la ventana no cambia entre llamadas", async () => {
    // La ingesta inserta lotes con el MISMO updated_at (medido en el corpus
    // real: 43 grupos empatados, hasta 22 records con el mismo timestamp).
    // Sin desempate por id, el LIMIT corta en un borde arbitrario y cada
    // corrida de tracks puede ver un conjunto distinto → la evidencia se
    // erosiona. Ojo: este test es una GUARDIA del invariante, no una
    // reproducción del bug: PGlite devuelve orden estable con la tabla chica,
    // así que también pasa con el SQL viejo. La justificación del fix son las
    // 43 grupos empatados medidos en el corpus real y el precedente de
    // `listRawAfter`, que ya ordena por `(created_at, id)`.
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      ids.push(await insertRecordWithState(`record empatado ${i}`, "learning"));
    }
    await store.pg.query(
      `UPDATE records SET updated_at = timestamptz '2026-12-01 10:00:00+00'
       WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const a = (await cur.listRecordsForCurator(4)).map((r) => r.id);
    const b = (await cur.listRecordsForCurator(4)).map((r) => r.id);
    expect(a).toEqual(b); // misma ventana en dos llamadas
    expect(a).toHaveLength(4);
  });
});

describe("presupuesto de caracteres — evidencia del profile (etapa 8)", () => {
  // 2ª incidencia de `curador LLM: timeout HTTP` (dic 2026): el payload de
  // refreshProfile creció sin tope con la memoria (profile + todos los
  // tracks + 50 records) y el timeout HTTP de 180 s cayó exacto. La
  // evidencia ahora se recorta por `config.curator.batch_chars`.
  it("el mock recibe menos records si el presupuesto se agota", async () => {
    for (let i = 0; i < 5; i += 1) {
      await insertRecordWithState(`record ${i} ${"x".repeat(800)}`, "learning");
    }
    const { resumen } = await runCurator(
      { ...deps(), batchChars: 2_000 },
      { tareas: ["profile"] },
    );
    expect(resumen.profile_refrescado).toBe(true);
    const received = llm.profileCalls.at(-1)!;
    // Piso de 4000 chars (aunque batchChars sea menor): entran ~4 de 5.
    expect(received.length).toBeGreaterThan(0);
    expect(received.length).toBeLessThan(5);
  });

  it("los tracks tienen prioridad sobre los records", async () => {
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    await cur.insertTrack({
      id: crypto.randomUUID(),
      titulo: "Track largo",
      resumen: "R".repeat(300),
      narrativa: "",
      embedding: null,
    });
    // Record que NO entra en lo que queda después del track.
    await insertRecordWithState("y".repeat(6_000), "learning");
    await runCurator({ ...deps(), batchChars: 5_000 }, { tareas: ["profile"] });
    expect(llm.profileTrackCalls.at(-1)).toHaveLength(1);
    expect(llm.profileCalls.at(-1)).toHaveLength(0);
  });
});
