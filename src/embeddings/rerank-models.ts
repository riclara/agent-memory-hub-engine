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

/**
 * Dimensión de cada modelo de embeddings soportado. Vive acá (módulo neutro,
 * sin transformers) porque lo necesitan el CLI (`amh reindex`), los
 * benchmarks y la validación de config.
 */
export const EMBED_MODEL_DIMS: Record<string, number> = {
  "paraphrase-multilingual-MiniLM-L12-v2": 384,
  "multilingual-e5-small": 384,
  "paraphrase-multilingual-mpnet-base-v2": 768,
  "bge-m3": 1024,
  "Qwen/Qwen3-Embedding-0.6B": 1024,
};

/**
 * Modelo de embeddings por defecto. Cambió a `bge-m3` en dic 2026 tras medir
 * +6,1 R@5 / +10,4 R@1 en español sobre MiniLM (`docs/bench.md`); el precio es
 * una ingesta ~36× más lenta, así que la instalación tarda más (y se avisa).
 */
export const DEFAULT_EMBED_MODEL = "bge-m3";
