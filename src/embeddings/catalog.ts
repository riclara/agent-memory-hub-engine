/**
 * Catálogo de modelos de embeddings: repos ONNX, pooling, prefijos y tope de
 * caracteres. Vive en un módulo NEUTRO (sin transformers) para que el provider
 * HTTP y la validación de config lo usen sin arrastrar el runtime ONNX.
 */

export const REPOS: Record<string, string> = {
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
export const POOLING: Record<string, "mean" | "last_token"> = {
  "Qwen/Qwen3-Embedding-0.6B": "last_token",
};

/**
 * Tope de caracteres por texto ANTES de embeber.
 *
 * Por qué existe (medido, dic 2026): `bge-m3` acepta hasta 8192 tokens, así que
 * un raw de 6.000 caracteres NO se truncaba solo. Un lote de 4 textos largos
 * tardaba **20 s** y llevaba el RSS a **2,4 GB** (mató la sesión del operador);
 * el mismo lote truncado a 1.500 chars tarda **2,9 s** con **1,3 GB**.
 *
 * Los modelos de 512 tokens (MiniLM, e5, mpnet) ya descartaban el resto, así
 * que truncar en JS no cambia sus vectores. Para los de contexto largo es una
 * decisión explícita: la cola de un raw no aporta al embedding y sí cuesta
 * memoria y tiempo.
 */
export const CHAR_LIMIT: Record<string, number> = {
  "paraphrase-multilingual-MiniLM-L12-v2": 2000,
  "multilingual-e5-small": 2000,
  "paraphrase-multilingual-mpnet-base-v2": 2000,
  "bge-m3": 1500,
  "Qwen/Qwen3-Embedding-0.6B": 2000,
};
export const DEFAULT_CHAR_LIMIT = 2000;

/**
 * Ventanas máximas por texto. Un texto más largo que `cap` se parte en hasta
 * `MAX_WINDOWS` ventanas CONTIGUAS (cubren todo, sin huecos) y su vector es el
 * promedio de los vectores de cada ventana, renormalizado.
 *
 * Por qué así y no truncando (medido, dic 2026): en el hub real los raws son
 * LARGOS — p50 3.709 chars, 75% supera 1.500 — mientras los records (la capa
 * de recuperación) tienen p50 76 chars y máximo 269. Truncar el raw a la
 * primera ventana tiraba ~60% del texto de la evidencia. Promediar ventanas
 * cubre el documento entero con UN vector, que es lo que la columna puede
 * guardar, y cuesta MENOS que embeber el texto completo en un modelo de
 * contexto largo (bge-m3 con 6.000 chars: 6 s; cuatro ventanas de 1.500: 2,8 s).
 */
export const MAX_WINDOWS = 4;

/** Parte `texto` en hasta `max` ventanas contiguas que cubren todo. */
export function splitWindows(texto: string, cap: number, max = MAX_WINDOWS): string[] {
  if (texto.length <= cap) return [texto];
  const n = Math.min(max, Math.max(1, Math.ceil(texto.length / cap)));
  const tam = Math.ceil(texto.length / n);
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(texto.slice(i * tam, (i + 1) * tam));
  }
  return out;
}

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

