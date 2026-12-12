// H6 hermético (mocks, sin red): pipeline del curador, watermark,
// jobs, umbrales de dictamen, tracks/profile y ejecución de
// accion_sugerida al resolver review items.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import {
  runCurator,
  buildCuratorDeps,
  CuratorStore,
  CURATOR_MAX_TIMEOUT_MS,
  type CuratorDeps,
  type CuratorLLMProvider,
  type Decision,
  type DecisionQuestion,
  type DistilledRecord,
  type ProviderCallOptions,
  MAX_TRACKS,
  PROFILE_MAX_CHARS,
  parseCron,
  cronMatches,
  startScheduler,
} from "../src/curator/index.js";
import { ToolError } from "../src/memory/errors.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { vecToSql, type RecordType } from "../src/memory/types.js";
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
    candidateThreshold: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h6-"));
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

/**
 * Inserta un track CON embedding (la etapa 7 v2 busca el contexto dirigido
 * por vector: un track sin embedding nunca entra en ningún contexto).
 * `textoFuente` define el vector: usar un texto casi idéntico al de los
 * records del test garantiza que pasen el piso de similitud.
 */
async function insertTrackConVec(
  id: string,
  narrativa: string,
  textoFuente: string,
): Promise<void> {
  const [vec] = await embeddings.embed([textoFuente]);
  await store.pg.query(
    `INSERT INTO topic_tracks (id, title, summary, narrative, embedding)
     VALUES ($1, 't', 's', $2, $3::vector)`,
    [id, narrativa, vecToSql(vec)],
  );
}

async function count(sql: string): Promise<number> {
  const res = await store.pg.query<{ n: number }>(sql);
  return Number(res.rows[0].n);
}

describe("H6: destilación con provenance obligatoria", () => {
  it("corrida con mocks destila raw → records con provenance y auditoría", async () => {
    const c1 = await service.capture({ texto: "material uno" });
    const c2 = await service.capture({ texto: "material dos" });

    const { jobId, resumen } = await runCurator(deps());

    expect(resumen.raw_procesados).toBe(2);
    expect(resumen.records_creados).toBe(2);

    // Provenance obligatoria: cada record cita su raw.
    const prov = await store.pg.query<{ record_id: string; raw_id: string }>(
      "SELECT record_id, raw_id FROM record_sources ORDER BY raw_id",
    );
    expect(prov.rows).toHaveLength(2);
    const rawIds = new Set([c1.id, c2.id]);
    for (const row of prov.rows) {
      expect(rawIds.has(row.raw_id)).toBe(true);
    }

    // Records en learning + auditoría de alta por el curador.
    expect(await count("SELECT count(*)::int AS n FROM records WHERE state = 'learning'")).toBe(2);
    const audit = await store.pg.query<{ actor: string; justification: string }>(
      `SELECT actor, justification FROM record_state_changes
       WHERE from_state IS NULL ORDER BY created_at`,
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows.every((r) => r.actor === "curator")).toBe(true);

    // Job done con el resumen del contrato.
    const job = await store.pg.query<{ status: string; payload: { records_creados: number } }>(
      "SELECT status, payload FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0].status).toBe("done");
    expect(job.rows[0].payload.records_creados).toBe(2);
  });

  it("record destilado SIN provenance válida del lote no se inserta (va a revisión)", async () => {
    await service.capture({ texto: "material real" });
    llm.distilled = [
      {
        texto: "inventado con provenance falsa",
        tipo: "fact",
        keywords: [],
        raw_ids: [crypto.randomUUID()], // uuid ajeno al lote
        accion: "store",
        target_id: null,
      },
    ];
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(1);
    const items = await store.pg.query<{ kind: string; payload: { resumen: string } }>(
      "SELECT kind, payload FROM review_items",
    );
    expect(items.rows[0].kind).toBe("duplicate");
    expect(items.rows[0].payload.resumen).toContain("provenance");
  });
});

describe("H6: dictamen por confianza (umbrales high=0.9 / low=0.5)", () => {
  async function sembrarPar(): Promise<{ existente: string }> {
    // Record existente con keywords para que el candidato aparezca.
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
      keywords: ["paris", "francia"],
    });
    return { existente: r.id };
  }

  it("confianza media → review_items con evidencia y accion_sugerida (nada se pierde)", async () => {
    const { existente } = await sembrarPar();
    await service.capture({ texto: "raw sobre paris" });
    // Texto idéntico al existente → similitud 1.0 con el fake.
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [], // se rellena abajo
        accion: "store",
        target_id: null,
      },
    ];
    // El raw_id real del lote: lo tomamos tras el capture.
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled[0].raw_ids = [raw.rows[0].id];

    decision.script(
      { yes: true, action: "merge", confidence: 0.7 }, // duplicate: mid
    );

    const { resumen } = await runCurator(deps());
    expect(resumen.review_items_creados).toBe(1);
    // P0-3: el record destilado SÍ se inserta (en learning) para que la
    // acción sugerida sea ejecutable; nada se pierde.
    expect(resumen.records_creados).toBe(1);

    const items = await store.pg.query<{
      id: string;
      kind: string;
      record_ids: string[];
      confidence: string | null;
      payload: {
        accion_sugerida?: { tipo: string; record_id?: string };
        evidencia?: { candidato?: { id: string } };
      };
    }>("SELECT id, kind, record_ids, confidence, payload FROM review_items");
    expect(items.rows[0].kind).toBe("duplicate");
    expect(Number(items.rows[0].confidence)).toBe(0.7);
    expect(items.rows[0].payload.accion_sugerida?.tipo).toBe("merge");
    expect(items.rows[0].payload.accion_sugerida?.record_id).toBe(existente);
    expect(items.rows[0].payload.evidencia?.candidato?.id).toBe(existente);
    // P0-3: record_ids=[nuevo, top] → el merge es ejecutable al aceptar.
    expect(items.rows[0].record_ids).toHaveLength(2);
    expect(items.rows[0].record_ids).toContain(existente);
    const nuevoId = items.rows[0].record_ids.find((r) => r !== existente);
    expect(nuevoId).toBeTruthy();

    // El record destilado quedó en learning (evidencia pendiente).
    const nuevo = await store.pg.query<{ state: string }>(
      "SELECT state FROM records WHERE id = $1",
      [nuevoId],
    );
    expect(nuevo.rows[0].state).toBe("learning");

    // P0-3 (clave): resolver el item como accepted EJECUTA el merge
    // (relación merged_into nuevo→existente). Antes esto fallaba con
    // "acción sugerida sin record" porque record_ids estaba vacío.
    await service.resolveReview({ id: items.rows[0].id, resolucion: "accepted" });
    const rel = await store.pg.query<{ kind: string; from_id: string; to_id: string }>(
      "SELECT kind, from_id, to_id FROM record_relations WHERE kind = 'merged_into'",
    );
    expect(rel.rows).toHaveLength(1);
    expect(rel.rows[0].from_id).toBe(nuevoId);
    expect(rel.rows[0].to_id).toBe(existente);
  });

  it("confianza alta en contradicción → relación + ambos a disputed + auditoría curator:decision", async () => {
    const { existente } = await sembrarPar();
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // duplicate: high, no es dup
      { yes: true, confidence: 0.95, reason: "afirmación opuesta" }, // contradicción: high
    );

    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(1);
    expect(resumen.transiciones_estado).toBe(2);

    const rel = await store.pg.query<{ kind: string; note: string | null }>(
      "SELECT kind, note FROM record_relations",
    );
    expect(rel.rows).toHaveLength(1);
    expect(rel.rows[0].kind).toBe("contradicts");

    // Ambos a disputed, auditados con actor=curator:decision.
    const disputed = await count(
      "SELECT count(*)::int AS n FROM records WHERE state = 'disputed'",
    );
    expect(disputed).toBe(2);
    const audit = await store.pg.query<{ actor: string }>(
      "SELECT actor FROM record_state_changes WHERE to_state = 'disputed'",
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows.every((r) => r.actor === "curator:decision")).toBe(true);
    void existente;
  });

  it("confianza alta + skip → no se crea nada", async () => {
    await sembrarPar();
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: true, action: "skip", confidence: 0.95 });

    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0);
    expect(
      await count("SELECT count(*)::int AS n FROM records WHERE state = 'learning' AND text LIKE 'Par%'"),
    ).toBe(1); // solo el existente
  });
});

