/**
 * Re-vectorización del hub (`amh reindex`).
 *
 * Por qué existe: cambiar de modelo de embeddings no es cambiar una clave de
 * config. La dimensión vive en el esquema (`vector(384)`), los índices HNSW
 * asumen esa dimensión, y `index_meta` sella el modelo para que nadie mezcle
 * vectores de dos modelos (esa mezcla no falla: da resultados basura).
 *
 * Este módulo hace, en orden y de forma **idempotente y reanudable**:
 *
 * 1. **DDL de dimensión** (solo si el esquema no coincide con el modelo
 *    pedido): suelta los índices HNSW, vacía los vectores, cambia el tipo de
 *    columna y recrea los índices. pgvector solo permite el `ALTER` con los
 *    valores en NULL ("expected 1024 dimensions, not 384").
 * 2. **Re-embebido** de todo lo que quedó en NULL: raws, records y tracks.
 *    Los embeddings se calculan en lotes FUERA de transacción (PGlite
 *    serializa todo con un mutex: un embed adentro congela el hub) y se
 *    escriben en transacciones cortas por lote. Un corte deja las filas en
 *    NULL: volver a correr el comando continúa donde quedó.
 * 3. **Sellado**: al final actualiza `index_meta` y `config.embedding`. Hasta
 *    ese momento el sello viejo sigue puesto, así que ninguna escritura puede
 *    mezclar modelos por accidente.
 *
 * Casos borde:
 * - **Raws archivados** (retención): su `text` vive en el gzip, la columna
 *   está vacía. No se pueden embeber sin restaurarlos, así que se saltean y se
 *   reportan. Pierden la rama vectorial; el archivo y la provenance siguen
 *   intactos (se pueden restaurar uno por uno).
 * - **Tracks sin embedding**: `topic_tracks.embedding` es nullable y el
 *   curador lo llena al consolidar. Se reportan, no se inventan.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";

export interface ReindexOptions {
  /** Verdadero: hace el DDL y el embebido. Falso: solo reporta. */
  dryRun?: boolean;
  /**
   * Tamaño de lote de embeddings. Default 8: cada lote reserva tensores del
   * tamaño del lote × tokens, y con modelos de 1024d un lote grande se come la
   * máquina (medido: 32 textos largos → 2,4 GB de RSS).
   */
  batch?: number;
  /** Máximo de filas por tabla en esta invocación (para cortar en tandas). */
  limit?: number;
  /** Se llama con el progreso (para no parecer colgado en corridas largas). */
  log?: (msg: string) => void;
}

export interface ReindexReport {
  modelId: string;
  dim: number;
  /** La dimensión del esquema cambió (implica DDL). */
  dimensionChanged: boolean;
  raws: { pendientes: number; hechos: number; archivados: number };
  records: { pendientes: number; hechos: number };
  tracks: { pendientes: number; hechos: number };
  /** Índices HNSW recreados. */
  indexesRecreated: boolean;
}

/**
 * Columnas vectoriales del esquema.
 * - `source`: de qué columna sale el texto a embeber (los tracks vectorizan
 *   su `narrative`, igual que el curador al consolidar).
 * - `index`: índice HNSW asociado (`null` = la tabla no tiene).
 */
const VECTOR_COLUMNS: {
  table: string;
  index: string | null;
  notNull: boolean;
  source: string;
}[] = [
  { table: "raw_entries", index: "raw_vec_idx", notNull: true, source: "text" },
  { table: "records", index: "rec_vec_idx", notNull: true, source: "text" },
  { table: "topic_tracks", index: null, notNull: false, source: "narrative" },
];

/** Dimensión actual de la columna `records.embedding` (o null si no existe). */
export async function currentDim(pg: PGlite): Promise<number | null> {
  const r = await pg.query<{ dim: number | null }>(
    `SELECT a.atttypmod AS dim
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relname = 'records' AND a.attname = 'embedding'`,
  );
  // pgvector guarda la dimensión en atttypmod.
  const dim = r.rows[0]?.dim ?? null;
  return dim === null || dim <= 0 ? null : dim;
}

