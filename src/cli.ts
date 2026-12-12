#!/usr/bin/env node
import { Command } from "commander";
import { serve } from "@hono/node-server";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { openStore, StoreLockedError } from "./db/store.js";
import { MemoryService, PgMemoryRepository } from "./memory/index.js";
import { archiveDir, archiveOldRaws } from "./memory/archive.js";
import { reindexEmbeddings } from "./db/reindex.js";
import { vectorizePending, vectorStats } from "./memory/vectorize.js";
import type { SqlExecutor } from "./memory/repository.js";
import { createUiApp } from "./ui/index.js";
import { syncMemoryFile } from "./mcp/agent-rules.js";
import {
  ensureDefaults,
  validateConfig,
  getConfig,
  setConfig,
  resolveUiBind,
  bindAllowlists,
  listMcpTokens,
  CONFIG_KEYS,
  validateEmbeddingValue,
  validateCuratorValue,
  validateDecisionValue,
  validateScheduleValue,
  validateDedupeValue,
  validateSearchValue,
  validateServerValue,
  validateIngestValue,
  validateAuthValue,
  type ConfigKey,
} from "./config.js";
import {
  createEmbeddingProvider,
  createReranker,
  DEFAULT_RERANK,
  DEFAULT_RERANK_MODEL,
  DynamicEmbeddingProvider,
  EMBED_MODEL_DIMS,
} from "./embeddings/index.js";
import {
  buildCuratorDeps,
  runCurator,
  startScheduler,
  CuratorStore,
  CURATOR_TASKS,
  NARRATIVE_TASKS,
  CURATOR_MAX_TIMEOUT_MS,
  type CuratorTask,
  type ScheduleConfig,
} from "./curator/index.js";
import { SettingsService } from "./settings/index.js";
import { createMcpHandler } from "./mcp/index.js";
import { AuthService } from "./auth/index.js";
import { buildServiceUnit } from "./systemd.js";
import {
  DEFAULT_CAP_CHARS,
  DEFAULT_WINDOW_DAYS,
  IngestStore,
  buildPlan,
  detectSources,
  dirExists,
  esHubVacio,
  formatPlan,
  formatScan,
  readIngestPolicy,
  runAutoIngest,
  runBackfill,
  scanTranscripts,
} from "./ingest/index.js";
import { VERSION } from "./version.js";

/**
 * Directorio de datos por defecto de todos los comandos del CLI (el default
 * de `--data-dir`). `AMH_DATA_DIR` lo sobreescribe: permite tener varias
 * instancias en la misma máquina sin pelearse por el lock ni por los datos
 * (p. ej. desarrollo en `…-hub-dev` + producción en el default). Como todos
 * los comandos toman esta constante como default de `--data-dir`, alcanza
 * con setear la variable una vez en el shell. `--data-dir` explícito gana.
 */
const DEFAULT_DATA_DIR =
  process.env.AMH_DATA_DIR ||
  path.join(os.homedir(), ".local", "share", "agent-memory-hub");

interface EmbeddingConfig {
  model_id: string;
  dim: number;
}

/**
 * Confirmación interactiva. En un entorno no interactivo (CI, pipe) se
 * niega: para automatizar hace falta `--yes` explícito.
 */
async function confirmPrompt(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(question)).trim().toLowerCase();
    return a === "a" || a === "s" || a === "y" || a === "si" || a === "sí";
  } finally {
    rl.close();
  }
}

/**
 * Parsea `--since`: `"90"` = hace N días (`0` = todo el historial) o una
 * fecha ISO. Devuelve el epoch ms y los días, para mostrarlo en el plan.
 */