describe("H6: watermark y jobs", () => {
  it("reintentar un job curate fallido NO re-procesa lo ya consolidado", async () => {
    await service.capture({ texto: "material uno" });
    await service.capture({ texto: "material dos" });

    // Falla la segunda llamada a distill (lote de 1: raw1 ok, raw2 cae).
    llm.failDistill = false;
    let calls = 0;
    const originalDistill = llm.distill.bind(llm);
    llm.distill = async (batch) => {
      calls += 1;
      if (calls === 2) throw new Error("provider caído en el lote 2");
      return originalDistill(batch);
    };

    await expect(
      runCurator(deps(), { batchSize: 1 }),
    ).rejects.toThrow("provider caído");

    // Job failed con el error.
    const failed = await store.pg.query<{ status: string; error: string }>(
      "SELECT status, error FROM jobs WHERE kind = 'curate'",
    );
    expect(failed.rows[0].status).toBe("failed");
    expect(failed.rows[0].error).toContain("provider caído");

    // Solo el lote 1 quedó consolidado; el watermark avanzó hasta ahí.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(2);

    // Reintento: procesa SOLO el raw pendiente.
    llm.distill = originalDistill;
    const { resumen } = await runCurator(deps(), { batchSize: 1 });
    expect(resumen.raw_procesados).toBe(1);
    expect(resumen.records_creados).toBe(1);
    // Sin duplicados: 2 records en total.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(2);
    // Watermark al final: sin raws pendientes.
    const second = await runCurator(deps(), { batchSize: 1 });
    expect(second.resumen.raw_procesados).toBe(0);
  });

  it("provider caído en el primer lote → job failed y data consistente (nada a medias)", async () => {
    await service.capture({ texto: "material uno" });
    llm.failDistill = true;
    await expect(runCurator(deps())).rejects.toThrow("provider caído");
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
    const job = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE kind = 'curate'",
    );
    expect(job.rows[0].status).toBe("failed");
  });

  it("tareas inválidas → validation", async () => {
    await expect(
      runCurator(deps(), { tareas: ["otro" as never] }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

describe("H6: estados, tracks y profile", () => {
  it("≥2 corroboraciones useful distintas → promotion a backed auditada", async () => {
    const r = await service.remember({ texto: "hecho corroborable", tipo: "fact" });
    // Dos feedbacks useful de agentes distintos.
    await store.pg.query(
      `INSERT INTO feedback (id, record_id, verdict, agent_id)
       VALUES ($1, $2, 'useful', 'agente-a'), ($3, $2, 'useful', 'agente-b')`,
      [crypto.randomUUID(), r.id, crypto.randomUUID()],
    );
    // Un tercero del MISMO agente no cuenta como corroboración distinta.
    await store.pg.query(
      `INSERT INTO feedback (id, record_id, verdict, agent_id)
       VALUES ($1, $2, 'useful', 'agente-a')`,
      [crypto.randomUUID(), r.id],
    );

    const { resumen } = await runCurator(deps(), { tareas: ["estados"] });
    expect(resumen.transiciones_estado).toBe(1);
    const state = await store.pg.query<{ state: string }>(
      "SELECT state FROM records WHERE id = $1",
      [r.id],
    );
    expect(state.rows[0].state).toBe("backed");
    const audit = await store.pg.query<{ actor: string }>(
      "SELECT actor FROM record_state_changes WHERE record_id = $1 AND to_state = 'backed'",
      [r.id],
    );
    expect(audit.rows[0].actor).toBe("curator");
  });

  it("tracks: budget duro ≤ MAX_TRACKS aunque el LLM proponga más", async () => {
    // Etapa 7 v2: cada record nuevo dictamina create/update/skip contra su
    // contexto dirigido; el budget de creación sigue siendo ≤ MAX_TRACKS.
    for (let i = 0; i < MAX_TRACKS + 5; i++) {
      await service.remember({ texto: `hecho ${i}`, tipo: "fact" });
    }
    // Sin tracks previos, todos los records caen en el grupo de contexto
    // vacío → UNA llamada con MAX_TRACKS+5 dictamenes "create".
    llm.trackDictamenes = Array.from({ length: MAX_TRACKS + 5 }, (_, i) => ({
      indice: i,
      accion: "create" as const,
      track_id: null,
      titulo: `track ${i}`,
      resumen: `resumen ${i}`,
      narrativa: `narrativa ${i}`,
    }));
    const { resumen } = await runCurator(deps(), { tareas: ["tracks"] });
    expect(resumen.tracks_actualizados).toBe(MAX_TRACKS);
    expect(await count("SELECT count(*)::int AS n FROM topic_tracks")).toBe(
      MAX_TRACKS,
    );
  });

  it("profile: salida dentro del budget se aplica; fuera → history valid=false y se conserva la anterior", async () => {
    // Primera corrida válida.
    llm.profileText = "profile inicial válido";
    let res = await runCurator(deps(), { tareas: ["profile"] });
    expect(res.resumen.profile_refrescado).toBe(true);
    let profile = await store.pg.query<{ content: string; version: number }>(
      "SELECT content, version FROM profile WHERE id = 1",
    );
    expect(profile.rows[0].content).toBe("profile inicial válido");
    expect(Number(profile.rows[0].version)).toBe(1);

    // Segunda corrida con salida inválida (excede budget): se descarta.
    llm.profileText = "x".repeat(PROFILE_MAX_CHARS + 1);
    await service.remember({ texto: "nuevo hecho para el trigger", tipo: "fact" });
    res = await runCurator(deps(), { tareas: ["profile"] });
    expect(res.resumen.profile_refrescado).toBe(false);
    profile = await store.pg.query<{ content: string; version: number }>(
      "SELECT content, version FROM profile WHERE id = 1",
    );
    expect(profile.rows[0].content).toBe("profile inicial válido"); // se conservó
    expect(Number(profile.rows[0].version)).toBe(1);

    const history = await store.pg.query<{ valid: boolean }>(
      "SELECT valid FROM profile_history ORDER BY created_at",
    );
    expect(history.rows.map((h) => h.valid)).toEqual([true, false]);
  });
});

describe("H6: resolve_review ejecuta accion_sugerida (alcance H6)", () => {
  it("accepted + promotion aplica la transición y audita", async () => {
    const r = await service.remember({ texto: "hecho promocionable", tipo: "fact" });
    const itemId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload)
       VALUES ($1, 'promotion', $2, $3::jsonb)`,
      [
        itemId,
        [r.id],
        JSON.stringify({
          resumen: "promover a backed",
          accion_sugerida: { tipo: "promotion", estado: "backed" },
        }),
      ],
    );
    const res = await service.resolveReview({ id: itemId, resolucion: "accepted" });
    expect(res.resolucion).toBe("accepted");
    const state = await store.pg.query<{ state: string }>(
      "SELECT state FROM records WHERE id = $1",
      [r.id],
    );
    expect(state.rows[0].state).toBe("backed");
    const audit = await store.pg.query<{ actor: string }>(
      "SELECT actor FROM record_state_changes WHERE record_id = $1 AND to_state = 'backed'",
      [r.id],
    );
    expect(audit.rows[0].actor).toBe("review:pi");
  });

  it("accepted con promoción inválida (matriz D9) → invalid_transition y la resolución se revierte", async () => {
    const r = await service.remember({ texto: "hecho", tipo: "fact" });
    const itemId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload)
       VALUES ($1, 'promotion', $2, $3::jsonb)`,
      [
        itemId,
        [r.id],
        JSON.stringify({
          resumen: "promover a learning (self, inválida)",
          accion_sugerida: { tipo: "promotion", estado: "learning" },
        }),
      ],
    );
    await expect(
      service.resolveReview({ id: itemId, resolucion: "accepted" }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    // Rollback: el item sigue pendiente y el record intacto.
    const item = await store.pg.query<{ status: string }>(
      "SELECT status FROM review_items WHERE id = $1",
      [itemId],
    );
    expect(item.rows[0].status).toBe("pending");
    const state = await store.pg.query<{ state: string }>(
      "SELECT state FROM records WHERE id = $1",
      [r.id],
    );
    expect(state.rows[0].state).toBe("learning");
  });
});

describe("H6: schedule (cron mínimo)", () => {
  it("parsea y matchea '0 3 * * *'", () => {
    const expr = parseCron("0 3 * * *");
    expect(cronMatches(expr, new Date(2026, 0, 5, 3, 0))).toBe(true);
    expect(cronMatches(expr, new Date(2026, 0, 5, 3, 1))).toBe(false);
    expect(cronMatches(expr, new Date(2026, 0, 5, 4, 0))).toBe(false);
  });

  it("listas, rangos y pasos", () => {
    expect(cronMatches(parseCron("*/15 * * * *"), new Date(2026, 0, 1, 5, 30))).toBe(true);
    expect(cronMatches(parseCron("*/15 * * * *"), new Date(2026, 0, 1, 5, 7))).toBe(false);
    expect(cronMatches(parseCron("0 9-17 * * 1-5"), new Date(2026, 0, 5, 12, 0))).toBe(
      true, // lunes
    );
    expect(cronMatches(parseCron("0 9-17 * * 1-5"), new Date(2026, 0, 4, 12, 0))).toBe(
      false, // domingo
    );
  });

  it("expresiones inválidas fallan loud", () => {
    expect(() => parseCron("0 3 * *")).toThrow();
    expect(() => parseCron("60 3 * * *")).toThrow();
    expect(() => parseCron("a b c d e")).toThrow();
  });

  it("startScheduler corre una vez por minuto-caso y no tumba ante fallos", async () => {
    let now = new Date(2026, 0, 5, 3, 0, 30);
    let runs = 0;
    const scheduler = startScheduler({
      cron: "0 3 * * *",
      enabled: true,
      now: () => now,
      run: async () => {
        runs += 1;
        throw new Error("fallo simulado");
      },
    });
    await scheduler.tick(); // 03:00 → corre (y falla, logueado)
    await scheduler.tick(); // mismo minuto → no corre otra vez
    expect(runs).toBe(1);
    now = new Date(2026, 0, 5, 3, 1);
    await scheduler.tick(); // no matchea el minuto
    expect(runs).toBe(1);
    now = new Date(2026, 0, 6, 3, 0);
    await scheduler.tick(); // día siguiente 03:00 → corre
    expect(runs).toBe(2);
    scheduler.stop();
  });

  it("enabled=false → scheduler inerte", async () => {
    let runs = 0;
    const scheduler = startScheduler({
      cron: "* * * * *",
      enabled: false,
      run: async () => {
        runs += 1;
      },
    });
    await scheduler.tick();
    expect(runs).toBe(0);
    scheduler.stop();
  });

  it("P2-3: cron inválido loguea una sola vez, no cada tick", async () => {
    const errors: string[] = [];
    let schedule: { cron: string; enabled: boolean } = {
      cron: "a b c", // inválida
      enabled: true,
    };
    const scheduler = startScheduler({
      getSchedule: async () => schedule,
      now: () => new Date(2026, 0, 5, 3, 0, 30),
      run: async () => {},
      onError: (err) => errors.push(String(err)),
    });
    // 3 ticks con la misma config inválida → 1 log (antes: 3).
    await scheduler.tick();
    await scheduler.tick();
    await scheduler.tick();
    expect(errors).toHaveLength(1);

    // Vuelve a config válida → el "once" se resetea.
    schedule = { cron: "0 3 * * *", enabled: true };
    await scheduler.tick();
    expect(errors).toHaveLength(1);

    // Se rompe de nuevo (mismo mensaje) → loguea otra vez.
    schedule = { cron: "a b c", enabled: true };
    await scheduler.tick();
    expect(errors).toHaveLength(2);
    scheduler.stop();
  });
});

// =====================================================================
// Regresiones de la review H6 (commit 1c7c3c1): cada test reproduce el
// bug reportado y verifica el fix.
// =====================================================================

describe("H6 review: P0-1 lock de corrida", () => {
  it("dos corridas concurrentes NO procesan el mismo raw dos veces", async () => {
    await service.capture({ texto: "material único" });
    const results = await Promise.allSettled([
      runCurator(deps()),
      runCurator(deps()),
    ]);
    // Una corre; la otra falla al instante con `curator_busy` (antes esperaba
    // en el mutex, y un agente quedaba colgado hasta el timeout de su cliente).
    // En cualquier caso NO se procesa el raw dos veces.
    const ok = results.filter(
      (r): r is PromiseFulfilledResult<{ resumen: { records_creados: number } }> =>
        r.status === "fulfilled",
    );
    const busy = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(ok).toHaveLength(1);
    expect(busy).toHaveLength(1);
    expect(busy[0].reason).toMatchObject({ code: "curator_busy" });
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(1);
    expect(ok[0].value.resumen.records_creados).toBe(1);
  });
});

describe("H6 review: P0-2 D4 (el curador no bypassa el índice)", () => {
  it("index_meta sellado con otro modelo → la corrida falla loud", async () => {
    await service.capture({ texto: "material" });
    // Simular un índice construido con otro modelo (D4 violado).
    await store.pg.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'otro-modelo', 384)
       ON CONFLICT (id) DO UPDATE SET model_id = 'otro-modelo', dim = 384`,
    );
    await expect(runCurator(deps())).rejects.toMatchObject({
      code: "embedding_mismatch",
    });
    // Ningún record escrito con el provider equivocado.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
  });

  it("provider que no matchea config.embedding → la corrida falla loud", async () => {
    const otroProvider = new FakeEmbeddingProvider("modelo-equivocado", 384);
    const depsOtro = { ...deps(), embeddings: otroProvider };
    await service.capture({ texto: "material" });
    await expect(runCurator(depsOtro)).rejects.toMatchObject({
      code: "embedding_mismatch",
    });
  });
});

describe("H6 review: P0-4 candidatos sin keywords", () => {
  it("destilado SIN keywords encuentra candidato y llama al DecisionProvider", async () => {
    await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
      keywords: ["paris", "francia"],
    });
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [], // ← sin keywords: antes no había candidatos
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: false, confidence: 0.95 }); // dup: high, no
    await runCurator(deps());
    // El bug: con keywords vacías findDuplicateCandidates no devolvía
    // nada y el DecisionProvider nunca se llamaba (duplicado exacto
    // insertado sin dictamen).
    expect(decision.calls.some((c) => c.kind === "duplicate")).toBe(true);
  });
});

describe("H6 review: P1-3 contradicción de baja confianza", () => {
  it("contradicción low+yes → review_items kind=low_confidence", async () => {
    await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.3 }, // dup: low → se ignora el par
      { yes: true, confidence: 0.3 }, // contradicción: low PERO yes
    );
    const { resumen } = await runCurator(deps());
    expect(resumen.review_items_creados).toBe(1);
    const items = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM review_items",
    );
    expect(items.rows[0].kind).toBe("low_confidence");
  });
});

describe("H6 review: P1-4 provenance estricta", () => {
  it("un raw_id foráneo entre válidos rechaza el record completo", async () => {
    await service.capture({ texto: "material" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "algo destilado",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.rows[0].id, crypto.randomUUID()], // 1 válido + 1 inventado
        accion: "store",
        target_id: null,
      },
    ];
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM record_sources")).toBe(0);
  });
});

describe("H6 review: P1-5 conteo real de transiciones", () => {
  it("target ya en disputed → solo cuenta la transición nueva", async () => {
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    // El target ya está disputed (transición disputed→disputed no aplica).
    await store.pg.query("UPDATE records SET state = 'disputed' WHERE id = $1", [
      r.id,
    ]);
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // dup: high, no
      { yes: true, confidence: 0.95 }, // contradicción: high, yes
    );
    const { resumen } = await runCurator(deps());
    // Solo el record nuevo transiciona (learning→disputed); el target
    // ya estaba disputed. Antes el resumen contaba 2.
    expect(resumen.transiciones_estado).toBe(1);
    const audit = await store.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_state_changes
       WHERE actor = 'curator:decision' AND to_state = 'disputed'`,
    );
    expect(Number(audit.rows[0].n)).toBe(1);
  });
});

describe("H6 review: P1-6 corroboración → verified", () => {
  it("corroboración de confianza alta promueve al candidato a verified", async () => {
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    await service.capture({ texto: "raw relacionado" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // dup: high, no
      { yes: false, confidence: 0.95 }, // contradicción: high, no
      { yes: false, confidence: 0.1 }, // supersede: no (no es evolución)
      { yes: true, confidence: 0.95 }, // corroboración: high, yes
    );
    const { resumen } = await runCurator(deps());
    const state = await store.pg.query<{ state: string }>(
      "SELECT state FROM records WHERE id = $1",
      [r.id],
    );
    expect(state.rows[0].state).toBe("verified");
    expect(resumen.transiciones_estado).toBe(1);
    // El record destilado entra como evidencia (supports) y se cuenta.
    const rel = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM record_relations",
    );
    expect(rel.rows[0].kind).toBe("supports");
    expect(resumen.records_creados).toBe(1);
  });
});

describe("Etapa 7 v2: evidencia y guardas de los dictamenes de tracks", () => {
  it("actualizar un track REEMPLAZA la evidencia de la ventana (no acumula la vieja)", async () => {
    const rA = await service.remember({ texto: "hecho A", tipo: "fact" });
    const rB = await service.remember({ texto: "hecho B", tipo: "fact" });
    const trackId = crypto.randomUUID();
    await insertTrackConVec(trackId, "n", "hecho A");
    await store.pg.query(
      "INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2), ($1, $3)",
      [trackId, rA.id, rB.id],
    );
    // El LLM juzga al grupo en orden ASC [A, B]: A (idx 0) → update, B
    // (idx 1) → skip. La evidencia queda con lo que el LLM SÍ juzgó: [A]. Lo
    // que estaba en la ventana y no fue dictaminado como evidencia se va
    // (antes replaceTrackEvidence solo insertaba).
    llm.trackDictamenes = [
      {
        indice: 0,
        accion: "update",
        track_id: trackId,
        titulo: "t2",
        resumen: "s2",
        narrativa: "n2",
      },
      { indice: 1, accion: "skip", track_id: null, titulo: "", resumen: "", narrativa: "" },
    ];
    await runCurator(deps(), { tareas: ["tracks"] });
    const ev = await store.pg.query<{ record_id: string }>(
      "SELECT record_id FROM track_evidence WHERE track_id = $1",
      [trackId],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].record_id).toBe(rA.id);
  });

  it("track_id inventado (fuera del contexto) degrada a skip y no tumba la corrida", async () => {
    await service.remember({ texto: "hecho", tipo: "fact" });
    // Sin tracks previos → contexto vacío → cualquier track_id es inventado
    // (misma regla anti-alucinación que el 4b: prohibido inventar ids).
    llm.trackDictamenes = [
      {
        indice: 0,
        accion: "update",
        track_id: crypto.randomUUID(),
        titulo: "x",
        resumen: "x",
        narrativa: "x",
      },
    ];
    const { resumen } = await runCurator(deps(), { tareas: ["tracks"] });
    expect(resumen.tracks_actualizados).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM topic_tracks")).toBe(0);
  });

  it("narrativa inválida (vacía o sobre el tope) conserva la versión previa", async () => {
    await service.remember({ texto: "hecho A", tipo: "fact" });
    const trackId = crypto.randomUUID();
    await insertTrackConVec(trackId, "narrativa original", "hecho A");
    llm.trackDictamenes = [
      {
        indice: 0,
        accion: "update",
        track_id: trackId,
        titulo: "",
        resumen: "",
        narrativa: "", // inválida → degrada a skip
      },
    ];
    const { resumen } = await runCurator(deps(), { tareas: ["tracks"] });
    expect(resumen.tracks_actualizados).toBe(0);
    const t = await store.pg.query<{ narrative: string }>(
      "SELECT narrative FROM topic_tracks WHERE id = $1",
      [trackId],
    );
    expect(t.rows[0].narrative).toBe("narrativa original");
  });
});

describe("Etapa 7 v2: dedupe de dictamenes sobre el mismo track", () => {
  it("2 records del mismo grupo actualizan el MISMO track → gana el último y cuenta 1", async () => {
    await service.remember({ texto: "hecho A", tipo: "fact" });
    await service.remember({ texto: "hecho B", tipo: "fact" });
    const trackId = crypto.randomUUID();
    await insertTrackConVec(trackId, "n", "hecho A");
    // El LLM devuelve 2 dictamenes para el MISMO track existente (el bug
    // inflaba `tracks_actualizados`; debe consolidarse por track y ganar
    // el último, con la evidencia acumulada del grupo).
    llm.trackDictamenes = [
      { indice: 0, accion: "update", track_id: trackId, titulo: "v1", resumen: "s1", narrativa: "n1" },
      { indice: 1, accion: "update", track_id: trackId, titulo: "v3", resumen: "s3", narrativa: "n3" },
    ];
    const { resumen } = await runCurator(deps(), { tareas: ["tracks"] });
    expect(resumen.tracks_actualizados).toBe(1);
    const t = await store.pg.query<{ narrative: string }>(
      "SELECT narrative FROM topic_tracks WHERE id = $1",
      [trackId],
    );
    // track_evidence consistente con los dos records del grupo.
    expect(t.rows[0].narrative).toBe("n3");
    const ev = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM track_evidence WHERE track_id = $1",
      [trackId],
    );
    expect(Number(ev.rows[0].n)).toBe(2);
  });

  it("chunk que falla de forma persistente detiene la etapa y el checkpoint no avanza sobre el fallo", async () => {
    const rA = await service.remember({ texto: "hecho A", tipo: "fact" });
    // Texto MUY distinto: no hit de vector → grupo de contexto vacío aparte.
    const rB = await service.remember({
      texto: "contenido ajeno al track alpha zzzqqq",
      tipo: "fact",
    });
    const trackId = crypto.randomUUID();
    await insertTrackConVec(trackId, "n", "hecho A");

    // El grupo de A (más viejo → se procesa primero) falla siempre. Con el
    // checkpoint de timestamp único, saltear y seguir sería inseguro: los
    // records de los grupos posteriores no se distinguirían de los no
    // procesados. La etapa se detiene en el fallo.
    let llamadas = 0;
    const llmParcial = {
      ...llm,
      async groundTracks(
        candidatos: { texto: string; tipo: RecordType | null; state: string }[],
        contexto: { id: string }[],
      ) {
        llamadas += 1;
        if (contexto.length > 0) {
          throw new Error("provider caído (mock) para el grupo con contexto");
        }
        return candidatos.map((_, i) => ({
          indice: i,
          accion: "skip" as const,
          track_id: null,
          titulo: "",
          resumen: "",
          narrativa: "",
        }));
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { resumen } = await runCurator(
        { ...deps(), llm: llmParcial as unknown as typeof llm },
        { tareas: ["tracks"] },
      );
      // La corrida NO se cae: el grupo de B nunca se procesó (la etapa se
      // detuvo en el primer chunk fallido) y el job terminó.
      expect(llamadas).toBe(1);
      expect(resumen.tracks_actualizados).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("etapa detenida"),
      );
      // El checkpoint quedó 1 ms debajo del record más viejo del chunk
      // fallido (A): la próxima corrida reintenta A (+ lo que venga después).
      const ck = await store.pg.query<{ v: string }>(
        "SELECT value AS v FROM curator_state WHERE key = 'last_tracks_at'",
      );
      const ra = await store.pg.query<{ updated_at: Date }>(
        "SELECT updated_at FROM records WHERE id = $1",
        [rA.id],
      );
      expect(new Date(ck.rows[0].v).getTime()).toBe(
        ra.rows[0].updated_at.getTime() - 1,
      );
    } finally {
      warn.mockRestore();
    }

    // Retry con un provider sano: el tramo fallido se reprocesa (todo skip,
    // sin escrituras) y el checkpoint avanza al lote completo (más nuevo).
    await runCurator(deps(), { tareas: ["tracks"] });
    const ck2 = await store.pg.query<{ v: string }>(
      "SELECT value AS v FROM curator_state WHERE key = 'last_tracks_at'",
    );
    const rb = await store.pg.query<{ updated_at: Date }>(
      "SELECT updated_at FROM records WHERE id = $1",
      [rB.id],
    );
    expect(new Date(ck2.rows[0].v).getTime()).toBe(
      rb.rows[0].updated_at.getTime(),
    );
  });
});

describe("H6 review: P1-11 profile history auditable", () => {
  it("la salida inválida se guarda en history con su contenido intentado", async () => {
    llm.profileText = "profile valido";
    await runCurator(deps(), { tareas: ["profile"] });

    llm.profileText = "x".repeat(PROFILE_MAX_CHARS + 1);
    await service.remember({ texto: "nuevo hecho", tipo: "fact" });
    const { resumen } = await runCurator(deps(), { tareas: ["profile"] });
    expect(resumen.profile_refrescado).toBe(false);

    const history = await store.pg.query<{ valid: boolean; content: string }>(
      "SELECT valid, content FROM profile_history ORDER BY created_at, version",
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows[0].valid).toBe(true);
    expect(history.rows[0].content).toBe("profile valido");
    // P1-11: el intento inválido queda auditado CON SU CONTENIDO
    // (antes se guardaba el contenido anterior, imposible de auditar).
    expect(history.rows[1].valid).toBe(false);
    expect(history.rows[1].content.length).toBe(PROFILE_MAX_CHARS + 1);

    // El profile vigente se conserva (restore).
    const profile = await store.pg.query<{ content: string }>(
      "SELECT content FROM profile WHERE id = 1",
    );
    expect(profile.rows[0].content).toBe("profile valido");
  });
});

describe("H6 review: P1-1 hint accion/target_id de la destilación", () => {
  it("accion=update con target válido actualiza el target (sin record nuevo)", async () => {
    // Hint de grounding (etapa 4b): el candidato se juzga contra su
    // vecindario dirigido; el target debe figurar en el contexto (candidato
    // y target comparten prefijo → hit vectorial seguro con el piso 0.5).
    const r = await service.remember({
      texto: "LiteLLM de valle fijado por digest en v1.106.12",
      tipo: "fact",
      keywords: ["vIEJO"],
    });
    await service.capture({ texto: "raw" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    llm.distilled = [
      {
        texto: "LiteLLM de valle actualizado por digest a v1.109.5",
        tipo: "fact",
        keywords: ["nuevo"],
        raw_ids: [raw.rows[0].id],
        accion: "store",
        target_id: null,
      },
    ];
    llm.grounded = [{ indice: 0, accion: "update", target_id: r.id }];
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(0);
    expect(resumen.records_actualizados).toBe(1);
    const updated = await store.pg.query<{ text: string }>(
      "SELECT text FROM records WHERE id = $1",
      [r.id],
    );
    expect(updated.rows[0].text).toBe(
      "LiteLLM de valle actualizado por digest a v1.109.5",
    );
    // Provenance unida al target.
    const prov = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM record_sources WHERE record_id = $1",
      [r.id],
    );
    expect(Number(prov.rows[0].n)).toBe(1);
  });

  it("accion=merge con target válido crea merged_into y UNE provenance", async () => {
    const r = await service.remember({
      texto: "LiteLLM de valle fijado por digest en v1.106.12",
      tipo: "fact",
    });
    // Provenance previa del target.
    const rawOld = await service.capture({ texto: "material viejo del target" });
    await store.pg.query(
      "INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)",
      [r.id, rawOld.id],
    );
    const rawNewCap = await service.capture({ texto: "raw nuevo" });
    llm.distilled = [
      {
        texto: "LiteLLM de valle con digest ampliado a 3 réplicas",
        tipo: "fact",
        keywords: [],
        raw_ids: [rawNewCap.id],
        accion: "store",
        target_id: null,
      },
    ];
    llm.grounded = [{ indice: 0, accion: "merge", target_id: r.id }];
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(1);
    const rel = await store.pg.query<{ kind: string; from_id: string; to_id: string }>(
      "SELECT kind, from_id, to_id FROM record_relations WHERE kind = 'merged_into'",
    );
    expect(rel.rows).toHaveLength(1);
    expect(rel.rows[0].to_id).toBe(r.id);
    // P1-2: la provenance se une — el nuevo record carrya el raw viejo
    // del target MÁS su raw nuevo.
    const nuevoId = rel.rows[0].from_id;
    const fuentes = await store.pg.query<{ raw_id: string }>(
      "SELECT raw_id FROM record_sources WHERE record_id = $1",
      [nuevoId],
    );
    const ids = fuentes.rows.map((f) => f.raw_id);
    expect(ids).toContain(rawOld.id);
    expect(ids).toContain(rawNewCap.id);
  });
});

describe("H6 review: P1-9 providers lazy según tareas", () => {
  it("tareas=['estados'] sin URLs de providers NO falla (no los usa)", async () => {
    // Simula config sin curator/decision URL: buildCuratorDeps con
    // tareas=['estados'] no debe exigir ninguna URL.
    await setConfig(store.pg, "curator", { url: "", model: "" });
    await setConfig(store.pg, "decision", {
      provider: "jev",
      url: "",
      thresholds: { high: 0.9, low: 0.5 },
    });
    const depsEstados = await buildCuratorDeps(store.pg, embeddings, {
      tareas: ["estados"],
    });
    expect(depsEstados.llm).toBeUndefined();
    expect(depsEstados.decision).toBeUndefined();
    // Y la corrida de estados corre sin providers.
    const { resumen } = await runCurator(depsEstados, { tareas: ["estados"] });
    expect(resumen).toBeDefined();
  });

  it("tareas=['destilar'] sin curator.url → curator_unavailable", async () => {
    await setConfig(store.pg, "curator", { url: "", model: "" });
    await setConfig(store.pg, "decision", {
      provider: "jev",
      url: "http://ejemplo.invalid",
      thresholds: { high: 0.9, low: 0.5 },
    });
    await expect(
      buildCuratorDeps(store.pg, embeddings, { tareas: ["destilar"] }),
    ).rejects.toMatchObject({ code: "curator_unavailable" });
  });
});

describe("H6 review: P2 cron — OR dom/dow y parser estricto", () => {
  it("dom y dow restringidos → OR estándar (lunes que no es día 1 matchea)", () => {
    // "0 3 1 * 1": a las 3, día 1 del mes O lunes.
    const expr = parseCron("0 3 1 * 1");
    // 2026-01-05 es lunes (no es día 1) → matchea por dow.
    expect(cronMatches(expr, new Date(2026, 0, 5, 3, 0))).toBe(true);
    // 2026-01-07 es miércoles (no es día 1, no es lunes) → no.
    expect(cronMatches(expr, new Date(2026, 0, 7, 3, 0))).toBe(false);
    // 2026-01-01 es jueves pero ES día 1 → matchea por dom.
    expect(cronMatches(expr, new Date(2026, 0, 1, 3, 0))).toBe(true);
  });

  it("parser rechaza rangos malformados como '1-2-3'", () => {
    expect(() => parseCron("0 3 1-2-3 * 1")).toThrow();
    expect(() => parseCron("0 3 * * 1-2-3")).toThrow();
  });

  it("solo un campo restringido → ese campo manda (AND con el resto)", () => {
    // dom restringido, dow=* → solo importa el día del mes.
    const expr = parseCron("0 3 15 * *");
    expect(cronMatches(expr, new Date(2026, 0, 15, 3, 0))).toBe(true); // jueves
    expect(cronMatches(expr, new Date(2026, 0, 5, 3, 0))).toBe(false); // lunes
  });

  it("cron */1 en dom se trata como dom irrestricto ≡ * (P2-3)", () => {
    // "0 3 */1 * 1": dom cubre todos los días → irrestricto; manda el dow.
    const expr = parseCron("0 3 */1 * 1");
    expect(expr.domAll).toBe(true);
    // Con dom irrestricto, el dow (lunes) gobierna: miércoles NO matchea.
    expect(cronMatches(expr, new Date(2026, 0, 7, 3, 0))).toBe(false); // miércoles
    expect(cronMatches(expr, new Date(2026, 0, 5, 3, 0))).toBe(true); // lunes
    // Equivalente a "0 3 * * 1" en cualquier instante.
    const exprStar = parseCron("0 3 * * 1");
    for (const d of [1, 5, 7, 15]) {
      const when = new Date(2026, 0, d, 3, 0);
      expect(cronMatches(expr, when)).toBe(cronMatches(exprStar, when));
    }
  });
});

// =====================================================================
// Regresiones de la review H6 POST-fixes (commit a7193ca): P1 residual
// del hint merge + P2-1/2/3/5/6/7 y P1-10.
// =====================================================================

describe("H6 post-fix: P1 hint merge con tipo inválido", () => {
  it("tipo inválido + accion=merge + dictamen de tipo alto → mergea sin error de enum", async () => {
    const r = await service.remember({
      texto: "LiteLLM de valle fijado por digest en v1.106.12",
      tipo: "fact",
    });
    const rawCap = await service.capture({ texto: "raw nuevo" });
    llm.distilled = [
      {
        texto: "LiteLLM de valle con digest ampliado a 3 réplicas",
        tipo: "INVALIDO",
        keywords: [],
        raw_ids: [rawCap.id],
        accion: "store",
        target_id: null,
      } as unknown as DistilledRecord,
    ];
    llm.grounded = [{ indice: 0, accion: "merge", target_id: r.id }];
    // El dictamen de tipo devuelve un tipo válido con confianza alta.
    decision.script({ yes: false, confidence: 0.95, type: "fact" });
    const { jobId, resumen } = await runCurator(deps());
    // El bug: el hint de merge insertaba el tipo crudo → 22P02 y job
    // failed que se repetía en cada reintento. Ahora el job termina.
    const job = await store.pg.query<{ status: string; error: string | null }>(
      "SELECT status, error FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0].status).toBe("done");
    expect(job.rows[0].error).toBeNull();
    expect(resumen.records_creados).toBe(1);
    const rel = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM record_relations WHERE kind = 'merged_into'",
    );
    expect(rel.rows).toHaveLength(1);
  });

  it("tipo inválido + dictamen de tipo bajo → va a revisión (kind=type), job done", async () => {
    const r = await service.remember({
      texto: "LiteLLM de valle fijado por digest en v1.106.12",
      tipo: "fact",
    });
    const rawCap = await service.capture({ texto: "raw nuevo" });
    llm.distilled = [
      {
        texto: "LiteLLM de valle con digest ampliado a 3 réplicas",
        tipo: "INVALIDO",
        keywords: [],
        raw_ids: [rawCap.id],
        accion: "store",
        target_id: null,
      } as unknown as DistilledRecord,
    ];
    llm.grounded = [{ indice: 0, accion: "merge", target_id: r.id }];
    decision.script({ yes: false, confidence: 0.3 }); // tipo: low, sin type
    const { jobId } = await runCurator(deps());
    const job = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0].status).toBe("done");
    const items = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM review_items",
    );
    expect(items.rows[0].kind).toBe("type");
    // No se mergeó nada (el tipo nunca se resolvió).
    const rel = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM record_relations WHERE kind = 'merged_into'",
    );
    expect(Number(rel.rows[0].n)).toBe(0);
  });
});

