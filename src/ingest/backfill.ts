// Ingesta — fase de ESCRITURA (`amh ingest --backfill`).
//
// Reglas que hacen que esto sea seguro de correr muchas veces:
// - **Idempotencia doble**: `raw_entries.origin_event_id` es UNIQUE, y el
//   offset por archivo (`ingest_state`) hace que solo se lea lo nuevo. Si
//   se pierden los offsets, el UNIQUE evita duplicar.
// - **Un turno por transacción** (insert + avance del offset): si el proceso
//   muere a mitad, el próximo arranque retoma exactamente ahí.
// - **El embedding va ANTES de la transacción**: es la lección del curador
//   (PGlite serializa todo con un mutex; la tx no puede contener I/O de
//   red/compute pesado).
// - **Redacción antes de embeber y de guardar**: si el secreto entra al
//   texto o al vector, ya no se saca.
// - Los turnos fuera de la ventana NO avanzan el offset: ampliar la ventana
//   más adelante sigue funcionando.
import { stat } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { assertEmbeddingSealed, sealIndexMeta, type Pg as EmbeddingPg } from "../embeddings/assert.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import type { SqlExecutor } from "../memory/repository.js";
import { vecToSql } from "../memory/types.js";
import { inWindow, type ParseOptions } from "./format.js";
import { redactText } from "./redact.js";
import {
  beginIngestProgress,
  endIngestProgress,
  updateIngestProgress,
} from "./progress.js";
import { listJsonl } from "./scan.js";
import type { SourceSpec } from "./registry.js";

export interface IngestStateRow {
  offset: number;
  turns: number;
  redacted: number;
  /** Inicio de la ventana más amplia ya procesada (null = sin ventana). */
  windowSince: Date | null;
}

/** Acceso a `ingest_state` + inserción idempotente de raws. */
export class IngestStore {
  constructor(private readonly exec: SqlExecutor) {}

  async getState(sourceId: string): Promise<IngestStateRow | null> {
    const res = await this.exec.query<{
      offset_bytes: string;
      turns: string;
      redacted: string;
      window_since: Date | null;
    }>(
      `SELECT offset_bytes, turns, redacted, window_since
       FROM ingest_state WHERE source_id = $1`,
      [sourceId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      offset: Number(r.offset_bytes),
      turns: Number(r.turns),
      redacted: Number(r.redacted),
      windowSince: r.window_since,
    };
  }

  /** Upsert del estado, dentro de la tx del turno. */
  async setStateIn(
    tx: SqlExecutor,
    sourceId: string,
    offset: number,
    turns: number,
    redacted: number,
    windowSince: number | null,
  ): Promise<void> {
    // `window_since` guarda la ventana MÁS AMPLIA vista (la más vieja): si
    // después piden una más amplia, el offset se reinicia y se reprocesa
    // (idempotente por origin_event_id).
    await tx.query(
      `INSERT INTO ingest_state (source_id, offset_bytes, turns, redacted, window_since)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (source_id) DO UPDATE
         SET offset_bytes = EXCLUDED.offset_bytes,
             turns = ingest_state.turns + EXCLUDED.turns,
             redacted = ingest_state.redacted + EXCLUDED.redacted,
             window_since = CASE
               WHEN ingest_state.window_since IS NULL THEN NULL
               WHEN EXCLUDED.window_since IS NULL THEN NULL
               ELSE LEAST(ingest_state.window_since, EXCLUDED.window_since)
             END,
             updated_at = now()`,
      [
        sourceId,
        offset,
        turns,
        redacted,
        windowSince === null ? null : new Date(windowSince),
      ],
    );
  }

  /**
   * Inserta el raw si el `origin_event_id` no existe. Devuelve `true` si
   * insertó (false = ya estaba: replay o doble corrida).
   */
  async insertRawIn(
    tx: SqlExecutor,
    row: {
      id: string;
      agentId: string | null;
      sessionId: string | null;
      source: string;
      origin: string;
      text: string;
      embedding: Float32Array;
      originEventId: string;
    },
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO raw_entries
         (id, agent_id, session_id, source, origin, text, embedding, origin_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        row.id,
        row.agentId,
        row.sessionId,
        row.source,
        row.origin,
        row.text,
        vecToSql(row.embedding),
        row.originEventId,
      ],
    );
    return res.rows.length > 0;
  }

  async summary(): Promise<{
    sources: number;
    turns: number;
    redacted: number;
    lastAt: Date | null;
  }> {
    const res = await this.exec.query<{
      n: string;
      turns: string;
      redacted: string;
      last: Date | null;
    }>(
      `SELECT count(*) AS n, coalesce(sum(turns), 0) AS turns,
              coalesce(sum(redacted), 0) AS redacted, max(updated_at) AS last
       FROM ingest_state`,
    );
    const r = res.rows[0];
    return {
      sources: Number(r?.n ?? 0),
      turns: Number(r?.turns ?? 0),
      redacted: Number(r?.redacted ?? 0),
      lastAt: r?.last ?? null,
    };
  }
}

