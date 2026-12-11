// Ingesta — escritura: redacción, Codex y backfill (idempotencia/reanudación).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import {
  codexAdapter,
  IngestStore,
  isClean,
  piAdapter,
  redactText,
  runBackfill,
  scanTranscripts,
  getIngestProgress,
  type SourceSpec,
} from "../src/ingest/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import type { SqlExecutor } from "../src/memory/repository.js";

let dir: string;
let store: Store;
let embeddings: FakeEmbeddingProvider;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amh-backfill-"));
  store = await openTestStore(dir + "/data");
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
});

afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

const j = (o: unknown) => JSON.stringify(o);
const textBlock = (text: string) => ({ type: "text", text });
const piMsg = (role: string, id: string, content: unknown[], ts?: string) => ({
  type: "message",
  id,
  ...(ts ? { timestamp: ts } : {}),
  message: { role, content },
});

async function writePi(
  sub: string,
  name: string,
  entries: unknown[],
): Promise<string> {
  const d = path.join(dir, sub);
  await mkdir(d, { recursive: true });
  const f = path.join(d, name);
  await writeFile(f, entries.map(j).join("\n") + "\n", "utf8");
  return f;
}

const spec = (adapter: typeof piAdapter, sub: string): SourceSpec => ({
  adapter,
  dir: path.join(dir, sub),
  explicit: false,
});

const count = async (sql: string): Promise<number> => {
  const r = await store.pg.query<{ n: number }>(sql);
  return Number(r.rows[0].n);
};

describe("redacción (antes de guardar y de embeber)", () => {
  it("reemplaza secretos por un marcador y cuenta las reglas", () => {
    const r = redactText(
      "mi token sk-abcdefghijklmnopqrstuvwx y AKIAIOSFODNN7EXAMPLE",
    );
    expect(r.text).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(r.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.text).toContain("[REDACTED:sk-]");
    expect(r.text).toContain("[REDACTED:AKIA]");
    expect(r.hits["sk-"]).toBe(1);
    expect(r.hits.AKIA).toBe(1);
  });

  it("descarta el contenido de bloques <private>", () => {
    const r = redactText("visible <private>esto no se guarda</private> fin");
    expect(r.text).toBe("visible [private] fin");
    expect(r.hits["private-tag"]).toBe(1);
  });

  it("una clave PEM completa se redacta entera; una partida se corta", () => {
    const completa =
      "x\n-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\ny";
    expect(redactText(completa).text).not.toContain("AAAA");

    // Sin END (salida truncada): se corta desde el BEGIN hasta el final.
    const partida = "antes\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA";
    const r = redactText(partida);
    expect(r.text).toContain("antes");
    expect(r.text).not.toContain("AAAA");
    expect(r.hits["private-key"]).toBeGreaterThan(0);
  });

  it("isClean no toca texto normal", () => {
    expect(isClean("usamos PGlite para el storage")).toBe(true);
    expect(isClean("API_KEY=supersecreta123")).toBe(false);
  });
});

