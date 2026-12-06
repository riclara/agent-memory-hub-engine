#!/usr/bin/env node
import { Command } from "commander";
import os from "node:os";
import path from "node:path";
import { openStore, StoreLockedError } from "./db/store.js";
import { ensureDefaults, validateConfig, getConfig, CONFIG_KEYS } from "./config.js";
import { createEmbeddingProvider } from "./embeddings/index.js";

const DEFAULT_DATA_DIR = path.join(
  os.homedir(),
  ".local",
  "share",
  "agent-memory-hub",
);

const program = new Command();
program
  .name("amh")
  .description("Agent Memory Hub — memoria a largo plazo para agentes")
  .version("0.1.0");

program
  .command("init")
  .description("Crea el data dir, aplica migraciones y siembra la config")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    const store = await openStore(opts.dataDir);
    try {
      await ensureDefaults(store.pg);
      const result = await validateConfig(store.pg);
      if (!result.ok) {
        console.error("Validación fallida:");
        for (const e of result.errors) console.error(`  - ${e}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Hub inicializado en ${opts.dataDir}`);
      console.log("Config:");
      for (const key of CONFIG_KEYS) {
        console.log(`  ${key}: ok`);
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
    const result = await validateConfig(store.pg);
    if (!result.ok) {
      console.error("Validación fallida, el hub no arranca:");
      for (const e of result.errors) console.error(`  - ${e}`);
      await store.close();
      process.exit(1);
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
  .description("Diagnostica data dir, migraciones y config")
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
      const result = await validateConfig(store.pg);
      if (result.ok) {
        console.log("✓ Config válida");
      } else {
        console.error("✗ Config con problemas:");
        for (const e of result.errors) console.error(`  - ${e}`);
        process.exitCode = 1;
      }
    } finally {
      await store.close();
    }
  });

program
  .command("embed")
  .description("Vectoriza textos con el modelo configurado (verificación H2)")
  .argument("<textos...>", "textos a vectorizar")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (textos: string[], opts) => {
    const store = await openStore(opts.dataDir);
    try {
      const embedding = (await getConfig(store.pg, "embedding")) as {
        model_id: string;
        dim: number;
      };
      const provider = createEmbeddingProvider(embedding, opts.dataDir);
      const t0 = performance.now();
      const vectors = await provider.embed(textos);
      const ms = performance.now() - t0;
      console.log(`modelo: ${provider.modelId} (${provider.dim} dims)`);
      console.log(`tiempo total: ${ms.toFixed(0)} ms para ${textos.length} texto(s)`);
      for (let i = 0; i < vectors.length; i++) {
        const v = vectors[i];
        const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
        console.log(`  [${i}] dim=${v.length} norma=${norm.toFixed(4)} primeros3=[${Array.from(v.slice(0, 3)).map((x) => x.toFixed(4)).join(", ")}]`);
      }
    } finally {
      await store.close();
    }
  });

program.parseAsync().catch((err) => {
  console.error(err);
  process.exit(1);
});