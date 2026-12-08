// Retención como TIERING: el texto sale de la base y queda en un archivo
// restaurable. Nada se borra.
//
// Por qué así (y no borrando):
// - El principio del proyecto es "nada se pierde"; una memoria que se
//   autodestruye es peor que una grande.
// - El costo real es el TEXTO (media ~3.6 KB/raw). El embedding (1.5 KB) y
//   los metadatos se quedan: la búsqueda vectorial sigue encontrando el raw
//   (y el dashboard avisa que está archivado y se puede recuperar).
// - Borrar la fila rompería `record_sources` (la provenance es el
//   diferenciador del producto).
//
// Formato del archivo: JSONL + gzip, **append-only** por mes
// (`raw-AAAA-MM.jsonl.gz`). Un gzip puede tener varios miembros concatenados,
// así que "appendear" es abrir el archivo y escribir otro miembro: no se
// reescribe el histórico (verificado con Node/gunzip).
//
// El archivo es además un **export completo** de la capa raw (todos los
// campos, no solo el texto): sirve para reconstruir aunque se pierda la base.
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { createGunzip, gzipSync } from "node:zlib";
import type { SqlExecutor } from "./repository.js";

/** Directorio del archivo: configurable (otro disco/NAS) o `<dataDir>/archive`. */
export function archiveDir(dataDir: string, configured?: string | null): string {
  const custom = (configured ?? "").trim();
  return path.resolve(custom.length > 0 ? custom : path.join(dataDir, "archive"));
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Línea del archivo (export completo de la fila). */
export interface ArchivedRaw {
  id: string;
  agent_id: string | null;
  session_id: string | null;
  source: string | null;
  origin: string | null;
  origin_event_id: string | null;
  created_at: string;
  text_sha256: string;
  text: string;
}

export interface ArchiveOptions {
  dataDir: string;
  /** Archiva raws con `created_at` anterior a `now - olderThanDays`. */
  olderThanDays: number;
  /** Override del directorio del archivo. */
  archiveDir?: string | null;
  /** Filas por tanda (default 500). */
  batchSize?: number;
  now?: Date;
  /** Contar sin escribir. */
  dryRun?: boolean;
}

export interface ArchiveSummary {
  archived: number;
  bytes: number;
  files: string[];
  dryRun: boolean;
}

interface DbRow {
  id: string;
  agent_id: string | null;
  session_id: string | null;
  source: string | null;
  origin: string | null;
  origin_event_id: string | null;
  created_at: Date;
  text: string;
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Agrega líneas a `<dir>/raw-<mes>.jsonl.gz` y hace fsync antes de volver.
 *
 * Un gzip es un contenedor de miembros: `gzipSync` produce un miembro
 * completo y appendear otro al final es válido (gunzip lee todos). Se bufferiza
 * el lote (≤500 filas ≈ 2 MB) porque la alternativa —stream + fsync con
 * autoClose:false— deja `pipeline()` esperando un 'close' que no llega.
 */
async function appendGz(
  dir: string,
  basename: string,
  lines: string[],
): Promise<number> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, basename);
  const payload = gzipSync(Buffer.from(lines.map((l) => l + "\n").join(""), "utf8"));
  const fh = await open(file, "a");
  try {
    await fh.writeFile(payload);
    // Durable ANTES de truncar la base: si esto falla, no se archiva nada.
    await fh.sync();
  } finally {
    await fh.close();
  }
  return (await stat(file)).size;
}

/**
 * Mueve el texto de los raws viejos al archivo y lo vacía en la base.
 * Devuelve cuántos archivó. Si escribir el archivo falla, aborta sin tocar
 * la base (fail-safe: nunca se pierde texto por un error de I/O).
 */
