// Ingesta de transcripts — FASE SCAN (solo lectura) + ventana temporal.
//
// Recorre los `.jsonl` de los adapters detectados y devuelve estadísticas
// por fuente y por `origin` (`"<adapter>:<cwd>"`). NO escribe nada: es
// seguro correrlo con el hub arriba.
//
// Decisiones de producto (docs/ingesta.md):
// - La ventana es TEMPORAL (`--since`), no por paths: cualquier filtro por
//   ruta pierde historia real (un proyecto renombrado tiene un cwd que ya
//   no existe, y eso es justo la memoria valiosa).
// - El único filtro automático es el de directorios temporales del SO, que
//   es inequívoco; se reporta aparte para que no sea silencioso.
// - Los archivos que no producen turnos se cuentan: es la señal de que un
//   harness cambió de formato (nunca falla en silencio).
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { collectStats, type FileStats, type ParseOptions } from "./format.js";
import { detectSources, isTempPath, type SourceSpec } from "./registry.js";

export const DEFAULT_CAP_CHARS = 6000;

/**
 * Cache de estadísticas por archivo, para que el escaneo incremental no
 * re-parse los `.jsonl` que no cambiaron.
 *
 * Medido en el E2E: un corpus de 2.074 transcripts tardaba ~5 s por click en
 * `/ui/estado?scan=1`, y el 99 % de los archivos son los mismos de la vez
 * anterior. La clave es `(size, mtime)` + una `variant` con los parámetros de
 * parseo (capChars, ventana, adapter): si cambia cualquiera, se re-parsea.
 * Es derivado y reconstruible: si el cache se pierde, el escaneo es correcto,
 * solo más lento.
 */
export interface ScanCacheEntry {
  size: number;
  mtimeMs: number;
  variant: string;
  stats: FileStats;
}

export interface ScanCache {
  get(file: string): ScanCacheEntry | undefined;
  set(file: string, entry: ScanCacheEntry): void;
}

/** Cache en memoria con tope de entradas (se vacía al pasarse). */
export function createScanCache(maxEntries = 50_000): ScanCache {
  const map = new Map<string, ScanCacheEntry>();
  return {
    get: (file) => map.get(file),
    set: (file, entry) => {
      if (map.size >= maxEntries) map.clear();
      map.set(file, entry);
    },
  };
}

/** Cache del proceso: la UI la reusa entre clicks (y entre escaneos). */
export const sharedScanCache = createScanCache();
export const DEFAULT_WINDOW_DAYS = 90;

export interface ScanSourceResult {
  adapterId: string;
  label: string;
  dir: string;
  /** true si vino de `--dir` (fuente declarada por el usuario). */
  explicit: boolean;
  files: number;
  /** Archivos que aportaron al menos un turno dentro de la ventana. */
  filesWithTurns: number;
  turns: number;
  chars: number;
  cappedChars: number;
  /** Rango de fechas visto en el historial completo (epoch ms). */
  firstTs: number | null;
  lastTs: number | null;
  /** Turnos descartados por la ventana temporal. */
  skippedByWindow: number;
  secrets: Record<string, number>;
  origins: OriginStats[];
}

export interface OriginStats {
  /** `"<adapter>:<cwd>"` — el scope con el que se persistiría el raw. */
  origin: string;
  adapterId: string;
  cwd: string;
  files: number;
  turns: number;
  chars: number;
  cappedChars: number;
  firstTs: number | null;
  lastTs: number | null;
  secrets: Record<string, number>;
}

export interface ExcludedTemp {
  origins: number;
  turns: number;
  cappedChars: number;
}

export interface ScanOptions {
  /** Home del usuario (inyectable en tests). */
  home?: string;
  /** Directorios extra (`--dir`). */
  dirs?: readonly string[];
  capChars?: number;
  /** Solo turnos desde `since` (epoch ms). */
  since?: number;
  until?: number;
  /** Incluir directorios temporales del SO (default false). */
  includeTemp?: boolean;
  /** Inyectable en tests para no depender de los adapters reales. */
  sources?: readonly SourceSpec[];
  /** Cache de stats por archivo. `null` desactiva. Default: compartido. */
  cache?: ScanCache | null;
}