describe("H6 post-fix: P2-1 merge de resolve_review une provenance", () => {
  it("accepted en duplicado medio copia las fuentes del target al nuevo", async () => {
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    const rawOld = await service.capture({ texto: "material viejo del target" });
    await store.pg.query(
      "INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)",
      [r.id, rawOld.id],
    );
    const rawNew = await service.capture({ texto: "raw nuevo del duplicado" });
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [],
        raw_ids: [rawNew.id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: true, action: "merge", confidence: 0.7 }); // mid dup
    await runCurator(deps());
    const item = await store.pg.query<{ id: string; record_ids: string[] }>(
      "SELECT id, record_ids FROM review_items WHERE kind = 'duplicate'",
    );
    expect(item.rows).toHaveLength(1);
    const [nuevo, top] = item.rows[0].record_ids;
    expect(top).toBe(r.id);
    // Antes de resolver: el nuevo solo tiene su propio raw.
    const antes = await store.pg.query<{ raw_id: string }>(
      "SELECT raw_id FROM record_sources WHERE record_id = $1",
      [nuevo],
    );
    expect(antes.rows).toHaveLength(1);
    expect(antes.rows[0].raw_id).toBe(rawNew.id);
    // Resolver accepted → merge → el nuevo hereda la provenance del target.
    await service.resolveReview({ id: item.rows[0].id, resolucion: "accepted" });
    const despues = await store.pg.query<{ raw_id: string }>(
      "SELECT raw_id FROM record_sources WHERE record_id = $1",
      [nuevo],
    );
    const ids = despues.rows.map((x) => x.raw_id);
    expect(ids).toContain(rawNew.id);
    expect(ids).toContain(rawOld.id); // ← P2-1: provenance unida
  });
});

