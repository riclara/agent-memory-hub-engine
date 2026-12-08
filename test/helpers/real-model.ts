import { tmpdir } from "node:os";
import path from "node:path";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "../../src/embeddings/index.js";

/**
 * Provider REAL (transformers.js) compartido entre tests y archivos.
 *
 * Motivo de rendimiento: `pipeline()` carga/deserializa el ONNX q8
 * (~125 MB) en 5–11 s. El provider cachea el pipeline por instancia
 * (`this.pipe`), así que un provider nuevo por `beforeEach` pagaba esa
 * carga en CADA test. Con este singleton se paga una vez por proceso
 * (vitest aísla por archivo → una carga por archivo de modelo real).
 *
 * El cache de disco (/tmp) evita re-descargar entre corridas (D3).
 */
export const MODEL_CACHE_DIR = path.join(tmpdir(), "amh-h2-model-cache");

export const REAL_MODEL_ID = "paraphrase-multilingual-MiniLM-L12-v2";
export const REAL_MODEL_DIM = 384;

let shared: EmbeddingProvider | undefined;

/** Provider real lazy + singleton. El pipeline se carga en el primer embed(). */
export function sharedRealProvider(): EmbeddingProvider {
  if (!shared) {
    shared = createEmbeddingProvider(
      { model_id: REAL_MODEL_ID, dim: REAL_MODEL_DIM },
      MODEL_CACHE_DIR,
    );
  }
  return shared;
}
