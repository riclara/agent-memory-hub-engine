import path from "node:path";
import {
  env,
  pipeline,
  type FeatureExtractionPipeline,
} from "@huggingface/transformers";
import type { EmbeddingProvider } from "./provider.js";

/**
 * Mapa de nombres canónicos (config) → repos de transformers.js.
 * El config guarda el nombre canónico; el repo ONNX es detalle de
 * implementación del provider (D4: swappeable).
 */
const REPOS: Record<string, string> = {
  // 384d · el default histórico (D3): rápido, calidad de retrieval decente.
  "paraphrase-multilingual-MiniLM-L12-v2":
    "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
  // 384d · requiere prefijos `query:`/`passage:` al embeber (ver
  // `EMBED_PREFIXES`). Misma dimensión que el default: cambiar a este NO
  // necesita migración de esquema, solo re-vectorizar.
  "multilingual-e5-small": "Xenova/multilingual-e5-small",
  // 768d y 1024d: mismas que las anteriores pero el doble/cuádruple de
  // dimensión. Cambiar a estas SÍ exige migrar las columnas `vector(N)`.
  "paraphrase-multilingual-mpnet-base-v2":
    "Xenova/paraphrase-multilingual-mpnet-base-v2",
  "bge-m3": "Xenova/bge-m3",
  // Qwen3-Embedding 0.6B: 1024d, el modelo más fuerte de la comparativa
  // (docs/bench.md). Usa LAST-TOKEN pooling y una instrucción en la query.
  "Qwen/Qwen3-Embedding-0.6B": "onnx-community/Qwen3-Embedding-0.6B-ONNX",
};

/**
 * Pooling por modelo. Qwen3-Embedding se entrenó con last-token pooling:
 * usar mean degrada el vector en silencio (no falla, solo empeora).
 */
const POOLING: Record<string, "mean" | "last_token"> = {
  "Qwen/Qwen3-Embedding-0.6B": "last_token",
};

/**
 * Modelos que exigen prefijo en el texto para funcionar como fueron
 * entrenados. Sin el prefijo el retrieval degrada en silencio (no falla):
 * el vector queda en una zona del espacio que el modelo no espera.
 */
export const EMBED_PREFIXES: Record<
  string,
  { query: string; passage: string }
> = {
  "multilingual-e5-small": { query: "query: ", passage: "passage: " },
  // Qwen3-Embedding: la instrucción de tarea va SOLO en la consulta; los
  // documentos se embeben crudos. Sin ella el modelo funciona peor.
  "Qwen/Qwen3-Embedding-0.6B": {
    query:
      "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ",
    passage: "",
  },
};

export class TransformersEmbeddingProvider implements EmbeddingProvider {
  private pipe: FeatureExtractionPipeline | null = null;
  private readonly repo: string;

  constructor(
    public readonly modelId: string,
    public readonly dim: number,
    cacheDir: string,
  ) {
    const repo = REPOS[modelId];
    if (!repo) {
      throw new Error(
        `Modelo de embeddings desconocido: ${modelId}. ` +
          `Conocidos: ${Object.keys(REPOS).join(", ")}`,
      );
    }
    this.repo = repo;
    // D3: el modelo se cachea en el data dir (una descarga; arranques
    // siguientes offline).
    env.cacheDir = path.join(cacheDir, "models");
  }

  private async ensurePipeline(): Promise<FeatureExtractionPipeline> {
    if (!this.pipe) {
      this.pipe = await pipeline("feature-extraction", this.repo, {
        // q8: ~125 MB en vez de ~470 MB (fp32), calidad de retrieval
        // practicamente identica y mas rapido en CPU (D3).
        dtype: "q8",
      });
    }
    return this.pipe;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipe = await this.ensurePipeline();
    const out = await pipe(texts, {
      pooling: POOLING[this.modelId] ?? "mean",
      normalize: true,
    });
    const data = out.data as Float32Array;
    // M10: validar forma de la salida antes de trocearla.
    if (data.length !== texts.length * this.dim) {
      throw new Error(
        `Salida de embeddings inesperada: ${data.length} floats para ` +
          `${texts.length} textos × ${this.dim} dims`,
      );
    }
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i++) {
      vectors.push(data.slice(i * this.dim, (i + 1) * this.dim));
    }
    return vectors;
  }
}

/**
 * Factory: crea el provider a partir de la config (D4). Fail loud si el
 * modelo no es conocido (no improvisar repos).
 */
export function createEmbeddingProvider(
  config: { model_id: string; dim: number },
  cacheDir: string,
): EmbeddingProvider {
  return new TransformersEmbeddingProvider(
    config.model_id,
    config.dim,
    cacheDir,
  );
}