export interface ScanResult {
  sources: ScanSourceResult[];
  /** Orígenes que se ingestarían (sin temporales). */
  origins: OriginStats[];
  excludedTemp: ExcludedTemp;
  totals: {
    files: number;
    turns: number;
    chars: number;
    cappedChars: number;
    secrets: Record<string, number>;
  };
  /** Archivos recorridos que no aportaron ningún turno. */
  filesWithoutTurns: number;
  filesScanned: number;
  /** Archivos resueltos por el cache (no se re-parsearon). */
  cacheHits: number;
  cacheMisses: number;
  capChars: number;
  window: { since: number | null; until: number | null };
  /**
   * Prefijos de turno repetidos (boilerplate). Es la señal para descubrir
   * prompts inyectados SIN adivinar: el usuario los ve y los declara en
   * `config.ingest.skip_patterns`.
   */
  topPrefixes: { prefix: string; count: number }[];
}

/** Lista los `.jsonl` de un directorio (recursivo); tolera que no exista. */
export async function listJsonl(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true, recursive: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    out.push(path.join(e.parentPath ?? dir, e.name));
  }
  return out.sort();
}

function bump(target: Record<string, number>, from: Record<string, number>): void {
  for (const [k, v] of Object.entries(from)) target[k] = (target[k] ?? 0) + v;
}

/**
 * `since`/`until` redondeados a la hora SOLO para la clave del cache.
 *
 * El parseo usa el valor exacto; esto evita que un `since` que se recalcula
 * en cada llamada (`Date.now() - 90d`, como hace la UI) invalide todo el
 * cache por microsegundos de diferencia. El desvío máximo es de una hora en
 * el borde de una ventana de días.
 */
function hourBucket(ms: number | undefined): string {
  return ms === undefined ? "" : String(Math.floor(ms / 3_600_000));
}

