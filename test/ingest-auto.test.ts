// Automatización: política persistida (`config.ingest`) + pasada de
// ingesta+retención que corre al arrancar y antes de curar.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, getConfig, setConfig, validateConfig } from "../src/config.js";
import {
  esHubVacio,
  readIngestPolicy,
  runAutoIngest,
} from "../src/ingest/index.js";
import { listArchiveFiles } from "../src/memory/archive.js";
import { PgMemoryRepository, MemoryService } from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let home: string;
let store: Store;
let embeddings: FakeEmbeddingProvider;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "amh-auto-"));
  store = await openTestStore(path.join(home, "data"));
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
});

afterEach(async () => {
  await store.close();
  await rm(home, { recursive: true, force: true });
});

const j = (o: unknown) => JSON.stringify(o);

async function seedPiSession(cwd: string, id: string, ts: string): Promise<void> {
  const dir = path.join(home, ".pi", "agent", "sessions", "p");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${id}.jsonl`),
    [
      j({ type: "session", cwd, id }),
      j({
        type: "message",
        id: `${id}-u`,
        timestamp: ts,
        message: { role: "user", content: [{ type: "text", text: "pregunta " + id }] },
      }),
      j({
        type: "message",
        id: `${id}-a`,
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "text", text: "respuesta" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
}

const count = async (sql: string): Promise<number> => {
  const r = await store.pg.query<{ n: number }>(sql);
  return Number(r.rows[0].n);
};

describe("config.ingest: política persistida", () => {
  it("se siembra con defaults válidos", async () => {
    const c = (await getConfig(store.pg, "ingest")) as Record<string, unknown>;
    expect(c).toMatchObject({ enabled: true, window_days: 90, retention_days: 180 });
    const v = await validateConfig(store.pg);
    expect(v.ok, v.errors.join("; ")).toBe(true);
  });

  it("readIngestPolicy mergea defaults y acepta overrides", async () => {
    const def = await readIngestPolicy(store.pg);
    expect(def.enabled).toBe(true);
    expect(def.archiveDir).toBeNull();

    await setConfig(store.pg, "ingest", {
      window_days: 30,
      retention_days: 0,
      archive_dir: "/mnt/nas/amh",
      dirs: ["/ruta/rara"],
    });
    const p = await readIngestPolicy(store.pg);
    expect(p.windowDays).toBe(30);
    expect(p.retentionDays).toBe(0);
    expect(p.archiveDir).toBe("/mnt/nas/amh");
    expect(p.dirs).toEqual(["/ruta/rara"]);
    expect(p.capChars).toBe(6000); // default que faltaba
  });

  it("rechaza valores inválidos al validar", async () => {
    await setConfig(store.pg, "ingest", { window_days: -1 });
    const v = await validateConfig(store.pg);
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("window_days");
  });
});

describe("esHubVacio: gate de la primera puesta en marcha", () => {
  it("un hub recién creado está vacío", async () => {
    expect(await esHubVacio(store.pg)).toBe(true);
  });

  it("ingerir raws lo saca del estado 'primera vez'", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest?.ingested ?? 0).toBeGreaterThan(0);
    expect(await esHubVacio(store.pg)).toBe(false);
  });

  it("un record creado a mano también cuenta como hub con memoria", async () => {
    const [vec] = await embeddings.embed(["algo"]);
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES ($1, 'fact', 'learning', 'algo', '{}', $2::vector, 'test')`,
      [crypto.randomUUID(), `[${Array.from(vec).join(",")}]`],
    );
    expect(await esHubVacio(store.pg)).toBe(false);
  });
});

describe("runAutoIngest: se mantiene solo", () => {
  it("con enabled=false NO ingiere (la retención sigue su curso)", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    await setConfig(store.pg, "ingest", { enabled: false });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    // La captura está apagada: no ingiere nada.
    expect(r.ingest).toBeNull();
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(0);
    // Pero la retención (default 180 días) sigue activa: no está skipped.
    expect(r.skipped).toBe(false);
  });

  it("con enabled=true ingiere los turnos nuevos", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.skipped).toBe(false);
    expect(r.ingest?.ingested).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(1);
    // Segunda pasada: idempotente.
    const r2 = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r2.ingest?.ingested).toBe(0);
  });

  it("respeta la ventana: lo más viejo que window_days no entra", async () => {
    await seedPiSession("/proj/a", "viejo", "2026-01-01T10:00:00Z");
    await setConfig(store.pg, "ingest", { window_days: 30 });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest?.ingested).toBe(0);
  });

  it("archiva lo que supera retention_days (sin borrar)", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    // Envejece el raw y baja la retención a 1 día.
    await store.pg.query(
      "UPDATE raw_entries SET created_at = now() - interval '10 days'",
    );
    await setConfig(store.pg, "ingest", { retention_days: 1 });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.retention?.archived).toBe(1);
    const row = await store.pg.query<{ text: string; archived_at: Date | null }>(
      "SELECT text, archived_at FROM raw_entries",
    );
    expect(row.rows[0].text).toBe("");
    expect(row.rows[0].archived_at).not.toBeNull();
    expect(await listArchiveFiles(path.join(home, "data", "archive"))).toHaveLength(1);

    // Y se puede recuperar.
    const svc = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      embeddings,
      "test",
    );
    const { text } = await svc.restoreArchivedRaw(
      (
        await store.pg.query<{ id: string }>("SELECT id FROM raw_entries")
      ).rows[0].id,
      path.join(home, "data", "archive"),
    );
    expect(text).toContain("pregunta s1");
  });

  it("retention_days=0 no archiva nada", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    await store.pg.query(
      "UPDATE raw_entries SET created_at = now() - interval '400 days'",
    );
    await setConfig(store.pg, "ingest", { retention_days: 0 });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.retention).toBeNull();
    expect(await count("SELECT count(*)::int AS n FROM raw_entries WHERE archived_at IS NOT NULL")).toBe(0);
  });
});

