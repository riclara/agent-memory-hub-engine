// Ingesta de transcripts de agentes (captura involuntaria, sin hooks).
//
// Hoy: detección + medición + plan (todo de solo lectura). La escritura
// (`--backfill`), la redacción efectiva y la retención vienen después; el
// diseño y las decisiones están en docs/ingesta.md.
export {
  DEFAULT_CAP_CHARS,
  DEFAULT_WINDOW_DAYS,
  formatScan,
  listJsonl,
  scanTranscripts,
  type ExcludedTemp,
  type OriginStats,
  type ScanOptions,
  type ScanResult,
  type ScanSourceResult,
} from "./scan.js";
export {
  SECRET_PATTERNS,
  type FileStats,
  type IngestAdapter,
  type ParseOptions,
} from "./format.js";
export {
  ADAPTERS,
  FALLBACK_ADAPTER,
  detectSources,
  dirExists,
  isTempPath,
  type SourceSpec,
} from "./registry.js";
// Los adapters se exportan para que un tercero pueda escribir el suyo (y
// para testear cada formato sin pasar por el registry).
export { piAdapter } from "./adapters/pi.js";
export { claudeAdapter } from "./adapters/claude.js";
export { genericAdapter } from "./adapters/generic.js";
export {
  buildPlan,
  formatPlan,
  type IngestPlan,
  type PlanInput,
  type PlanOptions,
} from "./plan.js";
export { redactText, isClean, type RedactResult } from "./redact.js";
export {
  IngestStore,
  runBackfill,
  type BackfillDeps,
  type BackfillOptions,
  type BackfillSummary,
  type IngestStateRow,
} from "./backfill.js";
export { codexAdapter } from "./adapters/codex.js";
export {
  esHubVacio,
  readIngestPolicy,
  runAutoIngest,
  type AutoIngestDeps,
  type AutoIngestResult,
  type IngestPolicy,
} from "./auto.js";
export {
  beginIngestProgress,
  endIngestProgress,
  failIngestProgress,
  getIngestProgress,
  resetIngestProgress,
  updateIngestProgress,
  type IngestProgressState,
} from "./progress.js";
