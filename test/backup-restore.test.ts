// `amh backup` / `amh restore` (gap #5 de docs/produccion.md).
//
// El snapshot lo hace PGlite (`dumpDataDir`/`loadDataDir`): es la única
// forma de garantizar consistencia. Lo que se fija acá:
// - el backup incluye base + archivo de raws + modelo (todo el data dir);
// - el manifiesto con sha256 detecta un backup corrupto o modificado;
// - restaurar NO borra: si el destino tiene contenido, se mueve a un lado;
// - los datos vuelven exactos.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtemp,
  rm,
  readdir,
  writeFile,
  readFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import {
  createBackup,
  restoreBackup,
  readManifest,
  sha256,
} from "../src/db/backup.js";

let root: string;
let srcDir: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "amh-backup-"));
  srcDir = path.join(root, "src");
  out = path.join(root, "amh-backup.tar.gz");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed(dir: string) {
  const store = await openTestStore(dir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  const service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
  );
  await service.remember({ texto: "PGlite y no Postgres", tipo: "decision" });
  await service.remember({ texto: "el hub es local-first", tipo: "fact" });
  await store.pg.query(
    `INSERT INTO raw_entries (id, agent_id, source, text, embedding, created_at)
     VALUES (gen_random_uuid(), 'test', 'pi:proj', 'raw de prueba',
             array_fill(0.01::real, ARRAY[384])::vector, now())`,
  );
  return store;
}

describe("amh backup", () => {
  it("escribe el snapshot y un manifiesto con sha256 y conteos", async () => {
    const store = await seed(srcDir);
    const manifest = await createBackup({
      dataDir: srcDir,
      out,
      version: "0.0.0-test",
      store,
    });
    await store.close();

    const bytes = await readFile(out);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(manifest.sha256).toBe(sha256(bytes));
    expect(manifest.counts.records).toBe(2);
    expect(manifest.counts.rawEntries).toBe(1);
    expect(manifest.migraciones.length).toBeGreaterThan(5);
    expect(manifest.version).toBe("0.0.0-test");

    const onDisk = await readManifest(out);
    expect(onDisk?.sha256).toBe(manifest.sha256);
  });

  it("el backup incluye el archivo de raws y el modelo (todo el data dir)", async () => {
    const store = await seed(srcDir);
    await store.close();
    // Artefactos que también tienen que viajar (el archivo es la única
    // copia del texto archivado; el modelo es un cache).
    await mkdir(path.join(srcDir, "archive"), { recursive: true });
    await writeFile(path.join(srcDir, "archive", "raw-2026-01.jsonl.gz"), "x");
    await mkdir(path.join(srcDir, "models"), { recursive: true });
    await writeFile(path.join(srcDir, "models", "modelo.onnx"), "y");
    const reopened = await openTestStore(srcDir);
    await createBackup({
      dataDir: srcDir,
      out,
      version: "0.0.0-test",
      store: reopened,
    });
    await reopened.close();

    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const list = await promisify(execFile)("tar", ["-tzf", out]);
    expect(list.stdout).toContain("archive/raw-2026-01.jsonl.gz");
    expect(list.stdout).toContain("models/modelo.onnx");
  }, 60_000);
});

describe("amh restore", () => {
  it("restaura los datos exactos en un data dir nuevo", async () => {
    const store = await seed(srcDir);
    await createBackup({ dataDir: srcDir, out, version: "0.0.0-test", store });
    await store.close();

    const dest = path.join(root, "dest");
    const report = await restoreBackup({ from: out, dataDir: dest });
    expect(report.counts.records).toBe(2);
    expect(report.counts.rawEntries).toBe(1);
    expect(report.previousDir).toBeNull();

    const check = await openTestStore(dest);
    const rows = await check.pg.query<{ text: string }>(
      "SELECT text FROM records ORDER BY text",
    );
    expect(rows.rows.map((r) => r.text)).toEqual([
      "PGlite y no Postgres",
      "el hub es local-first",
    ]);
    await check.close();
  }, 60_000);

  it("rechaza un backup modificado (sha256 del manifiesto)", async () => {
    const store = await seed(srcDir);
    await createBackup({ dataDir: srcDir, out, version: "0.0.0-test", store });
    await store.close();
    const bytes = await readFile(out);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(out, bytes);
    await expect(
      restoreBackup({ from: out, dataDir: path.join(root, "dest") }),
    ).rejects.toThrow(/no coincide con su manifiesto/);
  }, 60_000);

  it("sin --force no toca un data dir con contenido; con --force lo mueve", async () => {
    const store = await seed(srcDir);
    await createBackup({ dataDir: srcDir, out, version: "0.0.0-test", store });
    await store.close();

    const dest = path.join(root, "dest");
    const first = await restoreBackup({ from: out, dataDir: dest });
    expect(first.previousDir).toBeNull();

    await expect(
      restoreBackup({ from: out, dataDir: dest }),
    ).rejects.toThrow(/ya tiene contenido/);

    const forced = await restoreBackup({
      from: out,
      dataDir: dest,
      force: true,
      now: () => new Date("2026-12-09T12:00:00Z"),
    });
    expect(forced.previousDir).toBe(`${dest}.bak-2026-12-09T12-00-00`);
    // El anterior sigue en disco (nada se borra).
    expect(await readdir(forced.previousDir as string)).not.toHaveLength(0);
    expect(forced.counts.records).toBe(2);
  }, 60_000);
});