describe("H6 post-fix: P2-2 record_ids en ítems de contradicción", () => {
  it("contradicción media encola con record_ids=[nuevo, top]", async () => {
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    const rawCap = await service.capture({ texto: "raw" });
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: [],
        raw_ids: [rawCap.id],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // dup: high, no
      { yes: true, confidence: 0.7 }, // contradicción: mid, yes
    );
    await runCurator(deps());
    const item = await store.pg.query<{ kind: string; record_ids: string[] }>(
      "SELECT kind, record_ids FROM review_items WHERE kind = 'contradiction'",
    );
    expect(item.rows).toHaveLength(1);
    expect(item.rows[0].record_ids).toHaveLength(2);
    expect(item.rows[0].record_ids).toContain(r.id); // top
    // El otro id es el record nuevo (existe en records).
    const otro = item.rows[0].record_ids.find((id) => id !== r.id);
    const exists = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM records WHERE id = $1",
      [otro],
    );
    expect(Number(exists.rows[0].n)).toBe(1);
  });
});

describe("H6 post-fix: P1-10 targets de link/merge validados", () => {
  it("target no-uuid → validation; target inexistente → not_found; items siguen pending", async () => {
    const r = await service.remember({ texto: "hecho", tipo: "fact" });
    const itemBad = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload)
       VALUES ($1, 'promotion', $2, $3::jsonb)`,
      [
        itemBad,
        [r.id],
        JSON.stringify({
          resumen: "x",
          accion_sugerida: { tipo: "link", record_id: "no-es-uuid" },
        }),
      ],
    );
    await expect(
      service.resolveReview({ id: itemBad, resolucion: "accepted" }),
    ).rejects.toMatchObject({ code: "validation" });

    const itemMissing = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload)
       VALUES ($1, 'promotion', $2, $3::jsonb)`,
      [
        itemMissing,
        [r.id],
        JSON.stringify({
          resumen: "x",
          accion_sugerida: { tipo: "link", record_id: crypto.randomUUID() },
        }),
      ],
    );
    await expect(
      service.resolveReview({ id: itemMissing, resolucion: "accepted" }),
    ).rejects.toMatchObject({ code: "not_found" });

    // La resolución se revierte: ambos items siguen pendientes.
    const pend = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM review_items WHERE status = 'pending'",
    );
    expect(Number(pend.rows[0].n)).toBe(2);
  });
});