/** Rows pendientes por tabla (embedding NULL). */
async function pendientes(
  pg: PGlite,
  table: string,
): Promise<{ pendientes: number; archivados: number }> {
  if (table === "raw_entries") {
    const r = await pg.query<{ pend: number; arch: number }>(
      `SELECT
         count(*) FILTER (WHERE embedding IS NULL AND coalesce(text, '') <> '')::int AS pend,
         count(*) FILTER (WHERE embedding IS NULL AND coalesce(text, '') = '')::int AS arch
       FROM raw_entries`,
    );
    return {
      pendientes: r.rows[0]?.pend ?? 0,
      archivados: r.rows[0]?.arch ?? 0,
    };
  }
  const r = await pg.query<{ pend: number }>(
    `SELECT count(*) FILTER (WHERE embedding IS NULL)::int AS pend FROM ${table}`,
  );
  return { pendientes: r.rows[0]?.pend ?? 0, archivados: 0 };
}

/**
 * Cambia la dimensión de las columnas vectoriales al valor pedido.
 * Requiere los vectores en NULL (pgvector no convierte dimensiones).
 */
export async function migrateDimension(
  pg: PGlite,
  dim: number,
  log: (msg: string) => void = () => {},
): Promise<void> {
  for (const { table, index, notNull } of VECTOR_COLUMNS) {
    if (index !== null) await pg.query(`DROP INDEX IF EXISTS ${index}`);
    if (notNull) {
      await pg.query(
        `ALTER TABLE ${table} ALTER COLUMN embedding DROP NOT NULL`,
      );
    }
    await pg.query(`UPDATE ${table} SET embedding = NULL`);
    await pg.query(
      `ALTER TABLE ${table} ALTER COLUMN embedding TYPE vector(${dim})`,
    );
    if (index !== null) {
      await pg.query(
        `CREATE INDEX IF NOT EXISTS ${index} ON ${table}
           USING hnsw (embedding vector_cosine_ops)
           WITH (m = 16, ef_construction = 64)`,
      );
    }
    log(
      `· ${table}: dimensión → ${dim}` + (index === null ? "" : `, índice ${index} recreado`),
    );
  }
}

/** Formatea un vector como literal de pgvector. */
function vecSql(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}

/**
 * Re-embebe una tabla en lotes. Devuelve cuántas filas procesó.
 * `selectSql` debe devolver (id, text) de las filas con embedding NULL.
 */
async function reembed(
  pg: PGlite,
  provider: EmbeddingProvider,
  spec: { table: string; source: string; notNull: boolean },
  opts: {
    batch: number;
    log: (m: string) => void;
    total: number;
    limit?: number;
  },
): Promise<number> {
  const { table, source, notNull } = spec;
  let hechos = 0;
  const BATCH = opts.batch;
  for (;;) {
    const rows = await pg.query<{ id: string; text: string }>(
      `SELECT id, ${source} AS text FROM ${table}
       WHERE embedding IS NULL AND coalesce(${source}, '') <> ''
       ORDER BY id LIMIT $1`,
      [opts.limit === undefined ? BATCH : Math.min(BATCH, opts.limit - hechos)],
    );
    if (rows.rows.length === 0) break;
    if (opts.limit !== undefined && hechos >= opts.limit) break;
    // Embeddings fuera de transacción (PGlite: mutex global).
    const vecs = await provider.embed(rows.rows.map((r) => r.text));
    await pg.transaction(async (tx) => {
      for (let i = 0; i < rows.rows.length; i += 1) {
        await tx.query(
          `UPDATE ${table} SET embedding = $2::vector WHERE id = $1`,
          [rows.rows[i].id, vecSql(vecs[i])],
        );
      }
    });
    hechos += rows.rows.length;
    if (hechos % (BATCH * 10) === 0 || hechos >= opts.total) {
      const rss = Math.round(process.memoryUsage().rss / 1_048_576);
      opts.log(`· ${table}: ${hechos}/${opts.total} · RSS ${rss} MB`);
    }
  }
  // Restituir NOT NULL sólo si NO queda ninguna fila sin vector: un raw
  // archivado (text vacío) legítimamente no tiene, y forzarlo rompería.
  if (notNull) {
    // Distinguir dos cosas MUY distintas que dejaron la fila sin vector:
    // pendientes (texto hay, se embeben en la próxima corrida) y archivadas
    // por retención (el texto vive en el gzip; no se pueden embeber sin
    // restaurarlas). Decir "archivadas" de las pendientes era falso.
    const rest = await pg.query<{ pend: number; arch: number }>(
      `SELECT
         count(*) FILTER (WHERE embedding IS NULL AND coalesce(${source}, '') <> '')::int AS pend,
         count(*) FILTER (WHERE embedding IS NULL AND coalesce(${source}, '') = '')::int AS arch
       FROM ${table}`,
    );
    const pend = rest.rows[0]?.pend ?? 0;
    const arch = rest.rows[0]?.arch ?? 0;
    if (pend === 0 && arch === 0) {
      await pg.query(`ALTER TABLE ${table} ALTER COLUMN embedding SET NOT NULL`);
    } else {
      opts.log(
        `· ${table}: ${pend} pendientes y ${arch} archivadas sin vector; la columna queda nullable`,
      );
    }
  }
  return hechos;
}

