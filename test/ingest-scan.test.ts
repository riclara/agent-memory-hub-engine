// Ingesta — detección, medición y plan (todo de solo lectura).
//
// Fijan las decisiones que hacen la ingesta agnóstica (docs/ingesta.md):
// - 1 raw por turno = texto del usuario + texto del asistente.
// - La ventana es TEMPORAL, no por paths (un proyecto renombrado tiene un
//   cwd que ya no existe y esa es la memoria que más sirve).
// - El único filtro automático son los directorios temporales del SO.
// - Un harness desconocido cae al adapter `generic` (nunca falla en
//   silencio).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SECRET_PATTERNS,
  buildPlan,
  claudeAdapter,
  detectSources,
  formatPlan,
  formatScan,
  genericAdapter,
  isTempPath,
  piAdapter,
  scanTranscripts,
  type SourceSpec,
} from "../src/ingest/index.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amh-ingest-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const j = (o: unknown) => JSON.stringify(o);

async function writeJsonl(
  sub: string,
  name: string,
  entries: unknown[],
): Promise<string> {
  const d = path.join(dir, sub);
  await mkdir(d, { recursive: true });
  const file = path.join(d, name);
  await writeFile(file, entries.map(j).join("\n") + "\n", "utf8");
  return file;
}

const piMsg = (role: string, content: unknown[], ts?: string) => ({
  type: "message",
  ...(ts ? { timestamp: ts } : {}),
  message: { role, content },
});
const textBlock = (text: string) => ({ type: "text", text });
const claudeMsg = (
  type: "user" | "assistant",
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  type,
  cwd: "/proj/claude",
  message: { role: type, content },
  ...extra,
});

const spec = (
  adapter: typeof piAdapter,
  sub: string,
): SourceSpec => ({
  adapter,
  dir: path.join(dir, sub),
  explicit: false,
});

describe("adapter pi", () => {
  it("1 turno = user + assistant; thinking y toolResults quedan FUERA", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/proj/a", id: "s1" },
      piMsg("user", [textBlock("hola")]), // 4
      piMsg("assistant", [
        textBlock("chau"), // 4
        { type: "thinking", thinking: "PENSAR ".repeat(200) },
        { type: "toolCall", name: "bash", input: { cmd: "ls" } },
      ]),
      piMsg("toolResult", [textBlock("SALIDA DE BASH ".repeat(200))]),
      piMsg("user", [textBlock("otra")]), // 4
      piMsg("assistant", [textBlock("ok")]), // 2
    ]);

    const r = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    expect(r.origins).toHaveLength(1);
    const o = r.origins[0];
    expect(o.origin).toBe("pi:/proj/a");
    expect(o.turns).toBe(2);
    expect(o.chars).toBe(16); // 'hola\nchau' + 'otra\nok' (sin thinking ni tool output)
    expect(o.files).toBe(1);
    expect(r.sources[0].filesWithTurns).toBe(1);
  });

  it("aplica el cap por turno", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("x".repeat(10))]),
      piMsg("assistant", [textBlock("y".repeat(10))]),
    ]);
    const r = await scanTranscripts({
      sources: [spec(piAdapter, "pi")],
      capChars: 5,
    });
    expect(r.origins[0].chars).toBe(21); // 10 + '\n' + 10
    expect(r.origins[0].cappedChars).toBe(5);
  });

  it("cuenta secretos SOLO en el texto que se ingestarÍa", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("mi token sk-abcdefghijklmnopqrstuvwx")]),
      piMsg("assistant", [textBlock("listo")]),
      piMsg("toolResult", [textBlock("-----BEGIN RSA PRIVATE KEY-----\nAAAA")]),
    ]);
    const r = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    expect(r.totals.secrets["sk-"]).toBe(1);
    expect(r.totals.secrets["private-key"]).toBeUndefined();
  });

  it("agrega varios archivos del mismo cwd en un solo origin", async () => {
    await writeJsonl("pi", "a.jsonl", [
      { type: "session", cwd: "/mismo" },
      piMsg("user", [textBlock("uno")]),
      piMsg("assistant", [textBlock("1")]),
    ]);
    await writeJsonl("pi", "b.jsonl", [
      { type: "session", cwd: "/mismo" },
      piMsg("user", [textBlock("dos")]),
      piMsg("assistant", [textBlock("22")]),
    ]);
    const r = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    expect(r.origins).toHaveLength(1);
    expect(r.origins[0].files).toBe(2);
    expect(r.origins[0].turns).toBe(2);
  });
});

