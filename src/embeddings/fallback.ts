/**
 * Fallback de embeddings: si el servidor remoto falla, se calcula local.
 *
 * Caso real: el hub apunta a `http://pico:4000/v1` (bge-m3) para no cargar el
 * CPU local. Si pico se cae, se reinicia o el modelo no está cargado, con un
 * provider HTTP puro **fallan las escrituras** (y las búsquedas pierden la
 * rama vectorial). Pero el mismo modelo está disponible in-process: mismo
 * `model_id`, misma dimensión, vectores compatibles con el índice. Así que
 * ante un fallo se cae al local.
 *
 * Decisiones:
 * - **Cortocircuito**: tras 2 fallos seguidos se deja de intentar el remoto
 *   durante un minuto. Sin esto, cada lote de una ingesta de 4.000 raws pagaría
 *   un timeout de 120 s antes de caer al local.
 * - **Aviso una sola vez por sesión**: el operador tiene que enterarse de que
 *   su servidor no está respondiendo, sin llenar el log.
 * - **Sólo se puede envolver un provider con el MISMO modelo y dimensión**: si
 *   no, los vectores no son compatibles y el índice quedaría mezclado.
 */
import type { EmbeddingProvider } from "./provider.js";

export interface FallbackOptions {
  /** Aviso de que se cayó al local (una vez por sesión salvo `always`). */
  onFallback?: (err: unknown) => void;
  /** Fallos consecutivos antes de dejar de intentar el remoto. */
  failuresBeforeCooldown?: number;
  /** Cuánto se saltea el remoto después del cortocircuito. */
  cooldownMs?: number;
  /** Reloj inyectable (tests). */
  now?: () => number;
}

export class FallbackEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  private fallos = 0;
  private pausadoHasta = 0;
  private avisado = false;
  private readonly failuresBeforeCooldown: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(
    private readonly primary: EmbeddingProvider,
    private readonly fallback: EmbeddingProvider,
    private readonly opts: FallbackOptions = {},
  ) {
    if (
      primary.modelId !== fallback.modelId ||
      primary.dim !== fallback.dim
    ) {
      throw new Error(
        `fallback incompatible: ${primary.modelId}/${primary.dim}d vs ${fallback.modelId}/${fallback.dim}d. ` +
          "El modelo local de respaldo debe ser el mismo que el remoto.",
      );
    }
    this.modelId = primary.modelId;
    this.dim = primary.dim;
    this.failuresBeforeCooldown = opts.failuresBeforeCooldown ?? 2;
    this.cooldownMs = opts.cooldownMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** Cuántas veces se cayó al local (para diagnóstico). */
  get fallbacks(): number {
    return this.fallos;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    if (this.now() < this.pausadoHasta) {
      return this.fallback.embed(texts);
    }
    try {
      const vecs = await this.primary.embed(texts);
      this.fallos = 0; // el remoto volvió: se resetea el cortocircuito
      return vecs;
    } catch (err) {
      this.fallos += 1;
      if (this.fallos >= this.failuresBeforeCooldown) {
        this.pausadoHasta = this.now() + this.cooldownMs;
      }
      if (!this.avisado) {
        this.avisado = true;
        this.opts.onFallback?.(err);
      }
      return this.fallback.embed(texts);
    }
  }
}

/**
 * Provider que construye el real en el primer uso.
 *
 * Sirve para el respaldo local: cargar `bge-m3` in-process cuesta ~2 s y
 * ~1,2 GB de RAM, así que no se hace hasta que el remoto falla de verdad.
 */
export class LazyEmbeddingProvider implements EmbeddingProvider {
  private real: EmbeddingProvider | null = null;
  private cargando: Promise<EmbeddingProvider> | null = null;

  constructor(
    readonly modelId: string,
    readonly dim: number,
    private readonly build: () => EmbeddingProvider,
  ) {}

  private async ensure(): Promise<EmbeddingProvider> {
    if (this.real !== null) return this.real;
    this.cargando ??= (async () => {
      const p = this.build();
      this.real = p;
      return p;
    })();
    return this.cargando;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return (await this.ensure()).embed(texts);
  }
}
