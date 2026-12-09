#!/usr/bin/env node
/**
 * Benchmark de recuperación en ESPAÑOL sobre el corpus real del operador.
 *
 * Por qué existe: todo el tuning de `search` se validó contra LoCoMo, que es
 * inglés, mientras que el corpus de producción es español. Eso deja sin
 * responder la pregunta que más importa: ¿el reranker `ms-marco` (entrenado en
 * inglés) ayuda o lastima en español? Y de paso: ¿la rama de texto con
 * stemming inglés ensucia el español?
 *
 * Diseño del dataset (mismo criterio que LoCoMo, sin escribir preguntas a mano
 * y sin LLM):
 *
 *   query  = el turno del usuario que originó uno o más records
 *   gold   = TODOS los records destilados de ese turno (vía record_sources)
 *
 * Se genera del data dir en el momento: no se commitea el corpus real (son
 * datos personales del operador). Reproducible = "corrélo sobre tu data dir".
 *
 * Caveats dichos en voz alta:
 * - El turno suele compartir vocabulario con el record, así que es más fácil
 *   que LoCoMo: el número absoluto NO es comparable con el de allá. Lo que se
 *   compara acá son configuraciones entre sí (con/sin rerank), y eso es válido
 *   porque todas se miden contra el mismo dataset.
 * - `--dificil` deja solo los pares donde el turno NO contiene las palabras
 *   del record (mismo criterio, más exigente).
 *
 * Uso:
 *   npx tsx tools/bench-recall-es.mts --data-dir ~/.local/share/amh-coherent
 *   npx tsx tools/bench-recall-es.mts --data-dir ... --rerank 20 --out /tmp/es.json
 */
import { cp, mkdtemp, rm, symlink, access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore } from "../src/db/store.js";
import { getConfig } from "../src/config.js";
import { PgMemoryRepository } from "../src/memory/repository.js";
import { MemoryService } from "../src/memory/service.js";
import {
  createEmbeddingProvider,
  createReranker,
  DEFAULT_RERANK_MODEL_ID,
  type RerankModelId,
} from "../src/embeddings/index.js";

interface Args {
  dataDir: string;
  limit: number;
  limite: number;
  rerank: number | null;
  rerankModel: string;
  dificil: boolean;
  /** Máximo de tokens de contenido compartidos turno↔record en modo difícil. */
  comunes: number;
  /**
   * Largo máximo de la query. Los turnos reales miden cientos de caracteres,
   * pero un agente busca con frases cortas; truncar deja el benchmark más
   * cerca del uso real (y hace comparables las latencias entre rerankers).
   */
  queryCap: number;
  out: string | null;
  verbose: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (f: string): string | undefined => {
    const i = argv.indexOf(f);
    return i === -1 ? undefined : argv[i + 1];
  };
  const dataDir =
    get("--data-dir") ?? path.join(process.env.HOME ?? "", ".local/share/amh-coherent");
  return {
    dataDir,
    limit: Number(get("--limit") ?? 500),
    limite: Number(get("--limite") ?? 5),
    rerank: get("--rerank") === undefined ? null : Number(get("--rerank")),
    rerankModel: get("--rerank-model") ?? DEFAULT_RERANK_MODEL_ID,
    dificil: argv.includes("--dificil"),
    comunes: Number(get("--comunes") ?? 2),
    queryCap: Number(get("--query-cap") ?? 200),
    out: get("--out") ?? null,
    verbose: argv.includes("--verbose"),
  };
}

/** Tokens de contenido (minúsculas, sin acentos, sin stopwords). */
const STOP = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "a",
  "y", "o", "en", "por", "para", "con", "sin", "que", "es", "son", "se",
  "su", "sus", "al", "lo", "me", "te", "le", "nos", "les", "yo", "tu",
  "este", "esta", "esto", "ese", "esa", "eso", "como", "más", "mas", "pero",
  "si", "no", "ya", "muy", "todo", "todos", "toda", "hay", "fue", "ser",
  "the", "and", "for", "with", "that", "this",
]);

function tokens(texto: string): Set<string> {
  const out = new Set<string>();
  for (const w of texto.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(w);
  }
  return out;
}

interface Par {
  query: string;
  gold: string[];
}

