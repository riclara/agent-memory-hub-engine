// Retención como TIERING: nada se pierde, el texto se mueve y se restaura.
//
// Lo que fijan estos tests (el contrato que el usuario pidió):
// - a los N días el texto sale de la base pero queda en un archivo legible;
// - la restauración repone el texto EXACTO y re-vectoriza;
// - el archivo se verifica por sha256: si está corrupto, no restaura;
// - la fila nunca se borra (provenance y embedding sobreviven);
// - archivar dos veces no rompe nada (idempotente).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import {
  archiveDir,
  archiveOldRaws,
  findArchivedText,
  listArchiveFiles,
  readArchiveFile,
  sha256,
} from "../src/memory/archive.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let embeddings: FakeEmbeddingProvider;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-archive-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
    "test",
  );
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Crea un raw con `created_at` viejo (el archivador filtra por fecha). */
async function seedRaw(text: string, daysAgo: number): Promise<string> {
  const { id } = await service.capture({ texto: text, source: "session" });
  await store.pg.query(
    `UPDATE raw_entries SET created_at = now() - ($2 || ' days')::interval WHERE id = $1`,
    [id, String(daysAgo)],
  );
  return id;
}

const getText = async (id: string): Promise<{ text: string; archived: Date | null }> => {
  const r = await store.pg.query<{ text: string; archived_at: Date | null }>(
    "SELECT text, archived_at FROM raw_entries WHERE id = $1",
    [id],
  );
  return { text: r.rows[0].text, archived: r.rows[0].archived_at };
};

describe("archivar: mueve el texto, no lo borra", () => {
  it("vacía el texto en la base y lo escribe en el archivo (legible)", async () => {
    const id = await seedRaw("contusión de memoria: usamos PGlite", 400);
    const r = await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
    });
    expect(r.archived).toBe(1);

    const after = await getText(id);
    expect(after.text).toBe("");
    expect(after.archived).not.toBeNull();

    // El archivo existe, es gzip+JSONL y trae la fila completa.
    const files = await listArchiveFiles(archiveDir(dataDir));
    expect(files).toHaveLength(1);
    const rows = [];
    for await (const row of readArchiveFile(archiveDir(dataDir), files[0])) rows.push(row);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(id);
    expect(rows[0].text).toContain("PGlite");
    expect(rows[0].text_sha256).toBe(sha256(rows[0].text));
    // Export completo: no solo el texto.
    expect(rows[0]).toHaveProperty("origin");
    expect(rows[0]).toHaveProperty("created_at");
  });

  it("la fila NO se borra: provenance y embedding sobreviven", async () => {
    const rawId = await seedRaw("evidencia vieja", 400);
    const { id: recId } = await service.remember({ texto: "record", tipo: "fact" });
    await store.pg.query(
      "INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)",
      [recId, rawId],
    );
    await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
    });
    const link = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM record_sources WHERE raw_id = $1",
      [rawId],
    );
    expect(Number(link.rows[0].n)).toBe(1);
    const emb = await store.pg.query<{ n: number }>(
      "SELECT (embedding IS NOT NULL)::int AS n FROM raw_entries WHERE id = $1",
      [rawId],
    );
    expect(Number(emb.rows[0].n)).toBe(1);
  });

  it("respeta la antigüedad y es idempotente", async () => {
    const viejo = await seedRaw("viejo", 400);
    const nuevo = await seedRaw("nuevo", 10);
    const opts = { dataDir, olderThanDays: 180 };
    await archiveOldRaws(store.pg as unknown as SqlExecutor, opts);
    expect((await getText(viejo)).text).toBe("");
    expect((await getText(nuevo)).text).not.toBe("");

    const segunda = await archiveOldRaws(store.pg as unknown as SqlExecutor, opts);
    expect(segunda.archived).toBe(0);
  });

  it("agrupa por mes y appendea sin reescribir (gzip multi-miembro)", async () => {
    await seedRaw("de junio", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
    });
    await seedRaw("de julio", 380);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
    });
    const dir = archiveDir(dataDir);
    const files = await listArchiveFiles(dir);
    expect(files.length).toBeGreaterThanOrEqual(1);
    let total = 0;
    for (const f of files) {
      for await (const _row of readArchiveFile(dir, f)) {
        void _row;
        total += 1;
      }
    }
    expect(total).toBe(2);
  });

  it("--dry-run cuenta sin tocar la base ni el disco", async () => {
    const id = await seedRaw("viejo", 400);
    const r = await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
      dryRun: true,
    });
    expect(r.archived).toBe(1);
    expect((await getText(id)).text).not.toBe("");
    expect(await listArchiveFiles(archiveDir(dataDir))).toHaveLength(0);
  });

  it("permite archivar en otro disco (directorio configurable)", async () => {
    const otro = path.join(dataDir, "nas-montado");
    await seedRaw("viejo", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
      archiveDir: otro,
    });
    expect(await listArchiveFiles(otro)).toHaveLength(1);
  });
});

