/**
 * Calibración reproducible de umbrales de similitud (P2-6).
 *
 * Lee pares etiquetados desde un JSONL `{a, b, label:"same"|"diff"}`
 * (campo opcional `tag` para desglosar, p.ej. "cross-domain" /
 * "hard-negative"), vectoriza con el provider REAL de embeddings y
 * imprime distribución por clase, matriz de confusión y recall/precisión
 * para varios umbrales, más un umbral sugerido (máximo F1 con
 * recall ≥ 0.9).
 *
 * NO abre la DB: corre con el hub vivo y no toma el lock. No modifica
 * ningún umbral del sistema — solo mide.
 *
 * Uso: npm run calibrate -- --samples docs/calibration-samples.jsonl
 *        [--model <id>] [--dim <n>] [--cache <dir>] [--help]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEmbeddingProvider } from "../src/embeddings/index.js";

interface Sample {
  a: string;
  b: string;
  label: "same" | "diff";
  tag?: string;
}

const DEFAULT_MODEL = "paraphrase-multilingual-MiniLM-L12-v2";
const DEFAULT_DIM = 384;
const DEFAULT_CACHE = path.join(
  os.homedir(),
  ".local",
  "share",
  "agent-memory-hub",
);
const THRESHOLDS = [0.4, 0.45, 0.5, 0.55];
const MIN_RECALL_FOR_SUGGESTION = 0.9;
// F3: con muestras chicas el "mejor umbral" es in-sample y poco
// confiable; debajo de este n se marca EXPLORATORIO.
const MIN_SAMPLES_FOR_ACTIONABLE = 100;

const USAGE = `Uso: npm run calibrate -- --samples <archivo.jsonl> [opciones]

Opciones:
  --samples <file>  JSONL con pares {a, b, label:"same"|"diff"} (campo
                    opcional "tag" para desglose). Obligatorio.
  --model <id>      Modelo de embeddings (default ${DEFAULT_MODEL}).
  --dim <n>         Dimensión del modelo (default ${DEFAULT_DIM}).
  --cache <dir>     Data dir con el cache del modelo
                    (default ~/.local/share/agent-memory-hub).
  -h, --help        Esta ayuda.

No abre la DB ni cambia umbrales: solo mide.`;

function parseArgs(argv: string[]): {
  samples: string | null;
  model: string;
  dim: number;
  cache: string;
  help: boolean;
} {
  let samples: string | null = null;
  let model = DEFAULT_MODEL;
  let dim = DEFAULT_DIM;
  let cache = DEFAULT_CACHE;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--samples") samples = argv[++i] ?? null;
    else if (arg === "--model") model = argv[++i] ?? model;
    else if (arg === "--dim") {
      const raw = argv[++i];
      dim = Number(raw);
      if (!Number.isInteger(dim) || dim <= 0) {
        // N3: el error señala solo el argumento inválido, no todo el argv.
        throw new Error(`--dim inválido: ${raw ?? "(sin valor)"}`);
      }
    }
    else if (arg === "--cache") cache = argv[++i] ?? cache;
    else if (arg === "-h" || arg === "--help") help = true;
    else throw new Error(`Argumento desconocido: ${arg} (usá --help)`);
  }
  if (!help && !samples) {
    throw new Error(
      "Falta --samples <archivo.jsonl>. Ej.: " +
        "npm run calibrate -- --samples docs/calibration-samples.jsonl " +
        "(--help para más)",
    );
  }
  return { samples, model, dim, cache, help };
}

/**
 * F7: aviso si el modelo no está cacheado (la primera corrida descarga
 * ~125 MB y requiere red). No bloqueante: transformers.js intenta bajar.
 */
function warnIfModelNotCached(cacheDir: string, modelId: string): void {
  const modelsDir = path.join(cacheDir, "models");
  try {
    const found = fs.readdirSync(modelsDir, { recursive: true }).some((e) => {
      const name = String(e);
      return name.includes(modelId) || name.toLowerCase().includes("minilm");
    });
    if (!found) {
      console.warn(
        `Aviso: el modelo "${modelId}" no parece estar cacheado en ` +
          `${modelsDir}. La primera corrida lo descarga (requiere red).`,
      );
    }
  } catch {
    // Sin directorio de models: misma situación (descarga en la primera).
    console.warn(
      `Aviso: sin cache de modelos en ${modelsDir}; la primera corrida ` +
        "descargará el modelo (requiere red).",
    );
  }
}

function loadSamples(file: string): Sample[] {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const samples: Sample[] = [];
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return; // ignora líneas vacías
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error(`Línea ${idx + 1}: JSON inválido.`);
    }
    const rec = obj as Record<string, unknown>;
    for (const field of ["a", "b", "label"]) {
      if (typeof rec[field] !== "string" || (rec[field] as string).trim() === "") {
        throw new Error(
          `Línea ${idx + 1}: falta el campo obligatorio "${field}" (o está vacío).`,
        );
      }
    }
    if (rec.label !== "same" && rec.label !== "diff") {
      throw new Error(
        `Línea ${idx + 1}: label inválido "${String(rec.label)}" ` +
          '(debe ser "same" o "diff").',
      );
    }
    samples.push({
      a: rec.a as string,
      b: rec.b as string,
      label: rec.label,
      tag: typeof rec.tag === "string" ? rec.tag : undefined,
    });
  });
  if (samples.length === 0) {
    throw new Error(`El archivo ${file} no tiene pares.`);
  }
  return samples;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function fmt(x: number): string {
  return x.toFixed(3);
}

