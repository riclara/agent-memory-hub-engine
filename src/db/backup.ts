/**
 * Backup y restore del data dir (gap #5 de docs/produccion.md).
 *
 * Por qué no un `tar` manual: PGlite expone `dumpDataDir()` y `loadDataDir`,
 * que son la única forma de garantizar un snapshot *consistente* (el tar
 * propio de un directorio de Postgres abierto puede llevarse páginas a
 * medio escribir). Acá se usa esa vía en las dos direcciones.
 *
 * Qué incluye el backup: TODO el data dir, o sea la base, el archivo de raws
 * archivados (`archive/`) y el modelo de embeddings cacheado (`models/`,
 * ~130 MB medidos). El modelo es un cache: si falta, se re-descarga. El
 * archivo de raws NO es un cache: es la única copia del texto archivado, así
 * que tiene que viajar en el backup.
 *
 * Restore: el data dir destino tiene que estar vacío (PGlite inicializa
 * desde el snapshot). Con `force` el directorio existente se mueve a
 * `<dir>.bak-<timestamp>` en vez de borrarse: nada se pierde.
 */
import { createHash } from "node:crypto";
import { mkdir, rename, stat, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { openStore, type Store } from "./store.js";

export interface BackupManifest {
  /** Formato del snapshot. */
  kind: "pglite-data-dir-gzip";
  /** Versión del paquete que hizo el backup. */
  version: string;
  createdAt: string;
  /** Data dir de origen (informativo). */
  dataDir: string;
  /** Migraciones aplicadas, para detectar un restore de un schema viejo. */
  migraciones: string[];
  counts: { records: number; rawEntries: number; reviewItems: number };
  /** sha256 del tar.gz (integridad). */
  sha256: string;
  bytes: number;
}

export interface RestoreReport {
  dataDir: string;
  counts: { records: number; rawEntries: number; reviewItems: number };
  migraciones: number;
  /** Directorio anterior, movido a un lado (solo con `force`). */
  previousDir: string | null;
  manifest: BackupManifest | null;
}

async function countsOf(store: Store): Promise<BackupManifest["counts"]> {
  const r = await store.pg.query<{
    records: number;
    raw: number;
    review: number;
  }>(
    `SELECT (SELECT count(*) FROM records)::int AS records,
            (SELECT count(*) FROM raw_entries)::int AS raw,
            (SELECT count(*) FROM review_items)::int AS review`,
  );
  const row = r.rows[0];
  return {
    records: row?.records ?? 0,
    rawEntries: row?.raw ?? 0,
    reviewItems: row?.review ?? 0,
  };
}

async function migracionesOf(store: Store): Promise<string[]> {
  const r = await store.pg.query<{ name: string }>(
    "SELECT name FROM schema_migrations ORDER BY name",
  );
  return r.rows.map((x) => x.name);
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Escribe un backup en `out` y su manifiesto en `out + ".json"`.
 *
 * Requiere el data dir en exclusiva: si el hub está corriendo, `openStore`
 * falla con `StoreLockedError` y el CLI avisa que hay que parar el servicio.
 */
export async function createBackup(opts: {
  dataDir: string;
  out: string;
  version: string;
  /** Store ya abierto (los tests lo reusan). Si falta, se abre y cierra. */
  store?: Store;
}): Promise<BackupManifest> {
  const own = opts.store === undefined;
  const store = opts.store ?? (await openStore(opts.dataDir));
  try {
    const migraciones = await migracionesOf(store);
    const counts = await countsOf(store);
    const dump = await store.pg.dumpDataDir("gzip");
    const bytes = Buffer.from(await dump.arrayBuffer());
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, bytes);
    const manifest: BackupManifest = {
      kind: "pglite-data-dir-gzip",
      version: opts.version,
      createdAt: new Date().toISOString(),
      dataDir: opts.dataDir,
      migraciones,
      counts,
      sha256: sha256(bytes),
      bytes: bytes.byteLength,
    };
    await writeFile(
      `${opts.out}.json`,
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8",
    );
    return manifest;
  } finally {
    if (own) await store.close();
  }
}

export interface RestoreOptions {
  from: string;
  dataDir: string;
  /** Mueve el data dir existente a un lado en vez de fallar. */
  force?: boolean;
  /** Store ya abierto sobre `dataDir` (los tests lo reusan). */
  store?: Store;
  /** Impide que el hub siga arriba: no se usa al restaurar desde el hub. */
  now?: () => Date;
}

/**
 * Restaura un backup en un data dir. Falla si el destino tiene contenido,
 * salvo `force` (que lo mueve a `<dir>.bak-<ts>`).
 */
export async function restoreBackup(
  opts: RestoreOptions,
): Promise<RestoreReport> {
  const bytes = await readFile(opts.from);
  const manifest = await readManifest(opts.from);
  if (manifest !== null && manifest.sha256 !== sha256(bytes)) {
    throw new Error(
      `El backup no coincide con su manifiesto (sha256). Archivo corrupto o modificado: ${opts.from}`,
    );
  }
  const ocupado = await isNonEmptyDir(opts.dataDir);
  let previousDir: string | null = null;
  if (ocupado) {
    if (opts.force !== true) {
      throw new Error(
        `El data dir ${opts.dataDir} ya tiene contenido. Usá --force para moverlo a un lado (no se borra nada).`,
      );
    }
    const stamp = (opts.now?.() ?? new Date())
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    previousDir = `${opts.dataDir}.bak-${stamp}`;
    await rename(opts.dataDir, previousDir);
  }
  const file = new File([new Uint8Array(bytes)], path.basename(opts.from), {
    type: "application/gzip",
  });
  const store = await openStore(opts.dataDir, { template: file });
  try {
    return {
      dataDir: opts.dataDir,
      counts: await countsOf(store),
      migraciones: (await migracionesOf(store)).length,
      previousDir,
      manifest,
    };
  } finally {
    await store.close();
  }
}

export async function readManifest(
  backupPath: string,
): Promise<BackupManifest | null> {
  try {
    const raw = await readFile(`${backupPath}.json`, "utf8");
    const parsed = JSON.parse(raw) as BackupManifest;
    return parsed.kind === "pglite-data-dir-gzip" ? parsed : null;
  } catch {
    return null;
  }
}

async function isNonEmptyDir(dir: string): Promise<boolean> {
  try {
    const st = await stat(dir);
    if (!st.isDirectory()) return true;
    const { readdir } = await import("node:fs/promises");
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}
