#!/usr/bin/env node
/**
 * Benchmark de recuperación (R@5 / MRR) sobre un dataset público.
 *
 * Por qué existe: hasta ahora la afirmación "los records recuperan y los raws
 * no" se apoyaba en 5 consultas de control sobre nuestro propio corpus. Eso
 * alcanza para justificar un diseño, no para publicar un número. Este runner
 * produce un número reproducible, con el mismo código de búsqueda que ve un
 * agente (`MemoryService.search`), sobre un dataset que cualquiera puede bajar.
 *
 * Decisiones (y por qué), documentadas también en docs/bench.md:
 *
 * 1. **Unidad = un turno de conversación.** Sin destilar con un LLM. Medimos la
 *    CAPA DE RECUPERACIÓN (embed + FTS + RRF), no el curador. Es el único modo
 *    de que el resultado sea reproducible sin API keys y de que compare con lo
 *    que publican otros (que también miden retrieval sobre turnos/chunks). La
 *    destilación con LLM se puede correr aparte (`--curar`), pero no es el
 *    default y su número no es comparable.
 * 2. **La fecha de la sesión va en el texto** (`--fechas`, default on): 1 de
 *    cada 5 preguntas de LoCoMo es temporal ("¿cuándo…?"). Sin la fecha en la
 *    unidad, ninguna capa puede responderlas y el número mide el dataset, no
 *    el sistema.
 * 3. **`dia_id` se namespacea por conversación** (`conv0:D1:3`): en LoCoMo los
 *    ids se repiten en cada sesión de cada conversación.
 * 4. **Métrica principal R@5 (recall_any)**: ¿alguna de las 5 unidades
 *    recuperadas es evidencia dorada? Es la métrica que reporta
 *    total-agent-memory, así que es comparable. Sumamos MRR@5, R@1 y el
 *    desglose por categoría, porque un promedio esconde que falla una clase
 *    entera de preguntas.
 * 5. **Se mide el camino de producción**: `MemoryService.search` con el
 *    `config.search` real (piso de similitud incluido). `--min-sim` permite
 *    bajarlo para ver el ranking puro.
 *
 * Uso:
 *   npx tsx tools/bench-recall.mts --dataset .cache/locomo10.json --capa records
 *   npx tsx tools/bench-recall.mts --download --capa raw --limit 2
 *   npx tsx tools/bench-recall.mts --dataset ... --out /tmp/bench.json --md
 */
