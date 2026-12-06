/**
 * Interface de vectorización (D4): cambiar de modelo no toca el resto
 * del sistema. Toda escritura de texto vectoriza vía esta interface.
 */
export interface EmbeddingProvider {
  /** Identificador del modelo (debe matchear config.embedding.model_id). */
  readonly modelId: string;
  /** Dimensión de los vectores (debe matchear config.embedding.dim). */
  readonly dim: number;
  /** Vectoriza un lote de textos. Vectores normalizados (coseno = dot). */
  embed(texts: string[]): Promise<Float32Array[]>;
}