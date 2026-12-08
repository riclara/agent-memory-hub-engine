// Ingesta — fase de medición (`amh ingest --scan`).
//
// Estos tests fijan la decisión de granularidad que hace viable la
// ingesta: **1 raw por turno = texto del usuario + texto del asistente**,
// excluyendo thinking y salidas de tools (el 93% de los bytes y donde
// viven las claves privadas del corpus real).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  formatScan,
  scanTranscripts,
  SECRET_PATTERNS,
  type ScanSource,
} from "../src/ingest/index.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "amh-ingest-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const j = (o: unknown) => JSON.stringify(o);

/** Escribe un `.jsonl` (una entrada por línea) en `sub`. */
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

const piMsg = (role: string, content: unknown[]) => ({
  type: "message",
  message: { role, content },
});
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });

const claudeMsg = (type: "user" | "assistant", content: unknown[], extra = {}) => ({
  type,
  cwd: "/proj/claude",
  message: { role: type, content },
  ...extra,
});

describe("ingest scan: pi", () => {
  it("1 turno = user + assistant; thinking y toolResults quedan FUERA", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/proj/a", id: "s1" },
      piMsg("user", [textBlock("hola")]), // 4
      piMsg("assistant", [
        textBlock("chau"), // 4
        thinkingBlock("PENSAR MUCHISIMO".repeat(50)), // fuera
        { type: "toolCall", name: "bash", input: { cmd: "ls" } }, // fuera
      ]),
      piMsg("toolResult", [textBlock("SALIDA DE BASH MUY LARGA".repeat(100))]), // fuera
      piMsg("user", [textBlock("otra")]), // 4
      piMsg("assistant", [textBlock("ok")]), // 2
    ]);

    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: path.join(dir, "pi") }],
    });
    expect(r.origins).toHaveLength(1);
    const o = r.origins[0];
    expect(o.origin).toBe("pi:/proj/a");
    expect(o.turns).toBe(2);
    expect(o.chars).toBe(14); // 8 + 6, sin thinking ni tool output
    expect(o.cappedChars).toBe(14);
    expect(o.files).toBe(1);
    expect(r.totals.turns).toBe(2);
  });

  it("aplica el cap por turno", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("x".repeat(10))]),
      piMsg("assistant", [textBlock("y".repeat(10))]),
    ]);
    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: path.join(dir, "pi") }],
      capChars: 5,
    });
    expect(r.origins[0].chars).toBe(20);
    expect(r.origins[0].cappedChars).toBe(5);
  });

  it("cuenta secretos SOLO en el texto que se ingestarÍa", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("mi token sk-abcdefghijklmnopqrstuvwx")]),
      piMsg("assistant", [textBlock("listo")]),
      // La clave privada está en una salida de tool: NO se ingesta.
      piMsg("toolResult", [
        textBlock("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n"),
      ]),
    ]);
    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: path.join(dir, "pi") }],
    });
    expect(r.totals.secrets["sk-"]).toBe(1);
    expect(r.totals.secrets["private-key"]).toBeUndefined();
  });

  it("archivos sin turnos no crean origins; líneas rotas se cuentan y no rompen", async () => {
    await writeJsonl("pi", "vacio.jsonl", [{ type: "session", cwd: "/v" }]);
    const d = path.join(dir, "pi");
    await writeFile(
      path.join(d, "roto.jsonl"),
      // 1a: JSON truncado que SÍ parece una entrada → se cuenta en skipped.
      // 2a: basura sin `type` → se ignora en silencio (fast path).
      '{"type":"message"\nno-json\n{"type":"session","cwd":"/r"}\n',
      "utf8",
    );
    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: d }],
    });
    expect(r.origins).toHaveLength(0);
    expect(r.skippedLines).toBe(1);
    expect(r.filesScanned).toBe(2); // vacio.jsonl + roto.jsonl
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
    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: path.join(dir, "pi") }],
    });
    expect(r.origins).toHaveLength(1);
    expect(r.origins[0].files).toBe(2);
    expect(r.origins[0].turns).toBe(2);
  });
});

describe("ingest scan: claude", () => {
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
    const r = await scanTranscripts({
      sources: [{ agent: "claude", dir: path.join(dir, "claude") }],
    });
    expect(r.origins).toHaveLength(1);
    expect(r.origins[0].turns).toBe(2);
    expect(r.origins[0].chars).toBe(
      p1.length + a1.length + p2.length + a2.length,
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
    const r = await scanTranscripts({
      sources: [{ agent: "claude", dir: path.join(dir, "claude") }],
    });
    expect(r.origins[0].turns).toBe(1);
    expect(r.origins[0].chars).toBe("principal".length + 1);
  });
});

describe("ingest scan: robustez y salida", () => {
  it("directorio inexistente → resultado vacío (no rompe)", async () => {
    const r = await scanTranscripts({
      sources: [{ agent: "pi", dir: path.join(dir, "no-existe") }],
    });
    expect(r.origins).toHaveLength(0);
    expect(r.totals.turns).toBe(0);
  });

  it("capChars inválido → error de validación", async () => {
    await expect(
      scanTranscripts({
        sources: [{ agent: "pi", dir: dir }],
        capChars: 0,
      }),
    ).rejects.toThrow(/capChars/);
  });

  it("formatScan imprime totales y el cap", async () => {
    await writeJsonl("pi", "s1.jsonl", [
      { type: "session", cwd: "/p" },
      piMsg("user", [textBlock("hola")]),
      piMsg("assistant", [textBlock("chau")]),
    ]);
    const sources: ScanSource[] = [{ agent: "pi", dir: path.join(dir, "pi") }];
    const out = formatScan(await scanTranscripts({ sources }));
    expect(out).toContain("pi:/p");
    expect(out).toContain("1 turnos");
    expect(out).toContain("cap 6000 chars");
  });

  it("las heurísticas de secretos cubren las formas reales del corpus", () => {
    expect(SECRET_PATTERNS["private-key"].test("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(SECRET_PATTERNS["sk-"].test("sk-abcdefghijklmnopqrstuvwx")).toBe(true);
    expect(SECRET_PATTERNS.AKIA.test("AKIAIOSFODNN7EXAMPLE")).toBe(true);
    expect(SECRET_PATTERNS.ghp_.test("ghp_" + "a".repeat(30))).toBe(true);
    expect(SECRET_PATTERNS.bearer.test("Bearer abcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(SECRET_PATTERNS["env-assign"].test("\nAPI_KEY=supersecret123")).toBe(true);
    expect(SECRET_PATTERNS["private-tag"].test("<private>hola</private>")).toBe(true);
  });
});
