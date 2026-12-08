import { PGlite } from "@electric-sql/pglite";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { vector } from "@electric-sql/pglite-pgvector";
import { createHash } from "node:crypto";
import { open, readdir, readFile, unlink } from "node:fs/promises";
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

export class MigrationChecksumError extends Error {
  constructor(public name: string) {
    super(
      `La migración ${name} cambió respecto de la que ya se aplicó. ` +
        `No se modifican migraciones aplicadas: crear una nueva.`,
    );
    this.name = "MigrationChecksumError";
  }
}

const LOCK_FILE = "hub.lock";

/**
 * Directorio de migraciones, mismo directorio que este módulo:
 * src/db/migrations en dev; el build copia src/db/migrations →
 * dist/db/migrations, así que ./migrations funciona en ambos.
 */
function migrationsDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: el proceso existe pero no es nuestro → vivo.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Lock atómico (A5): open(..., 'wx') es atómico a nivel de SO. Si ya
 * existe, se lee el pid: vivo → error; muerto → se reclaima y reintenta.
 */
async function acquireLock(dataDir: string): Promise<void> {
  const lockPath = path.join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 5; attempt++) {
    let handle;
    try {
      handle = await open(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number.parseInt(
        (await readFile(lockPath, "utf8").catch(() => "")) || "",
        10,
      );
      if (Number.isFinite(pid) && isProcessAlive(pid)) {
        throw new StoreLockedError(dataDir, pid);
      }
      // Lock huérfano: se reclaima y se reintenta la creación atómica.
      await unlink(lockPath).catch(() => {});
      continue;
    }
    try {
      await handle.writeFile(String(process.pid), "utf8");
    } finally {
      await handle.close();
    }
    return;
  }
  throw new Error(`No se pudo adquirir el lock de ${dataDir} tras 5 intentos`);
}

/** Libera el lock solo si sigue siendo nuestro (A5). */
async function releaseLock(dataDir: string): Promise<void> {
  const lockPath = path.join(dataDir, LOCK_FILE);
  const content = await readFile(lockPath, "utf8").catch(() => null);
  if (content === String(process.pid)) {
    await unlink(lockPath).catch(() => {});
  }
}

export interface StoreOptions {
  /** Si false, no aplica migraciones al abrir (modo diagnóstico). */
  migrate?: boolean;
  /**
   * Snapshot pre-migrado del data dir (tar de PGlite.dumpDataDir). Si se
   * pasa, PGlite arranca cargándolo en vez de correr initdb: los tests lo
   * usan para no pagar initdb + migraciones por test. El template NO lleva
   * hub.lock (se construye sin openStore), así que el lock del dataDir
   * destino queda intacto. En producción no se usa (queda undefined).
   */
  template?: Blob | File;
}

export interface Store {
  pg: PGlite;
  dataDir: string;
  close(): Promise<void>;
}

/**
 * Abre (o crea) el data dir de PGlite con pgvector + unaccent, adquiere
 * el lock de dueño único y aplica migraciones pendientes.
 *
 * `unaccent` es una contrib de PGlite que DEBE registrarse al crear la
 * instancia: sin ella, `CREATE EXTENSION unaccent` (migración 006)
 * falla. Es el único constructor de PGlite del proyecto, así que CLI,
 * tests y MCP lo heredan.
 */
export async function openStore(
  dataDir: string,
  options: StoreOptions = {},
): Promise<Store> {
  await acquireLockSafe(dataDir);
  let pg: PGlite | undefined;
  try {
    pg = await PGlite.create({
      dataDir,
      extensions: { vector, unaccent },
      ...(options.template ? { loadDataDir: options.template } : {}),
    });
    if (options.migrate !== false) {
      await migrate(pg);
    }
  } catch (err) {
    await pg?.close().catch(() => {});
    await releaseLock(dataDir);
    throw err;
  }
  return {
    pg,
    dataDir,
    async close() {
      try {
        await pg.close();
      } finally {
        await releaseLock(dataDir);
      }
    },
  };
}

async function acquireLockSafe(dataDir: string): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dataDir, { recursive: true });
  await acquireLock(dataDir);
}

interface AppliedMigration {
  name: string;
  checksum: string | null;
}

/** Aplica las migraciones .sql pendientes, en orden, con checksum. */
export async function migrate(pg: PGlite): Promise<string[]> {
  await pg.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now(),
       checksum text
     )`,
  );
  // DBs creadas antes del checksum: agregar la columna.
  await pg.exec(
    "ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text",
  );

  const dir = migrationsDir();
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const applied = await pg.query<AppliedMigration>(
    "SELECT name, checksum FROM schema_migrations",
  );
  const byName = new Map(applied.rows.map((r) => [r.name, r.checksum]));

  const newlyApplied: string[] = [];
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");

    if (byName.has(file)) {
      const prev = byName.get(file);
      if (prev && prev !== checksum) {
        throw new MigrationChecksumError(file);
      }
      continue;
    }
    await pg.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query(
        "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
        [file, checksum],
      );
    });
    newlyApplied.push(file);
  }
  return newlyApplied;
}