/**
 * Reindexa el hub al modelo del provider. Ver el comentario del módulo para
 * el orden y las garantías (idempotente, reanudable, sello al final).
 */
export async function reindexEmbeddings(
  pg: PGlite,
  provider: EmbeddingProvider,
  opts: ReindexOptions = {},
): Promise<ReindexReport> {
  const log = opts.log ?? (() => {});
  const batch = opts.batch ?? 8;
  if (!Number.isInteger(batch) || batch < 1) {
    throw new Error(`batch inválido: ${String(batch)}`);
  }
  const dim = await currentDim(pg);
  const dimensionChanged = dim !== provider.dim;
  const counts = {
    raws: await pendientes(pg, "raw_entries"),
    records: await pendientes(pg, "records"),
    tracks: await pendientes(pg, "topic_tracks"),
  };

  const report: ReindexReport = {
    modelId: provider.modelId,
    dim: provider.dim,
    dimensionChanged,
    raws: { ...counts.raws, hechos: 0 },
    records: { ...counts.records, hechos: 0 },
    tracks: { ...counts.tracks, hechos: 0 },
    indexesRecreated: false,
  };

  if (opts.dryRun === true) return report;

  if (dimensionChanged) {
    log(`· dimensión: ${dim ?? "?"} → ${provider.dim}`);
    await migrateDimension(pg, provider.dim, log);
    report.indexesRecreated = true;
    // Tras el DDL, TODAS las filas quedaron sin vector.
    report.raws.pendientes = (await pendientes(pg, "raw_entries")).pendientes;
    report.raws.archivados = (await pendientes(pg, "raw_entries")).archivados;
    report.records.pendientes = (await pendientes(pg, "records")).pendientes;
    report.tracks.pendientes = (await pendientes(pg, "topic_tracks")).pendientes;
  }

  const spec = (table: string) =>
    VECTOR_COLUMNS.find((v) => v.table === table) as (typeof VECTOR_COLUMNS)[number];
  report.records.hechos = await reembed(pg, provider, spec("records"), {
    batch,
    log,
    total: report.records.pendientes,
    limit: opts.limit,
  });
  // Tracks antes que raws: son contexto narrativo (lo que el agente lee) y
  // son pocos. Los raws son la evidencia y son miles: van al final, y con
  // `limit` se pueden dejar para el goteo en background.
  report.tracks.hechos = await reembed(pg, provider, spec("topic_tracks"), {
    batch,
    log,
    total: report.tracks.pendientes,
    limit: opts.limit,
  });
  report.raws.hechos = await reembed(pg, provider, spec("raw_entries"), {
    batch,
    log,
    total: report.raws.pendientes,
    limit: opts.limit,
  });

  // Sellado al final: mientras corre, `index_meta` mantiene el modelo viejo
  // y cualquier escritura de otro modelo falla en vez de mezclar.
  // Upsert: un data dir donde nunca se escribió un vector no tiene la fila,
  // y `UPDATE` sobre 0 filas sellaría en silencio.
  await pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET model_id = EXCLUDED.model_id, dim = EXCLUDED.dim`,
    [provider.modelId, provider.dim],
  );
  // Merge, no reemplazo: el sello sólo cambia modelo y dimensión y limpia el
  // cambio aplazado; el resto de la config (provider, url, api_key,
  // fallback_local, vectorize_*) debe sobrevivir — si no, un reindex desde la
  // UI dejaría al hub sin `provider: "http"` y cargaría el modelo in-process.
  await pg.query(
    `UPDATE config
     SET value = (COALESCE(value::jsonb, '{}'::jsonb) - 'embedding_next')
                 || jsonb_build_object('model_id', $1::text, 'dim', $2::int)
     WHERE key = 'embedding'`,
    [provider.modelId, provider.dim],
  );
  log(`· índice sellado: ${provider.modelId} (${provider.dim}d)`);
  return report;
}
