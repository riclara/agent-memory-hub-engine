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
export const RERANK_MODEL_IDS = ["ms-marco-MiniLM-L-6-v2"] as const;

export type RerankModelId = (typeof RERANK_MODEL_IDS)[number];

export const DEFAULT_RERANK_MODEL_ID: RerankModelId = RERANK_MODEL_IDS[0];
