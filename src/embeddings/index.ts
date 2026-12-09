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
  EMBED_PREFIXES,
} from "./transformers.js";