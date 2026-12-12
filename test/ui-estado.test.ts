// Dashboard de puesta en marcha (`/ui/estado`).
//
// El CLI sirve a un operador; el que instala la app necesita el dashboard:
// qué falta, cuál es el siguiente paso y qué comando copiar. Además el
// dashboard muestra cosas que ningún comando puede saber (si un agente se
// conectó al MCP, si el modelo está cacheado).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, type UiAppOptions } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import type { IngestPlan } from "../src/ingest/index.js";
import {
  beginIngestProgress,
  endIngestProgress,
  getIngestProgress,
  resetIngestProgress,
} from "../src/ingest/progress.js";
import {
  beginVectorizeTick,
  endVectorizeTick,
  resetVectorProgress,
} from "../src/memory/vector-progress.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  // El progreso de ingesta/vectorización son singletons de proceso: cada
  // test arranca limpio (los fake de `estado.*` los manejan como los reales).
  resetIngestProgress();
  resetVectorProgress();
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-estado-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
  );
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

const PLAN: IngestPlan = {
  sources: [
    {
      adapterId: "pi",
      label: "pi",
      dir: "/home/u/.pi/agent/sessions",
      explicit: false,
      files: 12,
      filesWithTurns: 11,
      turns: 340,
      chars: 900_000,
      cappedChars: 700_000,
      firstTs: null,
      lastTs: null,
      skippedByWindow: 5,
      secrets: {},
      origins: [],
    },
  ],
  origins: 7,
  turns: 340,
  kbCapped: 684,
  kbRaw: 879,
  firstTs: null,
  lastTs: null,
  windowDays: 90,
  excludedTemp: { origins: 1, turns: 3, cappedChars: 1024 },
  secretHits: 2,
  secrets: { "env-assign": 2 },
  filesWithoutTurns: 1,
  filesScanned: 12,
  batches: 17,
  missingCwdOrigins: 0,
  warnings: ["1 de 12 archivos no aportaron turnos: vacíos o con un formato que cambió."],
  hasSomething: true,
  writable: false,
};

const PLAN_WRITABLE: IngestPlan = { ...PLAN, writable: true };

function makeApp(opts: {
  mcp?: { everConnected: boolean; activeSessions: number; lastActivity: number | null };
  planFn?: () => Promise<IngestPlan>;
  hasToken?: boolean;
  hasTokenFn?: () => boolean | Promise<boolean>;
  withEstado?: boolean;
  token?: string | null;
} = {}) {
  const planFn = opts.planFn ?? (async () => PLAN);
  const options: UiAppOptions = {
    token: opts.token ?? null,
    settings: new SettingsService(store.pg),
  };
  if (opts.withEstado !== false) {
    options.estado = {
      dataDir,
      version: "0.2.1",
      bind: {
        host: "127.0.0.1",
        port: 8787,
        hasToken: opts.hasTokenFn ?? Boolean(opts.hasToken),
      },
      model: { id: "fake-model", cached: true },
      migrationsApplied: 7,
      mcpStats: () =>
        opts.mcp ?? { everConnected: false, activeSessions: 0, lastActivity: null },
      plan: planFn,
    };
  }
  return createUiApp(service, options);
}

const get = (app: ReturnType<typeof createUiApp>, p: string) =>
  app.fetch(new Request(`http://localhost${p}`));

describe("sin datos de estado → la UI v1 queda igual", () => {
  it("/ui/estado responde 404 y el home no muestra el banner", async () => {
    const app = makeApp({ withEstado: false });
    expect((await get(app, "/ui/estado")).status).toBe(404);
    const html = await (await get(app, "/ui")).text();
    expect(html).not.toContain("Ver la puesta en marcha");
  });
});