export interface BackfillOptions {
  sources: readonly SourceSpec[];
  capChars: number;
  /** Regex: si el texto del turno matchea, no se ingesta (prompts inyectados). */
  skipPatterns?: readonly string[];
  /** Substrings: si el `origin` contiene alguno, no se ingesta. */
  excludeOrigins?: readonly string[];
  /** Si no está vacío, SOLO se ingestan orígenes que matcheen alguno. */
  includeOrigins?: readonly string[];
  since?: number;
  /** Máximo de turnos a ingerir en esta corrida (0/undefined = sin tope). */
  limit?: number;
  /** Conteo sin escribir (no usa embeddings). */
  dryRun?: boolean;
  /**
   * Aborta la ingesta (timeout de la corrida del curador). Se chequea antes de
   * cada turno y antes de embeber: sin esto, un `beforeRun` colgado seguía
   * ingiriendo todo el corpus y el timeout de la corrida no lo detenía.
   */
  signal?: AbortSignal;
  /** Se llama por cada turno procesado (progreso / tests). */
  onTurn?: (info: { origin: string; ingested: boolean }) => void;
  /**
   * Log de progreso DURANTE la corrida. Ingestar un historial grande tarda
   * horas: sin señal intermedia parece que el proceso está colgado o que
   * "pasa algo silencioso". El throttling es interno (máx. 1 cada 10 s).
   */
  log?: (msg: string) => void;
}

export interface BackfillSummary {
  files: number;
  filesWithTurns: number;
  turns: number;
  ingested: number;
  duplicates: number;
  redacted: number;
  outOfWindow: number;
  /** Turnos descartados por `skip_patterns` / `exclude_origins`. */
  filtered: number;
  empty: number;
  errors: number;
  dryRun: boolean;
}

export interface BackfillDeps {
  pg: PGlite;
  embeddings: EmbeddingProvider;
  /** Actor que se guarda en `raw_entries.agent_id`. */
  agentId?: string;
}

/**
 * Ingiere los turnos nuevos de cada archivo fuente. Reanudable e
 * idempotente: se puede cortar y volver a correr.
 *
 * Además publica el progreso en el singleton de `progress.ts` (lo lee la UI
 * en /ui/estado): una pasada de horas no puede ser muda.
 */
