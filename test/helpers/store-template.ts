import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { vector } from "@electric-sql/pglite-pgvector";
import { migrate, openStore, type Store, type StoreOptions } from "../../src/db/store.js";

/**
 * Store de test con template pre-migrado (Fase 2 de optimización).
 *
 * Problema: `openStore` por test pagaba initdb (WASM) + 9 migraciones
 * (~2–8 s según carga de la máquina). Solución (mismo patrón que
 * pglite-prepopulatedfs / dumpDataDir): construir el schema UNA vez,
 * `dumpDataDir()` a un archivo en /tmp indexado por checksum de las
 * migraciones, y cargar cada dataDir de test con `loadDataDir`
 * (~450 ms medido, schema ya migrado; `migrate()` posterior es un no-op
 * por checksum).
 *
 * El template se construye SIN lock (PGlite.create directo + migrate),
 * así el dump no arrastra hub.lock y el lock del dataDir destino de cada
 * test queda intacto. Cache en disco entre corridas: si cambian las
 * migraciones, cambia el hash y se reconstruye solo.
 */

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/db/migrations",
);

let templatePromise: Promise<Blob> | undefined;

async function migrationsChecksum(): Promise<string> {
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const hash = createHash("sha256");
  for (const f of files) {
    hash.update(f);
    hash.update(await readFile(path.join(MIGRATIONS_DIR, f)));
  }
  return hash.digest("hex").slice(0, 16);
}

async function buildTemplate(): Promise<Blob> {
  const checksum = await migrationsChecksum();
  const cachePath = path.join(tmpdir(), `amh-pglite-template-${checksum}.tar`);

  // Reutilizar template de una corrida anterior (mismo checksum).
  const cached = await readFile(cachePath).catch(() => null);
  if (cached) return new Blob([new Uint8Array(cached)]);

  // Escribir atóxico: workers paralelos pueden construir a la vez.
  const work = await mkdtemp(path.join(tmpdir(), "amh-template-build-"));
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}`;
  try {
    const pg = await PGlite.create({
      dataDir: work,
      extensions: { vector, unaccent },
    });
    await migrate(pg);
    const blob = await pg.dumpDataDir("none");
    await pg.close();
    await writeFile(tmpPath, Buffer.from(await blob.arrayBuffer()));
    await rename(tmpPath, cachePath); // atómico: otro worker ve el archivo completo
    return blob;
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function getTemplate(): Promise<Blob> {
  // Dedup por proceso: una sola construcción por worker.
  templatePromise ??= buildTemplate();
  return templatePromise;
}

/**
 * Drop-in de `openStore` para tests: misma API, pero el dataDir nuevo
 * arranca desde el template pre-migrado. El template solo se aplica si
 * el dataDir está VACÍO (un dataDir ya inicializado —ej. lo creó el CLI
 * en un subprocess— no puede cargar un tarball: PGlite lo rechaza).
 * Fallback transparente al openStore normal si algo falla al construir
 * el template: el test corre igual, solo más lento.
 */
export async function openTestStore(
  dataDir: string,
  options: StoreOptions = {},
): Promise<Store> {
  let template: Blob | undefined;
  try {
    const entries = await readdir(dataDir).catch(() => null);
    if (entries === null || entries.length === 0) {
      template = await getTemplate();
    }
  } catch {
    template = undefined;
  }
  return openStore(dataDir, { ...options, template });
}