describe("adapter claude", () => {
  it("los tool_result marcados como `user` NO abren turno", async () => {
    const p1 = "prompt real";
    const a1 = "respuesta";
    const p2 = "segundo prompt";
    const a2 = "ok";
    await writeJsonl("claude", "c1.jsonl", [
      claudeMsg("user", [textBlock(p1)]),
      claudeMsg("assistant", [textBlock(a1)]),
      // Claude Code emite los resultados de tools como type:"user".
      claudeMsg("user", [{ type: "tool_result", content: "Z".repeat(500) }]),
      claudeMsg("user", [textBlock(p2)]),
      claudeMsg("assistant", [textBlock(a2)]),
    ]);
    const r = await scanTranscripts({ sources: [spec(claudeAdapter, "claude")] });
    expect(r.origins).toHaveLength(1);
    expect(r.origins[0].turns).toBe(2);
    expect(r.origins[0].chars).toBe(
      p1.length + 1 + a1.length + p2.length + 1 + a2.length,
    );
  });

  it("excluye subagentes (isSidechain) y entradas que no son mensajes", async () => {
    await writeJsonl("claude", "c1.jsonl", [
      { type: "mode", mode: "default" },
      { type: "api-request", params: { huge: "x".repeat(1000) } },
      claudeMsg("user", [textBlock("principal")]),
      claudeMsg("assistant", [textBlock("r")]),
      claudeMsg("user", [textBlock("subagente")], { isSidechain: true }),
      claudeMsg("assistant", [textBlock("rrr")], { isSidechain: true }),
    ]);
    const r = await scanTranscripts({ sources: [spec(claudeAdapter, "claude")] });
    expect(r.origins[0].turns).toBe(1);
    expect(r.origins[0].chars).toBe("principal".length + 1 + 1); // + '\n' + 'r'
  });
});

describe("ventana temporal (el único filtro por defecto)", () => {
  it("descarta turnos viejos pero conserva el rango del historial completo", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("viejo")], "2026-01-01T00:00:00Z"),
      piMsg("assistant", [textBlock("r1")], "2026-01-01T00:00:01Z"),
      piMsg("user", [textBlock("nuevo")], "2026-06-01T00:00:00Z"),
      piMsg("assistant", [textBlock("r2")], "2026-06-01T00:00:01Z"),
    ]);
    const since = Date.parse("2026-05-01T00:00:00Z");
    const r = await scanTranscripts({
      sources: [spec(piAdapter, "pi")],
      since,
    });
    expect(r.origins[0].turns).toBe(1);
    expect(r.sources[0].skippedByWindow).toBe(1);
    // El rango reportado es el del historial completo, no el de la ventana.
    expect(new Date(r.sources[0].firstTs as number).getUTCFullYear()).toBe(2026);
    expect(new Date(r.sources[0].firstTs as number).getUTCMonth()).toBe(0);
  });
});

describe("exclusión de temporales del SO", () => {
  it("isTempPath reconoce /tmp y variantes", () => {
    expect(isTempPath("/tmp/x")).toBe(true);
    expect(isTempPath("/tmp")).toBe(true);
    expect(isTempPath("/var/folders/aa/bb")).toBe(true);
    expect(isTempPath("/srv/agentes/workspace/personal/app")).toBe(false);
    expect(isTempPath("")).toBe(false);
  });

  it("los orígenes temporales se excluyen del total y se reportan aparte", async () => {
    await writeJsonl("pi", "t.jsonl", [
      { type: "session", cwd: "/tmp/scratch/repo" },
      piMsg("user", [textBlock("efímero")]),
      piMsg("assistant", [textBlock("x")]),
    ]);
    const r = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    expect(r.origins).toHaveLength(0);
    expect(r.excludedTemp.origins).toBe(1);
    expect(r.excludedTemp.turns).toBe(1);

    const withTemp = await scanTranscripts({
      sources: [spec(piAdapter, "pi")],
      includeTemp: true,
    });
    expect(withTemp.origins).toHaveLength(1);
  });
});

describe("adapter generic (harness desconocido)", () => {
  it("extrae texto de claves conocidas y cae a JSON crudo / línea cruda", async () => {
    const d = path.join(dir, "raro");
    await mkdir(d, { recursive: true });
    await writeFile(
      path.join(d, "log.jsonl"),
      [
        j({ prompt: "¿por qué usamos PGlite?", cwd: "/proj/raro" }),
        j({ nested: { deeper: { text: "respuesta del agente" } } }),
        "línea que no es JSON",
        "",
      ].join("\n") + "\n",
      "utf8",
    );
    const turns = [];
    for await (const t of genericAdapter.turns(path.join(d, "log.jsonl"), {
      capChars: 6000,
    })) {
      turns.push(t);
    }
    expect(turns).toHaveLength(3); // una por línea con texto
    expect(turns[0].cwd).toBe("/proj/raro");
    expect(turns.reduce((n, t) => n + t.chars, 0)).toBeGreaterThan(30);
  });

  it("--dir con un path desconocido usa el fallback genérico", () => {
    const sources = detectSources("/home/nadie", [path.join(dir, "raro")]);
    expect(sources).toHaveLength(1);
    expect(sources[0].adapter.id).toBe("generic");
    expect(sources[0].explicit).toBe(true);
  });

  it("un --dir dentro de la raíz de un adapter conocido usa ese adapter", () => {
    const home = path.join(dir, "home");
    const sources = detectSources(home, [path.join(home, ".claude", "projects", "x")]);
    expect(sources[0].adapter.id).toBe("claude");
  });
});

