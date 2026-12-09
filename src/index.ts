export {
  openStore,
  migrate,
  StoreLockedError,
  MigrationChecksumError,
  type Store,
} from "./db/store.js";
export {
  reindexEmbeddings,
  migrateDimension,
  currentDim,
  type ReindexReport,
} from "./db/reindex.js";
export {
  getConfig,
  setConfig,
  ensureDefaults,
  validateConfig,
  DEFAULT_CONFIG,
  CONFIG_KEYS,
  type ConfigKey,
} from "./config.js";
export * as memory from "./memory/index.js";
export * as embeddings from "./embeddings/index.js";
// P2-7 (review H6): el curador es API pública del paquete, igual que
// memory y embeddings (CLI y tests importaban la ruta interna).
export * as curator from "./curator/index.js";
// H7: la UI MD es API pública del paquete. H9 suma la configuración
// editable (modelos del curador + schedule).
export * as ui from "./ui/index.js";
export * as settings from "./settings/index.js";
// Ingesta de transcripts (captura involuntaria). Hoy solo la fase de
// medición, que es de solo lectura.
export * as ingest from "./ingest/index.js";
// H8: el transporte MCP Streamable HTTP + las 12 tools del contrato.
export * as mcp from "./mcp/index.js";