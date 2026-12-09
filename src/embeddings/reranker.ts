/**
 * Reranker (cross-encoder) opcional para `search`.
 *
 * Por qué existe: medido en LoCoMo (`docs/bench.md`), la búsqueda híbrida
 * falla sobre todo en las preguntas cuyos términos no aparecen en el turno
 * dorado (open-domain 29%, adversarial 39% de R@5). Eso no se arregla con
 * umbrales ni con pesos de RRF: hace falta que un modelo lea el par
 * (pregunta, candidato) junto. Un cross-encoder hace exactamente eso.
 *
 * Decisiones:
 * - **Logits crudos, no `pipeline('text-classification')`**: el pipeline aplica
 *   softmax sobre una sola etiqueta y devuelve 1.0 siempre para los modelos
 *   ms-marco (comprobado). Un reranker necesita el score sin normalizar; el
 *   orden entre candidatos es lo único que importa.
 * - **opt-in** (`config.search.rerank.enabled`): descarga un modelo extra y
 *   agrega latencia. No se prende solo.
 * - **fail-open**: si el modelo no carga o falla, `search` devuelve el orden
 *   de RRF. Una búsqueda degradada es mejor que una búsqueda rota.
 */
import path from "node:path";
import {
  DEFAULT_RERANK_MODEL_ID,
  type RerankModelId,
} from "./rerank-models.js";
import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env,
  type PreTrainedModel,
  type PreTrainedTokenizer,
} from "@huggingface/transformers";

/**
 * Nombre canónico (config) → repo ONNX. Tipado contra el catálogo neutro:
 * un id sin repo no compila.
 */
export const RERANK_REPOS: Record<RerankModelId, string> = {
  // ~23 MB en q8, 6 capas, entrenado en MS MARCO (inglés).
  "ms-marco-MiniLM-L-6-v2": "Xenova/ms-marco-MiniLM-L-6-v2",
  // Multilingüe (zh+en), ~280 MB en q8.
  "bge-reranker-base": "Xenova/bge-reranker-base",
};

export const DEFAULT_RERANK_MODEL: RerankModelId = DEFAULT_RERANK_MODEL_ID;
/** Cuántos candidatos del RRF se re-puntúan (el resto no entra al top-N). */
export const DEFAULT_RERANK_CANDIDATES = 20;

export interface RerankerProvider {
  readonly modelId: string;
  /** Score de relevancia por documento (mayor = más relevante). */
  score(query: string, docs: string[]): Promise<number[]>;
  /** Carga el modelo sin esperar a la primera búsqueda (warmup). */
  warmup(): Promise<void>;
}

/** Config tal como la guarda `config.search.rerank`. */
export interface RerankConfig {
  enabled: boolean;
  model_id: RerankModelId;
  candidates: number;
}

export class TransformersReranker implements RerankerProvider {
  private tokenizer: PreTrainedTokenizer | null = null;
  private model: PreTrainedModel | null = null;
  private loading: Promise<void> | null = null;
  private readonly repo: string;

  constructor(
    public readonly modelId: RerankModelId,
    cacheDir: string,
  ) {
    // El tipo ya garantiza que el id existe en el catálogo; el chequeo en
    // runtime cubre a quien construya la clase con datos sin validar (JSON).
    const repo = RERANK_REPOS[modelId];
    if (repo === undefined) {
      throw new Error(
        `Modelo de rerank desconocido: ${String(modelId)}. Conocidos: ${Object.keys(RERANK_REPOS).join(", ")}`,
      );
    }
    this.repo = repo;
    env.cacheDir = path.join(cacheDir, "models");
  }

  async warmup(): Promise<void> {
    await this.ensure();
  }

  private async ensure(): Promise<void> {
    if (this.model !== null && this.tokenizer !== null) return;
    this.loading ??= (async () => {
      this.tokenizer = await AutoTokenizer.from_pretrained(this.repo);
      this.model = await AutoModelForSequenceClassification.from_pretrained(
        this.repo,
        { dtype: "q8" },
      );
    })();
    await this.loading;
  }

  async score(query: string, docs: string[]): Promise<number[]> {
    if (docs.length === 0) return [];
    await this.ensure();
    const tokenizer = this.tokenizer as PreTrainedTokenizer;
    const model = this.model as PreTrainedModel;
    const inputs = tokenizer(new Array(docs.length).fill(query), {
      text_pair: docs,
      padding: true,
      truncation: true,
      max_length: 512,
    } as never);
    const out = (await model(inputs as never)) as {
      logits: { data: Float32Array | number[]; dims: number[] };
    };
    const data = Array.from(out.logits.data as ArrayLike<number>);
    // Una columna = score de relevancia; dos = binary (usa la positiva).
    const dims = out.logits.dims;
    const cols = dims[dims.length - 1] ?? 1;
    const scores: number[] = [];
    for (let i = 0; i < docs.length; i += 1) {
      scores.push(cols > 1 ? data[i * cols + cols - 1] : data[i]);
    }
    return scores;
  }
}

/**
 * Construye el reranker si la config lo pide. `null` = sin rerank.
 * Un `model_id` desconocido es error de configuración (fail loud al construir,
 * como el provider de embeddings).
 */
export function createReranker(
  config: RerankConfig | null | undefined,
  cacheDir: string,
): RerankerProvider | null {
  if (!config || config.enabled !== true) return null;
  return new TransformersReranker(config.model_id, cacheDir);
}

/** Default con el que se siembra `config.search.rerank`. */
export const DEFAULT_RERANK: RerankConfig = {
  enabled: false,
  model_id: DEFAULT_RERANK_MODEL,
  candidates: DEFAULT_RERANK_CANDIDATES,
};