function parseSince(
  value: string | undefined,
): { since: number | null; days: number | null } | { error: string } {
  const DAY = 86_400_000;
  if (value === undefined) {
    return { since: Date.now() - DEFAULT_WINDOW_DAYS * DAY, days: DEFAULT_WINDOW_DAYS };
  }
  if (/^\d+$/.test(value)) {
    const days = Number(value);
    if (days === 0) return { since: null, days: null };
    if (days > 3650) return { error: `--since inválido: ${value} (máximo 3650 días)` };
    return { since: Date.now() - days * DAY, days };
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) {
    return { error: `--since inválido: ${value} (usá días, p. ej. 90, o una fecha ISO)` };
  }
  return { since: t, days: null };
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
  .description("Agent Memory Hub Engine — memoria a largo plazo para agentes")
  .version(VERSION);

program
  .command("init")
  .description("Crea el data dir, aplica migraciones, siembra config y cachea el modelo")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option(
    "--model <id>",
    "siembra y cachea este modelo de embeddings en vez del default (bge-m3)",
  )
  .action(async (opts) => {
    const store = await openStore(opts.dataDir);
    try {
      await ensureDefaults(store.pg);
      // `--model`: sembrar el modelo pedido antes de validar / warmup (así el
      // warmup baja éste y no el default bge-m3). ensureDefaults ya siembró la
      // config; setConfig REEMPLAZA la sección, así que mergeamos sobre lo
      // vigente para no perder vectorize_batch/interval. Un id fuera del
      // catálogo no tiene dim conocida → error claro (los remotos se descubren
      // con `config set` + probe, no por acá).
      if (opts.model) {
        const dim: number | undefined = EMBED_MODEL_DIMS[opts.model];
        if (dim === undefined) {
          console.error(
            `✗ Modelo desconocido: ${opts.model}. Del catálogo: ${Object.keys(EMBED_MODEL_DIMS).join(", ")}`,
          );
          process.exitCode = 1;
          return;
        }
        const current = (await getConfig(store.pg, "embedding")) ?? {};
        await setConfig(store.pg, "embedding", {
          ...(current as Record<string, unknown>),
          model_id: opts.model,
          dim,
        });
      }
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
    // 5d: las DBs creadas antes de una clave nueva (p. ej. `search`) la
    // reciben al arrancar sin migración (ON CONFLICT DO NOTHING: no pisa
    // lo existente). Antes solo `init`/`config set` sembraban; sin esto un
    // data dir viejo no valida con claves nuevas.
    await ensureDefaults(store.pg);
    const result = await runValidateJob(store);
    if (!result.ok) {
      console.error("Validación fallida, el hub no arranca:");
      for (const e of result.errors) console.error(`  - ${e}`);
      await store.close();
      process.exit(1);
    }
    // Provider de embeddings compartido entre el precalentamiento y todos
    // los caminos (ingesta, goteo, scheduler, UI, MCP). Es DINÁMICO: se
    // resuelve de `config.embedding` en cada uso (cacheado por snapshot),
    // así un cambio desde /ui/config —proveedor local↔http, url, o el
    // modelo aplicado en un hub pristine— surte efecto sin reiniciar el
    // hub. El provider real se cachea: no se paga la carga en frío por
    // corrida (P2).
    const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
    const provider = new DynamicEmbeddingProvider(store.pg, opts.dataDir);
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
    console.log(`Hub listo en ${opts.dataDir} (UI /ui + MCP /mcp)`);
    // Deuda H8: recuperación de jobs `running` colgados por un crash previo.
    // El data dir tiene lock de un solo dueño (D2), así que todo `running`
    // heredado pertenece a un proceso muerto → se marca `failed`.
    try {
      const recovered = await new CuratorStore(
        store.pg as unknown as SqlExecutor,
      ).recoverInterruptedJobs();
      if (recovered > 0) {
        console.log(
          `· Recuperados ${recovered} job(s) colgados en running → failed`,
        );
      }
      // Poda: cada corrida inserta una fila y un cron corto genera miles por
      // día (incluso sin trabajo). La tabla es historial de diagnóstico.
      const podados = await new CuratorStore(
        store.pg as unknown as SqlExecutor,
      ).pruneJobs(500);
      if (podados > 0) {
        console.log(`· Poda de jobs: ${podados} fila(s) viejas borradas`);
      }
    } catch (err) {
      console.warn(
        `Aviso: no se pudieron recuperar jobs colgados (${String(err)}).`,
      );
    }
    // H6/H9: schedule del curador. Se arranca SIEMPRE con una fuente
    // dinámica (`getSchedule`): si está deshabilitado no corre, y un
    // cambio desde /ui/config aplica en el próximo tick sin reiniciar.
    try {
      const scheduler = startScheduler({
        getSchedule: async () => {
          const s = (await getConfig(store.pg, "schedule")) as
            | ScheduleConfig
            | null;
          return s ?? { cron: "", enabled: false };
        },
        run: async () => {
          // Provider compartido (cierre de closure); las deps HTTP se
          // barajan por corrida (sin red en su construcción). Con `dataDir`
          // las deps traen los ganchos de ingesta (antes) y retención
          // (después), así el ciclo diario se completa solo.
          const deps = await buildCuratorDeps(store.pg, provider, {
            dataDir: opts.dataDir,
          });
          const { resumen } = await runCurator(deps);
          console.log(
            `[amh] corrida del curador: ${JSON.stringify(resumen)}`,
          );
        },
        onError: (err) =>
          console.error(`[amh] schedule del curador: ${String(err)}`),
      });
      process.on("SIGINT", () => scheduler.stop());
      const initial = (await getConfig(store.pg, "schedule")) as
        | ScheduleConfig
        | null;
      console.log(
        initial?.enabled
          ? `Schedule del curador activo: ${initial.cron}`
          : "Schedule del curador desactivado (activalo en /ui/config)",
      );
      // Cron APARTE para las tareas narrativas (estados/tracks/profile):
      // son baratas y están gateadas por novedad, así el profile se
      // refresca aunque el backlog de destilado tarde en drenar. Mismo
      // patrón que el principal: fuente dinámica, sin reiniciar el hub.
      const narrativeScheduler = startScheduler({
        getSchedule: async () => {
          const s = (await getConfig(store.pg, "schedule")) as
            | (ScheduleConfig & { narrative?: ScheduleConfig })
            | null;
          return s?.narrative ?? { cron: "", enabled: false };
        },
        run: async () => {
          const deps = await buildCuratorDeps(store.pg, provider, {
            tareas: [...NARRATIVE_TASKS],
            dataDir: opts.dataDir,
          });
          const { resumen } = await runCurator(deps, {
            tareas: [...NARRATIVE_TASKS],
          });
          console.log(
            `[amh] corrida narrativa del curador: ${JSON.stringify(resumen)}`,
          );
        },
        onError: (err) =>
          console.error(`[amh] schedule narrativo del curador: ${String(err)}`),
      });
      process.on("SIGINT", () => narrativeScheduler.stop());
      const initialNarrative = (await getConfig(store.pg, "schedule")) as
        | (ScheduleConfig & { narrative?: ScheduleConfig })
        | null;
      console.log(
        initialNarrative?.narrative?.enabled
          ? `Schedule narrativo (tracks/profile) activo: ${initialNarrative.narrative.cron}`
          : "Schedule narrativo (tracks/profile) desactivado (activalo en /ui/config)",
      );
    } catch (err) {
      console.warn(`Aviso: schedule del curador no arrancó (${String(err)}).`);
    }
    // H7+H8: UI MD (solo lectura) en /ui y transporte MCP Streamable HTTP
    // en /mcp, en el MISMO proceso (D2). Un solo bind resuelto por
    // resolveUiBind: normaliza el token (""→null) y, sin token, fuerza
    // loopback — tanto /ui como /mcp quedan protegidos (residual #10 de la
    // re-review de H7: el MCP reutiliza resolveUiBind, no lee el host crudo).
    try {
      const serverRaw = await getConfig(store.pg, "server");
      // Clave del operador (config.auth): si está asignada, cuenta como auth
      // para poder bindear fuera de loopback (LAN/Tailscale) sin token.
      const authRaw = (await getConfig(store.pg, "auth")) as {
        password_hash?: string | null;
      } | null;
      const hasPassword =
        typeof authRaw?.password_hash === "string" &&
        authRaw.password_hash.length > 0;
      const authService = new AuthService(store.pg);
      const bind = resolveUiBind(
        serverRaw,
        { host: "127.0.0.1", port: 8787 },
        { hasAuth: hasPassword },
      );
      const serverCfg = serverRaw as {
        allowed_hosts?: unknown;
        allowed_origins?: unknown;
        maxSessions?: number;
      } | null;
      // Allowlists Host/Origin contra DNS rebinding (P1 review H8),
      // derivadas del bind resuelto; se comparten entre /ui y /mcp. Las
      // listas extra de config.server (proxy/hostname público) y de
      // `AMH_ALLOWED_HOSTS` / `AMH_ALLOWED_ORIGINS` (coma-separadas) se
      // suman — esta última es la vía rápida para un proxy/TLS propio.
      const envList = (name: string): string[] =>
        (process.env[name] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      const allow = bindAllowlists(
        bind.host,
        bind.port,
        {
          allowedHosts: [
            ...(Array.isArray(serverCfg?.allowed_hosts)
              ? serverCfg.allowed_hosts
              : []),
            ...envList("AMH_ALLOWED_HOSTS"),
          ],
          allowedOrigins: [
            ...(Array.isArray(serverCfg?.allowed_origins)
              ? serverCfg.allowed_origins
              : []),
            ...envList("AMH_ALLOWED_ORIGINS"),
          ],
        },
        // Bind no-loopback CON auth (token o clave): sin chequeo implícito
        // de Host/Origin (mismo criterio que el wildcard: enumerar los
        // hosts de los clientes LAN/Tailscale es frágil; la auth protege).
        { authEnabled: bind.token !== null || hasPassword },
      );
      // Reranker opcional (`config.search.rerank`). Se construye perezoso:
      // el modelo se carga en la primera búsqueda, no al arrancar el hub.
      const searchCfgRaw = (await getConfig(store.pg, "search")) as {
        rerank?: { enabled?: boolean; model_id?: string; candidates?: number };
      } | null;
      const reranker = createReranker(
        searchCfgRaw?.rerank === undefined
          ? null
          : {
              enabled: searchCfgRaw.rerank.enabled === true,
              model_id: (searchCfgRaw.rerank.model_id ??
                DEFAULT_RERANK_MODEL) as typeof DEFAULT_RERANK_MODEL,
              candidates:
                searchCfgRaw.rerank.candidates ?? DEFAULT_RERANK.candidates,
            },
        opts.dataDir,
      );
      if (reranker !== null) {
        console.log(`· rerank activo: ${reranker.modelId}`);
      }
      const repo = PgMemoryRepository.fromStore(store.pg);
      const uiService = new MemoryService(repo, provider, "ui", reranker);
      // Dashboard de puesta en marcha (/ui/estado). El MCP handler se crea
      // después, así que `mcpStats` es un thunk: en la primera carga ya está.
      let mcpHandler: ReturnType<typeof createMcpHandler> | null = null;
      const modelsDirUi = path.join(opts.dataDir, "models");
      const modelCached =
        existsSync(modelsDirUi) && readdirSync(modelsDirUi).length > 0;
      const migRes = await store.pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM schema_migrations",
      );
      const startedAt = Date.now();
      const uiApp = createUiApp(uiService, {
        token: bind.token,
        // Clave del operador + sesiones: primera visita → alta en /ui/setup;
        // después, login con la clave cuando la sesión vence o se cierra.
        auth: authService,
        // Botón «Lanzar una corrida» de /ui/config → Horario. Mismas deps que
        // el scheduler (incluye ingesta previa y retención posterior).
        curator: {
          start: async (tareas?: CuratorTask[]) => {
            // `buildCuratorDeps` falla acá si falta config: el usuario lo ve en
            // la UI. La corrida en sí sigue en background.
            const deps = await buildCuratorDeps(store.pg, provider, {
              ...(tareas === undefined ? {} : { tareas }),
              dataDir: opts.dataDir,
            });
            return {
              done: runCurator(deps, tareas === undefined ? {} : { tareas }).then(
                ({ resumen }) => {
                  console.log(
                    `[amh] corrida lanzada desde la UI: ${JSON.stringify(resumen)}`,
                  );
                },
              ),
            };
          },
        },
        // GET /health: `SELECT 1` + versión + uptime, sin token.
        health: {
          version: VERSION,
          startedAt,
          ping: async () => {
            await store.pg.query("SELECT 1");
            return true;
          },
          mcpStats: () =>
            mcpHandler?.stats() ?? {
              activeSessions: 0,
              everConnected: false,
              lastActivity: null,
            },
        },
        allowedHosts: allow.allowedHosts,
        allowedOrigins: allow.allowedOrigins,
        // H9: /ui/config (modelos del curador + schedule).
        settings: new SettingsService(store.pg),
        // Recuperar un raw archivado desde /ui/raw/:id.
        dataDir: opts.dataDir,
        estado: {
          dataDir: opts.dataDir,
          version: VERSION,
          bind: {
            host: bind.host,
            port: bind.port,
            // Cuenta también los tokens MCP por agente (server.mcp_tokens):
            // si /mcp los acepta, los snippets de conexión deben avisar que
            // se necesita un bearer token, aunque no haya token maestro.
            // Thunk: se relee por request (igual que la auth de /mcp), así el
            // alta/baja de tokens desde /ui/config → Acceso se refleja en
            // /ui/estado sin reiniciar el hub.
            hasToken: async () =>
              bind.token !== null ||
              listMcpTokens(await getConfig(store.pg, "server")).length > 0,
          },
          model: { id: embedding.model_id, cached: modelCached },
          migrationsApplied: Number(migRes.rows[0]?.n ?? 0),
          mcpStats: () =>
            mcpHandler?.stats() ?? {
              activeSessions: 0,
              everConnected: false,
              lastActivity: null,
            },
          // Medición de transcripts: solo se ejecuta si el usuario la pide
          // (`/ui/estado?scan=1`). No escribe nada.
          plan: async () => {
            const scan = await scanTranscripts({
              since: Date.now() - DEFAULT_WINDOW_DAYS * 86_400_000,
            });
            const missingCwd = scan.origins.filter(
              (o) => o.cwd !== "" && !dirExists(o.cwd),
            ).length;
            return buildPlan(
              { scan, missingCwd },
              { windowDays: DEFAULT_WINDOW_DAYS, writable: true },
            );
          },
          // Estado real de la ingesta (raws ingeridos / última pasada) para
          // el paso 5 del dashboard, sin depender de haber escaneado.
          ingestStats: async () => {
            const s = await new IngestStore(
              store.pg as unknown as SqlExecutor,
            ).summary();
            return { turns: s.turns, lastAt: s.lastAt };
          },
          // Estado del goteo para el banner: pendientes vivos + intervalo.
          // Barato (3 counts + 1 lectura de config) para el polling de 5 s.
          vectorState: async () => {
            const cfg = (await getConfig(store.pg, "embedding")) as {
              vectorize_interval_ms?: number;
            } | null;
            const stats = await vectorStats(store.pg);
            return {
              pending: stats.pending,
              intervalMs: cfg?.vectorize_interval_ms ?? 300_000,
            };
          },
          // Ingesta desde el dashboard: corre DENTRO del proceso del hub, que
          // ya es dueño del data dir (no hay problema de lock).
          ingest: async ({ dryRun }) =>
            runBackfill(
              { pg: store.pg, embeddings: provider, agentId: "ingest" },
              {
                sources: detectSources(os.homedir(), []),
                capChars: DEFAULT_CAP_CHARS,
                since: Date.now() - DEFAULT_WINDOW_DAYS * 86_400_000,
                dryRun,
                // El progreso se ve por consola del hub: una ingesta grande
                // no puede parecer colgada.
                log: (m) => console.log(m),
              },
            ),
        },
      });
      const mcp = createMcpHandler({
        pg: store.pg,
        repo,
        provider,
        // El mismo reranker que usa la UI: el contrato MCP y el dashboard no
        // pueden rankear distinto.
        reranker,
        dataDir: opts.dataDir,
        token: bind.token,
        // Tokens MCP adicionales (config.server.mcp_tokens): se releen en
        // cada request para que alta/baja desde /ui/config aplique sin
        // reiniciar el hub.
        tokens: async () =>
          listMcpTokens(await getConfig(store.pg, "server")).map((t) => t.token),
        // Bind expuesto (LAN/Tailscale): /mcp exige token MCP aunque no
        // haya ninguno — la clave del operador protege la UI, no el MCP.
        requireAuth: ![
          "127.0.0.1",
          "localhost",
          "::1",
        ].includes(bind.host),
        allowedHosts: allow.allowedHosts,
        allowedOrigins: allow.allowedOrigins,
        // Opcional en config (`server.maxSessions`); ausente = default 100.
        maxSessions: (serverRaw as { maxSessions?: number } | null)?.maxSessions,
      });
      mcpHandler = mcp;

      // Dispatch por pathname: /mcp → transporte MCP; el resto → UI.
      const nodeServer = serve({
        fetch: async (req: Request): Promise<Response> => {
          const { pathname } = new URL(req.url);
          if (pathname === "/mcp") return mcp.handle(req);
          return uiApp.fetch(req);
        },
        port: bind.port,
        hostname: bind.host,
      });
      console.log(
        `Hub HTTP en http://${bind.host}:${bind.port} — UI /ui, MCP /mcp` +
          (bind.token || hasPassword
            ? " (requiere autenticación)"
            : " (sin auth: bind loopback)"),
      );
      if (!hasPassword) {
        console.log(
          "· Primer acceso: abrí la UI para asignar la clave del operador (/ui/setup)",
        );
      }
      // URLs alcanzables desde la red (LAN/Tailscale): interfaces no
      // loopback. Informativo: el bind real es el de arriba.
      if (bind.host !== "127.0.0.1" && bind.host !== "localhost") {
        const urls: string[] = [];
        for (const addrs of Object.values(os.networkInterfaces())) {
          for (const a of addrs ?? []) {
            if (a.family === "IPv4" && !a.internal) {
              urls.push(`http://${a.address}:${bind.port}`);
            }
          }
        }
        if (urls.length > 0) {
          console.log(`· también reachable en: ${urls.join(", ")}`);
        }
        if (!hasPassword && !bind.token) {
          console.warn(
            "[amh] Ojo: bind expuesto sin clave ni token. Asigná una clave en la UI (primera visita) o configurá server.token.",
          );
        }
      }
      const closeHttp = () => {
        nodeServer.close();
        void mcp.close();
      };
      process.on("SIGINT", closeHttp);
      process.on("SIGTERM", closeHttp);
    } catch (err) {
      console.warn(`Aviso: el servidor HTTP no arrancó (${String(err)}).`);
    }
    // Primera puesta en marcha (hub vacío): la ingesta automática queda EN
    // PAUSA. Cambiar el modelo de embeddings después exige `amh reindex` con
    // el hub parado: si indexáramos con el default antes de que el usuario
    // elija modelo, ese reindex tiraría el trabajo a la basura. El gate solo
    // aplica con el hub vacío; un hub con datos conserva el comportamiento.
    if (await esHubVacio(store.pg)) {
      console.log(
        "· Hub vacío (primera puesta en marcha): la ingesta automática quedó EN PAUSA.",
      );
      console.log(
        "  1) Elegí el modelo de embeddings en /ui/config → Embeddings (hub vacío: el cambio se aplica al instante, sin reindexar).",
      );
      console.log(
        "  2) Cuando quieras, arrancá la ingesta: botón del paso 5 en /ui/estado, o `amh ingest`.",
      );
    } else {
      // El mensaje tiene que decir la VERDAD: con `ingest.enabled = false`
      // runAutoIngest saltea la captura (y el banner de /ui/estado tampoco
      // muestra nada); anunciar "activa" era falso.
      let capturaActivada = true;
      try {
        capturaActivada = (await readIngestPolicy(store.pg)).enabled;
      } catch {
        // Config inválida: validateConfig ya bloqueó el arranque antes de
        // acá; el default conservador es anunciar como activa.
      }
      console.log(
        capturaActivada
          ? "· Ingesta automática activa (config.ingest): corre en background; el progreso se muestra abajo."
          : "· Captura de transcripts desactivada (config.ingest.enabled = false): la ingesta no corre al arrancar.",
      );
      // Pasada de ingesta al arrancar (config.ingest). En background: el hub
      // ya está sirviendo y no queremos retrasar el primer request.
      void runAutoIngest({
        pg: store.pg,
        embeddings: provider,
        dataDir: opts.dataDir,
        agentId: "ingest",
        log: (m) => console.log(m),
      }).catch((err) => console.warn(`[amh] ingesta automática: ${String(err)}`));
    }

    // Goteo de vectores (config.embedding.vectorize_*): records primero, raws
    // de a tandas. Corre DENTRO del hub porque PGlite admite un solo dueño y
    // así el progreso no requiere parar el servicio. Best-effort y sin
    // solaparse consigo mismo.
    const goteo = { busy: false };
    const tickGoteo = async () => {
      if (goteo.busy) return;
      goteo.busy = true;
      try {
        const cfg = (await getConfig(store.pg, "embedding")) as
          | (EmbeddingConfig & { vectorize_batch?: number })
          | null;
        const batch = cfg?.vectorize_batch ?? 50;
        if (batch <= 0 || cfg === null) return;
        const stats = await vectorStats(store.pg);
        if (stats.pending === 0) return;
        const r = await vectorizePending(store.pg, provider, {
          limit: batch,
          // Para el indicador vivo: "X de Y" de la tanda en curso.
          pendingBefore: stats.pending,
        });
        if (r.hechos.records + r.hechos.tracks + r.hechos.raws > 0) {
          console.log(
            `[amh] goteo: +${r.hechos.records} records, +${r.hechos.tracks} tracks, +${r.hechos.raws} raws · quedan ${r.restantes}`,
          );
        }
      } catch (err) {
        console.warn(`[amh] goteo de vectores: ${String(err)}`);
      } finally {
        goteo.busy = false;
      }
    };
    const primerIntervalo = (async () => {
      const cfg = (await getConfig(store.pg, "embedding")) as
        | (EmbeddingConfig & {
            vectorize_interval_ms?: number;
            vectorize_batch?: number;
          })
        | null;
      return {
        ms: cfg?.vectorize_interval_ms ?? 300_000,
        batch: cfg?.vectorize_batch ?? 50,
      };
    })();
    void primerIntervalo.then(({ ms, batch }) => {
      if (ms <= 0) {
        console.log(
          "· goteo de vectores desactivado (config.embedding.vectorize_interval_ms = 0)",
        );
        return;
      }
      // Arranca en el próximo tick (no al inicio: primero que el hub sirva).
      const timer = setInterval(() => void tickGoteo(), ms);
      timer.unref?.();
      // Con unidad legible: <1 min en segundos, si no en minutos (antes se
      // redondeaba a 0 y el mensaje mentía).
      const cada =
        ms < 60_000
          ? `${Math.round(ms / 1000)} s`
          : `${Math.round(ms / 60_000)} min`;
      console.log(
        `· goteo de vectores activo: hasta ${batch} cada ${cada} (config.embedding.vectorize_*)`,
      );
    });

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
  .command("install-service")
  .description(
    "Genera una unit systemd (de usuario, o de sistema con --system) para correr el hub como servicio",
  )
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option(
    "--system",
    "unit de SISTEMA (/etc/systemd/system, corre como servicio del host; requiere root)",
  )
  .option("--user-name <name>", "usuario del servicio (solo --system)", "amh")
  .option(
    "--group <name>",
    "grupo del servicio (solo --system; default: el mismo usuario)",
  )
  .option("--memory-max <size>", "MemoryMax de systemd (solo --system), p.ej. 512M")
  .option(
    "--health-port <n>",
    "agrega ExecStartPost con curl a /health en ese puerto",
  )
  .option(
    "--out <file>",
    "ruta del unit (default ~/.config/systemd/user/agent-memory-hub.service)",
  )
  .action(async (opts) => {
    const system = opts.system === true;
    const out =
      opts.out ??
      (system
        ? "/etc/systemd/system/agent-memory-hub.service"
        : path.join(
            os.homedir(),
            ".config",
            "systemd",
            "user",
            "agent-memory-hub.service",
          ));
    // El chequeo de root solo aplica a la ruta por defecto: con `--out` el
    // usuario escribe donde pueda (y mueve la unit él mismo).
    if (system && opts.out === undefined && process.getuid?.() !== 0) {
      console.error(
        "✗ --system escribe en /etc/systemd/system: corré con sudo, o generá la unit en un archivo con --out y movela vos.",
      );
      process.exit(1);
    }
    // El CLI ejecutable del paquete es dist/cli.js (bin `amh`). Se resuelve
    // relativo a este archivo para que la unit apunte a la instalación real.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(here, "..", "dist", "cli.js");
    if (!existsSync(cliPath)) {
      console.warn(
        `Aviso: no existe ${cliPath}; corré \`npm run build\` antes de activar la unit.`,
      );
    }
    const unit = buildServiceUnit({
      execPath: process.execPath,
      cliPath,
      dataDir: opts.dataDir,
      system,
      user: opts.userName,
      group: opts.group,
      memoryMax: opts.memoryMax,
      healthPort: opts.healthPort === undefined ? undefined : Number(opts.healthPort),
    });
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, unit, "utf8");
    console.log(`Unit generado en ${out}`);
    if (system) {
      const user = opts.userName as string;
      console.log("Antes de activarlo, el usuario del servicio necesita el data dir:");
      console.log(
        `  sudo useradd --system --home-dir ${opts.dataDir} --shell /usr/sbin/nologin ${user}  # si no existe`,
      );
      console.log(`  sudo install -d -o ${user} -g ${opts.group ?? user} -m 0750 ${opts.dataDir}`);
      console.log("Activá el servicio con:");
      console.log("  sudo systemctl daemon-reload");
      console.log("  sudo systemctl enable --now agent-memory-hub");
      console.log("  sudo systemctl status agent-memory-hub");
      console.log("  curl -fsS http://127.0.0.1:8787/health");
    } else {
      console.log("Activá el servicio con:");
      console.log("  systemctl --user daemon-reload");
      console.log("  systemctl --user enable --now agent-memory-hub");
    }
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
  .option(
    "--timeout-ms <n>",
    "timeout de la corrida en ms (0 = sin timeout; default: config.curator.timeout_ms)",
  )
  .action(async (opts) => {
    // `--timeout-ms` se valida ANTES de abrir el store: un valor inválido
    // no debe adquirir el lock ni depender de la config de providers
    // (review del cierre de la deuda: antes el process.exit(1) dentro del
    // try saltaba el finally y dejaba hub.lock atrás).
    const timeoutMs =
      opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : undefined;
    if (
      timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > CURATOR_MAX_TIMEOUT_MS)
    ) {
      console.error(
        `✗ --timeout-ms inválido: ${opts.timeoutMs}. Debe ser entero entre 0 y ${CURATOR_MAX_TIMEOUT_MS} (0 = sin timeout)`,
      );
      process.exitCode = 1;
      return;
    }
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
      const deps = await buildCuratorDeps(store.pg, provider, {
        tareas,
        dataDir: opts.dataDir,
      });
      // `--timeout-ms` sobreescribe el default de config para esta corrida.
      const { jobId, resumen } = await runCurator(deps, {
        tareas,
        batchSize: Number(opts.batchSize),
        timeoutMs,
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
  .option(
    "--no-migrate",
    "diagnóstico de solo lectura: no aplica migraciones pendientes",
  )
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
      if (pendientes.length > 0 && opts.migrate === false) {
        // `--no-migrate`: en producción el diagnóstico no debe escribir. Se
        // reporta y se corta acá: sin el schema las consultas de abajo
        // fallarían con errores confusos.
        console.error(`✗ Data dir: ${store.dataDir}`);
        console.error(
          `✗ Migraciones pendientes (${pendientes.length}): ${pendientes.join(", ")}`,
        );
        console.error(
          "  Corré `amh doctor` (sin --no-migrate) o `amh start` para aplicarlas.",
        );
        process.exitCode = 1;
        return;
      }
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

      const repo = PgMemoryRepository.fromStore(store.pg);
      const pendingRaws = await repo.countPendingRaws();
      console.log(
        pendingRaws > 0
          ? `· Raws pendientes de procesar por el curador: ${pendingRaws}`
          : "✓ Raws pendientes de procesar por el curador: 0",
      );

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

      // Modelo de embeddings cacheado. En un data dir aún no inicializado
      // (sin `amh init`) la config de embeddings puede faltar: no revienta,
      // reporta que falta correr init.
      const embedding = (await getConfig(store.pg, "embedding")) as
        | (EmbeddingConfig & { provider?: string; url?: string })
        | null;
      if (embedding?.provider === "http") {
        // Provider remoto: lo que importa es que el endpoint responda con la
        // dimensión correcta (un desajuste silencioso indexa basura).
        try {
          const t = Date.now();
          const vecs = await createEmbeddingProvider(embedding as never, opts.dataDir).embed(["diagnóstico"]);
          console.log(
            `✓ Embeddings por HTTP: ${embedding.url} (${embedding.model_id}, ${vecs[0].length}d, ${Date.now() - t} ms)`,
          );
        } catch (err) {
          console.error(
            `✗ Embeddings por HTTP: ${embedding.url} no responde bien (${String(err)})`,
          );
          process.exitCode = 1;
        }
      }
      const modelsDir = path.join(opts.dataDir, "models");
      const cacheado = existsSync(modelsDir) && readdirSync(modelsDir).length > 0;
      if (embedding === null) {
        console.warn(
          "· Config de embeddings ausente: corré `amh init` para sembrarla.",
        );
      } else if (embedding?.provider === "http") {
        // Sin caché local: el modelo vive en el servidor.
      } else if (cacheado) {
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
        api_key?: string;
      } | null;
      const decision = (await getConfig(store.pg, "decision")) as {
        url?: string;
        provider?: string;
        api_key?: string;
      } | null;
      const schedule = (await getConfig(store.pg, "schedule")) as {
        cron?: string;
        enabled?: boolean;
        narrative?: { cron?: string; enabled?: boolean };
      } | null;
      console.log(
        curator?.url
          ? `✓ Curador configurado: ${curator.url} (${curator.model ?? "sin modelo"}${curator.api_key ? ", con API key" : ""})`
          : "· Curador sin configurar (configuralo en /ui/config o `amh doctor`)",
      );
      console.log(
        decision?.url
          ? `✓ Decision provider configurado: ${decision.url} (${decision.provider ?? "?"}${decision.api_key ? ", con API key" : ""})`
          : "· Decision provider sin configurar (la curaduría de decisiones no correrá)",
      );
      console.log(
        schedule?.enabled
          ? `✓ Schedule del curador activo: ${schedule.cron}`
          : `· Schedule del curador desactivado (cron: ${schedule?.cron ?? "?"}) — activalo en /ui/config`,
      );
      console.log(
        schedule?.narrative?.enabled
          ? `✓ Schedule narrativo (tracks/profile) activo: ${schedule.narrative.cron}`
          : `· Schedule narrativo desactivado (cron: ${schedule?.narrative?.cron ?? "?"}) — activalo en /ui/config`,
      );
      // --- ingesta de transcripts + retención (config.ingest) ---
      try {
        const policy = await readIngestPolicy(store.pg);
        const st = await store.pg.query<{
          n: string;
          turns: string;
          last: Date | null;
        }>(
          `SELECT count(*)::text AS n, coalesce(sum(turns), 0)::text AS turns,
                  max(updated_at) AS last
           FROM ingest_state`,
        );
        const sources = detectSources(os.homedir(), policy.dirs);
        const nSources = sources.length;
        const ing = st.rows[0];
        if (!policy.enabled) {
          console.warn("· Ingesta de transcripts: desactivada (config.ingest.enabled=false)");
        } else {
          console.log(
            `✓ Ingesta de transcripts: ${nSources} fuente(s) · ventana ${policy.windowDays} días · ` +
              `${Number(ing.turns)} raws ingeridos` +
              (ing.last ? ` · última ${ing.last.toISOString()}` : " · nunca corrió"),
          );
          if (nSources === 0) {
            console.warn(
              "  ! No se detectó ningún harness. Apuntá su directorio: `amh config set ingest '{\"dirs\":[\"/ruta\"]}'`",
            );
          }
        }

        const arch = await store.pg.query<{ total: string; archived: string }>(
          `SELECT count(*)::text AS total,
                  count(*) FILTER (WHERE archived_at IS NOT NULL)::text AS archived
           FROM raw_entries`,
        );
        const dir = archiveDir(opts.dataDir, policy.archiveDir);
        let files = 0;
        let bytes = 0;
        try {
          for (const f of readdirSync(dir)) {
            if (!f.endsWith(".jsonl.gz")) continue;
            files += 1;
            bytes += statSync(path.join(dir, f)).size;
          }
        } catch {
          // Sin archivo todavía: normal.
        }
        const a = arch.rows[0];
        console.log(
          policy.retentionDays === 0
            ? "· Retención: desactivada (los raws no se archivan)"
            : `✓ Retención: ${policy.retentionDays} días · ` +
                `${Number(a.archived)} de ${Number(a.total)} raws archivados · ` +
                `${dir} (${files} archivos, ${(bytes / 1024 / 1024).toFixed(1)} MB)`,
        );
        if (Number(a.archived) > 0) {
          console.log(
            "  (el texto archivado se recupera con `amh raw restore <id>` o desde /ui/raw/<id>)",
          );
        }
      } catch (err) {
        console.warn(`· Ingesta/retención: no se pudo inspeccionar (${String(err)})`);
      }
    } finally {
      await store.close();
    }
  });

// Vectorización incremental: procesa una tanda de lo pendiente, en orden de
// prioridad (records → tracks → raws). Es el mismo motor que usa el goteo del
// hub y el que se puede correr a mano tras un `amh reindex --limit`.
program
  .command("vectorize")
  .description(
    "Vectoriza una tanda de pendientes (records primero, raws al final)",
  )
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option("--limit <n>", "cuántos vectores en esta tanda", "200")
  .option("--batch <n>", "tamaño de lote de embeddings", "8")
  .action(async (opts) => {
    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          `✗ ${err.message}\n  El goteo ya corre dentro del hub; si querés hacerlo a mano, paralo primero.`,
        );
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      const cfg = (await getConfig(store.pg, "embedding")) as EmbeddingConfig & {
        provider?: string;
        url?: string;
      };
      const before = await vectorStats(store.pg);
      if (before.pending === 0) {
        console.log("✓ No hay nada pendiente");
        return;
      }
      console.log(
        `· pendientes: ${before.records.pending} records · ${before.tracks.pending} tracks · ${before.raws.pending} raws`,
      );
      const provider = createEmbeddingProvider(cfg as never, opts.dataDir);
      const t0 = Date.now();
      const r = await vectorizePending(store.pg, provider, {
        limit: Number(opts.limit),
        batch: Number(opts.batch),
        log: (m) => console.log(m),
      });
      console.log(
        `✓ ${r.hechos.records} records · ${r.hechos.tracks} tracks · ${r.hechos.raws} raws en ${Math.round((Date.now() - t0) / 1000)}s · quedan ${r.restantes}`,
      );
    } finally {
      await store.close();
    }
  });

// Re-vectorización completa (cambio de modelo de embeddings). Ver
// `src/db/reindex.ts`: DDL de dimensión + re-embebido reanudable + sellado.
program
  .command("reindex")
  .description(
    "Re-vectoriza el hub con el modelo configurado (o el de --model) y sella el índice",
  )
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option(
    "--model <id>",
    "modelo de embeddings destino (default: config.embedding)",
  )
  .option("--batch <n>", "tamaño de lote (bajalo si falta memoria)", "8")
  .option(
    "--limit <n>",
    "máximo de filas por tabla en esta corrida (para cortar en tandas)",
  )
  .option("--dry-run", "solo reporta lo pendiente, no escribe nada")
  .action(async (opts) => {
    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          `✗ ${err.message}\n  Pará el hub antes de reindexar: sudo systemctl stop agent-memory-hub`,
        );
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      const actual = (await getConfig(store.pg, "embedding")) as
        | (EmbeddingConfig & { embedding_next?: { model_id: string; dim: number } })
        | null;
      // Prioridad: `--model` explícito > cambio aplazado desde la UI > el activo.
      const modelId =
        opts.model ?? actual?.embedding_next?.model_id ?? actual?.model_id;
      if (modelId === undefined) {
        console.error(
          "✗ No hay modelo de embeddings configurado: corré `amh init` o pasá --model",
        );
        process.exit(1);
      }
      const dim = EMBED_MODEL_DIMS[modelId];
      if (dim === undefined) {
        console.error(
          `✗ Modelo desconocido: ${modelId}. Conocidos: ${Object.keys(EMBED_MODEL_DIMS).join(", ")}`,
        );
        process.exit(1);
      }
      // Heredar la config del hub (provider/url/api_key): sin eso el provider
      // cae al modelo LOCAL aunque esté configurado el servidor HTTP. El
      // reindex era el único comando que armaba un objeto nuevo sólo con
      // model_id/dim; los demás pasan el `embedding` completo.
      const provider = createEmbeddingProvider(
        { ...(actual ?? {}), model_id: modelId, dim },
        opts.dataDir,
      );
      console.log(
        `· modelo destino: ${modelId} (${dim}d) · actual: ${actual?.model_id ?? "?"} (${actual?.dim ?? "?"}d)`,
      );
      const t0 = Date.now();
      const r = await reindexEmbeddings(store.pg, provider, {
        dryRun: opts.dryRun === true,
        batch: Number(opts.batch),
        limit: opts.limit === undefined ? undefined : Number(opts.limit),
        log: (m) => console.log(m),
      });
      const seg = (s: number) => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
      if (opts.dryRun === true) {
        console.log(
          `· pendientes: ${r.records.pendientes} records · ${r.raws.pendientes} raws · ${r.tracks.pendientes} tracks` +
            (r.dimensionChanged ? " · la dimensión CAMBIA (requiere DDL)" : ""),
        );
        console.log("  (dry-run: no se escribió nada)");
      } else {
        console.log(
          `✓ Reindexado en ${seg(Math.round((Date.now() - t0) / 1000))}: ` +
            `${r.records.hechos} records · ${r.raws.hechos} raws · ${r.tracks.hechos} tracks` +
            (r.indexesRecreated ? " · índices recreados" : ""),
        );
        if (r.raws.archivados > 0) {
          console.log(
            `  aviso: ${r.raws.archivados} raws archivados quedaron sin vector (su texto está en archive/; restaurá uno con 'amh raw restore <id>')`,
          );
        }
        if (actual?.embedding_next !== undefined) {
          // El cambio aplazado ya se aplicó: limpiarlo para que la UI no siga
          // mostrando "pendiente".
          const cfg = (await getConfig(store.pg, "embedding")) as Record<string, unknown>;
          const { embedding_next: _drop, ...resto } = cfg as {
            embedding_next?: unknown;
          } & Record<string, unknown>;
          await setConfig(store.pg, "embedding", resto);
          console.log("  cambio de modelo pendiente: aplicado y limpiado");
        }
        console.log("  arrancá el hub con: amh start");
      }
    } finally {
      await store.close();
    }
  });

// Backup / restore del data dir (gap #5 de docs/produccion.md). El snapshot
// lo produce PGlite (`dumpDataDir`) para que sea consistente; incluye la
// base, el archivo de raws y el modelo cacheado.
program
  .command("backup")
  .description(
    "Backup consistente del data dir (base + archivo de raws + modelo) a un .tar.gz",
  )
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .option(
    "--out <file>",
    "archivo de salida (default: ./amh-backup-<fecha>.tar.gz)",
  )
  .action(async (opts) => {
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const out =
      opts.out ??
      path.resolve(process.cwd(), `amh-backup-${stamp}.tar.gz`);
    let store;
    try {
      // Sin `migrate: false`: el backup lleva el schema al día (y así el
      // manifiesto dice qué migraciones tiene).
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          `✗ ${err.message}\n  Pará el servicio antes de respaldar: sudo systemctl stop agent-memory-hub`,
        );
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      const { createBackup } = await import("./db/backup.js");
      const manifest = await createBackup({
        dataDir: opts.dataDir,
        out,
        version: VERSION,
        store,
      });
      console.log(`✓ Backup en ${out}`);
      console.log(
        `  ${(manifest.bytes / 1024 / 1024).toFixed(1)} MB · ${manifest.counts.records} records · ` +
          `${manifest.counts.rawEntries} raws · ${manifest.migraciones.length} migraciones`,
      );
      console.log(`  manifiesto: ${out}.json (sha256 ${manifest.sha256.slice(0, 12)}…)`);
      console.log(
        "  incluye el modelo de embeddings cacheado; al restaurar se puede borrar y se re-descarga.",
      );
    } finally {
      await store.close();
    }
  });

