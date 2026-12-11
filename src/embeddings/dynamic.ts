// Provider de embeddings "vivo": se resuelve desde `config.embedding` en
// cada uso, así los cambios hechos en runtime desde /ui/config (proveedor
// local↔http, url, api key, o el modelo aplicado en un hub pristine) no
// exigen reiniciar el hub.
//
// Por qué existe: `amh start` creaba el provider UNA sola vez al arrancar y
// todos los caminos (ingesta del dashboard, goteo, curador, MCP, UI)
// compartían esa instancia capturada en un closure. Cambiar dónde se
// calculan los embeddings —o el modelo, en la primera puesta en marcha—
// no surtía efecto hasta reiniciar, y el hub indexaba con el provider viejo.
//
// El provider real se cachea por snapshot de la config: cargar bge-m3
// in-process cuesta ~2 s y ~1,2 GB, así que no se recrea si nada cambió.
import type { PGlite } from "@electric-sql/pglite";
import { getConfig } from "../config.js";
import { createEmbeddingProvider } from "./transformers.js";
import type { EmbeddingProvider } from "./provider.js";

interface EmbeddingConfigShape {
  model_id?: string;
  dim?: number;
  provider?: string;
  url?: string;
  api_key?: string;
  timeout_ms?: number;
  max_chars?: number;
  fallback_local?: boolean;
  [key: string]: unknown;
}

export class DynamicEmbeddingProvider implements EmbeddingProvider {
  private snapshot: { key: string; provider: EmbeddingProvider } | null = null;

  constructor(
    private readonly pg: PGlite,
    private readonly cacheDir: string,
  ) {}

  /**
   * Re-lee `config.embedding` y reconstruye el provider si cambió. Sin
   * config no hace nada: deja el snapshot viejo (o vacío) y el assert que
   * corresponda falla loud, como debe ser.
   */
  async refresh(): Promise<void> {
    const cfg = (await getConfig(this.pg, "embedding")) as
      | EmbeddingConfigShape
      | null;
    if (cfg === null) return;
    const key = JSON.stringify(cfg);
    if (this.snapshot !== null && this.snapshot.key === key) return;
    const provider = createEmbeddingProvider(
      {
        model_id: String(cfg.model_id ?? ""),
        dim: Number(cfg.dim ?? 0),
        provider: cfg.provider === "http" ? "http" : "local",
        url: typeof cfg.url === "string" ? cfg.url : undefined,
        api_key: typeof cfg.api_key === "string" ? cfg.api_key : undefined,
        timeout_ms:
          typeof cfg.timeout_ms === "number" ? cfg.timeout_ms : undefined,
        max_chars:
          typeof cfg.max_chars === "number" ? cfg.max_chars : undefined,
        fallback_local:
          typeof cfg.fallback_local === "boolean" ? cfg.fallback_local : undefined,
      },
      this.cacheDir,
    );
    this.snapshot = { key, provider };
  }

  /**
   * Identidad del provider YA resuelto. Puede estar desactualizado hasta
   * el primer `refresh()`/`embed()` tras un cambio de config: por eso los
   * asserts (MemoryService, embeddings/assert) llaman a `refresh()` antes
   * de comparar contra la config.
   */
  get modelId(): string {
    return this.snapshot?.provider.modelId ?? "(sin resolver)";
  }

  get dim(): number {
    return this.snapshot?.provider.dim ?? 0;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    await this.refresh();
    if (this.snapshot === null) {
      throw new Error(
        "config.embedding falta: corré `amh init` o `amh start` primero.",
      );
    }
    return this.snapshot.provider.embed(texts);
  }
}
