/**
 * Embeddings por HTTP (OpenAI-compatible: `POST /embeddings`).
 *
 * Por qué existe: `bge-m3` in-process tarda **4,35 s por raw largo** en un CPU
 * sin AVX-512/VNNI (medido, docs/bench.md), así que re-vectorizar un hub real
 * son ~4,5 h. Si el operador ya tiene un servidor propio sirviendo embeddings
 * (vLLM, TEI, Ollama, cualquiera detrás de LiteLLM), el hub puede pedírselos:
 * mismo modelo, mismas dimensiones, mismo `index_meta`, y el trabajo pesado
 * corre donde hay hardware.
 *
 * Decisiones:
 * - **Los datos van a un servidor del operador, no a un SaaS**: la config la
 *   escribe el dueño del hub y el default sigue siendo in-process. El principio
 *   local-first se mantiene en el sentido que importa (nadie más ve la
 *   memoria), pero el hub pasa a depender de que ese servicio esté arriba para
 *   *escribir y buscar por vector*. Se documenta explícitamente.
 * - **Sin reintentos**: un fallo se propaga. Un reintento silencioso sobre una
 *   ingesta de 4.000 raws esconde un servidor caído y duplica tiempo.
 * - **Validación de forma**: se exige que la respuesta traiga un vector por
 *   input y que la dimensión coincida con `config.embedding.dim`; si no, se
 *   falla con un mensaje que dice qué llegó y qué se esperaba. Un desajuste de
 *   dimensiones silencioso es basura indexada.
 * - Los prefijos por modelo (`EMBED_PREFIXES`) se aplican acá igual que en el
 *   provider local: el servidor no sabe si el texto es consulta o pasaje.
 */
import type { EmbeddingProvider } from "./provider.js";
import { EMBED_PREFIXES, splitWindows } from "./catalog.js";

export interface HttpEmbeddingConfig {
  model_id: string;
  dim: number;
  /** Base URL del servidor, p. ej. `http://pico:4000/v1`. */
  url: string;
  api_key?: string;
  /** Timeout por request (default 120 s: lotes grandes en CPU remota). */
  timeout_ms?: number;
  /** Largo máximo de texto antes de embeber (igual que el provider local). */
  max_chars?: number;
}

export const DEFAULT_HTTP_EMBED_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CHARS = 2000;

/** Une base y path sin duplicar barras. */
function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export class HttpEmbeddingProvider implements EmbeddingProvider {
  private readonly timeoutMs: number;
  private readonly maxChars: number;

  constructor(private readonly config: HttpEmbeddingConfig) {
    this.timeoutMs = config.timeout_ms ?? DEFAULT_HTTP_EMBED_TIMEOUT_MS;
    this.maxChars = config.max_chars ?? DEFAULT_MAX_CHARS;
    if (!config.url.trim()) {
      throw new Error("config.embedding.url falta para el provider HTTP");
    }
  }

  get modelId(): string {
    return this.config.model_id;
  }

  get dim(): number {
    return this.config.dim;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const prefijo = EMBED_PREFIXES[this.config.model_id] ?? null;
    // Los prefijos de documento; el de consulta lo aplica quien busque (el
    // servicio envuelve el provider, igual que en el camino local).
    const conPrefijo = texts.map((t) =>
      prefijo === null ? t : prefijo.passage + t,
    );
    // Ventanas CONTIGUAS, igual que el provider local: un raw de 6.000
    // caracteres no cabe en un vector y truncarlo descarta evidencia. Se
    // mandan todas las ventanas en UN request y se promedian del lado del
    // cliente.
    const ventanas = conPrefijo.map((t) => splitWindows(t, this.maxChars));
    const maxVentanas = Math.max(...ventanas.map((v) => v.length));
    const entradas: string[] = [];
    for (let k = 0; k < maxVentanas; k += 1) {
      for (const v of ventanas) {
        if (v[k] !== undefined) entradas.push(v[k]);
      }
    }
    const res = await fetch(joinUrl(this.config.url, "embeddings"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.config.api_key?.trim()
          ? { authorization: `Bearer ${this.config.api_key.trim()}` }
          : {}),
      },
      body: JSON.stringify({ model: this.config.model_id, input: entradas }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(
        `embeddings HTTP ${res.status} en ${this.config.url}: ${(await res.text()).slice(0, 200)}`,
      );
    }
    const json = (await res.json()) as {
      data?: { embedding?: unknown; index?: number }[];
    };
    const data = json.data;
    if (!Array.isArray(data) || data.length !== entradas.length) {
      throw new Error(
        `embeddings HTTP: esperaba ${entradas.length} vectores y llegaron ${Array.isArray(data) ? data.length : 0}`,
      );
    }
    // Ordenar por `index` si viene (el protocolo lo permite fuera de orden).
    const ordenados = data.every((d) => typeof d.index === "number")
      ? [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      : data;
    const todos = ordenados.map((d, i) => {
      const vec = d.embedding;
      if (!Array.isArray(vec)) {
        throw new Error(`embeddings HTTP: el vector ${i} no es un array`);
      }
      if (vec.length !== this.dim) {
        throw new Error(
          `embeddings HTTP: dimensión ${vec.length} para el vector ${i}, se esperaba ${this.dim}. ` +
            "Revisá config.embedding.dim y el modelo que sirve el endpoint.",
        );
      }
      return Float32Array.from(vec as number[]);
    });
    if (maxVentanas === 1) return todos;
    // Promedio + renormalizar por texto (mismo criterio que el provider local).
    const out: Float32Array[] = [];
    let cursor = 0;
    for (const v of ventanas) {
      const acc = new Float32Array(this.dim);
      for (let k = 0; k < v.length; k += 1) {
        const vec = todos[cursor];
        cursor += 1;
        for (let d = 0; d < this.dim; d += 1) acc[d] += vec[d];
      }
      let norma = 0;
      for (let d = 0; d < this.dim; d += 1) {
        acc[d] /= v.length;
        norma += acc[d] * acc[d];
      }
      const n = Math.sqrt(norma) || 1;
      for (let d = 0; d < this.dim; d += 1) acc[d] /= n;
      out.push(acc);
    }
    return out;
  }
}

/** Construye el provider HTTP desde la config validada. */
export function createHttpEmbeddingProvider(
  config: HttpEmbeddingConfig,
): EmbeddingProvider {
  return new HttpEmbeddingProvider(config);
}
