#!/usr/bin/env node
import { Command } from "commander";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { openStore, StoreLockedError } from "./db/store.js";
import {
  ensureDefaults,
  validateConfig,
  getConfig,
} from "./config.js";
import { createEmbeddingProvider } from "./embeddings/index.js";

const DEFAULT_DATA_DIR = path.join(
  os.homedir(),
  ".local",
  "share",
  "agent-memory-hub",
);

interface EmbeddingConfig {
  model_id: string;
  dim: number;
}

/** M7: corre la validación como job real (fila en `jobs`). */
async function runValidateJob(
  store: Awaited<ReturnType<typeof openStore>>,
): Promise<{ ok: boolean; errors: string[] }> {
  const job = await store.pg.query<{ id: string }>(
    `INSERT INTO jobs (id, kind, status, started_at)
     VALUES (gen_random_uuid(), 'validate', 'running', now())
     RETURNING id`,
  );
  const jobId = job.rows[0].id;
  const result = await validateConfig(store.pg);
  await store.pg.query(
    `UPDATE jobs SET status = $2, finished_at = now(), error = $3
     WHERE id = $1`,
    [jobId, result.ok ? "done" : "failed", result.ok ? null : result.errors.join("; ")],
  );
  return result;
}

const program = new Command();
program
  .name("amh")
  .description("Agent Memory Hub — memoria a largo plazo para agentes")
  .version("0.1.0");

program
  .command("init")
  .description("Crea el data dir, aplica migraciones, siembra config y cachea el modelo")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    const store = await openStore(opts.dataDir);
    try {
      await ensureDefaults(store.pg);
      const result = await runValidateJob(store);
      if (!result.ok) {
        console.error("Validación fallida:");
        for (const e of result.errors) console.error(`  - ${e}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Hub inicializado en ${opts.dataDir}`);

      // M8/D14: descargar y cachear el modelo durante init (una vez).
      const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
      try {
        const provider = createEmbeddingProvider(embedding, opts.dataDir);
        await provider.embed(["warmup"]);
        console.log(`Modelo ${embedding.model_id} cacheado en ${opts.dataDir}/models`);
      } catch (err) {
        console.warn(
          `Aviso: no se pudo descargar/cachea el modelo ahora (${String(err)}). ` +
            `Se bajará en el primer embed (requiere red).`,
        );
      }
    } finally {
      await store.close();
    }
  });

program
  .command("start")
  .description("Arranca el hub (esqueleto H1: abre PGlite, valida y queda a la espera)")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    const store = await openStore(opts.dataDir);
    const result = await runValidateJob(store);
    if (!result.ok) {
      console.error("Validación fallida, el hub no arranca:");
      for (const e of result.errors) console.error(`  - ${e}`);
      await store.close();
      process.exit(1);
    }
    // Precalentar el provider para que la primera query no pague la carga
    // en frío (M8).
    try {
      const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
      const provider = createEmbeddingProvider(embedding, opts.dataDir);
      await provider.embed(["warmup"]);
    } catch {
      // No bloqueante: se reintenta en el primer embed.
    }
    console.log(`Hub listo en ${opts.dataDir} (esqueleto H1; MCP HTTP y UI llegan en H7/H8)`);
    console.log("Ctrl-C para salir.");
    const shutdown = async () => {
      await store.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    // Mantener el proceso vivo.
    setInterval(() => {}, 1 << 30);
  });

program
  .command("doctor")
  .description("Diagnostica data dir, migraciones, config e índice de embeddings")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(`✗ ${err.message}`);
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      const tables = await store.pg.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = 'public' ORDER BY tablename`,
      );
      console.log(`✓ Data dir: ${store.dataDir}`);
      console.log(`✓ Tablas: ${tables.rows.length} (schema aplicado)`);

      const meta = await store.pg.query<{ model_id: string; dim: number }>(
        "SELECT model_id, dim FROM index_meta WHERE id = 1",
      );
      if (meta.rows[0]) {
        console.log(
          `✓ Índice de embeddings: ${meta.rows[0].model_id} (${meta.rows[0].dim}d)`,
        );
      } else {
        console.log("· Índice de embeddings: sin datos aún (se sella en la primera escritura)");
      }

      const result = await validateConfig(store.pg);
      if (result.ok) {
        console.log("✓ Config válida");
      } else {
        console.error("✗ Config con problemas:");
        for (const e of result.errors) console.error(`  - ${e}`);
        process.exitCode = 1;
      }

      // Migraciones pendientes (archivos disponibles vs schema_migrations).
      const migDir = path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "db",
        "migrations",
      );
      const disponibles = existsSync(migDir)
        ? readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort()
        : [];
      const aplicadas = await store.pg.query<{ name: string }>(
        "SELECT name FROM schema_migrations",
      );
      const pendientes = disponibles.filter(
        (f) => !aplicadas.rows.some((r) => r.name === f),
      );
      if (pendientes.length > 0) {
        console.error(
          `✗ Migraciones pendientes: ${pendientes.join(", ")} (se aplican al reabrir el hub)`,
        );
        process.exitCode = 1;
      } else {
        console.log("✓ Migraciones al día");
      }

      // Jobs: failed y queued/running atorados.
      const jobs = await store.pg.query<{
        kind: string;
        status: string;
        n: string;
        oldest: Date | null;
      }>(
        `SELECT kind, status, count(*)::text AS n, min(scheduled_at) AS oldest
         FROM jobs WHERE status IN ('failed', 'queued', 'running')
         GROUP BY kind, status`,
      );
      if (jobs.rows.length === 0) {
        console.log("✓ Jobs: sin pendientes ni fallidos");
      } else {
        for (const j of jobs.rows) {
          const icon = j.status === "failed" ? "✗" : "·";
          console.log(
            `${icon} Jobs ${j.kind}/${j.status}: ${j.n}` +
              (j.oldest ? ` (más viejo: ${j.oldest.toISOString()})` : ""),
          );
          if (j.status === "failed") process.exitCode = 1;
        }
      }

      // Modelo de embeddings cacheado.
      const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
      const modelsDir = path.join(opts.dataDir, "models");
      const cacheado = existsSync(modelsDir) && readdirSync(modelsDir).length > 0;
      if (cacheado) {
        console.log(`✓ Modelo ${embedding.model_id} cacheado en ${modelsDir}`);
      } else {
        console.warn(
          `· Modelo ${embedding.model_id} sin cachear: la primera escritura ` +
            "descargará el modelo (requiere red). Corré `amh init` para cachearlo.",
        );
      }

      // Providers configurados (no se pinguean: solo se reporta el estado).
      const curator = (await getConfig(store.pg, "curator")) as {
        url?: string;
        model?: string;
      } | null;
      const decision = (await getConfig(store.pg, "decision")) as {
        url?: string;
        provider?: string;
      } | null;
      console.log(
        curator?.url
          ? `✓ Curador configurado: ${curator.url} (${curator.model ?? "sin modelo"})`
          : "· Curador sin configurar (el schedule del curador no correrá)",
      );
      console.log(
        decision?.url
          ? `✓ Decision provider configurado: ${decision.url} (${decision.provider ?? "?"})`
          : "· Decision provider sin configurar (la curaduría de decisiones no correrá)",
      );
    } finally {
      await store.close();
    }
  });

program.parseAsync().catch((err) => {
  console.error(err);
  process.exit(1);
});