function minMax(
  a: number | null,
  b: number | null,
): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxMax(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Recorre las fuentes y agrega. No escribe en la base ni en disco.
 */
export async function scanTranscripts(
  opts: ScanOptions = {},
): Promise<ScanResult> {
  const capChars = opts.capChars ?? DEFAULT_CAP_CHARS;
  if (!Number.isInteger(capChars) || capChars < 1) {
    throw new Error(`capChars inválido: ${String(opts.capChars)}`);
  }
  const parseOpts: ParseOptions = {
    capChars,
    since: opts.since,
    until: opts.until,
  };
  const sources =
    opts.sources ??
    detectSources(opts.home ?? process.env.HOME ?? "", opts.dirs ?? []);

  const sourceResults: ScanSourceResult[] = [];
  const allOrigins = new Map<string, OriginStats>();
  const temp: ExcludedTemp = { origins: 0, turns: 0, cappedChars: 0 };
  let filesScanned = 0;
  let filesWithoutTurns = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  const cache = opts.cache === null ? null : (opts.cache ?? sharedScanCache);

  /** Stats del archivo, del cache si `(size, mtime, variant)` no cambió. */
  const statsFor = async (
    adapter: SourceSpec["adapter"],
    file: string,
    variant: string,
  ): Promise<FileStats> => {
    if (cache === null) {
      cacheMisses += 1;
      return collectStats(adapter, file, parseOpts);
    }
    let size: number;
    let mtimeMs: number;
    try {
      const s = await stat(file);
      size = s.size;
      mtimeMs = s.mtimeMs;
    } catch {
      // Carrera con un archivo borrado: que `collectStats` decida.
      cacheMisses += 1;
      return collectStats(adapter, file, parseOpts);
    }
    const hit = cache.get(file);
    if (
      hit !== undefined &&
      hit.size === size &&
      hit.mtimeMs === mtimeMs &&
      hit.variant === variant
    ) {
      cacheHits += 1;
      return hit.stats;
    }
    cacheMisses += 1;
    const stats = await collectStats(adapter, file, parseOpts);
    cache.set(file, { size, mtimeMs, variant, stats });
    return stats;
  };
  const prefixCounts = new Map<string, number>();

  for (const src of sources) {
    const res: ScanSourceResult = {
      adapterId: src.adapter.id,
      label: src.adapter.label,
      dir: src.dir,
      explicit: src.explicit,
      files: 0,
      filesWithTurns: 0,
      turns: 0,
      chars: 0,
      cappedChars: 0,
      firstTs: null,
      lastTs: null,
      skippedByWindow: 0,
      secrets: {},
      origins: [],
    };
    const perOrigin = new Map<string, OriginStats>();

    for (const file of await listJsonl(src.dir)) {
      res.files += 1;
      filesScanned += 1;
      const st: FileStats = await statsFor(
        src.adapter,
        file,
        `${src.adapter.id}|${capChars}|${hourBucket(opts.since)}|${hourBucket(opts.until)}`,
      );
      res.firstTs = minMax(res.firstTs, st.firstTs);
      res.lastTs = maxMax(res.lastTs, st.lastTs);
      res.skippedByWindow += st.skippedByWindow;
      if (st.turns === 0 && st.chars === 0) {
        filesWithoutTurns += 1;
        continue;
      }
      if (st.turns === 0) continue; // todo fuera de la ventana
      res.filesWithTurns += 1;

      const isTemp = isTempPath(st.cwd);
      if (isTemp && !opts.includeTemp) {
        temp.origins += 1;
        temp.turns += st.turns;
        temp.cappedChars += st.cappedChars;
        continue;
      }

      const origin = `${src.adapter.id}:${st.cwd || "(sin cwd)"}`;
      let o = perOrigin.get(origin);
      if (!o) {
        o = {
          origin,
          adapterId: src.adapter.id,
          cwd: st.cwd,
          files: 0,
          turns: 0,
          chars: 0,
          cappedChars: 0,
          firstTs: null,
          lastTs: null,
          secrets: {},
        };
        perOrigin.set(origin, o);
      }
      o.files += 1;
      o.turns += st.turns;
      o.chars += st.chars;
      o.cappedChars += st.cappedChars;
      o.firstTs = minMax(o.firstTs, st.firstTs);
      o.lastTs = maxMax(o.lastTs, st.lastTs);
      bump(o.secrets, st.secrets);
      for (const [prefix, n] of Object.entries(st.prefixes)) {
        prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + n);
      }
    }

    res.origins = [...perOrigin.values()].sort(
      (a, b) => b.cappedChars - a.cappedChars,
    );
    for (const o of res.origins) {
      res.turns += o.turns;
      res.chars += o.chars;
      res.cappedChars += o.cappedChars;
      bump(res.secrets, o.secrets);
      const prev = allOrigins.get(o.origin);
      if (!prev) {
        allOrigins.set(o.origin, { ...o, secrets: { ...o.secrets } });
      } else {
        prev.files += o.files;
        prev.turns += o.turns;
        prev.chars += o.chars;
        prev.cappedChars += o.cappedChars;
        prev.firstTs = minMax(prev.firstTs, o.firstTs);
        prev.lastTs = maxMax(prev.lastTs, o.lastTs);
        bump(prev.secrets, o.secrets);
      }
    }
    sourceResults.push(res);
  }

  const origins = [...allOrigins.values()].sort(
    (a, b) => b.cappedChars - a.cappedChars,
  );
  const totals = {
    files: 0,
    turns: 0,
    chars: 0,
    cappedChars: 0,
    secrets: {} as Record<string, number>,
  };
  for (const o of origins) {
    totals.files += o.files;
    totals.turns += o.turns;
    totals.chars += o.chars;
    totals.cappedChars += o.cappedChars;
    bump(totals.secrets, o.secrets);
  }

  const topPrefixes = [...prefixCounts.entries()]
    .filter(([, n]) => n >= 5)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([prefix, count]) => ({ prefix, count }));

  return {
    sources: sourceResults,
    origins,
    excludedTemp: temp,
    totals,
    filesWithoutTurns,
    filesScanned,
    cacheHits,
    cacheMisses,
    capChars,
    window: { since: opts.since ?? null, until: opts.until ?? null },
    topPrefixes,
  };
}

