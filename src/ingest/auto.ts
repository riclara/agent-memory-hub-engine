// Automatización de la ingesta y la retención.
//
// Es el paso que hace que el sistema se mantenga solo: al arrancar el hub y
// antes de cada corrida programada del curador, se ingieren los turnos
// nuevos y se archivan los raws que ya cumplieron su vida útil (sin borrar
// nada: ver archive.ts).
//
// La política vive en `config.ingest` (persistida), así que el dashboard, el
// CLI y la automatización usan los mismos valores.
import { homedir } from "node:os";
import type { PGlite } from "@electric-sql/pglite";
import { getConfig, DEFAULT_INGEST, validateIngestValue } from "../config.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { archiveOldRaws, type ArchiveSummary } from "../memory/archive.js";
import { runBackfill, type BackfillSummary } from "./backfill.js";
import { detectSources } from "./registry.js";

export interface IngestPolicy {
  enabled: boolean;
  windowDays: number;
  retentionDays: number;
  /** Override del directorio del archivo; null = `<dataDir>/archive`. */
  archiveDir: string | null;
  /** Directorios extra declarados por el usuario (harness desconocidos). */
  dirs: string[];
  capChars: number;
  /** Regex de turnos a descartar (prompts inyectados). */
  skipPatterns: string[];
  /** Substrings de `origin` a descartar. */
  excludeOrigins: string[];
  /** Si no está vacío, solo se ingestan estos orígenes. */
  includeOrigins: string[];
}

/** Lee `config.ingest` y lo completa con los defaults. Falla si es inválido. */
export async function readIngestPolicy(pg: PGlite): Promise<IngestPolicy> {
  const raw = await getConfig(pg, "ingest");
  const errors = validateIngestValue(raw ?? {});
  if (errors.length > 0) throw new Error(errors.join("; "));
  const c = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;
  const archiveDir =
    typeof c.archive_dir === "string" && c.archive_dir.trim() !== ""
      ? c.archive_dir.trim()
      : null;
  return {
    enabled: typeof c.enabled === "boolean" ? c.enabled : DEFAULT_INGEST.enabled,
    windowDays: num(c.window_days, DEFAULT_INGEST.window_days),
    retentionDays: num(c.retention_days, DEFAULT_INGEST.retention_days),
    archiveDir,
    dirs:
      Array.isArray(c.dirs) && c.dirs.every((d) => typeof d === "string")
        ? (c.dirs as string[])
        : [],
    capChars: num(c.cap_chars, DEFAULT_INGEST.cap_chars),
    skipPatterns: Array.isArray(c.skip_patterns)
      ? (c.skip_patterns as string[])
      : [],
    excludeOrigins: Array.isArray(c.exclude_origins)
      ? (c.exclude_origins as string[])
      : [],
    includeOrigins: Array.isArray(c.include_origins)
      ? (c.include_origins as string[])
      : [],
  };
}

/**
 * El hub todavía no tiene memoria (records ni raws). Se usa para poner la
 * ingesta automática EN PAUSA en la primera puesta en marcha: cambiar el
 * modelo de embeddings después exige `amh reindex` con el hub parado, así
 * que indexar antes de que el usuario elija modelo tira el trabajo a la
 * basura. Un hub con datos nunca se gatea (solo se aplica la primera vez).
 */
export async function esHubVacio(pg: PGlite): Promise<boolean> {
  const r = await pg.query<{ records: number; raws: number }>(
    `SELECT (SELECT count(*) FROM records)::int AS records,
            (SELECT count(*) FROM raw_entries)::int AS raws`,
  );
  const row = r.rows[0];
  return (row?.records ?? 0) === 0 && (row?.raws ?? 0) === 0;
}

export interface AutoIngestDeps {
  pg: PGlite;
  embeddings: EmbeddingProvider;
  dataDir: string;
  /** Actor que se guarda en `raw_entries.agent_id`. */
  agentId?: string;
  /** Home del usuario (inyectable en tests). */
  home?: string;
  /** Aborta la pasada (lo usa el curador con el signal de la corrida). */
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

export interface AutoIngestResult {
  skipped: boolean;
  policy: IngestPolicy;
  ingest: BackfillSummary | null;
  retention: ArchiveSummary | null;
}

/**
 * Ingesta + retención en una pasada, según `config.ingest`.
 *
 * Best-effort: quien la llama (arranque, scheduler) NO debe fallar si esto
 * falla — la memoria es valiosa pero no puede tumbar el hub. Devuelve el
 * resumen para que el llamador loguee.
 */
export async function runAutoIngest(
  deps: AutoIngestDeps,
  opts: {
    force?: boolean;
    /**
     * Qué fases correr. El curador lo usa partido: la ingesta ANTES de
     * destilar (para que el mismo run destile lo nuevo) y la retención
     * DESPUÉS (los raws archivan su texto recién cuando ya se usaron).
     */
    phases?: "both" | "ingest" | "retention";
    /** Aborta la pasada (timeout de la corrida del curador). */
    signal?: AbortSignal;
  } = {},
): Promise<AutoIngestResult> {
  const phases = opts.phases ?? "both";
  const log = deps.log ?? (() => {});
  const policy = await readIngestPolicy(deps.pg);
  // `enabled` gatea SOLO la captura; la retención depende de `retention_days`.
  // Antes, apagar la captura apagaba también el archivado en silencio (bug
  // encontrado en el E2E: `enabled:false` → retention null).
  const phaseIngest = phases === "both" || phases === "ingest";
  const phaseRetention = phases === "both" || phases === "retention";
  const wantsIngest = phaseIngest && (policy.enabled || opts.force === true);
  const wantsRetention = phaseRetention && policy.retentionDays > 0;
  if (!wantsIngest && !wantsRetention) {
    return { skipped: true, policy, ingest: null, retention: null };
  }

  const home = deps.home ?? homedir();
  const sources = detectSources(home, policy.dirs);
  const since =
    policy.windowDays > 0
      ? Date.now() - policy.windowDays * 86_400_000
      : undefined;

  let ingest: BackfillSummary | null = null;
  if (wantsIngest) {
    ingest = await runBackfill(
      { pg: deps.pg, embeddings: deps.embeddings, agentId: deps.agentId },
      {
        sources,
        capChars: policy.capChars,
        since,
        skipPatterns: policy.skipPatterns,
        excludeOrigins: policy.excludeOrigins,
        includeOrigins: policy.includeOrigins,
        log,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      },
    );
  }
  if (ingest !== null && (ingest.ingested > 0 || ingest.filtered > 0)) {
    log(
      `[amh] ingesta: ${ingest.ingested} raws nuevos` +
        (ingest.filtered > 0 ? ` · ${ingest.filtered} turnos filtrados` : "") +
        (ingest.redacted > 0 ? ` · ${ingest.redacted} secretos redactados` : "") +
        (ingest.errors > 0 ? ` · ${ingest.errors} archivos con error` : ""),
    );
  }

  let retention: ArchiveSummary | null = null;
  if (wantsRetention) {
    retention = await archiveOldRaws(deps.pg as never, {
      dataDir: deps.dataDir,
      olderThanDays: policy.retentionDays,
      archiveDir: policy.archiveDir,
    });
    if (retention.archived > 0) {
      log(
        `[amh] retención: ${retention.archived} raws archivados ` +
          `(texto recuperable con \`amh raw restore <id>\`)`,
      );
    }
  }

  return { skipped: false, policy, ingest, retention };
}