describe("plan: lo que el usuario confirma antes de escribir", () => {
  async function scanSimple() {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("a")]),
      piMsg("assistant", [textBlock("b")]),
      piMsg("user", [textBlock("c")]),
      piMsg("assistant", [textBlock("d")]),
      piMsg("toolResult", [textBlock("-----BEGIN OPENSSH PRIVATE KEY-----")]),
    ]);
    return scanTranscripts({ sources: [spec(piAdapter, "pi")] });
  }

  it("resume turnos, KB, lotes y costo estimado", async () => {
    const plan = buildPlan({ scan: await scanSimple() }, { windowDays: 90 });
    expect(plan.turns).toBe(2);
    expect(plan.origins).toBe(1);
    expect(plan.batches).toBe(1);
    expect(plan.writable).toBe(false);
    expect(plan.hasSomething).toBe(true);
    const txt = formatPlan(plan, { windowDays: 90 });
    expect(txt).toContain("Plan de ingesta");
    expect(txt).toContain("últimos 90 días");
    expect(txt).toContain("1 lotes de 20 raws");
    expect(txt).not.toContain("TODO-ROMPE");
  });

  it("avisa cuando no detectó nada y cómo seguir", async () => {
    const scan = await scanTranscripts({ sources: [] });
    const plan = buildPlan({ scan });
    expect(plan.hasSomething).toBe(false);
    expect(plan.warnings.join(" ")).toContain("--dir");
  });

  it("advierte por cwd inexistente sin excluirlo (memoria de proyectos movidos)", async () => {
    const plan = buildPlan({ scan: await scanSimple(), missingCwd: 1 });
    expect(plan.missingCwdOrigins).toBe(1);
    expect(plan.warnings.join(" ")).toContain("Se ingestan igual");
    expect(plan.origins).toBe(1);
  });
});

describe("salida y robustez", () => {
  it("directorio inexistente → resultado vacío (no rompe)", async () => {
    const r = await scanTranscripts({ sources: [spec(piAdapter, "no-existe")] });
    expect(r.origins).toHaveLength(0);
    expect(r.totals.turns).toBe(0);
  });

  it("capChars inválido → error de validación", async () => {
    await expect(
      scanTranscripts({ sources: [], capChars: 0 }),
    ).rejects.toThrow(/capChars/);
  });

  it("archivos sin turnos se cuentan (señal de formato cambiado)", async () => {
    await writeJsonl("pi", "vacio.jsonl", [{ type: "session", cwd: "/v" }]);
    const r = await scanTranscripts({ sources: [spec(piAdapter, "pi")] });
    expect(r.filesWithoutTurns).toBe(1);
    expect(r.filesScanned).toBe(1);
  });

  it("formatScan incluye fuentes, totales y excluidos", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("hola")]),
      piMsg("assistant", [textBlock("chau")]),
    ]);
    const out = formatScan(await scanTranscripts({ sources: [spec(piAdapter, "pi")] }));
    expect(out).toContain("[pi]");
    expect(out).toContain("pi:/p");
    expect(out).toContain("1 turnos");
  });

  it("las heurísticas de secretos cubren las formas reales del corpus", () => {
    expect(
      SECRET_PATTERNS["private-key"].test(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toBe(true);
    expect(SECRET_PATTERNS["sk-"].test("sk-abcdefghijklmnopqrstuvwx")).toBe(true);
    expect(SECRET_PATTERNS.AKIA.test("AKIAIOSFODNN7EXAMPLE")).toBe(true);
    expect(SECRET_PATTERNS.ghp_.test("ghp_" + "a".repeat(30))).toBe(true);
    expect(SECRET_PATTERNS.bearer.test("Bearer abcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(SECRET_PATTERNS["env-assign"].test("\nAPI_KEY=supersecret123")).toBe(true);
    expect(SECRET_PATTERNS["private-tag"].test("<private>hola</private>")).toBe(true);
  });
});