async function existe(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function percentil(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!(await existe(args.dataDir))) {
    throw new Error(`no existe el data dir: ${args.dataDir}`);
  }

  // Copia de trabajo: abrir PGlite escribe (WAL/checkpoint) y no queremos
  // tocar el corpus original. `models/` se comparte por symlink (130 MB).
  const tmp = await mkdtemp(path.join(tmpdir(), "amh-bench-es-"));
  const work = path.join(tmp, "data");
  console.log(`· copiando data dir → ${work}`);
  await cp(args.dataDir, work, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}models`),
  });
  const modelos = path.join(args.dataDir, "models");
  if (await existe(modelos)) {
    await symlink(modelos, path.join(work, "models"));
  }

  const store = await openStore(work);
  try {
    // --- dataset: turno del usuario → records destilados de ese turno -------
    const filas = await store.pg.query<{
      raw_id: string;
      query: string;
      record_id: string;
      record_text: string;
    }>(
      `SELECT s.raw_id,
              re.text AS query,
              r.id AS record_id,
              r.text AS record_text
       FROM records r
       JOIN record_sources s ON s.record_id = r.id
       JOIN raw_entries re ON re.id = s.raw_id
       WHERE r.state <> 'debunked'
         AND length(re.text) >= 40
       ORDER BY r.updated_at DESC
       LIMIT $1`,
      [args.limit * 4],
    );
    // Agrupar por raw: todos los records de un turno son evidencia válida.
    const porRaw = new Map<string, { query: string; gold: string[]; textos: string[] }>();
    for (const f of filas.rows) {
      const prev = porRaw.get(f.raw_id);
      if (prev) {
        prev.gold.push(f.record_id);
        prev.textos.push(f.record_text);
      } else {
        porRaw.set(f.raw_id, {
          query: f.query.slice(0, args.queryCap),
          gold: [f.record_id],
          textos: [f.record_text],
        });
      }
    }
    let pares: Par[] = [...porRaw.values()].map((v) => ({
      query: v.query,
      gold: v.gold,
    }));
    if (args.dificil) {
      // Solo pares donde el turno comparte POCO vocabulario con el record:
      // mide generalización, no copia léxica. (El record se destila del
      // turno, así que compartir cero tokens casi nunca pasa: el umbral es
      // configurable y se reporta cuántos pares sobreviven.)
      pares = [...porRaw.values()]
        .filter((v) => {
          const q = tokens(v.query);
          return v.textos.every((t) => {
            const r = tokens(t);
            let comunes = 0;
            for (const w of q) if (r.has(w)) comunes += 1;
            return comunes <= args.comunes;
          });
        })
        .map((v) => ({ query: v.query, gold: v.gold }));
    }
    pares = pares.slice(0, args.limit);
    if (pares.length === 0) throw new Error("el dataset quedó vacío");
    console.log(
      `· ${pares.length} pares (turno → records)` +
        (args.dificil ? ` [difícil: ≤${args.comunes} tokens en común]` : ""),
    );

    // --- servicio con o sin reranker ---------------------------------------
    const cfgEmb = (await getConfig(store.pg, "embedding")) as {
      model_id: string;
      dim: number;
    };
    const provider = createEmbeddingProvider(cfgEmb, work);
    const reranker =
      args.rerank === null
        ? null
        : createReranker(
            {
              enabled: true,
              model_id: args.rerankModel as RerankModelId,
              candidates: args.rerank,
            },
            work,
          );
    // Merge en JS, no `jsonb_set`: un data dir viejo no tiene la clave
    // `rerank` y `jsonb_set` sobre un path inexistente NO hace nada (el bench
    // medía "sin reranker" sin avisar).
    const searchCfg = ((await getConfig(store.pg, "search")) ?? {}) as Record<
      string,
      unknown
    >;
    const rerankCfg =
      reranker === null
        ? { ...(searchCfg.rerank as object), enabled: false }
        : {
            enabled: true,
            model_id: args.rerankModel,
            candidates: args.rerank,
          };
    await store.pg.query(
      "UPDATE config SET value = $1::jsonb WHERE key = 'search'",
      [JSON.stringify({ ...searchCfg, rerank: rerankCfg })],
    );
    if (reranker !== null) {
      const t = Date.now();
      await reranker.warmup();
      console.log(`· rerank ${reranker.modelId} cargado en ${Date.now() - t} ms`);
    }
    const service = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      provider,
      "bench-es",
      reranker,
    );

    const latencias: number[] = [];
    let r5 = 0;
    let r1 = 0;
    let mrr = 0;
    let vacios = 0;
    let fallos = 0;
    for (const par of pares) {
      const t = Date.now();
      const res = await service.search({ query: par.query, limite: args.limite });
      latencias.push(Date.now() - t);
      if (res.hits.length === 0) vacios += 1;
      const gold = new Set(par.gold);
      let rango: number | null = null;
      for (let k = 0; k < res.hits.length; k += 1) {
        if (gold.has(res.hits[k].id)) {
          rango = k + 1;
          break;
        }
      }
      if (rango === null) {
        fallos += 1;
        if (args.verbose) {
          console.log(`  ✗ ${JSON.stringify(par.query.slice(0, 70))}`);
          for (const h of res.hits.slice(0, 2)) {
            console.log(`      → ${h.texto.slice(0, 70)}`);
          }
        }
        continue;
      }
      if (rango <= 5) r5 += 1;
      if (rango === 1) r1 += 1;
      mrr += 1 / rango;
    }
    const n = pares.length;
    const resultado = {
      benchmark: "es-real-corpus",
      dataset: {
        pares: n,
        modo: args.dificil ? "dificil" : "normal",
        origen: "data dir real (no se commitea)",
      },
      config: {
        limite: args.limite,
        rerank:
          args.rerank === null
            ? null
            : { model: args.rerankModel, candidates: args.rerank },
      },
      metricas: {
        pares: n,
        r5: Number((r5 / n).toFixed(4)),
        r1: Number((r1 / n).toFixed(4)),
        mrr: Number((mrr / n).toFixed(4)),
        fallos,
        consultas_sin_resultados: vacios,
        latencia_p50_ms: percentil(latencias, 50),
        latencia_p95_ms: percentil(latencias, 95),
      },
      fecha: new Date().toISOString(),
    };
    console.log(
      `\nR@${args.limite}: ${pct(r5 / n)} · R@1: ${pct(r1 / n)} · MRR: ${(mrr / n).toFixed(3)}` +
        ` · n=${n} · fallos=${fallos} · p50 ${resultado.metricas.latencia_p50_ms}ms`,
    );
    if (args.out !== null) {
      await writeFile(args.out, JSON.stringify(resultado, null, 2) + "\n", "utf8");
      console.log(`· resultado → ${args.out}`);
    }
  } finally {
    await store.close();
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