function summarize(sims: number[]): string {
  if (sims.length === 0) return "(sin pares)";
  const sorted = [...sims].sort((a, b) => a - b);
  return (
    `n=${sorted.length}  min=${fmt(sorted[0])}  ` +
    `p10=${fmt(quantile(sorted, 0.1))}  mediana=${fmt(quantile(sorted, 0.5))}  ` +
    `p90=${fmt(quantile(sorted, 0.9))}  máx=${fmt(sorted[sorted.length - 1])}`
  );
}

interface Confusion {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

function confusionFor(sims: number[], labels: ("same" | "diff")[], t: number): Confusion {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  sims.forEach((s, i) => {
    const predSame = s >= t;
    if (labels[i] === "same") {
      if (predSame) tp++;
      else fn++;
    } else {
      if (predSame) fp++;
      else tn++;
    }
  });
  return { tp, fp, fn, tn };
}

function prf(c: Confusion): { precision: number; recall: number; f1: number } {
  const precision = c.tp + c.fp === 0 ? 0 : c.tp / (c.tp + c.fp);
  const recall = c.tp + c.fn === 0 ? 0 : c.tp / (c.tp + c.fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1 };
}

async function main(): Promise<void> {
  const { samples: file, model, dim, cache, help } = parseArgs(
    process.argv.slice(2),
  );
  if (help || !file) {
    console.log(USAGE);
    return;
  }
  const samples = loadSamples(file);

  warnIfModelNotCached(cache, model);
  const provider = createEmbeddingProvider(
    { model_id: model, dim },
    cache,
  );
  const texts = samples.flatMap((s) => [s.a, s.b]);
  const vectors = await provider.embed(texts);
  // Vectores normalizados (provider): coseno = dot.
  const sims = samples.map((_, i) => {
    const va = vectors[i * 2];
    const vb = vectors[i * 2 + 1];
    let dot = 0;
    for (let d = 0; d < va.length; d++) dot += va[d] * vb[d];
    return dot;
  });
  const labels = samples.map((s) => s.label);

  console.log(`Modelo: ${model}  (dim ${dim}, cache ${cache})`);
  console.log(`Archivo: ${file}  (${samples.length} pares)\n`);

  // --- Distribución por clase ---
  console.log("== Distribución por clase ==");
  for (const label of ["same", "diff"] as const) {
    const classSims = sims.filter((_, i) => labels[i] === label);
    console.log(`${label.padEnd(5)}  ${summarize(classSims)}`);
  }
  // Desglose opcional por tag (p.ej. cross-domain vs hard-negative).
  const tags = [...new Set(samples.map((s) => s.tag).filter((t): t is string => !!t))];
  for (const tag of tags.sort()) {
    const tagSims = sims.filter((_, i) => samples[i].tag === tag);
    console.log(`${tag.padEnd(13)}  ${summarize(tagSims)}`);
  }
  console.log();

  // --- Matriz de confusión + recall/precisión por umbral ---
  console.log("== Recall/precisión para 'same' (predice same si sim ≥ umbral) ==");
  for (const t of THRESHOLDS) {
    const c = confusionFor(sims, labels, t);
    const { precision, recall, f1 } = prf(c);
    console.log(
      `umbral ${t.toFixed(2)}  TP=${c.tp} FP=${c.fp} FN=${c.fn} TN=${c.tn}  ` +
        `recall=${fmt(recall)}  precision=${fmt(precision)}  F1=${fmt(f1)}`,
    );
  }
  console.log();

  // --- Umbral sugerido: máximo F1 con recall ≥ 0.9 ---
  const candidates = [...new Set(sims.map((s) => Math.round(s * 1000) / 1000))].sort(
    (a, b) => a - b,
  );
  let best: { t: number; f1: number; recall: number; precision: number } | null =
    null;
  for (const t of candidates) {
    const { precision, recall, f1 } = prf(confusionFor(sims, labels, t));
    if (recall >= MIN_RECALL_FOR_SUGGESTION) {
      if (!best || f1 > best.f1) best = { t, f1, recall, precision };
    }
  }
  console.log("== Umbral sugerido ==");
  if (best) {
    const exploratorio =
      samples.length < MIN_SAMPLES_FOR_ACTIONABLE ||
      best.precision < 0.8 ||
      best.t === Math.min(...sims.filter((_, i) => labels[i] === "same"));
    console.log(
      `${fmt(best.t)}  (F1=${fmt(best.f1)}  recall=${fmt(best.recall)} ≥ ` +
        `${MIN_RECALL_FOR_SUGGESTION}  precision=${fmt(best.precision)})`,
    );
    if (exploratorio) {
      console.warn(
        `  ⚠ EXPLORATORIO (n=${samples.length}` +
          (samples.length < MIN_SAMPLES_FOR_ACTIONABLE
            ? ` < ${MIN_SAMPLES_FOR_ACTIONABLE}`
            : "") +
          `): maximiza F1 in-sample y suele caer en el mínimo de la clase` +
          " 'same' (precision baja). NO usar directo en producción; " +
          "recalibrar con una muestra más grande (≥ 100 pares).",
      );
    }
  } else {
    console.log(
      `ningún umbral alcanza recall ≥ ${MIN_RECALL_FOR_SUGGESTION} en esta muestra`,
    );
  }
  console.log(
    "\nNota: esto es una medición, no una decisión. Los umbrales en vivo " +
      "(dedupe, SEARCH_MIN_SIMILARITY) NO se tocan desde esta herramienta.",
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});