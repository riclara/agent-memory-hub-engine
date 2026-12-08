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
 *        [--model <id>] [--cache <dir>]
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

function parseArgs(argv: string[]): {
  samples: string;
  model: string;
  cache: string;
} {
  let samples: string | null = null;
  let model = DEFAULT_MODEL;
  let cache = DEFAULT_CACHE;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--samples") samples = argv[++i] ?? null;
    else if (arg === "--model") model = argv[++i] ?? model;
    else if (arg === "--cache") cache = argv[++i] ?? cache;
    else throw new Error(`Argumento desconocido: ${arg}`);
  }
  if (!samples) {
    throw new Error(
      "Falta --samples <archivo.jsonl>. Ej.: " +
        "npm run calibrate -- --samples docs/calibration-samples.jsonl",
    );
  }
  return { samples, model, cache };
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
  const { samples: file, model, cache } = parseArgs(process.argv.slice(2));
  const samples = loadSamples(file);

  const provider = createEmbeddingProvider(
    { model_id: model, dim: DEFAULT_DIM },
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

  console.log(`Modelo: ${model}  (dim ${DEFAULT_DIM}, cache ${cache})`);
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
  let best: { t: number; f1: number; recall: number } | null = null;
  for (const t of candidates) {
    const { recall, f1 } = prf(confusionFor(sims, labels, t));
    if (recall >= MIN_RECALL_FOR_SUGGESTION) {
      if (!best || f1 > best.f1) best = { t, f1, recall };
    }
  }
  console.log("== Umbral sugerido ==");
  if (best) {
    console.log(
      `${fmt(best.t)}  (F1=${fmt(best.f1)} con recall=${fmt(best.recall)} ≥ ` +
        `${MIN_RECALL_FOR_SUGGESTION})`,
    );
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