export async function runBackfill(
  deps: BackfillDeps,
  opts: BackfillOptions,
): Promise<BackfillSummary> {
  beginIngestProgress(opts.sources.length);
  try {
    const r = await backfillImpl(deps, opts);
    endIngestProgress();
    return r;
  } catch (err) {
    endIngestProgress(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

async function backfillImpl(
  deps: BackfillDeps,
  opts: BackfillOptions,
): Promise<BackfillSummary> {
  const summary: BackfillSummary = {
    files: 0,
    filesWithTurns: 0,
    turns: 0,
    ingested: 0,
    duplicates: 0,
    redacted: 0,
    outOfWindow: 0,
    filtered: 0,
    empty: 0,
    errors: 0,
    dryRun: opts.dryRun === true,
  };
  const limit = opts.limit ?? 0;

  // D4: el índice tiene que estar sellado y matchear el provider ANTES de
  // escribir el primer vector (mismo criterio que el curador).
  if (!summary.dryRun) {
    await assertEmbeddingSealed(
      deps.pg as unknown as EmbeddingPg,
      deps.embeddings,
    );
    await sealIndexMeta(deps.pg as unknown as EmbeddingPg, deps.embeddings);
  }

  const store = new IngestStore(deps.pg as unknown as SqlExecutor);
  /** Chequeo del abort en función aparte: evita el narrowing de TS. */
  const aborted = (): boolean => opts.signal?.aborted === true;
  // Progreso visible (si el llamador pide log): throttling por TIEMPO, no por
  // cantidad de turnos — con un modelo lento, 100 turnos pueden tardar
  // minutos y el usuario quedaría sin señal.
  const log = opts.log;
  let lastLogAt = 0;
  const progreso = (force = false): void => {
    if (log === undefined) return;
    const now = Date.now();
    if (!force && now - lastLogAt < 10_000) return;
    lastLogAt = now;
    log(
      `· ingesta en curso: ${summary.turns} turnos leídos · ${summary.ingested} raws nuevos` +
        (summary.duplicates > 0 ? ` · ${summary.duplicates} ya estaban` : "") +
        (summary.errors > 0 ? ` · ${summary.errors} archivos con error` : ""),
    );
  };
  // Filtros declarativos (compilados una vez). Ver docs/ingesta.md §11.
  const skip = (opts.skipPatterns ?? [])
    .filter((p) => p.trim() !== "")
    .map((p) => new RegExp(p, "i"));
  const exclusions = (opts.excludeOrigins ?? [])
    .filter((o) => o.trim() !== "")
    .map((o) => o.toLowerCase());
  const inclusions = (opts.includeOrigins ?? [])
    .filter((o) => o.trim() !== "")
    .map((o) => o.toLowerCase());
  const parseOpts = (fromOffset: number): ParseOptions => ({
    capChars: opts.capChars,
    since: opts.since,
    fromOffset,
  });

  for (const src of opts.sources) {
    const files = await listJsonl(src.dir);
    if (files.length > 0) {
      log?.(`· ingesta: fuente ${src.adapter.id}: ${files.length} archivo(s)`);
    }
    for (const file of files) {
      summary.files += 1;
      updateIngestProgress({ files: summary.files });
      const sourceId = `${src.adapter.id}:${file}`;
      const prev = (await store.getState(sourceId)) ?? {
        offset: 0,
        turns: 0,
        redacted: 0,
        windowSince: null,
      };
      // Archivo rotado o reescrito más chico: el offset ya no sirve.
      let offset = prev.offset;
      // Ventana más amplia que la ya procesada (o sin ventana): se reprocesa
      // el archivo desde el principio. Los turnos ya guardados no se
      // duplican (origin_event_id UNIQUE), así que el costo es leer.
      if (prev.windowSince !== null) {
        const amplia =
          opts.since === undefined || opts.since < prev.windowSince.getTime();
        if (amplia) offset = 0;
      }
      try {
        const size = (await stat(file)).size;
        if (offset > size) offset = 0;
      } catch {
        summary.errors += 1;
        continue;
      }

      const sessionId = file.split("/").pop()?.replace(/\.jsonl$/, "") ?? null;
      let fileTurns = 0;
      try {
        for await (const turn of src.adapter.turns(file, parseOpts(offset))) {
          if (aborted()) return summary;
          summary.turns += 1;
          updateIngestProgress({
            turns: summary.turns,
            ingested: summary.ingested,
            duplicates: summary.duplicates,
            errors: summary.errors,
          });
          progreso();
          if (!inWindow(turn.ts, { capChars: opts.capChars, since: opts.since })) {
            summary.outOfWindow += 1;
            continue; // no avanza el offset: ampliar la ventana sigue vivo
          }
          const origin = `${src.adapter.id}:${turn.cwd || "(sin cwd)"}`;
          const originLc = origin.toLowerCase();
          if (
            (inclusions.length > 0 &&
              !inclusions.some((x) => originLc.includes(x))) ||
            exclusions.some((x) => originLc.includes(x)) ||
            skip.some((rx) => rx.test(turn.text))
          ) {
            summary.filtered += 1;
            continue; // tampoco avanza el offset: cambiarlo reprocesa
          }
          const red = redactText(turn.text);
          if (red.text.trim() === "") {
            summary.empty += 1;
            continue;
          }
          const redactedHits = Object.values(red.hits).reduce((a, b) => a + b, 0);
          summary.redacted += redactedHits;
          summary.turns += 0;

          if (summary.dryRun) {
            summary.ingested += 1;
            fileTurns += 1;
            opts.onTurn?.({ origin: turn.cwd, ingested: true });
          } else {
            // Fuera de la tx: el embed es compute pesado y PGlite serializa
            // todas las queries con un mutex (lección del curador).
            if (aborted()) return summary;
            const [vec] = await deps.embeddings.embed([red.text]);
            const inserted = await deps.pg.transaction(async (tx) => {
              const exec = tx as unknown as SqlExecutor;
              const ok = await store.insertRawIn(exec, {
                id: crypto.randomUUID(),
                agentId: deps.agentId ?? null,
                sessionId,
                source: "session",
                origin,
                text: red.text,
                embedding: vec,
                originEventId: turn.id,
              });
              await store.setStateIn(
                exec,
                sourceId,
                turn.endOffset,
                ok ? 1 : 0,
                redactedHits,
                opts.since ?? null,
              );
              return ok;
            });
            if (inserted) {
              summary.ingested += 1;
              fileTurns += 1;
            } else {
              summary.duplicates += 1;
            }
            opts.onTurn?.({ origin: turn.cwd, ingested: inserted });
          }

          // Refresco post-inserción: el update de arriba corre ANTES del
          // embed/insert del turno, así que `ingested` quedaría un turno
          // atrás (y al final de la pasada, desactualizado).
          updateIngestProgress({
            turns: summary.turns,
            ingested: summary.ingested,
            duplicates: summary.duplicates,
            errors: summary.errors,
          });

          if (limit > 0 && summary.ingested >= limit) {
            if (fileTurns > 0) summary.filesWithTurns += 1;
            return summary;
          }
        }
      } catch (err) {
        // Un archivo ilegible no aborta la corrida entera.
        summary.errors += 1;
        void err;
      }
      if (fileTurns > 0) summary.filesWithTurns += 1;
    }
  }
  return summary;
}