program
  .command("restore")
  .description("Restaura un backup hecho con `amh backup` en un data dir")
  .requiredOption("--from <file>", "archivo .tar.gz del backup")
  .option("--data-dir <dir>", "directorio de datos destino", DEFAULT_DATA_DIR)
  .option(
    "--force",
    "si el data dir ya tiene contenido, lo mueve a <dir>.bak-<fecha> (no lo borra)",
  )
  .action(async (opts) => {
    try {
      const { restoreBackup } = await import("./db/backup.js");
      const report = await restoreBackup({
        from: opts.from,
        dataDir: opts.dataDir,
        force: opts.force === true,
      });
      console.log(`✓ Restaurado en ${report.dataDir}`);
      if (report.previousDir !== null) {
        console.log(`  el data dir anterior quedó en ${report.previousDir}`);
      }
      console.log(
        `  ${report.counts.records} records · ${report.counts.rawEntries} raws · ` +
          `${report.counts.reviewItems} review items · ${report.migraciones} migraciones`,
      );
      if (report.manifest !== null && report.manifest.version !== VERSION) {
        console.log(
          `  aviso: el backup es de la versión ${report.manifest.version} y este CLI es ${VERSION}.`,
        );
      }
      console.log("  arrancá el hub con: amh start");
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// Ingesta de transcripts de agentes (captura involuntaria sin hooks: el
// hub lee los .jsonl que el agente ya escribe). Hoy SOLO la fase de
// medición, que es de solo lectura: no abre el store ni escribe nada, así
// que se puede correr con el hub arriba.
program
  .command("ingest")
  .description(
    "Ingesta de transcripts de agentes: plan (sin escribir) o --backfill (escribe)",
  )
  .option("--data-dir <dir>", "directorio de datos (lo usa --backfill)", DEFAULT_DATA_DIR)
  .option(
    "--scan",
    "tabla detallada de qué hay en los transcripts (sin plan ni prompt)",
  )
  .option(
    "--dir <dirs...>",
    "directorios extra a ingestar (adapter genérico si no es de un harness conocido)",
  )
  .option(
    "--since <dias|fecha>",
    `ventana temporal: "90" (días) o fecha ISO (default ${DEFAULT_WINDOW_DAYS} días)`,
  )
  .option(
    "--cap <chars>",
    `cap por turno en caracteres (default ${DEFAULT_CAP_CHARS})`,
  )
  .option("--include-temp", "incluir directorios temporales del SO (default: no)")
  .option("--top <n>", "con --scan: mostrar solo los N orígenes más grandes", "0")
  .option(
    "--backfill",
    "escribe los turnos nuevos en la base (idempotente; requiere el hub parado)",
  )
  .option("--limit <n>", "con --backfill: máximo de raws a ingerir en esta corrida", "0")
  .option("--json", "salida JSON (para scripting)")
  .option("--yes", "no pedir confirmación (headless/CI)")
  .action(async (opts) => {
    const dirs = (opts.dir as string[] | undefined) ?? [];
    const capChars = Number(opts.cap ?? DEFAULT_CAP_CHARS);
    const top = Number(opts.top ?? 0);
    if (!Number.isInteger(top) || top < 0) {
      console.error(`✗ --top inválido: ${String(opts.top)}`);
      process.exitCode = 1;
      return;
    }

    // Ventana temporal: el ÚNICO filtro por defecto (los filtros por path
    // pierden historia real: un proyecto renombrado tiene un cwd que ya no
    // existe, y esa es justo la memoria que sirve).
    const parsed = parseSince(opts.since);
    if ("error" in parsed) {
      console.error(`✗ ${parsed.error}`);
      process.exitCode = 1;
      return;
    }
    const since = parsed.since;
    const windowDays = parsed.days;

    try {
      const scan = await scanTranscripts({
        dirs,
        capChars,
        since: since ?? undefined,
        includeTemp: Boolean(opts.includeTemp),
      });

      if (opts.scan) {
        if (opts.json) console.log(JSON.stringify(scan, null, 2));
        else console.log(formatScan(scan, top));
        return;
      }

      const missingCwd = scan.origins.filter(
        (o) => o.cwd !== "" && !dirExists(o.cwd),
      ).length;
      const plan = buildPlan(
        { scan, missingCwd },
        { windowDays, model: null, writable: false },
      );

      if (opts.json) {
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      if (opts.backfill) {
        if (!plan.hasSomething) {
          console.log("No hay nada para ingestar.");
          return;
        }
        if (!opts.yes) {
          const ok = await confirmPrompt(
            `\n¿Ingestar ${plan.turns} raws de ${plan.origins} proyectos? [a/N] `,
          );
          if (!ok) {
            console.error("Cancelado: no se escribió nada.");
            return;
          }
        }
        // La ingesta escribe en el data dir: el hub NO puede estar corriendo
        // (PGlite admite un solo dueño). Desde el dashboard no hay problema
        // porque corre dentro del proceso del hub.
        let store;
        try {
          store = await openStore(opts.dataDir);
        } catch (err) {
          if (err instanceof StoreLockedError) {
            console.error(
              "✗ El hub está corriendo con ese data dir.\n" +
                "  Usá el botón «Ingestar» de /ui/estado (recomendado), o paralo primero.",
            );
            process.exitCode = 1;
            return;
          }
          throw err;
        }
        try {
          await ensureDefaults(store.pg);
          const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
          const embeddings = createEmbeddingProvider(embedding, opts.dataDir);
          const limit = Number(opts.limit ?? 0);
          // `--dir` explícito manda; si no, los dirs persistidos en la
          // política (`config.ingest.dirs`) para harness desconocidos.
          const policy = await readIngestPolicy(store.pg);
          const sources = detectSources(
            os.homedir(),
            dirs.length > 0 ? dirs : policy.dirs,
          );
          const summary = await runBackfill(
            { pg: store.pg, embeddings, agentId: "ingest" },
            {
              sources,
              capChars,
              since: since ?? undefined,
              limit: Number.isInteger(limit) && limit > 0 ? limit : 0,
              skipPatterns: policy.skipPatterns,
              excludeOrigins: policy.excludeOrigins,
              includeOrigins: policy.includeOrigins,
              // Progreso visible durante la pasada (salvo --json: ahí la
              // salida tiene que ser parseable).
              ...(opts.json ? {} : { log: (m: string) => console.log(m) }),
            },
          );
          if (opts.json) {
            console.log(JSON.stringify(summary, null, 2));
          } else {
            console.log(
              `Ingesta: ${summary.ingested} raws nuevos · ${summary.duplicates} ya estaban · ` +
                `${summary.redacted} secretos redactados · ${summary.files} archivos` +
                (summary.errors > 0 ? ` · ${summary.errors} con error` : ""),
            );
          }
          // Retención con la misma pasada (tiering: el texto va al archivo).
          if (policy.retentionDays > 0) {
            const ret = await archiveOldRaws(store.pg as unknown as SqlExecutor, {
              dataDir: opts.dataDir,
              olderThanDays: policy.retentionDays,
              archiveDir: policy.archiveDir,
            });
            if (!opts.json && ret.archived > 0) {
              console.log(
                `Retención: ${ret.archived} raws archivados (recuperables con \`amh raw restore <id>\`)`,
              );
            }
          }
        } finally {
          await store.close();
        }
        return;
      }

      console.log(formatPlan(plan, { windowDays }));

      if (!plan.hasSomething) {
        console.log("\nNo hay nada para ingestar.");
        return;
      }
      // La escritura se habilita con `--backfill` (próximo paso).
    } catch (err) {
      console.error(`✗ ${String(err)}`);
      process.exitCode = 1;
    }
  });

// Capa raw: retención como TIERING (el texto se mueve a un archivo
// restaurable, no se borra) y restauración puntual.
const rawCmd = program
  .command("raw")
  .description("Capa raw: archivo por antigüedad y restauración del texto");

rawCmd
  .command("archive")
  .description(
    "Mueve el texto de los raws viejos a <data-dir>/archive (no borra nada)",
  )
  .option("--older-than <dias>", "antigüedad mínima en días", "180")
  .option("--dir <dir>", "directorio del archivo (otro disco/NAS)")
  .option("--dry-run", "contar sin escribir")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (opts) => {
    const days = Number(opts.olderThan);
    if (!Number.isInteger(days) || days < 1) {
      console.error(`✗ --older-than inválido: ${String(opts.olderThan)}`);
      process.exitCode = 1;
      return;
    }
    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          "✗ El hub está corriendo con ese data dir: la retención escribe en la base.\n" +
            "  Paralo primero (o programala con el curador, que corre dentro del hub).",
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    try {
      const r = await archiveOldRaws(store.pg as unknown as SqlExecutor, {
        dataDir: opts.dataDir,
        olderThanDays: days,
        archiveDir: typeof opts.dir === "string" ? opts.dir : null,
        dryRun: Boolean(opts.dryRun),
      });
      const dir = archiveDir(opts.dataDir, typeof opts.dir === "string" ? opts.dir : null);
      console.log(
        `${r.dryRun ? "Archivaría" : "Archivados"}: ${r.archived} raws ` +
          `en ${dir}` + (r.files.length > 0 ? ` (${r.files.join(", ")})` : ""),
      );
      if (!r.dryRun && r.archived > 0) {
        console.log(
          "El texto quedó en el archivo; `amh raw restore <id>` o /ui/raw/<id> lo repone.",
        );
      }
    } finally {
      await store.close();
    }
  });

rawCmd
  .command("restore <id>")
  .description("Repone el texto de un raw archivado (verifica el sha256)")
  .option("--dir <dir>", "directorio del archivo (otro disco/NAS)")
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (id: string, opts) => {
    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          "✗ El hub está corriendo: usá el botón «Recuperar» de /ui/raw/<id>.",
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    try {
      const embedding = (await getConfig(store.pg, "embedding")) as EmbeddingConfig;
      const provider = createEmbeddingProvider(embedding, opts.dataDir);
      const service = new MemoryService(
        PgMemoryRepository.fromStore(store.pg),
        provider,
        "cli",
      );
      const dir = archiveDir(
        opts.dataDir,
        typeof opts.dir === "string" ? opts.dir : null,
      );
      const { text } = await service.restoreArchivedRaw(id, dir);
      console.log(`✓ Restaurado (${text.length} chars). Re-vectorizado.`);
    } finally {
      await store.close();
    }
  });

// D2 (review residuals): la UI no expone la sección `server`, así que
// sin este comando un operador no podía habilitar su LLM privado
// (`server.probe_allowed_hosts`). Valida ANTES de persistir: si la
// config resultante es inválida, se revierte y sale con exit 1.
const configCmd = program
  .command("config")
  .description("Gestiona la config del hub (hoy: `set`)");

configCmd
  .command("set <key> <json>")
  .description(
    "Setea una sección de config fusionando el JSON sobre la actual (ej.: amh config set server '{\"probe_allowed_hosts\":[\"10.0.0.5\"]}')",
  )
  .option("--data-dir <dir>", "directorio de datos", DEFAULT_DATA_DIR)
  .action(async (key: string, json: string, opts) => {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      console.error(
        `✗ Sección desconocida: ${key}. Válidas: ${CONFIG_KEYS.join(", ")}`,
      );
      process.exit(1);
    }
    const configKey = key as (typeof CONFIG_KEYS)[number];

    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      console.error(`✗ El valor debe ser JSON válido: ${json}`);
      process.exit(1);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      console.error(`✗ El valor debe ser un objeto JSON (ej.: '{"port": 8787}')`);
      process.exit(1);
    }

    let store;
    try {
      store = await openStore(opts.dataDir);
    } catch (err) {
      if (err instanceof StoreLockedError) {
        console.error(
          `✗ ${err.message} — detené el hub (o apuntá --data-dir a otro dir) antes de cambiar la config.`,
        );
      } else {
        console.error(`✗ No se pudo abrir el data dir: ${String(err)}`);
      }
      process.exit(1);
    }
    try {
      await ensureDefaults(store.pg);
      const current = (await getConfig(store.pg, configKey)) ?? {};
      const merged = { ...(current as Record<string, unknown>), ...(value as Record<string, unknown>) };

      // Validación de la sección ANTES de persistir (falla temprano y
      // claro); `validateConfig` corre después como red de seguridad.
      // Un validador por clave, EXHAUSTIVO por tipo: agregar una clave a
      // CONFIG_KEYS sin validador no compila (antes era un ternario que caía
      // en validateServerValue para cualquier clave nueva: `config set ingest`
      // validaba la ingesta como si fuera `server` y siempre fallaba).
      const VALIDATORS: Record<ConfigKey, (v: unknown) => string[]> = {
        embedding: validateEmbeddingValue,
        curator: validateCuratorValue,
        decision: validateDecisionValue,
        schedule: validateScheduleValue,
        dedupe: validateDedupeValue,
        search: validateSearchValue,
        server: validateServerValue,
        ingest: validateIngestValue,
        auth: validateAuthValue,
      };
      const sectionErrors: string[] = VALIDATORS[configKey](merged);
      if (sectionErrors.length > 0) {
        console.error(`✗ Config inválida, no se guardó:`);
        for (const e of sectionErrors) console.error(`  - ${e}`);
        // D2-1: `return` (no process.exit) para que corra el finally y
        // PGlite cierre limpio — un exit adentro del try dejaba hub.lock
        // sucio con un pid muerto.
        process.exitCode = 1;
        return;
      }

      await setConfig(store.pg, configKey, merged);
      const full = await validateConfig(store.pg);
      if (!full.ok) {
        // Red de seguridad (checks cross-sección, identidad del índice):
        // revertimos para no dejar la config en un estado inválido.
        await setConfig(store.pg, configKey, current);
        console.error(`✗ Config inválida en conjunto, se revirtió:`);
        for (const e of full.errors) console.error(`  - ${e}`);
        process.exitCode = 1; // D2-1: idem, el finally cierra el store
        return;
      }
      console.log(`✓ config.${configKey} actualizada.`);
      console.log(
        "· Reiniciá el hub (amh start) para que el cambio surta efecto.",
      );
    } finally {
      await store.close();
    }
  });