describe("H6 post-fix: P2-6 D4 condicional", () => {
  it("estados corre aunque el sello de embeddings esté roto (no escribe vectores)", async () => {
    // Sellar el índice con un modelo válido y luego romperlo: una corrida
    // que escriba vectores fallaría loud (cubierto por P0-2). estados no
    // escribe vectores → no exige el sello → corre sin embedding_mismatch.
    await service.remember({ texto: "hecho con sello", tipo: "fact" });
    await store.pg.query(
      "UPDATE index_meta SET model_id = 'otro-modelo' WHERE id = 1",
    );
    const { resumen } = await runCurator(deps(), { tareas: ["estados"] });
    expect(resumen).toBeDefined();
  });

  it("profile tampoco exige el sello (no escribe vectores)", async () => {
    await service.remember({ texto: "hecho", tipo: "fact" });
    await store.pg.query(
      "UPDATE index_meta SET model_id = 'otro-modelo' WHERE id = 1",
    );
    const { resumen } = await runCurator(deps(), { tareas: ["profile"] });
    expect(resumen).toBeDefined();
  });
});
// --- Deuda H8 cerrada: timeout cooperativo de run_curator ---------------

/**
 * LLM que cuelga hasta que se aborta el signal de la corrida (simula un
 * provider lento). `hangFrom` permite colgar a partir de la llamada N
 * (1 = todas); las anteriores devuelven la destilación default. Registra
 * si recibió el signal (propagación).
 */
