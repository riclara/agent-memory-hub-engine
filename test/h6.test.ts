// H6 hermético (mocks, sin red): pipeline del curador, watermark,
// jobs, umbrales de dictamen, tracks/profile y ejecución de
// accion_sugerida al resolver review items.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore, type Store } from "../src/db/store.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import {
  runCurator,
  type CuratorDeps,
  MAX_TRACKS,
  PROFILE_MAX_CHARS,
  parseCron,
  cronMatches,
  startScheduler,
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
  store = await openStore(dataDir);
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
    expect(resumen.records_creados).toBe(0); // mid NO aplica en silencio

    const items = await store.pg.query<{
      kind: string;
      confidence: string | null;
      payload: {
        accion_sugerida?: { tipo: string; record_id?: string };
        evidencia?: { candidato?: { id: string } };
      };
    }>("SELECT kind, confidence, payload FROM review_items");
    expect(items.rows[0].kind).toBe("duplicate");
    expect(Number(items.rows[0].confidence)).toBe(0.7);
    expect(items.rows[0].payload.accion_sugerida?.tipo).toBe("merge");
    expect(items.rows[0].payload.accion_sugerida?.record_id).toBe(existente);
    expect(items.rows[0].payload.evidencia?.candidato?.id).toBe(existente);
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
    for (let i = 0; i < 3; i++) {
      await service.remember({ texto: `hecho ${i}`, tipo: "fact" });
    }
    llm.trackProposals = Array.from({ length: MAX_TRACKS + 5 }, (_, i) => ({
      id: null,
      titulo: `track ${i}`,
      resumen: `resumen ${i}`,
      narrativa: `narrativa ${i}`,
      record_ids: [],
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
});