program
  .command("memory-file")
  .description(
    "Escribe el bloque de reglas de uso de la memoria en AGENTS.md o CLAUDE.md (idempotente por marcadores)",
  )
  .option(
    "--harness <h>",
    "ag → AGENTS.md (pi, Codex); claude → CLAUDE.md (Claude Code)",
    "ag",
  )
  .option("--dir <path>", "directorio del proyecto", ".")
  .option(
    "--check",
    "no escribe; sale 1 si el archivo está desactualizado (para CI)",
  )
  .action(
    async (opts: { harness: string; dir: string; check?: boolean }) => {
      if (opts.harness !== "ag" && opts.harness !== "claude") {
        console.error(
          `✗ Harness desconocido: ${opts.harness}. Usá "ag" (AGENTS.md) o "claude" (CLAUDE.md).`,
        );
        process.exitCode = 1;
        return;
      }
      const fileName = opts.harness === "claude" ? "CLAUDE.md" : "AGENTS.md";
      const target = path.resolve(opts.dir, fileName);

      let existing = "";
      if (existsSync(target)) existing = await readFile(target, "utf8");
      const next = syncMemoryFile(existing);

      if (opts.check) {
        if (next !== existing) {
          console.error(
            `✗ ${target} está desactualizado. Corré \`amh memory-file --harness ${opts.harness}\`.`,
          );
          process.exitCode = 1;
        } else {
          console.log(`✓ ${target} sincronizado con el contrato del hub.`);
        }
        return;
      }

      await writeFile(target, next, "utf8");
      const harnessName =
        opts.harness === "claude" ? "Claude Code" : "AGENTS.md";
      console.log(`✓ Reglas de memoria (${harnessName}) escritas en ${target}.`);
      console.log(
        "· El agente las lee al arrancar; renová con el mismo comando si cambia el contrato.",
      );
    },
  );

program.parseAsync().catch((err) => {
  console.error(err);
  process.exit(1);
});