import { mkdtemp, rm, readFile, writeFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { openStore } from "../src/db/store.js";
import { ensureDefaults, DEFAULT_CONFIG } from "../src/config.js";
import { PgMemoryRepository } from "../src/memory/repository.js";
import { MemoryService } from "../src/memory/service.js";
import {
  createEmbeddingProvider,
  createReranker,
  EMBED_PREFIXES,
  DEFAULT_RERANK_MODEL_ID,
  type RerankModelId,
} from "../src/embeddings/index.js";

/** Dimensión de cada modelo de embeddings soportado. */
const EMBED_DIMS: Record<string, number> = {
  "paraphrase-multilingual-MiniLM-L12-v2": 384,
  "multilingual-e5-small": 384,
  "paraphrase-multilingual-mpnet-base-v2": 768,
  "bge-m3": 1024,
  "Qwen/Qwen3-Embedding-0.6B": 1024,
};

const LOCOMO_URL =
  "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json";

const CATEGORIAS: Record<string, string> = {
  "1": "multi-hop",
  "2": "temporal",
  "3": "open-domain",
  "4": "single-hop",
  "5": "adversarial",
};

interface Args {
  dataset: string;
  download: boolean;
  limit: number | null;
  capa: "records" | "raw";
  limite: number;
  fechas: boolean;
  minSim: number | null;
  out: string | null;
  md: boolean;
  keepDir: boolean;
  model: string;
  dim: number;
  /** `fake` = embeddings deterministas (tests herméticos, sin modelo). */
  embed: "transformers" | "fake";
  /** Modelo de embeddings a comparar (default: el del paquete). */
  embedModel: string;
  /** Activa el cross-encoder de rerank con N candidatos. */
  rerank: number | null;
  rerankModel: string;
  modelsDir: string;
  verbose: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const has = (flag: string) => argv.includes(flag);
  const cache = path.resolve(".cache");
  return {
    dataset: get("--dataset") ?? path.join(cache, "locomo10.json"),
    download: has("--download"),
    limit: get("--limit") === undefined ? null : Number(get("--limit")),
    capa: (get("--capa") ?? "records") as Args["capa"],
    limite: get("--limite") === undefined ? 5 : Number(get("--limite")),
    fechas: !has("--sin-fechas"),
    minSim: get("--min-sim") === undefined ? null : Number(get("--min-sim")),
    out: get("--out") ?? null,
    md: has("--md"),
    keepDir: has("--keep-dir"),
    embed: (get("--embed") ?? "transformers") as Args["embed"],
    embedModel: get("--embed-model") ?? (DEFAULT_CONFIG.embedding as { model_id: string }).model_id,

    rerank: get("--rerank") === undefined ? null : Number(get("--rerank")),
    rerankModel: get("--rerank-model") ?? DEFAULT_RERANK_MODEL_ID,
    model:
      get("--model") ??
      (DEFAULT_CONFIG.embedding as { model_id: string; dim: number }).model_id,
    dim:
      get("--dim") === undefined
        ? (DEFAULT_CONFIG.embedding as { model_id: string; dim: number }).dim
        : Number(get("--dim")),
    modelsDir:
      get("--models-dir") ?? path.join(os.homedir(), ".local/share/agent-memory-hub/models"),
    verbose: has("--verbose"),
  };
}

// --- dataset -------------------------------------------------------------

interface Turno {
  speaker: string;
  dia_id: string;
  text: string;
}

interface Pregunta {
  question: string;
  answer: string;
  evidence: string[];
  category: number | string;
}

interface Conversacion {
  sample_id: string;
  qa: Pregunta[];
  conversation: Record<string, unknown>;
}

async function existe(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function cargarDataset(args: Args): Promise<{
  conversaciones: Conversacion[];
  sha256: string;
  origen: string;
}> {
  if (args.download && !(await existe(args.dataset))) {
    console.log(`· descargando dataset → ${args.dataset}`);
    const res = await fetch(LOCOMO_URL);
    if (!res.ok) throw new Error(`no se pudo descargar: HTTP ${res.status}`);
    await mkdir(path.dirname(path.resolve(args.dataset)), { recursive: true });
    await writeFile(args.dataset, Buffer.from(await res.arrayBuffer()));
  }
  const raw = await readFile(args.dataset);
  const conversaciones = JSON.parse(raw.toString("utf8")) as Conversacion[];
  return {
    conversaciones,
    sha256: createHash("sha256").update(raw).digest("hex"),
    origen: path.basename(args.dataset),
  };
}

/** Turnos de una conversación, con la fecha de su sesión en el texto. */
function turnosDe(conv: Conversacion, conFecha: boolean): Turno[] {
  const out: Turno[] = [];
  const sesiones = Object.keys(conv.conversation)
    .filter((k) => /^session_\d+$/.test(k))
    .sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1]));
  for (const key of sesiones) {
    const fecha = conv.conversation[`${key}_date_time`];
    const prefijo =
      conFecha && typeof fecha === "string" ? `[${fecha}] ` : "";
    const turnos = conv.conversation[key] as Turno[];
    for (const t of turnos) {
      out.push({
        speaker: t.speaker,
        dia_id: t.dia_id,
        text: `${prefijo}${t.speaker}: ${t.text}`,
      });
    }
  }
  return out;
}

// --- métricas ------------------------------------------------------------

interface Eval {
  categoria: string;
  /** La evidencia dorada apareció en el top-k. */
  hit: boolean;
  /** Posición de la primera evidencia (1-based, null si no apareció). */
  rango: number | null;
  /** Rama de la fusión que trajo el hit dorado (`vector`, `fts`, `both`). */
  rama: string | null;
}

/** Cuántos slots del top-k llenó cada rama y cuántos hits dorados aportó. */
interface Ramas {
  slots: Record<string, number>;
  dorados: Record<string, number>;
}