describe("adapter codex", () => {
  const meta = (cwd: string) => ({
    timestamp: "2026-12-01T10:00:00Z",
    type: "session_meta",
    payload: { id: "s1", cwd, originator: "codex_cli_rs" },
  });
  const msg = (role: string, text: string, ts = "2026-12-01T10:00:00Z") => ({
    timestamp: ts,
    type: "response_item",
    payload: {
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  });

  it("arma turnos desde response_item y toma el cwd del session_meta", async () => {
    const f = await writePi("codex", "r.jsonl", [
      meta("/proj/codex"),
      msg("user", "¿por qué falla el refresh?"),
      msg("assistant", "por el clock skew"),
      { type: "response_item", payload: { type: "function_call", name: "shell" } },
      { type: "response_item", payload: { type: "function_call_output", output: "X".repeat(500) } },
      msg("user", "¿y cómo lo arreglo?"),
      msg("assistant", "subiendo el leeway"),
    ]);
    const turns = [];
    for await (const t of codexAdapter.turns(f, { capChars: 6000 })) turns.push(t);
    expect(turns).toHaveLength(2);
    expect(turns[0].cwd).toBe("/proj/codex");
    expect(turns[0].text).toContain("refresh");
    expect(turns[0].text).not.toContain("XXXX"); // tool output fuera
  });

  it("cae a event_msg si el archivo no trae response_item", async () => {
    const f = await writePi("codex2", "r.jsonl", [
      meta("/proj/viejo"),
      {
        timestamp: "2026-12-01T10:00:00Z",
        type: "event_msg",
        payload: { type: "user_message", message: "hola" },
      },
      {
        timestamp: "2026-12-01T10:00:01Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "buenas" },
      },
    ]);
    const turns = [];
    for await (const t of codexAdapter.turns(f, { capChars: 6000 })) turns.push(t);
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toContain("hola");
    expect(turns[0].text).toContain("buenas");
  });

  it("no duplica turnos cuando el archivo trae los dos streams", async () => {
    const f = await writePi("codex3", "r.jsonl", [
      meta("/p"),
      msg("user", "pregunta"),
      msg("assistant", "respuesta"),
      {
        timestamp: "2026-12-01T10:00:00Z",
        type: "event_msg",
        payload: { type: "user_message", message: "pregunta" },
      },
      {
        timestamp: "2026-12-01T10:00:01Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "respuesta" },
      },
    ]);
    const turns = [];
    for await (const t of codexAdapter.turns(f, { capChars: 6000 })) turns.push(t);
    expect(turns).toHaveLength(1);
  });

  it("se detecta como harness conocido (opción desde el primer arranque)", () => {
    // detectSources solo agrega raíces existentes; el adapter está en el
    // registry con su raíz por defecto.
    expect(codexAdapter.id).toBe("codex");
    expect(codexAdapter.root("/home/u")).toBe("/home/u/.codex/sessions");
  });
});

describe("backfill: escribe, es idempotente y se reanuda", () => {
  it("ingesta los turnos en la capa raw con origen y provenance del archivo", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/proj/a" },
      piMsg("user", "u1", [textBlock("primera pregunta")]),
      piMsg("assistant", "a1", [textBlock("primera respuesta")]),
      piMsg("user", "u2", [textBlock("segunda pregunta")]),
      piMsg("assistant", "a2", [textBlock("segunda respuesta")]),
    ]);

    const r = await runBackfill(
      { pg: store.pg, embeddings },
      { sources: [spec(piAdapter, "pi")], capChars: 6000 },
    );
    expect(r.ingested).toBe(2);
    expect(r.duplicates).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(2);

    const row = await store.pg.query<{
      origin: string;
      source: string;
      session_id: string;
      origin_event_id: string;
    }>(
      "SELECT origin, source, session_id, origin_event_id FROM raw_entries ORDER BY origin_event_id",
    );
    expect(row.rows[0].origin).toBe("pi:/proj/a");
    expect(row.rows[0].source).toBe("session");
    expect(row.rows[0].session_id).toBe("s1");
    expect(row.rows[0].origin_event_id).toBe("u1");
  });

  it("loggea progreso mientras corre (una ingesta grande no parece colgada)", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/proj/a" },
      piMsg("user", "u1", [textBlock("primera pregunta")]),
      piMsg("assistant", "a1", [textBlock("primera respuesta")]),
    ]);
    const msgs: string[] = [];
    const r = await runBackfill(
      { pg: store.pg, embeddings },
      {
        sources: [spec(piAdapter, "pi")],
        capChars: 6000,
        log: (m) => msgs.push(m),
      },
    );
    expect(r.ingested).toBe(1);
    // Aviso por fuente + progreso intermedio durante la pasada.
    expect(msgs.some((m) => m.includes("fuente pi"))).toBe(true);
    expect(msgs.some((m) => m.includes("ingesta en curso"))).toBe(true);
    // El singleton de progreso (lo lee la UI) también quedó actualizado y
    // cerrado: la pasada terminó.
    const p = getIngestProgress();
    expect(p.active).toBe(false);
    expect(p.ingested).toBe(1);
    expect(p.turns).toBeGreaterThan(0);
  });

  it("redacta ANTES de guardar (el secreto no llega a la base)", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [
        textBlock("token sk-abcdefghijklmnopqrstuvwx y la clave AKIAIOSFODNN7EXAMPLE"),
      ]),
      piMsg("assistant", "a1", [textBlock("ok")]),
    ]);
    const r = await runBackfill(
      { pg: store.pg, embeddings },
      { sources: [spec(piAdapter, "pi")], capChars: 6000 },
    );
    expect(r.redacted).toBe(2);
    const res = await store.pg.query<{ text: string }>(
      "SELECT text FROM raw_entries",
    );
    expect(res.rows[0].text).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(res.rows[0].text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(res.rows[0].text).toContain("[REDACTED:sk-]");
  });

  it("correr dos veces NO duplica (offset + origin_event_id)", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("a")]),
      piMsg("assistant", "a1", [textBlock("b")]),
    ]);
    const deps = { pg: store.pg, embeddings };
    const opts = { sources: [spec(piAdapter, "pi")], capChars: 6000 };
    await runBackfill(deps, opts);
    const segunda = await runBackfill(deps, opts);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(1);
    expect(segunda.ingested).toBe(0);
  });

  it("se reanuda: al agregar líneas al archivo solo ingesta el turno nuevo", async () => {
    const f = await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("uno")]),
      piMsg("assistant", "a1", [textBlock("1")]),
    ]);
    const deps = { pg: store.pg, embeddings };
    const opts = { sources: [spec(piAdapter, "pi")], capChars: 6000 };
    await runBackfill(deps, opts);

    // Append al mismo archivo (así crece un transcript real).
    const previo = await readFile(f, "utf8");
    await writeFile(
      f,
      previo +
        [piMsg("user", "u2", [textBlock("dos")]), piMsg("assistant", "a2", [textBlock("2")])]
          .map(j)
          .join("\n") +
        "\n",
      "utf8",
    );

    const r = await runBackfill(deps, opts);
    expect(r.ingested).toBe(1); // solo el turno nuevo
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(2);
  });

  it("si el archivo se reescribe más chico, reinicia el offset (no duplica)", async () => {
    const f = await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("uno ".repeat(200))]),
      piMsg("assistant", "a1", [textBlock("1")]),
      piMsg("user", "u2", [textBlock("dos")]),
      piMsg("assistant", "a2", [textBlock("2")]),
    ]);
    const deps = { pg: store.pg, embeddings };
    const opts = { sources: [spec(piAdapter, "pi")], capChars: 6000 };
    await runBackfill(deps, opts);

    await writeFile(
      f,
      [{ type: "session", cwd: "/p" }, piMsg("user", "u2", [textBlock("dos")]), piMsg("assistant", "a2", [textBlock("2")])]
        .map(j)
        .join("\n") + "\n",
      "utf8",
    );
    const r = await runBackfill(deps, opts);
    expect(r.ingested).toBe(0); // u2 ya estaba: el UNIQUE lo frena
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(2);
  });

  it("la ventana no avanza el offset: ampliarla después recupera lo viejo", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "viejo", [textBlock("viejo")], "2026-01-01T00:00:00Z"),
      piMsg("assistant", "ra", [textBlock("r")], "2026-01-01T00:00:01Z"),
      piMsg("user", "nuevo", [textBlock("nuevo")], "2026-12-01T00:00:00Z"),
      piMsg("assistant", "rb", [textBlock("r")], "2026-12-01T00:00:01Z"),
    ]);
    const deps = { pg: store.pg, embeddings };
    const sources = [spec(piAdapter, "pi")];
    const primera = await runBackfill(deps, {
      sources,
      capChars: 6000,
      since: Date.parse("2026-11-01T00:00:00Z"),
    });
    expect(primera.ingested).toBe(1);
    expect(primera.outOfWindow).toBe(1);

    // Segunda corrida sin ventana: el turno viejo todavía está disponible.
    const segunda = await runBackfill(deps, { sources, capChars: 6000 });
    expect(segunda.ingested).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(2);
  });

  it("--limit corta la corrida y se puede continuar", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      ...Array.from({ length: 4 }, (_, i) => [
        piMsg("user", `u${i}`, [textBlock(`p${i}`)]),
        piMsg("assistant", `a${i}`, [textBlock(`r${i}`)]),
      ]).flat(),
    ]);
    const deps = { pg: store.pg, embeddings };
    const sources = [spec(piAdapter, "pi")];
    const a = await runBackfill(deps, { sources, capChars: 6000, limit: 2 });
    expect(a.ingested).toBe(2);
    const b = await runBackfill(deps, { sources, capChars: 6000, limit: 2 });
    expect(b.ingested).toBe(2);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(4);
  });

  it("dry-run cuenta sin escribir ni embeber", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("a")]),
      piMsg("assistant", "a1", [textBlock("b")]),
    ]);
    let embedded = 0;
    const lazy: typeof embeddings = {
      modelId: embeddings.modelId,
      dim: embeddings.dim,
      embed: async (t: string[]) => {
        embedded += 1;
        return embeddings.embed(t);
      },
    };
    const r = await runBackfill(
      { pg: store.pg, embeddings: lazy },
      { sources: [spec(piAdapter, "pi")], capChars: 6000, dryRun: true },
    );
    expect(r.ingested).toBe(1);
    expect(embedded).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM raw_entries")).toBe(0);
  });

  it("guarda el estado por archivo (offsets reanudables)", async () => {
    const f = await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("a")]),
      piMsg("assistant", "a1", [textBlock("b")]),
    ]);
    await runBackfill({ pg: store.pg, embeddings }, {
      sources: [spec(piAdapter, "pi")],
      capChars: 6000,
    });
    const st = await new IngestStore(store.pg as unknown as SqlExecutor).getState(
      `pi:${f}`,
    );
    expect(st?.turns).toBe(1);
    expect(st?.offset).toBeGreaterThan(0);
  });
});

describe("scan vs backfill: mismos turnos", () => {
  it("lo que el scan cuenta es lo que el backfill escribe", async () => {
    await writePi("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", "u1", [textBlock("a")]),
      piMsg("assistant", "a1", [textBlock("b")]),
      piMsg("user", "u2", [textBlock("c")]),
      piMsg("assistant", "a2", [textBlock("d")]),
    ]);
    const scan = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    const r = await runBackfill({ pg: store.pg, embeddings }, {
      sources: [spec(piAdapter, "pi")],
      capChars: scan.capChars,
    });
    expect(r.ingested).toBe(scan.totals.turns);
  });
});
