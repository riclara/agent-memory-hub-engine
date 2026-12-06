#!/usr/bin/env node
import { Command } from "commander";
import { serve } from "@hono/node-server";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openStore, StoreLockedError } from "./db/store.js";
import { MemoryService, PgMemoryRepository } from "./memory/index.js";
import { createUiApp } from "./ui/index.js";
import {
  ensureDefaults,
  validateConfig,
  getConfig,
  resolveUiBind,
} from "./config.js";
import { createEmbeddingProvider } from "./embeddings/index.js";
import {
  buildCuratorDeps,
  runCurator,
  startScheduler,
  CURATOR_TASKS,
  type CuratorTask,
} from "./curator/index.js";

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
  const jobId = crypto.randomUUID();
  await store.pg.query(
    `INSERT INTO jobs (id, kind, status, started_at)
     VALUES ($1, 'validate', 'running', now())`,
    [jobId],
  );
  try {
    const result = await validateConfig(store.pg);
    await store.pg.query(
      `UPDATE jobs SET status = $2, finished_at = now(), error = $3
       WHERE id = $1`,
      [jobId, result.ok ? "done" : "failed", result.ok ? null : result.errors.join("; ")],
    );
    return result;
  } catch (err) {
    // 3d: si validateConfig lanza, el job no queda colgado en running.
    await store.pg.query(
      `UPDATE jobs SET status = 'failed', finished_at = now(), error = $2
       WHERE id = $1`,
      [jobId, String(err)],
    );
    return { ok: false, errors: [String(err)] };
  }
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
  .description("Arranca el hub (abre PGlite, valida, calienta el provider y queda a la espera)")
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
    // Provider de embeddings ÚNICO, compartido entre el precalentamiento
    // y todas las corridas del scheduler (P2: no recrear el provider en
    // cada corrida — paga la carga en frío).
    const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
    const provider = createEmbeddingProvider(embedding, opts.dataDir);
    // Precalentar para que la primera query no pague la carga en frío
    // (M8). 3e: un model_id desconocido es un error de config → fail
    // loud; un fallo de descarga (red) es no bloqueante.
    try {
      await provider.embed(["warmup"]);
    } catch (err) {
      const msg = String(err);
      if (/desconocido/i.test(msg)) {
        console.error(`✗ Provider de embeddings inválido: ${msg}`);
        await store.close();
        process.exit(1);
      }
      console.warn(`Aviso: precalentamiento omitido (${msg}).`);
    }
    console.log(`Hub listo en ${opts.dataDir} (H1–H6; UI en H7, MCP HTTP en H8)`);
    // H6: schedule del curador si está habilitado en config.
    try {
      const schedule = (await getConfig(store.pg, "schedule")) as {
        cron: string;
        enabled: boolean;
      } | null;
      if (schedule?.enabled) {
        const scheduler = startScheduler({
          cron: schedule.cron,
          enabled: true,
          run: async () => {
            // Provider compartido (cierre de closure); las deps HTTP se
            // barajan por corrida (sin red en su construcción).
            const deps = await buildCuratorDeps(store.pg, provider);
            const { resumen } = await runCurator(deps);
            console.log(
              `[amh] corrida del curador: ${JSON.stringify(resumen)}`,
            );
          },
        });
        process.on("SIGINT", () => scheduler.stop());
        console.log(`Schedule del curador activo: ${schedule.cron}`);
      }
    } catch (err) {
      console.warn(`Aviso: schedule del curador no arrancó (${String(err)}).`);
    }
    // H7: UI MD (solo lectura) en config.server (D2: mismo proceso que el
    // MCP server, rutas bajo /ui). Auth bearer/cookie si server.token.
    // resolveUiBind normaliza el token (""→null) y, sin token, fuerza el
    // bind a loopback: /ui nunca queda expuesto en la red sin auth (P1).
    try {
      const serverRaw = await getConfig(store.pg, "server");
      const bind = resolveUiBind(serverRaw, { host: "127.0.0.1", port: 8787 });
      const service = new MemoryService(
        PgMemoryRepository.fromStore(store.pg),
        provider,
        "ui",
      );
      const app = createUiApp(service, { token: bind.token });
      const nodeServer = serve({
        fetch: app.fetch,
        port: bind.port,
        hostname: bind.host,
      });
      console.log(
        `UI disponible en http://${bind.host}:${bind.port}/ui` +
          (bind.token ? " (requiere token)" : " (sin token: bind loopback)"),
      );
      process.on("SIGINT", () => nodeServer.close());
      process.on("SIGTERM", () => nodeServer.close());
    } catch (err) {
      console.warn(`Aviso: la UI no arrancó (${String(err)}).`);
    }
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
  .command("curate")
  .description("Dispara una corrida manual del curador (run_curator del contrato MCP)")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option(
    "--tareas <lista>",
    `etapas separadas por coma (${CURATOR_TASKS.join(",")})`,
  )
  .option("--batch-size <n>", "tamaño de lote de raws", "20")
  .action(async (opts) => {
    const store = await openStore(opts.dataDir);
    try {
      const tareas = opts.tareas
        ? (opts.tareas
            .split(",")
            .map((t: string) => t.trim())
            .filter(Boolean) as CuratorTask[])
        : undefined;
      const embeddingCfg = (await getConfig(
        store.pg,
        "embedding",
      )) as EmbeddingConfig;
      const provider = createEmbeddingProvider(embeddingCfg, opts.dataDir);
      // P1-9: solo se exigen/instancian los providers que las tareas
      // pedidas van a usar (estados sola no necesita LLM ni Jev).
      const deps = await buildCuratorDeps(store.pg, provider, { tareas });
      const { jobId, resumen } = await runCurator(deps, {
        tareas,
        batchSize: Number(opts.batchSize),
      });
      console.log(`job ${jobId}:`);
      console.log(JSON.stringify(resumen, null, 2));
    } finally {
      await store.close();
    }
  });

program
  .command("doctor")
  .description("Diagnostica data dir, migraciones, config e índice de embeddings")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    let store;
    try {
      // 3b: abrir SIN migrar para poder detectar migraciones pendientes
      // antes de aplicarlas.
      store = await openStore(opts.dataDir, { migrate: false });
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(`✗ ${err.message}`);
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      const { migrate } = await import("./db/store.js");

      // 3b: detectar migraciones pendientes ANTES de aplicarlas. Si el
      // schema ni siquiera existe (data dir recién creado), todo está
      // pendiente.
      const migDir = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "db",
        "migrations",
      );
      const disponibles = existsSync(migDir)
        ? readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort()
        : [];
      const tieneTabla = await store.pg.query<{ t: string | null }>(
        "SELECT to_regclass('public.schema_migrations') AS t",
      );
      const aplicadas = tieneTabla.rows[0].t
        ? await store.pg.query<{ name: string }>(
            "SELECT name FROM schema_migrations",
          )
        : { rows: [] as { name: string }[] };
      const pendientes = disponibles.filter(
        (f) => !aplicadas.rows.some((r) => r.name === f),
      );
      if (pendientes.length > 0) {
        console.log(`· Aplicando migraciones pendientes: ${pendientes.join(", ")}`);
        await migrate(store.pg);
      }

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

      // 3c: fileURLToPath en vez de URL.pathname (espacios/UTF-8 en ruta).
      // (El chequeo de pendientes se hizo arriba, antes de migrar.)
      console.log("✓ Migraciones al día");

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