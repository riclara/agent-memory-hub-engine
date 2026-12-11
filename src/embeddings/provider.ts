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
  /**
   * Opcional: re-sincroniza el provider con la config vigente (lo usa el
   * provider dinámico del hub, que puede quedar desactualizado tras un
   * cambio en /ui/config). Los asserts deben llamarlo ANTES de comparar
   * `modelId`/`dim` contra la config.
   */
  refresh?(): Promise<void>;
}