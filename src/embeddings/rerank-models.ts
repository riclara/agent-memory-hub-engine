/**
 * Catálogo de modelos de rerank, en un módulo NEUTRO (sin imports).
 *
 * Vive aparte de `reranker.ts` porque `config.ts` —el módulo más bajo del
 * layering— tiene que validar `config.search.rerank.model_id` sin arrastrar
 * `@huggingface/transformers` a cada import de config.
 *
 * `RERANK_REPOS` en `reranker.ts` está tipado contra esta lista: agregar un id
 * acá sin su repo ONNX no compila.
 */
export const RERANK_MODEL_IDS = [
  // Inglés, 6 capas, ~23 MB en q8. El default.
  "ms-marco-MiniLM-L-6-v2",
  // BAAI bge-reranker-base: entrenado en chino+inglés, ~280 MB en q8.
  // Medido en el corpus español: muerde mejor que el de inglés (docs/bench.md).
  "bge-reranker-base",
] as const;

export type RerankModelId = (typeof RERANK_MODEL_IDS)[number];

export const DEFAULT_RERANK_MODEL_ID: RerankModelId = RERANK_MODEL_IDS[0];
