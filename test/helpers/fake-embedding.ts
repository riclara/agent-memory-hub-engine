import type { EmbeddingProvider } from "../../src/embeddings/provider.js";

/**
 * Provider determinista para tests herméticos (M11): sin red, sin
 * modelo real. Vectores derivables del texto: textos que comparten
 * prefijo resultan similares; textos distintos, disimiles.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  constructor(
    public readonly modelId: string = "fake-model",
    public readonly dim: number = 8,
  ) {}

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vec(t));
  }

  private vec(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    for (let i = 0; i < text.length; i++) {
      v[i % this.dim] += text.charCodeAt(i) % 97;
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    for (let i = 0; i < this.dim; i++) v[i] /= norm;
    return v;
  }
}