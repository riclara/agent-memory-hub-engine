import path from "node:path";
import {
  env,
  pipeline,
  type FeatureExtractionPipeline,
} from "@huggingface/transformers";
import type { EmbeddingProvider } from "./provider.js";
import {
  REPOS,
  POOLING,
  CHAR_LIMIT,
  DEFAULT_CHAR_LIMIT,
  splitWindows,
} from "./catalog.js";
import { HttpEmbeddingProvider } from "./http.js";
import { FallbackEmbeddingProvider, LazyEmbeddingProvider } from "./fallback.js";

/**
 * Mapa de nombres canónicos (config) → repos de transformers.js.
 * El config guarda el nombre canónico; el repo ONNX es detalle de
 * implementación del provider (D4: swappeable).
 */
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
    // Ventanas ANTES del tokenizador: es lo que evita el pico de memoria y,
    // además, no pierde texto (ver `splitWindows`).
    const cap = CHAR_LIMIT[this.modelId] ?? DEFAULT_CHAR_LIMIT;
    const ventanas = texts.map((t) => splitWindows(t, cap));
    const maxVentanas = Math.max(...ventanas.map((v) => v.length));
    if (maxVentanas === 1) {
      return await this.pipeAll(pipe, texts);
    }
    // Una llamada por índice de ventana (no todas juntas): el pico de memoria
    // queda igual que sin ventanas.
    const suma = texts.map(() => new Float32Array(this.dim));
    let procesados = 0;
    for (let k = 0; k < maxVentanas; k += 1) {
      const idx = ventanas
        .map((v, i) => (v[k] === undefined ? -1 : i))
        .filter((i) => i >= 0);
      if (idx.length === 0) continue;
      const trozos = idx.map((i) => ventanas[i][k]);
      const out = await pipe(trozos, {
        pooling: POOLING[this.modelId] ?? "mean",
        normalize: true,
      });
      const data = out.data as Float32Array;
      for (let j = 0; j < idx.length; j += 1) {
        const base = j * this.dim;
        for (let d = 0; d < this.dim; d += 1) suma[idx[j]][d] += data[base + d];
      }
      procesados += 1;
    }
    // Promedio + renormalizar (los cosenos siguen siendo válidos).
    return suma.map((v) => {
      let norma = 0;
      for (let d = 0; d < this.dim; d += 1) {
        v[d] /= procesados;
        norma += v[d] * v[d];
      }
      const n = Math.sqrt(norma) || 1;
      for (let d = 0; d < this.dim; d += 1) v[d] /= n;
      return v;
    });
  }

  /** Camino normal: una pasada del pipeline con validación de forma. */
  private async pipeAll(
    pipe: FeatureExtractionPipeline,
    texts: string[],
  ): Promise<Float32Array[]> {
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
/**
 * Provider de embeddings según `config.embedding`.
 *
 * `provider: "http"` usa un servidor OpenAI-compatible del operador (mismo
 * protocolo que el curador ya usa); sin `provider` (o `"local"`) corre
 * in-process con transformers.js. La firma es la misma para todos los
 * llamadores: el resto del hub no sabe —ni debe saber— dónde se calculó.
 */
export function createEmbeddingProvider(
  config: {
    model_id: string;
    dim: number;
    provider?: "local" | "http";
    url?: string;
    api_key?: string;
    timeout_ms?: number;
    max_chars?: number;
    /** Con provider http: si el servidor falla, calcular local (default true). */
    fallback_local?: boolean;
  },
  cacheDir: string,
): EmbeddingProvider {
  if (config.provider === "http") {
    const remoto = new HttpEmbeddingProvider({
      model_id: config.model_id,
      dim: config.dim,
      url: config.url ?? "",
      api_key: config.api_key,
      timeout_ms: config.timeout_ms,
      max_chars: config.max_chars,
    });
    if (config.fallback_local === false) return remoto;
    // Respaldo local del MISMO modelo, construido en el primer fallo (cargar
    // bge-m3 in-process son ~2 s y ~1,2 GB: no se paga si el remoto anda).
    const local = new LazyEmbeddingProvider(
      config.model_id,
      config.dim,
      () => new TransformersEmbeddingProvider(config.model_id, config.dim, cacheDir),
    );
    return new FallbackEmbeddingProvider(remoto, local, {
      onFallback: (err) => {
        console.warn(
          `[amh] embeddings: el servidor no responde (${err instanceof Error ? err.message : String(err)}). ` +
            `Se usa el modelo local (${config.model_id}). Revisá la URL en /ui/config → Embeddings.`,
        );
      },
    });
  }
  return new TransformersEmbeddingProvider(
    config.model_id,
    config.dim,
    cacheDir,
  );
}