/** Tabla detallada (la que imprime `amh ingest --scan`). */
export function formatScan(result: ScanResult, top = 0): string {
  const pad = (s: string, n: number) => s.padEnd(n);
  const padl = (s: string, n: number) => s.padStart(n);
  const kb = (chars: number) => (chars / 1024).toFixed(0);
  const secOf = (s: Record<string, number>) =>
    Object.entries(s)
      .map(([k, v]) => `${k}:${v}`)
      .join(",") || "-";

  const shown = top > 0 ? result.origins.slice(0, top) : result.origins;
  const lines: string[] = [];
  for (const s of result.sources) {
    lines.push(
      `[${s.adapterId}] ${s.dir} — ${s.files} archivos (${s.filesWithTurns} con turnos)`,
    );
  }
  lines.push("");
  lines.push(
    `${pad("origen", 58)} ${padl("turnos", 7)} ${padl("KB", 7)} ${padl("KB cap", 7)}  secretos`,
  );
  lines.push("-".repeat(58 + 1 + 7 + 1 + 7 + 1 + 7 + 2 + 8));
  for (const o of shown) {
    lines.push(
      `${pad(o.origin.slice(0, 58), 58)} ${padl(String(o.turns), 7)} ${padl(kb(o.chars), 7)} ${padl(kb(o.cappedChars), 7)}  ${secOf(o.secrets)}`,
    );
  }
  if (top > 0 && result.origins.length > shown.length) {
    lines.push(`… ${result.origins.length - shown.length} orígenes más`);
  }
  lines.push("");
  if (result.window.since || result.window.until) {
    lines.push(
      `ventana: ${result.window.since ? new Date(result.window.since).toISOString().slice(0, 10) : "—"} → ${result.window.until ? new Date(result.window.until).toISOString().slice(0, 10) : "hoy"}`,
    );
  }
  lines.push(
    `total: ${result.origins.length} orígenes · ${result.totals.files} archivos · ` +
      `${result.totals.turns} turnos · ${kb(result.totals.chars)} KB → ` +
      `${kb(result.totals.cappedChars)} KB con cap ${result.capChars} chars`,
  );
  lines.push(
    `secretos (heurística, solo sobre texto que SÍ se ingestaría): ${secOf(result.totals.secrets)}`,
  );
  if (result.excludedTemp.turns > 0) {
    lines.push(
      `excluido (directorios temporales del SO): ${result.excludedTemp.origins} orígenes, ${result.excludedTemp.turns} turnos, ${kb(result.excludedTemp.cappedChars)} KB`,
    );
  }
  if (result.topPrefixes.length > 0) {
    lines.push("");
    lines.push("prefijos repetidos (posible boilerplate / prompts inyectados):");
    for (const p of result.topPrefixes) {
      lines.push(`  ${String(p.count).padStart(5)} × «${p.prefix.slice(0, 56)}»`);
    }
    lines.push(
      "  si alguno es ruido, declaralo: amh config set ingest '{\"skip_patterns\":[\"…\"]}'",
    );
  }
  if (result.filesWithoutTurns > 0) {
    lines.push(
      `(${result.filesWithoutTurns} de ${result.filesScanned} archivos sin turnos: vacíos o formato desconocido)`,
    );
  }
  return lines.join("\n");
}