describe("ganchos del curador: la ingesta vale en los tres caminos", () => {
  it("buildCuratorDeps sin dataDir NO instala ganchos (tests sin efectos)", async () => {
    const { buildCuratorDeps } = await import("../src/curator/index.js");
    const deps = await buildCuratorDeps(store.pg, embeddings, { tareas: ["estados"] });
    expect(deps.beforeRun).toBeUndefined();
    expect(deps.afterRun).toBeUndefined();
  });

  it("con dataDir instala beforeRun (ingesta) y afterRun (retención)", async () => {
    const { buildCuratorDeps } = await import("../src/curator/index.js");
    const deps = await buildCuratorDeps(store.pg, embeddings, {
      tareas: ["estados"],
      dataDir: path.join(home, "data"),
      home, // ← sin esto los ganchos escanean el HOME real (bug que este test cuida)
    });
    expect(typeof deps.beforeRun).toBe("function");
    expect(typeof deps.afterRun).toBe("function");

    // beforeRun ingiere; afterRun archiva lo vencido (retention_days=1).
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    await setConfig(store.pg, "ingest", { retention_days: 1 });
    await deps.beforeRun?.();
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(1);
    await store.pg.query(
      "UPDATE raw_entries SET created_at = now() - interval '10 days'",
    );
    await deps.afterRun?.();
    expect(
      await count("SELECT count(*)::int AS n FROM raw_entries WHERE archived_at IS NOT NULL"),
    ).toBe(1);
  });

  it("un gancho que falla NO tumba la corrida del curador", async () => {
    const { runCurator } = await import("../src/curator/index.js");
    const { MockCuratorLLM, MockDecisionProvider } = await import(
      "./helpers/curator-mocks.js"
    );
    // Un raw ya en la base: lo que importa acá es que los ganchos que
    // explotan no impidan destilar.
    const svc = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      embeddings,
      "test",
    );
    await svc.capture({ texto: "material para destilar", source: "session" });
    const res = await runCurator(
      {
        pg: store.pg,
        embeddings,
        llm: new MockCuratorLLM(),
        decision: new MockDecisionProvider(),
        thresholds: { high: 0.9, low: 0.5 },
        candidateThreshold: 0.85,
        beforeRun: async () => {
          throw new Error("la ingesta explotó");
        },
        afterRun: async () => {
          throw new Error("la retención explotó");
        },
      },
      { tareas: ["destilar"] },
    );
    // La curación se completó igual.
    expect(res.resumen.raw_procesados).toBe(1);
  });
});