class SlowLLM extends MockCuratorLLM {
  calls = 0;
  hangFrom = 1;
  sawSignal = false;

  override async distill(
    batch: Parameters<MockCuratorLLM["distill"]>[0],
    opts?: Parameters<MockCuratorLLM["distill"]>[1],
  ): Promise<DistilledRecord[]> {
    this.calls += 1;
    this.sawSignal = Boolean(opts?.signal);
    if (this.calls < this.hangFrom) return super.distill(batch, opts);
    return await new Promise<DistilledRecord[]>((resolve, reject) => {
      const settle = () => {
        const reason = opts?.signal?.reason;
        reject(reason instanceof Error ? reason : new Error("abortado"));
      };
      if (opts?.signal?.aborted) settle();
      else opts?.signal?.addEventListener("abort", settle, { once: true });
      void resolve;
    });
  }
}

/** DecisionProvider que cuelga hasta el abort (para tests de rollback). */
class HangingDecision extends MockDecisionProvider {
  override async decide(
    question: DecisionQuestion,
    opts?: ProviderCallOptions,
  ): Promise<Decision> {
    void question;
    return await new Promise<Decision>((_resolve, reject) => {
      const settle = () => {
        const reason = opts?.signal?.reason;
        reject(reason instanceof Error ? reason : new Error("abortado"));
      };
      if (opts?.signal?.aborted) settle();
      else opts?.signal?.addEventListener("abort", settle, { once: true });
    });
  }
}

async function watermarkRow(): Promise<unknown[]> {
  const res = await store.pg.query(
    "SELECT value FROM curator_state WHERE key = 'watermark'",
  );
  return res.rows;
}

async function lastJob(): Promise<{ status: string; error: string | null }> {
  const res = await store.pg.query<{ status: string; error: string | null }>(
    "SELECT status, error FROM jobs ORDER BY scheduled_at DESC LIMIT 1",
  );
  return res.rows[0];
}

describe("H8 deuda cerrada: timeout cooperativo de run_curator", () => {
  it("timeout antes de escribir: la corrida se aborta de verdad, job failed, cero records y watermark nulo", async () => {
    await service.capture({ texto: "material lento" });
    const slow = new SlowLLM();
    const err = await runCurator({ ...deps(), llm: slow }, { timeoutMs: 300 })
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("curator_timeout");
    expect((err as ToolError).message).toContain("run_curator excedió 300 ms");

    // El signal se propagó al provider y este recibió la llamada.
    expect(slow.sawSignal).toBe(true);
    expect(slow.calls).toBe(1);

    // Nada escrito: sin records, sin watermark, job failed con el error.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
    expect(await watermarkRow()).toHaveLength(0);
    const job = await lastJob();
    expect(job.status).toBe("failed");
    expect(job.error).toContain("run_curator excedió 300 ms");
  });

  it("timeout con lote parcial: el primer lote commitea, el retry procesa solo lo pendiente", async () => {
    await service.capture({ texto: "raw uno" });
    await service.capture({ texto: "raw dos" });
    const slow = new SlowLLM();
    slow.hangFrom = 2; // primer lote rápido; el segundo cuelga.
    const err = await runCurator(
      { ...deps(), llm: slow },
      { batchSize: 1, timeoutMs: 400 },
    )
      .then(() => null)
      .catch((e) => e);
    expect((err as ToolError).code).toBe("curator_timeout");

    // El primer lote quedó commiteado: 1 record y watermark en ese raw.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(1);
    expect(await watermarkRow()).toHaveLength(1);

    // Retry con mocks rápidos: NO re-procesa el lote commiteado; solo el
    // raw pendiente.
    const { resumen } = await runCurator(deps(), { batchSize: 1 });
    expect(resumen.raw_procesados).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(2);
  });

  it("timeout durante la preparación (fase 1): rollback total (sin record, sin revisión, watermark sin avanzar)", async () => {
    await service.capture({ texto: "material con tipo raro" });
    // Destilación con tipo INVÁLIDO → el pipeline pregunta al
    // DecisionProvider; ese provider cuelga hasta el abort → el throw
    // corta la fase 1 ANTES de abrir la tx de escrituras (fase 2), así que
    // no se escribe nada y el watermark no avanza.
    // (El abort DENTRO de la fase 2 lo cubre el test de escala, más abajo.)
    const customLLM: CuratorLLMProvider = {
      id: "custom-tipo-invalido",
      async distill(batch) {
        return batch.map((r) => ({
          texto: "record con tipo inválido",
          tipo: "no-existe" as RecordType,
          keywords: [],
          raw_ids: [r.id],
          accion: "store" as const,
          target_id: null,
        }));
      },
      async groundTracks() {
        return [];
      },
      async refreshProfile() {
        return "p";
      },
    };
    const err = await runCurator(
      { ...deps(), llm: customLLM, decision: new HangingDecision() },
      { timeoutMs: 300 },
    )
      .then(() => null)
      .catch((e) => e);
    expect((err as ToolError).code).toBe("curator_timeout");

    // Rollback: nada de lo que la tx hizo (nada) quedó escrito.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM review_items")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM record_state_changes")).toBe(0);
    expect(await watermarkRow()).toHaveLength(0);
    const job = await lastJob();
    expect(job.status).toBe("failed");
    expect(job.error).toContain("run_curator excedió 300 ms");
  });

  it("deps.timeoutMs es el default de la corrida (opts lo sobreescribe)", async () => {
    await service.capture({ texto: "lento por default" });
    const slow = new SlowLLM();
    const d: CuratorDeps = { ...deps(), llm: slow, timeoutMs: 300 };
    // Sin opts.timeoutMs → usa el de deps.
    const err = await runCurator(d).then(() => null).catch((e) => e);
    expect((err as ToolError).code).toBe("curator_timeout");
    expect((err as ToolError).message).toContain("excedió 300 ms");

    // Con opts.timeoutMs explícito → manda el de opts.
    const slow2 = new SlowLLM();
    const err2 = await runCurator({ ...deps(), llm: slow2, timeoutMs: 0 }, { timeoutMs: 400 })
      .then(() => null)
      .catch((e) => e);
    expect((err2 as ToolError).code).toBe("curator_timeout");
    expect((err2 as ToolError).message).toContain("excedió 400 ms");
  });

  it("timeoutMs inválido → validation y no se crea ningún job", async () => {
    await service.capture({ texto: "x" });
    for (const bad of [-1, 1.5, CURATOR_MAX_TIMEOUT_MS + 1, Number.NaN]) {
      const err = await runCurator(deps(), { timeoutMs: bad })
        .then(() => null)
        .catch((e) => e);
      expect((err as ToolError).code, `timeoutMs=${String(bad)}`).toBe(
        "validation",
      );
    }
    expect(await count("SELECT count(*)::int AS n FROM jobs")).toBe(0);
  });

  it("timer limpio: una corrida rápida con timeout amplio no deja aborts pendientes", async () => {
    await service.capture({ texto: "rápido" });
    const { jobId } = await runCurator(deps(), { timeoutMs: 200 });
    // Esperar más del doble del timeout: el timer fue limpiado
    // (clearTimeout + unref); no hay abort pendiente ni errores.
    await new Promise((r) => setTimeout(r, 450));
    const res = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(res.rows[0].status).toBe("done");
  });

  // P1 de la review del cierre: `runProfile` tiene un early-return
  // ("sin records nuevos") que saltea TODOS los chequeos internos. Si el
  // timeout dispara durante `countRecordsSince`, la corrida debe quedar
  // failed — no puede terminar `done` pese a haber expirado.
  it("profile con early-return y query lenta: el timeout también gana (job failed, nunca done)", async () => {
    // last_profile_at presente → runProfile pasa por countRecordsSince y
    // hace early-return (no hay records nuevos en una DB recién inicializada).
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const seeded = new Date().toISOString();
    await cur.setCuratorState("last_profile_at", seeded);

    // Proxy de PGlite que retrasa SOLO la query de countRecordsSince
    // (mismo patrón que usó la review para reproducir el bug).
    const slowPg = new Proxy(store.pg, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "query" && typeof value === "function") {
          return async (sql: string, params?: unknown[]) => {
            if (
              sql.includes("FROM records") &&
              sql.includes("created_at >")
            ) {
              await new Promise((r) => setTimeout(r, 400));
            }
            return (value as (...a: unknown[]) => Promise<unknown>).call(
              target,
              sql,
              params,
            );
          };
        }
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });

    const err = await runCurator(
      { ...deps(), pg: slowPg as unknown as typeof store.pg },
      { tareas: ["profile"], timeoutMs: 100 },
    )
      .then(() => null)
      .catch((e) => e);
    expect((err as ToolError).code).toBe("curator_timeout");

    // El job quedó failed (NO done) y el early-return no escribió nada.
    const jobs = await store.pg.query<{ status: string; n: number }>(
      "SELECT status, count(*)::int AS n FROM jobs GROUP BY status",
    );
    const byStatus = new Map(jobs.rows.map((r) => [r.status, Number(r.n)]));
    expect(byStatus.get("failed")).toBe(1);
    expect(byStatus.get("done")).toBeUndefined();

    // Sin profile_refrescado ni historial: el early-return no escribió.
    const hist = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM profile_history",
    );
    expect(Number(hist.rows[0].n)).toBe(0);
    // last_profile_at intacto (no se pisó con un timestamp nuevo).
    const wm = await cur.getCuratorState<string>("last_profile_at");
    expect(wm).toBe(seeded);
  });
});