describe("estado: hub recién instalado", () => {
  it("muestra el plan de pasos con los pendientes y el siguiente paso", async () => {
    const html = await (await get(makeApp(), "/ui/estado")).text();

    expect(html).toContain("Estado y puesta en marcha");
    // Paso 1 listo (modelo cacheado + migraciones aplicadas).
    expect(html).toContain("1. Hub y modelo de embeddings");
    // Sin agentes conectados: paso 3 pendiente y es el "siguiente".
    expect(html).toContain('href="#paso-3"');
    expect(html).toContain("nunca — ningún cliente MCP hizo");
    // Sin proveedores: el curador es OPCIONAL, no pendiente.
    expect(html).toContain("2. Modelos del curador (opcional)");
    expect(html).toContain(">opcional</span>");
    // Hub vacío → primera memoria pendiente.
    expect(html).toContain("4. Primera memoria");
  });

  it("los snippets usan el host y puerto reales, y no exponen el token", async () => {
    const html = await (
      await get(makeApp({ hasToken: true }), "/ui/estado")
    ).text();

    expect(html).toContain("http://127.0.0.1:8787/mcp");
    expect(html).toContain("pi mcp add amh --url http://127.0.0.1:8787/mcp");
    expect(html).toContain("--bearer-token-env-var AMH_TOKEN");
    expect(html).toContain("claude mcp add --transport http amh");
    // El valor del token nunca se renderiza, y el aviso explica de dónde
    // sacarlo: token maestro o tokens por agente de /ui/config?tab=acceso.
    expect(html).toContain("config.server.token");
    expect(html).toContain("/ui/config?tab=acceso");
    expect(html).not.toMatch(/Authorization: Bearer [A-Za-z0-9_-]{16,}/);
  });

  it("hasToken como función se relee por request (alta/baja de tokens sin reiniciar)", async () => {
    let hayToken = false;
    const app = makeApp({ hasTokenFn: () => hayToken });

    // Sin token: los snippets van sin bearer y sin el hint.
    const antes = await (await get(app, "/ui/estado")).text();
    expect(antes).not.toContain("--bearer-token-env-var");
    expect(antes).not.toContain("El endpoint exige un bearer token");

    // El token se da de alta desde /ui/config → Acceso: la siguiente carga
    // de /ui/estado debe reflejarlo SIN reiniciar el hub.
    hayToken = true;
    const despues = await (await get(app, "/ui/estado")).text();
    expect(despues).toContain("--bearer-token-env-var AMH_TOKEN");
    expect(despues).toContain("El endpoint exige un bearer token");
  });

  it("el paso 3 incluye las reglas de uso + el comando memory-file", async () => {
    const html = await (await get(makeApp(), "/ui/estado")).text();
    // La guía va después de los snippets de conexión (paso 3).
    expect(html).toContain("Reglas de uso para el agente");
    expect(html).toContain("amh memory-file --harness ag");
    // El bloque mostrado es el mismo generador que el MCP `instructions`.
    expect(html).toContain("long-term memory hub");
    // Explica el matiz de pi (solo muestra la 1ª línea → AGENTS.md es lo
    // confiable) y que las reglas viajan por el MCP instructions.
    expect(html).toContain("pi solo muestra la primera línea");
    expect(html).toContain("instructions");
  });

  it("un bind wildcard no se propone como host de conexión", async () => {
    const app = createUiApp(service, {
      token: "t",
      settings: new SettingsService(store.pg),
      estado: {
        dataDir,
        version: "0.2.1",
        bind: { host: "0.0.0.0", port: 9000, hasToken: true },
        model: { id: "fake-model", cached: true },
        migrationsApplied: 7,
        mcpStats: () => ({ everConnected: false, activeSessions: 0, lastActivity: null }),
        plan: async () => PLAN,
      },
    });
    // Con token, /ui exige auth: se pasa por query.
    const html = await (
      await app.fetch(new Request("http://localhost/ui/estado?token=t"))
    ).text();
    expect(html).toContain("http://127.0.0.1:9000/mcp");
    expect(html).not.toContain("http://0.0.0.0:9000/mcp");
  });
});

describe("estado: hub con memoria y agente conectado", () => {
  it("marca listos los pasos 3 y 4, y muestra los contadores", async () => {
    await service.remember({ texto: "usamos pglite", tipo: "decision" });
    const app = makeApp({
      mcp: { everConnected: true, activeSessions: 2, lastActivity: Date.now() },
    });
    const html = await (await get(app, "/ui/estado")).text();

    expect(html).toContain("2 sesión(es) activa(s)");
    expect(html).toContain('id="paso-3" data-status="done"');
    expect(html).toContain('id="paso-4" data-status="done"');
    expect(html).toContain(">1</dd>");
    // El siguiente paso ya no es conectar el agente.
    expect(html).not.toContain('href="#paso-3"');
  });

  it("el home avisa cuando el hub está vacío (y deja de hacerlo con memoria)", async () => {
    const vacio = await (await get(makeApp(), "/ui")).text();
    expect(vacio).toContain("El hub está vacío");
    expect(vacio).toContain('href="/ui/estado"');

    await service.remember({ texto: "algo", tipo: "fact" });
    const conMemoria = await (await get(makeApp(), "/ui")).text();
    expect(conMemoria).not.toContain("El hub está vacío");
  });
});