function percentil(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

function resumen(evals: Eval[], latencias: number[], vacios: number, ramas: Ramas): {
  n: number;
  r5: number;
  r1: number;
  mrr: number;
  p50: number;
  p95: number;
  /** Consultas que volvieron sin ningún hit (piso de similitud, filtros). */
  vacios: number;
  ramas: Ramas;
  porCategoria: { categoria: string; n: number; r5: number; mrr: number }[];
} {
  const n = evals.length;
  const r5 = n === 0 ? 0 : evals.filter((e) => e.hit).length / n;
  const r1 = n === 0 ? 0 : evals.filter((e) => e.rango === 1).length / n;
  const mrr =
    n === 0
      ? 0
      : evals.reduce((a, e) => a + (e.rango === null ? 0 : 1 / e.rango), 0) / n;
  const cats = [...new Set(evals.map((e) => e.categoria))].sort();
  return {
    n,
    r5,
    r1,
    mrr,
    p50: percentil(latencias, 50),
    p95: percentil(latencias, 95),
    vacios,
    ramas,
    porCategoria: cats.map((c) => {
      const sub = evals.filter((e) => e.categoria === c);
      return {
        categoria: c,
        n: sub.length,
        r5: sub.filter((e) => e.hit).length / sub.length,
        mrr:
          sub.reduce((a, e) => a + (e.rango === null ? 0 : 1 / e.rango), 0) /
          sub.length,
      };
    }),
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

// --- main ----------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { conversaciones, sha256, origen } = await cargarDataset(args);
  const usadas =
    args.limit === null ? conversaciones : conversaciones.slice(0, args.limit);

  console.log(
    `· dataset: ${origen} (sha256 ${sha256.slice(0, 12)}…) · ${usadas.length} conversación(es)`,
  );

  const dataDir = await mkdtemp(path.join(tmpdir(), "amh-bench-"));
  const store = await openStore(dataDir);
  const latencias: number[] = [];
  const evals: Eval[] = [];
  const t0 = Date.now();

  const dimEmbed = EMBED_DIMS[args.embedModel];
  if (args.embed !== "fake" && dimEmbed === undefined) {
    throw new Error(
      `modelo de embeddings desconocido: ${args.embedModel}. Conocidos: ${Object.keys(EMBED_DIMS).join(", ")}`,
    );
  }
  try {
    await ensureDefaults(store.pg);
    // El esquema fija `vector(384)`: para comparar modelos de otra dimensión
    // se ajusta la columna en este store temporal (vaciando los vectores
    // primero, que es lo único que pgvector permite).
    if (dimEmbed !== undefined && dimEmbed !== 384) {
      for (const tabla of ["records", "raw_entries"]) {
        await store.pg.query(`DROP INDEX IF EXISTS ${tabla === "records" ? "rec_vec_idx" : "raw_vec_idx"}`);
        await store.pg.query(
          `ALTER TABLE ${tabla} ALTER COLUMN embedding DROP NOT NULL`,
        );
        await store.pg.query(`UPDATE ${tabla} SET embedding = NULL`);
        await store.pg.query(
          `ALTER TABLE ${tabla} ALTER COLUMN embedding TYPE vector(${dimEmbed})`,
        );
        await store.pg.query(
          `CREATE INDEX IF NOT EXISTS ${tabla === "records" ? "rec_vec_idx" : "raw_vec_idx"}
             ON ${tabla} USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`,
        );
      }
    }
    await store.pg.query(
      "UPDATE config SET value = $1 WHERE key = 'embedding'",
      [
        JSON.stringify({
          model_id: args.embedModel,
          dim: dimEmbed ?? args.dim,
        }),
      ],
    );
    if (args.minSim !== null) {
      await store.pg.query(
        `UPDATE config SET value = jsonb_set(value, '{min_similarity}', to_jsonb($1::float))
         WHERE key = 'search'`,
        [args.minSim],
      );
    }
    // `--embed fake` permite testear el ARNÉS (métrica, mapeo de evidencia,
    // formato de salida) en CI sin descargar el modelo. No sirve para medir
    // calidad semántica: con embeddings sin sentido, lo que recupera es la
    // rama de texto.
    const provider =
      args.embed === "fake"
        ? new (await import("../test/helpers/fake-embedding.js")).FakeEmbeddingProvider(
            args.model,
            args.dim,
          )
        : createEmbeddingProvider(
            { model_id: args.embedModel, dim: dimEmbed as number },
            args.modelsDir,
          );
    // Prefijos `query:`/`passage:` (e5): se aplican en el arnés, no en el
    // provider, para no tocar producción antes de decidir el modelo.
    const prefijo = EMBED_PREFIXES[args.embedModel] ?? null;
    const embDoc = prefijo === null ? provider : {
      modelId: provider.modelId,
      dim: provider.dim,
      embed: (ts: string[]) => provider.embed(ts.map((t) => prefijo.passage + t)),
    };
    const repo = PgMemoryRepository.fromStore(store.pg);
    // Rerank opcional: mismo camino que producción (config + cross-encoder).
    const reranker =
      args.rerank === null
        ? null
        : createReranker(
            {
              enabled: true,
              model_id: args.rerankModel as RerankModelId,
              candidates: args.rerank,
            },
            dataDir,
          );
    if (reranker !== null) {
      await store.pg.query(
        `UPDATE config SET value = jsonb_set(
           jsonb_set(jsonb_set(value, '{rerank,enabled}', 'true'::jsonb),
                     '{rerank,model_id}', to_jsonb($1::text)),
           '{rerank,candidates}', to_jsonb($2::int))
         WHERE key = 'search'`,
        [args.rerankModel, args.rerank],
      );
      const t = Date.now();
      await reranker.warmup();
      console.log(`· rerank ${reranker.modelId} (${args.rerank} candidatos) cargado en ${Date.now() - t} ms`);
    }
    const embQuery =
      prefijo === null
        ? provider
        : {
            modelId: provider.modelId,
            dim: provider.dim,
            embed: (ts: string[]) =>
              provider.embed(ts.map((t) => prefijo.query + t)),
          };
    const service = new MemoryService(repo, embQuery, "bench", reranker);

    // índice: id de unidad → "convN:D1:3"
    const diaDe = new Map<string, string>();

    for (let ci = 0; ci < usadas.length; ci += 1) {
      const conv = usadas[ci];
      const turnos = turnosDe(conv, args.fechas).filter(
        (t) => t.text.trim().length > 0,
      );
      const prefijo = `conv${ci}:`;
      const loteTam = 32;
      const tIngesta = Date.now();
      for (let i = 0; i < turnos.length; i += loteTam) {
        const lote = turnos.slice(i, i + loteTam);
        const vecs = await embDoc.embed(lote.map((t) => t.text));
        await store.pg.transaction(async (tx) => {
          const r = PgMemoryRepository.fromStore(tx as never);
          for (let j = 0; j < lote.length; j += 1) {
            const t = lote[j];
            const id = crypto.randomUUID();
            if (args.capa === "raw") {
              await r.insertRawEntry({
                id,
                agentId: "bench",
                sessionId: prefijo + conv.sample_id,
                source: "bench",
                origin: prefijo + conv.sample_id,
                text: t.text,
                embedding: vecs[j],
              });
            } else {
              await r.insertRecord({
                id,
                type: "fact",
                text: t.text,
                keywords: [],
                embedding: vecs[j],
                source: "bench",
                createdBy: "bench",
              });
            }
            diaDe.set(id, prefijo + t.dia_id);
          }
          await r.setIndexMeta(args.embedModel, dimEmbed ?? args.dim);
        });
      }
      console.log(
        `  conv${ci} (${conv.sample_id}): ${turnos.length} turnos en ${((Date.now() - tIngesta) / 1000).toFixed(0)}s`,
      );
    }
    console.log(
      `· ingesta total: ${diaDe.size} unidades · ${((Date.now() - t0) / 1000).toFixed(0)}s`,
    );

    // Preguntas: sólo las que tienen evidencia (las 4 sin evidencia de LoCoMo
    // no son evaluables y contarlas como fallo sería trampa).
    let vacios = 0;
    const ramas: Ramas = { slots: {}, dorados: {} };
    for (let ci = 0; ci < usadas.length; ci += 1) {
      const conv = usadas[ci];
      const prefijo = `conv${ci}:`;
      for (const q of conv.qa) {
        if (!Array.isArray(q.evidence) || q.evidence.length === 0) continue;
        const esperado = new Set(q.evidence.map((d) => prefijo + d));
        const t = Date.now();
        const res = await service.search({
          query: q.question,
          capa: args.capa === "raw" ? "raw" : "records",
          limite: args.limite,
        });
        latencias.push(Date.now() - t);
        if (res.hits.length === 0) vacios += 1;
        for (const hit of res.hits) {
          ramas.slots[hit.origen] = (ramas.slots[hit.origen] ?? 0) + 1;
        }
        let rango: number | null = null;
        let rama: string | null = null;
        for (let k = 0; k < res.hits.length; k += 1) {
          const hit = res.hits[k];
          if (esperado.has(diaDe.get(hit.id) ?? "")) {
            rango = k + 1;
            rama = hit.origen;
            ramas.dorados[hit.origen] = (ramas.dorados[hit.origen] ?? 0) + 1;
            break;
          }
        }
        evals.push({
          categoria: CATEGORIAS[String(q.category)] ?? String(q.category),
          hit: rango !== null,
          rango,
          rama,
        });
      }
    }

    const r = resumen(evals, latencias, vacios, ramas);
    const resultado = {
      benchmark: "locomo-retrieval",
      dataset: { origen, sha256, conversaciones: usadas.length },
      config: {
        capa: args.capa,
        limite: args.limite,
        fechasEnTexto: args.fechas,
        model: args.embedModel,
        dim: dimEmbed ?? args.dim,
        minSim: args.minSim ?? "config (0.3 por defecto)",
        rerank:
          args.rerank === null
            ? null
            : { model: args.rerankModel, candidates: args.rerank },
      },
      metricas: {
        preguntas: r.n,
        r5: Number(r.r5.toFixed(4)),
        r1: Number(r.r1.toFixed(4)),
        mrr: Number(r.mrr.toFixed(4)),
        latencia_p50_ms: r.p50,
        latencia_p95_ms: r.p95,
        consultas_sin_resultados: r.vacios,
      },
      porCategoria: r.porCategoria.map((c) => ({
        categoria: c.categoria,
        preguntas: c.n,
        r5: Number(c.r5.toFixed(4)),
        mrr: Number(c.mrr.toFixed(4)),
      })),
      ramas: {
        slots: r.ramas.slots,
        hits_dorados: r.ramas.dorados,
      },
      unidades: diaDe.size,
      fecha: new Date().toISOString(),
    };

    console.log("");
    console.log(
      `R@${args.limite}: ${pct(r.r5)} · R@1: ${pct(r.r1)} · MRR@${args.limite}: ${r.mrr.toFixed(3)} · n=${r.n}` +
        ` · p50 ${r.p50}ms / p95 ${r.p95}ms` +
        (r.vacios > 0 ? ` · ${r.vacios} sin resultados` : ""),
    );
    console.log(
      `  ramas: slots ${JSON.stringify(r.ramas.slots)} · dorados ${JSON.stringify(r.ramas.dorados)}`,
    );
    if (args.md) {
      console.log("");
      console.log("| categoría | preguntas | R@5 | MRR@5 |");
      console.log("|---|---|---|---|");
      for (const c of r.porCategoria) {
        console.log(
          `| ${c.categoria} | ${c.n} | ${pct(c.r5)} | ${c.mrr.toFixed(3)} |`,
        );
      }
    } else {
      for (const c of r.porCategoria) {
        console.log(
          `  ${c.categoria.padEnd(12)} n=${String(c.n).padStart(4)} · R@5 ${pct(c.r5)} · MRR ${c.mrr.toFixed(3)}`,
        );
      }
    }
    if (args.out !== null) {
      await writeFile(args.out, JSON.stringify(resultado, null, 2) + "\n", "utf8");
      console.log(`· resultado → ${args.out}`);
    }
    if (args.keepDir) console.log(`· data dir conservado: ${dataDir}`);
  } finally {
    await store.close();
    if (!args.keepDir) await rm(dataDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
