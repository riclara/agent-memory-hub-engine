// Ingesta de transcripts de agentes (captura involuntaria, sin hooks).
//
// Hoy expone SOLO la fase de medición (`scanTranscripts`), que es de solo
// lectura. La fase de escritura (`--backfill` / `--watch`) agrega
// `ingest_state`, `origin_event_id` y la redacción de secretos.
export {
  DEFAULT_CAP_CHARS,
  SECRET_PATTERNS,
  defaultSources,
  formatScan,
  listJsonl,
  scanTranscripts,
  type FileStats,
  type IngestAgent,
  type OriginStats,
  type ScanOptions,
  type ScanResult,
  type ScanSource,
} from "./scan.js";