describe("filtros declarativos: prompts inyectados y orígenes ruidosos", () => {
  it("skip_patterns descarta turnos de boilerplate (y los cuenta)", async () => {
    await seedPiSession("/proj/a", "limpio", "2026-12-01T10:00:00Z");
    // Un turno cuyo texto empieza con el prompt inyectado.
    const dir = path.join(home, ".pi", "agent", "sessions", "q");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "inyectado.jsonl"),
      [
        j({ type: "session", cwd: "/proj/b" }),
        j({
          type: "message",
          id: "iny-u",
          timestamp: "2026-12-01T11:00:00Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "You are working inside Orca, a multi-agent IDE. Tarea: X" }],
          },
        }),
        j({
          type: "message",
          id: "iny-a",
          timestamp: "2026-12-01T11:00:01Z",
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await setConfig(store.pg, "ingest", {
      skip_patterns: ["^You are working inside Orca"],
    });

    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest?.ingested).toBe(1); // solo el limpio
    expect(r.ingest?.filtered).toBe(1);
    const txt = await store.pg.query<{ text: string }>("SELECT text FROM raw_entries");
    expect(txt.rows.some((x) => x.text.includes("Orca"))).toBe(false);
  });

  it("exclude_origins descarta por substring del origin", async () => {
    await seedPiSession("/proj/malo", "malo", "2026-12-01T10:00:00Z");
    await seedPiSession("/proj/bueno", "bueno", "2026-12-01T10:00:00Z");
    await setConfig(store.pg, "ingest", { exclude_origins: ["/proj/malo"] });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest?.ingested).toBe(1);
    expect(r.ingest?.filtered).toBe(1);
    const rows = await store.pg.query<{ origin: string }>("SELECT origin FROM raw_entries");
    expect(rows.rows[0].origin).toBe("pi:/proj/bueno");
  });

  it("una regex inválida falla en validación de config (no a mitad de la ingesta)", async () => {
    await setConfig(store.pg, "ingest", { skip_patterns: ["(sin cerrar"] });
    const v = await validateConfig(store.pg);
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("expresión inválida");
  });

  it("el scan reporta los prefijos repetidos (descubrimiento sin adivinar)", async () => {
    const { scanTranscripts } = await import("../src/ingest/index.js");
    const { piAdapter } = await import("../src/ingest/index.js");
    const d = path.join(home, ".pi", "agent", "sessions", "r");
    await mkdir(d, { recursive: true });
    const filas: unknown[] = [{ type: "session", cwd: "/p" }];
    for (let i = 0; i < 6; i++) {
      filas.push({
        type: "message",
        id: `b${i}`,
        message: {
          role: "user",
          content: [{ type: "text", text: "You are working inside Orca, a multi-agent IDE. Turno numero " + i }],
        },
      });
    }
    await writeFile(path.join(d, "s.jsonl"), filas.map(j).join("\n") + "\n", "utf8");
    const scan = await scanTranscripts({
      sources: [{ adapter: piAdapter, dir: d, explicit: false }],
    });
    expect(scan.topPrefixes.length).toBeGreaterThan(0);
    expect(scan.topPrefixes[0].count).toBeGreaterThanOrEqual(6);
    expect(scan.topPrefixes[0].prefix).toContain("You are working inside Orca");
  });
});

describe("config del curador: timeouts y lote por tamaño", () => {
  it("acepta http_timeout_ms y batch_chars válidos y rechaza fuera de rango", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://127.0.0.1:4000",
      model: "m",
      timeout_ms: 0,
      http_timeout_ms: 300000,
      batch_chars: 12000,
    });
    expect((await validateConfig(store.pg)).ok).toBe(true);

    for (const bad of [
      { http_timeout_ms: 10 },
      { http_timeout_ms: 9_000_000 },
      { batch_chars: 10 },
      { batch_chars: "muchos" },
    ]) {
      await setConfig(store.pg, "curator", { url: "http://x", model: "m", ...bad });
      const v = await validateConfig(store.pg);
      expect(v.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("include_origins: puesta en marcha acotada a un proyecto", () => {
  it("solo ingesta los orígenes que matchean; el resto se cuenta como filtrado", async () => {
    await seedPiSession("/proj/quiero", "q", "2026-12-01T10:00:00Z");
    await seedPiSession("/proj/otro", "o", "2026-12-01T10:00:00Z");
    await setConfig(store.pg, "ingest", { include_origins: ["/proj/quiero"] });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest?.ingested).toBe(1);
    expect(r.ingest?.filtered).toBe(1);
    const rows = await store.pg.query<{ origin: string }>("SELECT origin FROM raw_entries");
    expect(rows.rows[0].origin).toBe("pi:/proj/quiero");
  });
});

describe("retención independiente de la captura (bug del E2E)", () => {
  it("enabled=false NO apaga la retención", async () => {
    await seedPiSession("/proj/a", "s1", "2026-12-01T10:00:00Z");
    // Primero se ingesta con la captura activa.
    await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    await store.pg.query(
      "UPDATE raw_entries SET created_at = now() - interval '30 days'",
    );
    // Ahora se apaga la CAPTURA y se pide retención de 1 día.
    await setConfig(store.pg, "ingest", { enabled: false, retention_days: 1 });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.ingest).toBeNull(); // no ingirió: la captura está apagada
    expect(r.retention?.archived).toBe(1); // pero SÍ archivó
    expect(r.skipped).toBe(false);
  });

  it("enabled=false + retention_days=0 → no hace nada", async () => {
    await setConfig(store.pg, "ingest", { enabled: false, retention_days: 0 });
    const r = await runAutoIngest({
      pg: store.pg,
      embeddings,
      dataDir: path.join(home, "data"),
      home,
    });
    expect(r.skipped).toBe(true);
    expect(r.ingest).toBeNull();
    expect(r.retention).toBeNull();
  });
});