export async function archiveOldRaws(
  exec: SqlExecutor,
  opts: ArchiveOptions,
): Promise<ArchiveSummary> {
  const dir = archiveDir(opts.dataDir, opts.archiveDir);
  const batchSize = opts.batchSize ?? 500;
  const dryRun = opts.dryRun === true;
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - opts.olderThanDays * 86_400_000);
  const summary: ArchiveSummary = { archived: 0, bytes: 0, files: [], dryRun };

  // Dry-run: una sola consulta agregada. IMPORTANTE: no puede entrar al
  // bucle de abajo, porque ese bucle avanza vaciando el texto; sin escritura
  // volvería a seleccionar las mismas filas para siempre.
  if (dryRun) {
    const agg = await exec.query<{ month: string; n: string }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
              count(*)::text AS n
       FROM raw_entries
       WHERE archived_at IS NULL AND text <> '' AND created_at < $1
       GROUP BY 1 ORDER BY 1`,
      [cutoff],
    );
    for (const row of agg.rows) {
      summary.archived += Number(row.n);
      summary.files.push(`raw-${row.month}.jsonl.gz`);
    }
    return summary;
  }

  for (;;) {
    const res = await exec.query<DbRow>(
      `SELECT id, agent_id, session_id, source, origin, origin_event_id, created_at, text
       FROM raw_entries
       WHERE archived_at IS NULL AND text <> '' AND created_at < $1
       ORDER BY created_at
       LIMIT $2`,
      [cutoff, batchSize],
    );
    if (res.rows.length === 0) break;

    // Agrupa por mes para escribir un solo miembro gzip por archivo.
    const byMonth = new Map<string, DbRow[]>();
    for (const r of res.rows) {
      const k = monthKey(new Date(r.created_at));
      const arr = byMonth.get(k) ?? [];
      arr.push(r);
      byMonth.set(k, arr);
    }

    const refs = new Map<string, string>(); // id → basename
    for (const [month, rows] of byMonth) {
      const basename = `raw-${month}.jsonl.gz`;
      const lines = rows.map((r) => {
        const sha = sha256(r.text);
        refs.set(r.id, basename);
        const row: ArchivedRaw = {
          id: r.id,
          agent_id: r.agent_id,
          session_id: r.session_id,
          source: r.source,
          origin: r.origin,
          origin_event_id: r.origin_event_id,
          created_at: new Date(r.created_at).toISOString(),
          text_sha256: sha,
          text: r.text,
        };
        return JSON.stringify(row);
      });
      summary.bytes = await appendGz(dir, basename, lines);
      if (!summary.files.includes(basename)) summary.files.push(basename);
      summary.archived += rows.length;
    }
    // Recién ahora se vacía el texto (el archivo ya está en disco).
    for (const r of res.rows) {
      await exec.query(
        `UPDATE raw_entries
         SET text = '', text_sha256 = $2, archived_at = now(), archive_ref = $3
         WHERE id = $1`,
        [r.id, sha256(r.text), refs.get(r.id) ?? null],
      );
    }
  }
  return summary;
}

/** Itera las filas de un archivo (maneja gzip multi-miembro). */
export async function* readArchiveFile(
  dir: string,
  basename: string,
): AsyncGenerator<ArchivedRaw> {
  const file = path.join(dir, basename);
  const rl = createInterface({
    input: createReadStream(file).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        yield JSON.parse(line) as ArchivedRaw;
      } catch {
        continue;
      }
    }
  } finally {
    rl.close();
  }
}

/** Lista los archivos de archivo presentes (más nuevo primero). */
export async function listArchiveFiles(dir: string): Promise<string[]> {
  try {
    const names = await readdir(dir);
    return names.filter((n) => n.endsWith(".jsonl.gz")).sort().reverse();
  } catch {
    return [];
  }
}

/**
 * Busca el texto de un raw en el archivo. Prefiere el archivo que dice la
 * fila (`ref`); si no está, recorre todos. Verifica el sha256: un archivo
 * corrupto o manipulado NO restaura.
 */
export async function findArchivedText(
  dir: string,
  id: string,
  expectedSha: string | null,
  ref?: string | null,
): Promise<{ text: string; basename: string } | null> {
  const files = await listArchiveFiles(dir);
  const ordered = ref !== null && ref !== undefined && files.includes(ref)
    ? [ref, ...files.filter((f) => f !== ref)]
    : files;
  for (const basename of ordered) {
    for await (const row of readArchiveFile(dir, basename)) {
      if (row.id !== id) continue;
      if (expectedSha !== null && row.text_sha256 !== expectedSha) continue;
      if (sha256(row.text) !== row.text_sha256) continue; // íntegro
      return { text: row.text, basename };
    }
  }
  return null;
}
