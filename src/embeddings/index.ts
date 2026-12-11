export type { EmbeddingProvider } from "./provider.js";
// Reranker opcional (cross-encoder) para `search`: ver docs/bench.md.
export {
  TransformersReranker,
  createReranker,
  DEFAULT_RERANK,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_CANDIDATES,
  RERANK_REPOS,
  type RerankerProvider,
  type RerankConfig,
} from "./reranker.js";
export {
  RERANK_MODEL_IDS,
  DEFAULT_RERANK_MODEL_ID,
  EMBED_MODEL_DIMS,
  DEFAULT_EMBED_MODEL,
  type RerankModelId,
} from "./rerank-models.js";
export {
  TransformersEmbeddingProvider,
  createEmbeddingProvider,
} from "./transformers.js";
export { DynamicEmbeddingProvider } from "./dynamic.js";
export {
  EMBED_PREFIXES,
  REPOS as EMBED_REPOS,
  DEFAULT_CHAR_LIMIT,
  splitWindows,
} from "./catalog.js";
export {
  HttpEmbeddingProvider,
  createHttpEmbeddingProvider,
  DEFAULT_HTTP_EMBED_TIMEOUT_MS,
  type HttpEmbeddingConfig,
} from "./http.js";