describe("estado: medición de transcripts", () => {
  it("sin ?scan=1 no mide (la página no recorre el disco)", async () => {
    const planFn = vi.fn(async () => PLAN);
    const html = await (await get(makeApp({ planFn }), "/ui/estado")).text();
    expect(planFn).not.toHaveBeenCalled();
    expect(html).toContain("Medir ahora");
  });

  it("con ?scan=1 mide y muestra fuentes, números y advertencias", async () => {
    const planFn = vi.fn(async () => PLAN);
    const html = await (
      await get(makeApp({ planFn }), "/ui/estado?scan=1")
    ).text();
    expect(planFn).toHaveBeenCalledTimes(1);
    expect(html).toContain("pi");
    expect(html).toContain(">340</td>");
    expect(html).toContain("684 KB");
    expect(html).toContain("proyectos");
    expect(html).toContain(">7</span>");
    expect(html).toContain("1 de 12 archivos no aportaron turnos");
    // Sin la ingesta cableada, el plan se muestra pero avisa que no escribe.
    expect(html).toContain("sin escritura");
    expect(html).toContain("amh start");
  });
});

describe("estado: auth", () => {
  it("con token configurado exige credencial", async () => {
    const app = makeApp({ token: "s3cr3t" });
    expect((await get(app, "/ui/estado")).status).toBe(401);
    const ok = await app.fetch(
      new Request("http://localhost/ui/estado?token=s3cr3t"),
    );
    expect(ok.status).toBe(200);
  });
});