describe("H6 fix QA dic2026: P2-2 fallback de candidate_threshold", () => {
  it("sin la clave config.dedupe el fallback es el default real (0.45)", async () => {
    // P2-2: el fallback hardcodeado era 0.85 (por encima de la similitud
    // de cualquier paráfrasis real → el dedupe del curador casi nunca
    // disparaba si faltaba la config). Debe ser DEFAULT_DEDUPE (0.45).
    await store.pg.query("DELETE FROM config WHERE key = 'dedupe'");
    const deps = await buildCuratorDeps(store.pg, embeddings, {
      tareas: ["estados"],
    });
    expect(deps.candidateThreshold).toBe(0.45);
  });
});

describe("H6 P2-8: auditoría de dictámenes (curator_decisions)", () => {
  async function sembrarParis(): Promise<void> {
    await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
      keywords: ["paris", "francia"],
    });
  }

  async function capturarRawParis(): Promise<string> {
    await service.capture({ texto: "raw sobre paris" });
    const raw = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries LIMIT 1",
    );
    return raw.rows[0].id;
  }

  it("skip de confianza alta queda auditado (y no se crea nada)", async () => {
    await sembrarParis();
    const rawId = await capturarRawParis();
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: true, action: "skip", confidence: 0.95 });

    const { jobId, resumen } = await runCurator(deps());

    // Comportamiento intacto: nada se crea ni se revisa; el job done.
    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0);
    const job = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0].status).toBe("done");

    // Pero el dictamen queda auditado, con contexto completo.
    const filas = await store.pg.query<{
      kind: string;
      answer: { action?: string; yes: boolean; confidence: number };
      confidence: string;
      a: string | null;
      b: string | null;
      job_id: string;
      record_ids: string[];
      raw_ids: string[];
      provider: string | null;
      thresholds: { high: number; low: number };
    }>("SELECT * FROM curator_decisions");
    expect(filas.rows).toHaveLength(1);
    const fila = filas.rows[0];
    expect(fila.kind).toBe("duplicate");
    // A1: quién dictaminó y con qué umbrales vigentes.
    expect(fila.provider).toBe("mock-decision");
    expect(fila.thresholds).toEqual({ high: 0.9, low: 0.5 });
    expect(fila.answer.action).toBe("skip");
    expect(fila.answer.yes).toBe(true);
    expect(Number(fila.confidence)).toBe(0.95);
    expect(fila.a).toContain("París");
    expect(fila.b).toContain("París");
    expect(fila.job_id).toBe(jobId);
    expect(fila.raw_ids).toContain(rawId);
    expect(fila.record_ids.length).toBe(1); // la candidata existente
  });

  it("dictamen de tipo queda auditado", async () => {
    const raw = await capturarRawParis();
    llm.distilled = [
      {
        texto: "dato con tipo inventado",
        tipo: "factura" as unknown as RecordType,
        keywords: [],
        raw_ids: [raw],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script({ yes: true, type: "fact", confidence: 0.95 });

    await runCurator(deps());

    const filas = await store.pg.query<{ kind: string; a: string }>(
      "SELECT kind, a FROM curator_decisions",
    );
    expect(filas.rows).toHaveLength(1);
    expect(filas.rows[0].kind).toBe("type");
    expect(filas.rows[0].a).toBe("dato con tipo inventado");
  });

  it("contradicción queda auditada con su confianza", async () => {
    await sembrarParis();
    const rawId = await capturarRawParis();
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // duplicate: high, no
      { yes: true, confidence: 0.7, reason: "afirmación opuesta" }, // contradicción mid
    );

    await runCurator(deps());

    const filas = await store.pg.query<{
      kind: string;
      confidence: string;
      record_ids: string[];
    }>("SELECT kind, confidence, record_ids FROM curator_decisions ORDER BY created_at");
    expect(filas.rows.map((r) => r.kind)).toEqual(["duplicate", "contradiction"]);
    expect(Number(filas.rows[1].confidence)).toBe(0.7);
    expect(filas.rows[1].record_ids.length).toBe(1);
  });

  it("corroboración queda auditada (el 4º kind)", async () => {
    const r = await service.remember({
      texto: "París es la capital de Francia",
      tipo: "fact",
    });
    const rawId = await capturarRawParis();
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
    decision.script(
      { yes: false, confidence: 0.95 }, // dup: high, no
      { yes: false, confidence: 0.95 }, // contradicción: high, no
      { yes: false, confidence: 0.1 }, // supersede: no (no es evolución)
      { yes: true, confidence: 0.95 }, // corroboración: high, yes
    );

    await runCurator(deps());

    const filas = await store.pg.query<{
      kind: string;
      a: string;
      record_ids: string[];
    }>(
      "SELECT kind, a, record_ids FROM curator_decisions ORDER BY created_at",
    );
    expect(filas.rows.map((f) => f.kind)).toEqual([
      "duplicate",
      "contradiction",
      "supersede",
      "corroboration",
    ]);
    // En corroboration: a = el record evaluado, b = la evidencia.
    const cor = filas.rows[3];
    expect(cor.a).toBe("París es la capital de Francia");
    expect(cor.record_ids).toEqual([r.id]);
  });

  it("fallo posterior al dictamen revierte la tx → 0 filas (misma tx)", async () => {
    // Record existente para que haya candidato (y dictamen) en el 1er
    // destilado; el embed del 2do destilado falla DENTRO de la tx → el
    // lote completo revierte, incluidas las filas de auditoría ya
    // escritas. La promesa "misma tx" de P2-8.
    await sembrarParis();
    await capturarRawParis();
    const raws = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries ORDER BY created_at",
    );
    expect(raws.rows).toHaveLength(1);
    await service.capture({ texto: "otro raw" });
    const raws2 = await store.pg.query<{ id: string }>(
      "SELECT id FROM raw_entries ORDER BY created_at",
    );
    llm.distilled = [
      {
        texto: "París es la capital de Francia",
        tipo: "fact",
        keywords: ["paris", "francia"],
        raw_ids: [raws.rows[0].id],
        accion: "store",
        target_id: null,
      },
      {
        texto: "otro dato destilado",
        tipo: "fact",
        keywords: [],
        raw_ids: [raws2.rows[1].id],
        accion: "store",
        target_id: null,
      },
    ];
    // 1er embed (candidato del 1er destilado) OK; el 2do revienta.
    const original = embeddings.embed.bind(embeddings);
    let calls = 0;
    embeddings.embed = async (texts: string[]) => {
      calls += 1;
      if (calls === 2) throw new Error("fallo simulado post-dictamen");
      return original(texts);
    };

    await expect(runCurator(deps())).rejects.toThrow("fallo simulado");

    expect(
      await count("SELECT count(*)::int AS n FROM curator_decisions"),
    ).toBe(0);
    const failed = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE status = 'failed'",
    );
    expect(Number(failed.rows[0].n)).toBe(1);
  });

  it("sin candidatos no se llama al provider → 0 filas", async () => {
    // Store fresco SIN records existentes: no hay candidatos → el
    // pipeline no consulta al DecisionProvider → nada que auditar.
    await service.capture({ texto: "material huérfano" });
    const { resumen } = await runCurator(deps());
    expect(resumen.records_creados).toBe(1);
    expect(decision.calls).toHaveLength(0);
    expect(await count("SELECT count(*)::int AS n FROM curator_decisions")).toBe(0);
  });
});

// --- Escala: la tx del curador ya no bloquea el hub ---------------------
//
// PGlite serializa TODAS las queries con un único mutex, así que tener
// I/O de red (DecisionProvider / embeddings) dentro de la tx del curador
// congelaba el hub entero: medido, un `SELECT 1` externo esperaba 906 ms
// con una tx abierta 1 s. El pipeline ahora prepara (fase 1, sin tx) y
// aplica (fase 2, solo escrituras). Estos tests fijan ese contrato.

