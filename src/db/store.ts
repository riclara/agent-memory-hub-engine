import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { readdir, readFile, mkdir, writeFile, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class StoreLockedError extends Error {
  constructor(public dataDir: string, public pid: number) {
    super(
      `El data dir ${dataDir} está en uso por otro proceso (pid ${pid}). ` +
        `PGlite permite un solo dueño por directorio de datos (D2).`,
    );
    this.name = "StoreLockedError";
  }
}

const LOCK_FILE = "hub.lock";

/** Directorio de migraciones: mismo path relativo desde src/ (dev) y dist/ (build). */
function migrationsDir(): string {
  return path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "src",
    "db",
    "migrations",
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(dataDir: string): Promise<void> {
  const lockPath = path.join(dataDir, LOCK_FILE);
  if (existsSync(lockPath)) {
    const pid = Number.parseInt(await readFile(lockPath, "utf8"), 10);
    if (Number.isFinite(pid) && isProcessAlive(pid)) {
      throw new StoreLockedError(dataDir, pid);
    }
    // Lock huérfano (proceso muerto): se reclaima.
  }
  await writeFile(lockPath, String(process.pid), "utf8");
}

async function releaseLock(dataDir: string): Promise<void> {
  await unlink(path.join(dataDir, LOCK_FILE)).catch(() => {});
}

export interface Store {
  pg: PGlite;
  dataDir: string;
  close(): Promise<void>;
}

/**
 * Abre (o crea) el data dir de PGlite con pgvector, adquiere el lock de
 * dueño único y aplica migraciones pendientes.
 */
export async function openStore(dataDir: string): Promise<Store> {
  await mkdir(dataDir, { recursive: true });
  await acquireLock(dataDir);
  let pg: PGlite;
  try {
    pg = await PGlite.create({ dataDir, extensions: { vector } });
  } catch (err) {
    await releaseLock(dataDir);
    throw err;
  }
  try {
    await migrate(pg);
  } catch (err) {
    await pg.close();
    await releaseLock(dataDir);
    throw err;
  }
  return {
    pg,
    dataDir,
    async close() {
      await pg.close();
      await releaseLock(dataDir);
    },
  };
}

/** Aplica las migraciones .sql pendientes, en orden, dentro de transacción. */
export async function migrate(pg: PGlite): Promise<string[]> {
  await pg.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const dir = migrationsDir();
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const applied = await pg.query<{ name: string }>(
    "SELECT name FROM schema_migrations",
  );
  const done = new Set(applied.rows.map((r) => r.name));
  const newlyApplied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(path.join(dir, file), "utf8");
    await pg.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query(
        "INSERT INTO schema_migrations (name) VALUES ($1)",
        [file],
      );
    });
    newlyApplied.push(file);
  }
  return newlyApplied;
}