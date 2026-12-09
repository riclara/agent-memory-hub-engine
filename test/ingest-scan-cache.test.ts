// Punto 5 del E2E: el escaneo incremental no debe re-parsear lo que no
// cambió. Medido con el corpus real: 2.074 archivos → 3.869 ms en frío,
// 57 ms con cache caliente (68×), que es lo que tarda un click en
// `/ui/estado?scan=1`.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  mkdir,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  scanTranscripts,
  createScanCache,
  type ScanCache,
} from "../src/ingest/scan.js";
import { ADAPTERS } from "../src/ingest/registry.js";

let home: string;
let dir: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "amh-scan-cache-"));
  dir = path.join(home, "sessions");
  await mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const pi = ADAPTERS.find((a) => a.id === "pi")!;

async function seed(file: string, texts: string[]): Promise<string> {
  const lines = texts.map((t, i) =>
    JSON.stringify({
      type: "message",
      timestamp: `2026-12-0${(i % 9) + 1}T10:00:00Z`,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: t },
    }),
  );
  const p = path.join(dir, file);
  await writeFile(p, lines.join("\n") + "\n", "utf8");
  return p;
}

function scan(cache: ScanCache | null) {
  return scanTranscripts({
    sources: [{ adapter: pi, dir, label: dir, explicit: true }],
    cache,
  });
}

describe("scan incremental: cache por (size, mtime, variante)", () => {
  it("segundo escaneo con cache caliente devuelve lo mismo sin re-parsear", async () => {
    await seed("a.jsonl", ["hola", "chau"]);
    await seed("b.jsonl", ["otra sesión"]);
    const cache = createScanCache();

    const cold = await scan(cache);
    expect(cold.cacheMisses).toBe(2);
    expect(cold.cacheHits).toBe(0);

    const warm = await scan(cache);
    expect(warm.cacheHits).toBe(2);
    expect(warm.cacheMisses).toBe(0);
    // Mismos números: el cache no cambia el resultado.
    expect(warm.totals.turns).toBe(cold.totals.turns);
    expect(warm.totals.chars).toBe(cold.totals.chars);
    expect(warm.origins.map((o) => o.origin)).toEqual(
      cold.origins.map((o) => o.origin),
    );
  });

  it("un archivo que crece se re-parsea; el resto sale del cache", async () => {
    const a = await seed("a.jsonl", ["hola"]);
    await seed("b.jsonl", ["chau"]);
    const cache = createScanCache();
    await scan(cache);

    const extra =
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-05T11:00:00Z",
        message: { role: "user", content: "una más" },
      }) + "\n";
    await writeFile(a, (await readFile(a, "utf8")) + extra, "utf8");
    const after = await scan(cache);
    expect(after.cacheHits).toBe(1); // b.jsonl
    expect(after.cacheMisses).toBe(1); // a.jsonl cambió
    expect(after.totals.turns).toBeGreaterThan(1);
  });

  it("`cache: null` parsea siempre (y no cuenta hits)", async () => {
    await seed("a.jsonl", ["hola"]);
    const one = await scan(null);
    const two = await scan(null);
    expect(one.cacheHits).toBe(0);
    expect(two.cacheHits).toBe(0);
    expect(two.cacheMisses).toBe(1);
    expect(two.totals.turns).toBe(one.totals.turns);
  });

  it("cambiar la ventana invalida el cache (la variante cambia)", async () => {
    const f = await seed("a.jsonl", ["hola"]);
    const old = new Date("2020-01-01T00:00:00Z");
    await utimes(f, old, old); // mtime estable entre escaneos
    const cache = createScanCache();
    const sinVentana = await scanTranscripts({
      sources: [{ adapter: pi, dir, label: dir, explicit: true }],
      cache,
    });
    expect(sinVentana.cacheMisses).toBe(1);
    const conVentana = await scanTranscripts({
      sources: [{ adapter: pi, dir, label: dir, explicit: true }],
      cache,
      since: Date.now() - 86_400_000, // otro `since` → otra variante
    });
    expect(conVentana.cacheMisses).toBe(1);
    expect(conVentana.cacheHits).toBe(0);
  });
});