describe("escala: el I/O de red del curador corre FUERA de la transacción", () => {
  it("el DecisionProvider puede consultar la DB mientras decide (antes: deadlock del mutex)", async () => {
    await service.capture({ texto: "material con tipo raro" });

    // Destilado con tipo inválido → obliga a consultar al DecisionProvider.
    const llmTipoInvalido: CuratorLLMProvider = {
      id: "llm-tipo-invalido",
      async distill(batch) {
        return batch.map((r) => ({
          texto: "record con tipo inválido",
          tipo: "no-existe" as RecordType,
          keywords: [],
          raw_ids: [r.id],
          accion: "store" as const,
          target_id: null,
        }));
      },
      async groundTracks() {
        return [];
      },
      async refreshProfile() {
        return "p";
      },
    };

    // Si la corrida tuviera una tx abierta, esta query esperaría el mutex
    // que la propia corrida nunca va a soltar → deadlock. Con la fase 1
    // fuera de la tx, responde y el dictamen continúa.
    let dbOkDuringDecide = false;
    class DbProbingDecision extends MockDecisionProvider {
      override async decide(
        question: DecisionQuestion,
        opts?: ProviderCallOptions,
      ): Promise<Decision> {
        await store.pg.query("SELECT 1 AS pong");
        dbOkDuringDecide = true;
        return super.decide(question, opts);
      }
    }

    const { resumen } = await runCurator({
      ...deps(),
      llm: llmTipoInvalido,
      decision: new DbProbingDecision(),
    });

    expect(dbOkDuringDecide).toBe(true);
    // El dictamen de tipo fue de baja confianza → a revisión, sin record.
    expect(resumen.review_items_creados).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM review_items")).toBe(1);
  });

  it("timeout durante la FASE 2: la tx de escrituras revierte completa (watermark sin avanzar)", async () => {
    await service.capture({ texto: "material para rollback" });

    // Retrasa SOLO el INSERT del record dentro de la tx, para que el
    // timeout dispare ya en la fase de escrituras (no en la preparación).
    const slowPg = new Proxy(store.pg, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "transaction" && typeof value === "function") {
          return async (fn: (tx: unknown) => Promise<unknown>) =>
            (value as (f: (tx: unknown) => Promise<unknown>) => Promise<unknown>).call(
              target,
              async (tx: unknown) => {
                const slowTx = new Proxy(tx as object, {
                  get(t, p, r) {
                    const v = Reflect.get(t, p, r);
                    if (p === "query" && typeof v === "function") {
                      return async (sql: string, params?: unknown[]) => {
                        if (sql.includes("INSERT INTO records")) {
                          await new Promise((res) => setTimeout(res, 500));
                        }
                        return (v as (...a: unknown[]) => Promise<unknown>).call(
                          t,
                          sql,
                          params,
                        );
                      };
                    }
                    return typeof v === "function"
                      ? (v as (...a: unknown[]) => unknown).bind(t)
                      : v;
                  },
                });
                return fn(slowTx);
              },
            );
        }
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });

    const err = await runCurator(
      { ...deps(), pg: slowPg as unknown as typeof store.pg },
      { timeoutMs: 200 },
    )
      .then(() => null)
      .catch((e) => e);
    expect((err as ToolError).code).toBe("curator_timeout");

    // La fase 1 corrió (hub libre), la fase 2 revirtió completa.
    expect(await count("SELECT count(*)::int AS n FROM records")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM record_state_changes")).toBe(0);
    expect(await watermarkRow()).toHaveLength(0);
    const job = await lastJob();
    expect(job.status).toBe("failed");
    expect(job.error).toContain("run_curator excedió 200 ms");
  });
});

// --- Reserva de tiempo para las etapas narrativas ------------------------
//
// E2E dic2026: con un backlog grande, el bucle de lotes se comía el timeout
// completo y tracks/profile nunca corrían (120 raws curados → 0 tracks).
// Ahora el bucle se corta antes del timeout y esas etapas siempre tienen turno.

describe("curador: el bucle de lotes reserva tiempo para tracks/profile", () => {
  it("si el deadline corta los lotes, tracks y profile IGUAL corren (job done)", async () => {
    await service.capture({ texto: "raw uno" });
    await service.capture({ texto: "raw dos" });
    await service.remember({ texto: "un record previo para narrar", tipo: "fact" });

    const { resumen, jobId } = await runCurator(deps(), {
      tareas: ["destilar", "tracks", "profile"],
      // deadline ya vencido = el bucle no toma trabajo (reserva agotada)
      batchDeadlineAt: Date.now(),
    });

    expect(resumen.raw_procesados).toBe(0); // no destiló: se cortó por reserva
    expect(llm.trackCalls.length).toBe(1); // tracks corrió igual
    expect(llm.profileCalls.length).toBe(1); // profile también
    expect(resumen.profile_refrescado).toBe(true);
    const job = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0].status).toBe("done"); // no es un fallo: queda pendiente
  });

  it("sin deadline, el mismo escenario destila los raws", async () => {
    await service.capture({ texto: "raw uno" });
    await service.capture({ texto: "raw dos" });
    const { resumen } = await runCurator(deps(), {
      tareas: ["destilar", "tracks", "profile"],
    });
    expect(resumen.raw_procesados).toBe(2);
    expect(llm.trackCalls.length).toBe(1);
  });
});

// --- Triplet de dictámenes: 3 preguntas, 1 llamada ----------------------
//
// Medido en E2E: en un hub personal el corpus es homogéneo (380/440 records
// con vecino ≥0,60), así que la cascada duplicado→contradicción→corroboración
// se paga SIEMPRE: 2,6 llamadas por record. TypeSafe acepta varias preguntas
// por request, así que los tres dictámenes salen de una sola llamada.

describe("curador: decideTriplet (una llamada para los tres dictámenes)", () => {
  /** Provider que solo implementa el triplete (y cuenta las llamadas). */
  class TripletProvider extends MockDecisionProvider {
    tripletCalls = 0;
    private answers: {
      duplicate: Decision;
      contradiction: Decision;
      corroboration: Decision;
      supersede: Decision;
    };

    constructor(answers: {
      duplicate: Decision;
      contradiction: Decision;
      corroboration: Decision;
      supersede: Decision;
    }) {
      super();
      this.answers = answers;
    }

    override async decide(
      question: DecisionQuestion,
    ): Promise<Decision> {
      // Si el pipeline cae acá con candidatos, NO está usando el triplete.
      throw new Error(`decide() inesperado para kind=${question.kind}`);
    }

    async decideTriplet(): Promise<{
      duplicate: Decision;
      contradiction: Decision;
      corroboration: Decision;
      supersede: Decision;
    }> {
      this.tripletCalls += 1;
      return this.answers;
    }
  }

  it("con candidato: UNA llamada resuelve duplicado/contradicción/corroboración", async () => {
    const raw = await service.capture({ texto: "el hub usa PGlite" });
    // Candidato existente (texto IDÉNTICO → similitud 1 con el embedding fake).
    await service.remember({ texto: "el hub usa PGlite", tipo: "fact" });
    // El destilado debe coincidir con el existente para que haya candidato.
    llm.distilled = [
      {
        texto: "el hub usa PGlite",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];

    const triplet = new TripletProvider({
      duplicate: { yes: false, confidence: 0.1 },
      contradiction: { yes: false, confidence: 0.1 },
      corroboration: { yes: true, confidence: 0.95 },
      supersede: { yes: false, confidence: 0.1 },
    });

    const { resumen } = await runCurator({
      ...deps(),
      decision: triplet,
    });

    expect(triplet.tripletCalls).toBe(1); // una sola llamada al provider
    expect(resumen.records_creados).toBe(1);
    // La corroboración de confianza alta promueve el existente (P1-6).
    expect(resumen.transiciones_estado).toBe(1);
  });

  it("sin candidatos NO se pide el triplete ni se exige provider", async () => {
    await service.capture({ texto: "material único sobre un tema sin pares" });
    const triplet = new TripletProvider({
      duplicate: { yes: false, confidence: 0.1 },
      contradiction: { yes: false, confidence: 0.1 },
      corroboration: { yes: false, confidence: 0.1 },
      supersede: { yes: false, confidence: 0.1 },
    });
    const { resumen } = await runCurator({ ...deps(), decision: triplet });
    expect(triplet.tripletCalls).toBe(0);
    expect(resumen.records_creados).toBe(1);
  });

  it("un provider SIN decideTriplet sigue usando la cascada secuencial", async () => {
    const raw = await service.capture({ texto: "el hub usa PGlite" });
    await service.remember({ texto: "el hub usa PGlite", tipo: "fact" });
    llm.distilled = [
      {
        texto: "el hub usa PGlite",
        tipo: "fact",
        keywords: [],
        raw_ids: [raw.id],
        accion: "store",
        target_id: null,
      },
    ];
    const seq = new MockDecisionProvider().script(
      { yes: false, confidence: 0.1 }, // duplicate
      { yes: false, confidence: 0.1 }, // contradiction
      { yes: false, confidence: 0.1 }, // supersede
      { yes: false, confidence: 0.1 }, // corroboration
    );
    await runCurator({ ...deps(), decision: seq });
    expect(seq.calls.map((c) => c.kind)).toEqual([
      "duplicate",
      "contradiction",
      "supersede",
      "corroboration",
    ]);
  });
});

describe("E2E dic2026: la ventana narrativa no borra evidencia que el LLM no vio", () => {
  it("con >100 records, la tanda se trocea y el link fuera de ventana sobrevive", async () => {
    // 102 records: los 2 más viejos quedan FUERA de la tanda de tracks
    // (cold start = los 100 más recientes; la tanda es la ventana). La tanda
    // se trocea en chunks de ≤25 (medido: un grupo gigante superaba el
    // timeout HTTP) y cada chunk llama al LLM una vez.
    const viejo = await service.remember({ texto: "hecho viejo fuera de ventana", tipo: "fact" });
    const recientes: { id: string }[] = [];
    for (let i = 0; i < 100; i += 1) {
      recientes.push(await service.remember({ texto: `hecho reciente ${i}`, tipo: "fact" }));
    }
    const trackId = crypto.randomUUID();
    await insertTrackConVec(trackId, "n", "hecho reciente 0");
    await store.pg.query(
      "INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2)",
      [trackId, viejo.id],
    );
    // Todos los records de la tanda hit-ean el track → 1 grupo → 4 chunks
    // (ASC: reciente 1..25 | 26..50 | 51..75 | 76..99+extra). El mock
    // dictamina update en el idx 0 de cada chunk.
    await service.remember({ texto: "hecho reciente extra", tipo: "fact" });
    llm.trackDictamenes = [
      { indice: 0, accion: "update", track_id: trackId, titulo: "t", resumen: "s", narrativa: "n" },
    ];
    await runCurator(deps(), { tareas: ["tracks"] });
    expect(llm.trackCalls.length).toBe(4); // trozado, no una llamada gigante
    const ev = await store.pg.query<{ record_id: string }>(
      "SELECT record_id FROM track_evidence WHERE track_id = $1 ORDER BY record_id",
      [trackId],
    );
    const ids = ev.rows.map((r) => r.record_id);
    // El idx 0 del chunk 1 es "hecho reciente 1" (la tanda ASC excluye los
    // 2 más viejos): lo que el LLM juzgó, sí.
    expect(ids).toContain(recientes[1].id);
    // Lo que quedó fuera de la ventana (no lo vio) se conserva.
    expect(ids).toContain(viejo.id);
  });
});