describe("estado: ingesta desde el dashboard", () => {
  function makeWritable(
    ingest: (o: { dryRun: boolean }) => Promise<{
      files: number; turns: number; ingested: number; duplicates: number;
      redacted: number; errors: number; dryRun: boolean;
    }>,
    vectorState?: () => Promise<{ pending: number; intervalMs: number }>,
  ) {
    return createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: {
        ...(vectorState === undefined ? {} : { vectorState }),
        dataDir,
        version: "0.2.1",
        bind: { host: "127.0.0.1", port: 8787, hasToken: false },
        model: { id: "fake-model", cached: true },
        migrationsApplied: 8,
        mcpStats: () => ({ everConnected: false, activeSessions: 0, lastActivity: null }),
        plan: async () => PLAN_WRITABLE,
        ingest,
      },
    });
  }

  const CSRF = /name="csrf" value="([^"]+)"/;

  async function token(app: ReturnType<typeof createUiApp>): Promise<string> {
    const html = await (await app.fetch(new Request("http://localhost/ui/estado?scan=1"))).text();
    const m = CSRF.exec(html);
    if (!m) throw new Error("sin csrf ni form de ingesta");
    return m[1];
  }

  it("con ingest disponible muestra el formulario y NO dice 'no disponible'", async () => {
    const app = makeWritable(async () => ({
      files: 1, turns: 2, ingested: 2, duplicates: 0, redacted: 0, errors: 0, dryRun: false,
    }));
    const html = await (await app.fetch(new Request("http://localhost/ui/estado?scan=1"))).text();
    expect(html).toContain('action="/ui/estado/ingest"');
    expect(html).toContain("Ingestar 340 raws");
    expect(html).not.toContain("no disponible aún");
  });

  it("POST sin CSRF → 403 (no escribe)", async () => {
    let called = false;
    const app = makeWritable(async () => {
      called = true;
      return { files: 0, turns: 0, ingested: 0, duplicates: 0, redacted: 0, errors: 0, dryRun: false };
    });
    const res = await app.fetch(
      new Request("http://localhost/ui/estado/ingest", {
        method: "POST",
        body: new URLSearchParams({ csrf: "malo", dry_run: "1" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(called).toBe(false);
  });

  it("POST con CSRF ingesta y muestra el resumen", async () => {
    const calls: boolean[] = [];
    const app = makeWritable(async ({ dryRun }) => {
      calls.push(dryRun);
      return { files: 3, turns: 12, ingested: dryRun ? 12 : 10, duplicates: 2, redacted: 1, errors: 0, dryRun };
    });
    const csrf = await token(app);
    const res = await app.fetch(
      new Request("http://localhost/ui/estado/ingest", {
        method: "POST",
        body: new URLSearchParams({ csrf, dry_run: "1" }),
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(calls).toEqual([true]); // respeta dry_run
    expect(html).toContain("Conteo: 12 raws");
    expect(html).toContain("2 ya estaban");
    expect(html).toContain("1 secretos redactados");
  });

  it("la ingesta real corre en segundo plano: lanza al instante y el banner reporta el fallo", async () => {
    // Antes el POST era síncrono y una ingesta de horas colgaba el request
    // sin señal. Ahora: respuesta inmediata + banner con el error.
    const app = makeWritable(async () => {
      // Simula lo que hace runBackfill: publicar el progreso y cerrarlo
      // con el error (el wrapper real hace begin/try/catch-end/rethrow).
      beginIngestProgress(1);
      endIngestProgress("index_meta no matchea");
      throw new Error("index_meta no matchea");
    });
    const csrf = await token(app);
    const res = await app.fetch(
      new Request("http://localhost/ui/estado/ingest", {
        method: "POST",
        body: new URLSearchParams({ csrf }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Ingesta lanzada");
    // El catch del servidor deja el error en el progreso (runBackfill real
    // lo haría vía endIngestProgress(err); acá el fake lanza antes).
    await vi.waitFor(() => {
      expect(getIngestProgress().error).toContain("index_meta no matchea");
    });
    const html = await (
      await app.fetch(new Request("http://localhost/ui/estado"))
    ).text();
    expect(html).toContain("La última ingesta falló");
    expect(html).toContain("index_meta no matchea");
  });

  it("mientras hay ingesta activa: banner con polling y segundo POST rechazado", async () => {
    let resuelve!: () => void;
    const gate = new Promise<void>((ok) => {
      resuelve = ok;
    });
    const app = makeWritable(async () => {
      beginIngestProgress(1);
      await gate;
      endIngestProgress();
      return { files: 1, turns: 4, ingested: 4, duplicates: 0, redacted: 0, errors: 0, dryRun: false };
    });
    const csrf = await token(app);
    const post = () =>
      app.fetch(
        new Request("http://localhost/ui/estado/ingest", {
          method: "POST",
          body: new URLSearchParams({ csrf }),
        }),
      );
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Ingesta lanzada");
    // Banner activo en el dashboard, con polling (se refresca solo).
    const html = await (
      await app.fetch(new Request("http://localhost/ui/estado"))
    ).text();
    expect(html).toContain("Ingesta en curso");
    expect(html).toContain('hx-get="/ui/estado/ingesta"');
    expect(html).toContain('hx-trigger="every 5s"');
    // Una segunda pasada en paralelo se rechaza (el progreso es de proceso).
    const res2 = await post();
    expect(res2.status).toBe(400);
    expect(await res2.text()).toContain("Ya hay una ingesta en curso");
    // Al terminar, el fragmento de polling viene SIN el atributo (se corta).
    resuelve();
    await vi.waitFor(() => {
      expect(getIngestProgress().active).toBe(false);
    });
    const frag = await (
      await app.fetch(new Request("http://localhost/ui/estado/ingesta"))
    ).text();
    expect(frag).not.toContain("every 5s");
    expect(frag).not.toContain("Ingesta en curso");
  });
});

describe("estado: banner del goteo de vectores", () => {
  const base = {
    dataDir,
    version: "0.2.1",
    bind: { host: "127.0.0.1", port: 8787, hasToken: false },
    model: { id: "fake-model", cached: true },
    migrationsApplied: 8,
    mcpStats: () => ({ everConnected: false, activeSessions: 0, lastActivity: null }),
    plan: async () => PLAN_WRITABLE,
  };

  it("pendientes y sin tanda activa: «Indexación pendiente» con polling", async () => {
    const app = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: { ...base, vectorState: async () => ({ pending: 1234, intervalMs: 300_000 }) },
    });
    const html = await (await app.fetch(new Request("http://localhost/ui/estado"))).text();
    expect(html).toContain("Indexación pendiente");
    expect(html).toContain("1234");
    // El contador se mantiene vivo (polling) para atrapar la próxima tanda.
    expect(html).toContain('hx-trigger="every 5s"');
  });

  it("tanda en curso: «Vectorizando (goteo)» con X de Y", async () => {
    beginVectorizeTick(50);
    const app = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: { ...base, vectorState: async () => ({ pending: 30, intervalMs: 300_000 }) },
    });
    const html = await (await app.fetch(new Request("http://localhost/ui/estado"))).text();
    expect(html).toContain("Vectorizando (goteo)");
    expect(html).toContain("de 50");
    endVectorizeTick();
  });

  it("goteo desactivado con pendientes: avisa que nada se vectoriza solo", async () => {
    const app = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: { ...base, vectorState: async () => ({ pending: 7, intervalMs: 0 }) },
    });
    const html = await (await app.fetch(new Request("http://localhost/ui/estado"))).text();
    expect(html).toContain("DESACTIVADO");
  });

  it("nada pendiente y sin tanda: el bloque queda vacío y sin polling", async () => {
    const app = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: { ...base, vectorState: async () => ({ pending: 0, intervalMs: 300_000 }) },
    });
    const html = await (await app.fetch(new Request("http://localhost/ui/estado"))).text();
    expect(html).toContain('<div id="amh-ingesta"></div>');
    expect(html).not.toContain("Indexación pendiente");
    expect(html).not.toContain("Vectorizando");
  });
});

describe("estado: el paso 5 refleja la disponibilidad real, no el scan", () => {
  function appConIngesta(opts: { turns: number; lastAt?: Date | null }) {
    return createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: {
        dataDir,
        version: "0.2.1",
        bind: { host: "127.0.0.1", port: 8787, hasToken: false },
        model: { id: "fake-model", cached: true },
        migrationsApplied: 9,
        mcpStats: () => ({ everConnected: true, activeSessions: 1, lastActivity: Date.now() }),
        plan: async () => PLAN,
        ingestStats: async () => ({ turns: opts.turns, lastAt: opts.lastAt ?? null }),
        ingest: async () => ({
          files: 1, turns: 1, ingested: 1, duplicates: 0, redacted: 0, errors: 0, dryRun: false,
        }),
      },
    });
  }

  it("sin escanear (?scan ausente) el paso 5 está PENDIENTE, no bloqueado", async () => {
    const html = await (await get(appConIngesta({ turns: 0 }), "/ui/estado")).text();
    expect(html).toContain('id="paso-5" data-status="todo"');
    expect(html).not.toContain('id="paso-5" data-status="blocked"');
    // Y dice que es automática, no que falte implementarla.
    expect(html).not.toContain("no disponible aún");
    expect(html).toContain("Corre <strong>sola</strong>");
    expect(html).toContain("raws ingeridos");
    expect(html).toContain(">0</span>");
  });

  it("con raws ingeridos el paso 5 está LISTO y muestra la última pasada", async () => {
    const lastAt = new Date("2026-12-08T19:21:00Z");
    const html = await (await get(appConIngesta({ turns: 340, lastAt }), "/ui/estado")).text();
    expect(html).toContain('id="paso-5" data-status="done"');
    expect(html).toContain("raws ingeridos");
    expect(html).toContain(">340</span>");
    expect(html).toContain("2026");
  });

  it("el banner del siguiente paso apunta a la captura cuando todo lo demás está listo", async () => {
    await service.remember({ texto: "algo", tipo: "fact" });
    const html = await (await get(appConIngesta({ turns: 0 }), "/ui/estado")).text();
    // Pasos 1 (modelo), 3 (MCP) y 4 (memoria) listos; el 5 pendiente.
    expect(html).toContain('href="#paso-5"');
  });

  it("si el hub no tiene la ingesta cableada, el paso 5 queda bloqueado", async () => {
    const app = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
      estado: {
        dataDir,
        version: "0.2.1",
        bind: { host: "127.0.0.1", port: 8787, hasToken: false },
        model: { id: "fake-model", cached: true },
        migrationsApplied: 9,
        mcpStats: () => ({ everConnected: false, activeSessions: 0, lastActivity: null }),
        plan: async () => PLAN,
      },
    });
    const html = await (await get(app, "/ui/estado")).text();
    expect(html).toContain('id="paso-5" data-status="blocked"');
  });
});
