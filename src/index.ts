export {
  openStore,
  migrate,
  StoreLockedError,
  MigrationChecksumError,
  type Store,
} from "./db/store.js";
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
// H7: la UI MD (solo lectura) es API pública del paquete.
export * as ui from "./ui/index.js";
// H8: el transporte MCP Streamable HTTP + las 12 tools del contrato.
export * as mcp from "./mcp/index.js";