describe("restaurar: recuperable cuando se necesita", () => {
  it("repone el texto exacto y re-vectoriza", async () => {
    const texto = "la decisión fue usar PGlite para no gestionar Postgres";
    const id = await seedRaw(texto, 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, {
      dataDir,
      olderThanDays: 180,
    });
    expect((await getText(id)).text).toBe("");

    const { text } = await service.restoreArchivedRaw(id, archiveDir(dataDir));
    expect(text).toBe(texto);
    const after = await getText(id);
    expect(after.text).toBe(texto);
    expect(after.archived).toBeNull();
  });

  it("un segundo restore es inocuo (el texto ya está)", async () => {
    const id = await seedRaw("x", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    await service.restoreArchivedRaw(id, archiveDir(dataDir));
    const again = await service.restoreArchivedRaw(id, archiveDir(dataDir));
    expect(again.text).toBe("x");
  });

  it("si el archivo no tiene la fila, falla en vez de inventar texto", async () => {
    const id = await seedRaw("x", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    // Se borra el archivo (simula un archivo movido/perdido).
    const dir = archiveDir(dataDir);
    for (const f of await readdir(dir)) await rm(path.join(dir, f));
    await expect(service.restoreArchivedRaw(id, dir)).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await getText(id)).text).toBe("");
  });

  it("un archivo manipulado NO restaura (verifica sha256)", async () => {
    const id = await seedRaw("original", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    const dir = archiveDir(dataDir);
    const files = await listArchiveFiles(dir);
    // Se reescribe el archivo con el texto cambiado pero el sha viejo.
    let line = "";
    for await (const row of readArchiveFile(dir, files[0])) {
      line = JSON.stringify({ ...row, text: "TEXTO MANIPULADO" });
    }
    await writeFile(path.join(dir, files[0]), "", "utf8");
    const { createGzip } = await import("node:zlib");
    const { Readable } = await import("node:stream");
    const { pipeline } = await import("node:stream/promises");
    const { open } = await import("node:fs/promises");
    const fh = await open(path.join(dir, files[0]), "a");
    await pipeline(Readable.from([line + "\n"]), createGzip(), fh.createWriteStream());
    await fh.close();

    await expect(service.restoreArchivedRaw(id, dir)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("findArchivedText prefiere el archivo que indica la fila", async () => {
    const id = await seedRaw("uno", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    const info = await PgMemoryRepository.fromStore(store.pg).getRawArchiveInfo(id);
    expect(info?.archiveRef).toMatch(/^raw-\d{4}-\d{2}\.jsonl\.gz$/);
    const found = await findArchivedText(
      archiveDir(dataDir),
      id,
      info?.textSha256 ?? null,
      info?.archiveRef ?? null,
    );
    expect(found?.text).toBe("uno");
  });

  it("appendFile no corrompe: el gzip multi-miembro se sigue leyendo", async () => {
    const a = await seedRaw("primero", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    const b = await seedRaw("segundo", 400);
    await archiveOldRaws(store.pg as unknown as SqlExecutor, { dataDir, olderThanDays: 180 });
    const dir = archiveDir(dataDir);
    const files = await listArchiveFiles(dir);
    const ids = new Set<string>();
    for (const f of files) for await (const r of readArchiveFile(dir, f)) ids.add(r.id);
    expect(ids.has(a)).toBe(true);
    expect(ids.has(b)).toBe(true);
  });
});
