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

/**
 * Dimensión con la que se construye el TEMPLATE de tests.
 *
 * La migración 012 pone el esquema en `vector(1024)` porque el default del
 * paquete es bge-m3, pero los tests usan `FakeEmbeddingProvider(…, 384)` en
 * todos lados. En vez de tocar 29 usos, el template se ajusta a 384 una sola
 * vez (al construirse) — el costo es cero por test.
 */
const TEST_DIM = 384;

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
    // Ver TEST_DIM: el esquema del paquete está en 1024 (bge-m3 por defecto),
    // pero los tests usan embeddings fake de 384.
    await pg.query("DROP INDEX IF EXISTS raw_vec_idx");
    await pg.query("DROP INDEX IF EXISTS rec_vec_idx");
    await pg.query("ALTER TABLE raw_entries ALTER COLUMN embedding DROP NOT NULL");
    await pg.query("ALTER TABLE records ALTER COLUMN embedding DROP NOT NULL");
    await pg.query(`ALTER TABLE raw_entries ALTER COLUMN embedding TYPE vector(${TEST_DIM})`);
    await pg.query(`ALTER TABLE records ALTER COLUMN embedding TYPE vector(${TEST_DIM})`);
    await pg.query(`ALTER TABLE topic_tracks ALTER COLUMN embedding TYPE vector(${TEST_DIM})`);
    await pg.query("ALTER TABLE raw_entries ALTER COLUMN embedding SET NOT NULL");
    await pg.query("ALTER TABLE records ALTER COLUMN embedding SET NOT NULL");
    await pg.query(`CREATE INDEX raw_vec_idx ON raw_entries USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`);
    await pg.query(`CREATE INDEX rec_vec_idx ON records USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`);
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
