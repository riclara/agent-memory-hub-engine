// H9 hermético: configuración de modelos + horario desde /ui/config y
// recarga en caliente del schedule. Sin red (fetch stubbeado) y con el
// provider de embeddings fake.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import {
  bindAllowlists,
  ensureDefaults,
  getConfig,
  setConfig,
  validateConfig,
} from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import {
  HttpDecisionProvider,
  OpenAICompatibleLLM,
  TypeSafeDecisionProvider,
  chatCompletionsUrl,
  createDecisionProvider,
  startScheduler,
  type ScheduleConfig,
} from "../src/curator/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

// DNS hermético (P1-2): los hostnames resuelven a una IP pública ficticia.
// Sin esto, `assertProbeUrl` haría lookup real (prohibido en tests).
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

let dataDir: string;
let store: Store;
let settings: SettingsService;
let app: ReturnType<typeof createUiApp>;

function req(urlPath: string, init?: RequestInit): Promise<Response> {
  return app.fetch(new Request(`http://localhost${urlPath}`, init));
}

const CSRF_RE = /name="csrf" value="([^"]+)"/;

/** Token CSRF de la app (se embebe en el GET de /ui/config). */
async function csrfOf(
  application: ReturnType<typeof createUiApp> = app,
  host?: string,
): Promise<string> {
  const res = await application.fetch(
    new Request("http://localhost/ui/config", {
      headers: host ? { Host: host } : undefined,
    }),
  );
  const m = CSRF_RE.exec(await res.text());
  if (!m) throw new Error("token CSRF no encontrado en /ui/config");
  return m[1];
}

async function post(
  urlPath: string,
  fields: Record<string, string>,
): Promise<Response> {
  const body = new URLSearchParams({ ...fields, csrf: await csrfOf() });
  return req(urlPath, { method: "POST", body });
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h9-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  settings = new SettingsService(store.pg);
  const service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
  );
  app = createUiApp(service, { token: null, settings });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("H9: vista /ui/config", () => {
  it("renderiza los formularios con la config actual", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://127.0.0.1:11434/v1/chat/completions",
      model: "qwen-35b",
      timeout_ms: 5000,
      api_key: "sk-secreto",
    });
    const res = await req("/ui/config");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/ui/config/curator"');
    // Decisiones tiene su propia pestaña: una sección, un Guardar.
    const decisiones = await (await req("/ui/config?tab=decisiones")).text();
    expect(decisiones).toContain('action="/ui/config/decision"');
    // El horario vive en su propia pestaña (una sección por página).
    const horario = await (await req("/ui/config?tab=horario")).text();
    expect(horario).toContain('action="/ui/config/schedule"');
    expect(html).toContain("qwen-35b");
    expect(html).toContain("5000");
    expect(html).toContain("fake-model");
    // La API key NUNCA se re-renderiza.
    expect(html).not.toContain("sk-secreto");
    expect(html).toContain("guardada: dejar vacío para conservar");
  });

  it("sin SettingsService la ruta no existe (UI v1 intacta)", async () => {
    const service = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      new FakeEmbeddingProvider("fake-model", 384),
    );
    const v1 = createUiApp(service, { token: null });
    const res = await v1.fetch(new Request("http://localhost/ui/config"));
    expect(res.status).toBe(404);
  });
});

describe("H9: guardar modelos del curador", () => {
  it("POST válido persiste y redirige con flash", async () => {
    const res = await post("/ui/config/curator", {
      url: "https://api.deepseek.com/v1/chat/completions",
      model: "deepseek-chat",
      api_key: "sk-nueva",
      timeout_ms: "60000",
    });
    expect(res.status).toBe(303);
    // El redirect conserva la pestaña para no perder el contexto.
    expect(res.headers.get("location")).toBe("/ui/config?saved=curator&tab=curador");

    const cfg = (await getConfig(store.pg, "curator")) as Record<string, unknown>;
    expect(cfg.url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(cfg.model).toBe("deepseek-chat");
    expect(cfg.timeout_ms).toBe(60000);
    expect(cfg.api_key).toBe("sk-nueva");
    // El snapshot no expone la key, solo hasApiKey.
    expect((await settings.snapshot()).curator.hasApiKey).toBe(true);
  });

  it("api_key vacía conserva la guardada; clear_api_key la borra", async () => {
    await post("/ui/config/curator", {
      url: "",
      model: "",
      api_key: "sk-vieja",
      timeout_ms: "0",
    });
    await post("/ui/config/curator", {
      url: "",
      model: "",
      api_key: "",
      timeout_ms: "0",
    });
    let cfg = (await getConfig(store.pg, "curator")) as Record<string, unknown>;
    expect(cfg.api_key).toBe("sk-vieja");

    await post("/ui/config/curator", {
      url: "",
      model: "",
      clear_api_key: "1",
      timeout_ms: "0",
    });
    cfg = (await getConfig(store.pg, "curator")) as Record<string, unknown>;
    expect(cfg.api_key).toBe("");
  });

  it("timeout inválido → 400, no persiste y muestra el error", async () => {
    const before = await getConfig(store.pg, "curator");
    const res = await post("/ui/config/curator", {
      url: "",
      model: "",
      timeout_ms: "99999999999",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("timeout_ms");
    expect(await getConfig(store.pg, "curator")).toEqual(before);
  });

  it("URL inválida → 400", async () => {
    const res = await post("/ui/config/curator", {
      url: "ftp://no-es-http",
      model: "x",
      timeout_ms: "0",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("http(s)");
  });

  it("URL sin modelo → 400", async () => {
    const res = await post("/ui/config/curator", {
      url: "http://localhost:1234/v1/chat/completions",
      model: "",
      timeout_ms: "0",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("model");
  });
});

describe("H9: guardar decision provider", () => {
  it("persiste provider, url, umbrales y api key", async () => {
    const res = await post("/ui/config/decision", {
      provider: "jev",
      url: "http://127.0.0.1:8000/decide",
      high: "0.8",
      low: "0.4",
      api_key: "sk-jev",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "decision")) as Record<string, unknown>;
    expect(cfg.thresholds).toEqual({ high: 0.8, low: 0.4 });
    expect(cfg.api_key).toBe("sk-jev");
    expect((await validateConfig(store.pg)).ok).toBe(true);
  });

  it("acepta umbrales decimales (step=any en el form)", async () => {
    const html = await (await req("/ui/config?tab=decisiones")).text();
    expect(html).toContain('name="high"');
    expect(html).toContain('step="any"');

    const res = await post("/ui/config/decision", {
      provider: "jev",
      url: "",
      high: "0.85",
      low: "0.45",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "decision")) as Record<string, unknown>;
    expect(cfg.thresholds).toEqual({ high: 0.85, low: 0.45 });
  });

  it("tolera coma decimal (0,8 / 0,4)", async () => {
    const res = await post("/ui/config/decision", {
      provider: "jev",
      url: "",
      high: "0,8",
      low: "0,4",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "decision")) as Record<string, unknown>;
    expect(cfg.thresholds).toEqual({ high: 0.8, low: 0.4 });
  });

  it("umbrales invertidos → 400 y no persiste", async () => {
    const res = await post("/ui/config/decision", {
      provider: "jev",
      url: "",
      high: "0.4",
      low: "0.6",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("low");
  });
});

describe("H9: guardar horario del curador", () => {
  it("persiste cron + enabled y muestra las próximas corridas", async () => {
    const res = await post("/ui/config/schedule", {
      cron: "*/15 * * * *",
      enabled: "1",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "schedule")) as Record<string, unknown>;
    // El horario principal se guarda; el narrativo (default de ensureDefaults)
    // se conserva intacto: son dos forms independientes.
    expect(cfg).toEqual({
      cron: "*/15 * * * *",
      enabled: true,
      narrative: { cron: "0 4 * * *", enabled: false },
    });

    // El flash vive en la pestaña del horario.
    const html = await (await req("/ui/config?saved=schedule&tab=horario")).text();
    expect(html).toContain("Horario del curador guardado");
    expect(html).toContain("Próximas corridas");
  });

  it("desmarcar el checkbox desactiva el schedule", async () => {
    await setConfig(store.pg, "schedule", { cron: "0 3 * * *", enabled: true });
    const res = await post("/ui/config/schedule", { cron: "0 3 * * *" });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "schedule")) as Record<string, unknown>;
    expect(cfg.enabled).toBe(false);
  });

  it("cron inválido → 400, no persiste", async () => {
    const before = await getConfig(store.pg, "schedule");
    const res = await post("/ui/config/schedule", {
      cron: "0 25 * * *",
      enabled: "1",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("cron");
    expect(await getConfig(store.pg, "schedule")).toEqual(before);
  });
});

describe("H9: schedule dinámico (sin reiniciar)", () => {
  it("re-lee la config en cada tick: activar/desactivar/cambiar cron", async () => {
    let cfg: ScheduleConfig = { cron: "0 3 * * *", enabled: false };
    let now = new Date(2026, 0, 5, 2, 59, 0);
    let runs = 0;
    const scheduler = startScheduler({
      getSchedule: async () => cfg,
      now: () => now,
      onError: () => {},
      run: async () => {
        runs += 1;
      },
    });

    await scheduler.tick(); // desactivado
    expect(runs).toBe(0);

    cfg = { cron: "0 3 * * *", enabled: true };
    now = new Date(2026, 0, 5, 3, 0, 5);
    await scheduler.tick(); // 03:00 → corre
    expect(runs).toBe(1);

    await scheduler.tick(); // mismo minuto → no repite
    expect(runs).toBe(1);

    // Cambio de horario en caliente (como lo haría /ui/config).
    cfg = { cron: "30 4 * * *", enabled: true };
    now = new Date(2026, 0, 5, 4, 30, 1);
    await scheduler.tick();
    expect(runs).toBe(2);

    // Desactivar en caliente.
    cfg = { cron: "30 4 * * *", enabled: false };
    now = new Date(2026, 0, 6, 4, 30, 1);
    await scheduler.tick();
    expect(runs).toBe(2);

    scheduler.stop();
  });

  it("config inválida desactiva el schedule y no tumba el proceso", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const scheduler = startScheduler({
      getSchedule: async () => ({ cron: "no-es-cron", enabled: true }),
      now: () => new Date(2026, 0, 5, 3, 0, 0),
      onError: (err) => errors.push(err),
      run: async () => {
        runs += 1;
      },
    });
    await scheduler.tick();
    expect(runs).toBe(0);
    expect(errors.length).toBe(1);
    scheduler.stop();
  });
});

describe("H9: API key en los providers", () => {
  it("OpenAICompatibleLLM envía Authorization: Bearer", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "profile nuevo" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const llm = new OpenAICompatibleLLM(
      "http://llm.local/v1/chat/completions",
      "deepseek-chat",
      "sk-llm",
    );
    const out = await llm.refreshProfile(null, []);
    expect(out).toBe("profile nuevo");

    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk-llm",
    );
  });

  it("sin api_key no envía el header", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const llm = new OpenAICompatibleLLM("http://llm.local/v1", "m");
    await llm.refreshProfile(null, []);
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("HttpDecisionProvider envía Authorization: Bearer", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ yes: true, confidence: 0.9 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const dp = new HttpDecisionProvider("http://jev.local", "jev", "sk-jev");
    const d = await dp.decide({ kind: "duplicate", a: "a", b: "b" });
    expect(d.yes).toBe(true);
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk-jev",
    );
  });
});

describe("H9: CSRF", () => {
  it("POST con Origin ajeno → 403 (allowlist del bind)", async () => {
    const service = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      new FakeEmbeddingProvider("fake-model", 384),
    );
    const guarded = createUiApp(service, {
      token: null,
      settings,
      allowedHosts: ["localhost:8787"],
      allowedOrigins: ["http://localhost:8787"],
    });
    const res = await guarded.fetch(
      new Request("http://localhost/ui/config/schedule", {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Origin: "http://evil.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ cron: "* * * * *", enabled: "1" }),
      }),
    );
    expect(res.status).toBe(403);
  });
});

describe("H9-fix: Origin (proxy/túnel/hostname)", () => {
  function guardedApp() {
    const service = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      new FakeEmbeddingProvider("fake-model", 384),
    );
    return createUiApp(service, {
      token: null,
      settings,
      allowedHosts: ["localhost:8787"],
      allowedOrigins: ["http://localhost:8787"],
    });
  }

  async function postGuarded(
    origin: string,
    opts: { withCsrf?: boolean } = {},
  ): Promise<Response> {
    const guarded = guardedApp();
    const token = await csrfOf(guarded, "localhost:8787");
    return guarded.fetch(
      new Request("http://localhost:8787/ui/config/schedule", {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Origin: origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          cron: "0 3 * * *",
          enabled: "1",
          csrf: opts.withCsrf === false ? "" : token,
        }),
      }),
    );
  }

  it("same-origin con otro esquema (https del proxy local) → pasa", async () => {
    expect((await postGuarded("https://localhost:8787")).status).toBe(303);
  });

  it("loopback con otro puerto (SSH -L / port-forward) → pasa", async () => {
    expect((await postGuarded("http://localhost:9999")).status).toBe(303);
    expect((await postGuarded("http://127.0.0.1:9000")).status).toBe(303);
  });

  it("Origin: null (iframe sandbox/webview) + CSRF válido → pasa", async () => {
    expect((await postGuarded("null")).status).toBe(303);
  });

  it("Origin: null sin token CSRF → 403 (no abre CSRF)", async () => {
    const res = await postGuarded("null", { withCsrf: false });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("CSRF");
  });

  it("dominio remoto sigue bloqueado y el error dice qué Origin llegó", async () => {
    const res = await postGuarded("https://evil.example");
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("https://evil.example");
    expect(body).toContain("allowed_origins");
  });

  it("allowed_origins/allowed_hosts extra se suman a la allowlist", () => {
    const a = bindAllowlists("127.0.0.1", 8787, {
      allowedHosts: ["hub.example.com"],
      allowedOrigins: ["https://hub.example.com"],
    });
    expect(a.allowedHosts).toContain("hub.example.com");
    expect(a.allowedOrigins).toContain("https://hub.example.com");
    // Se normaliza (sin path ni slash final).
    const b = bindAllowlists("127.0.0.1", 8787, {
      allowedOrigins: ["https://hub.example.com/"],
    });
    expect(b.allowedOrigins).toContain("https://hub.example.com");
    // Wildcard: sin chequeo implícito, pero respeta las listas extra.
    const w = bindAllowlists("0.0.0.0", 8787, {
      allowedOrigins: ["https://hub.example.com"],
    });
    expect(w.allowedOrigins).toEqual(["https://hub.example.com"]);
  });

  it("validateConfig acepta listas extra válidas y rechaza inválidas", async () => {
    const server = (await getConfig(store.pg, "server")) as Record<string, unknown>;

    await setConfig(store.pg, "server", {
      ...server,
      allowed_origins: ["https://hub.example.com"],
      allowed_hosts: ["hub.example.com"],
      probe_allowed_hosts: ["10.0.0.5"],
    });
    expect((await validateConfig(store.pg)).ok).toBe(true);

    await setConfig(store.pg, "server", {
      ...server,
      allowed_origins: ["no-es-url"],
    });
    const bad = await validateConfig(store.pg);
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes("allowed_origins"))).toBe(true);

    // P1-2: probe_allowed_hosts se valida como lista de strings no vacíos.
    await setConfig(store.pg, "server", {
      ...server,
      probe_allowed_hosts: [""],
    });
    const badProbe = await validateConfig(store.pg);
    expect(badProbe.ok).toBe(false);
    expect(
      badProbe.errors.some((e) => e.includes("probe_allowed_hosts")),
    ).toBe(true);
  });

  it("R7: probe_allowed_hosts rechaza rangos bloqueados", async () => {
    // N2 (review residuals): aserciones propias, fuera del test de listas
    // extra, para atribución de fallos.
    const server = (await getConfig(store.pg, "server")) as Record<
      string,
      unknown
    >;
    // Los rangos SIEMPRE bloqueados no se pueden allowlistar; la
    // validación los rechaza temprano (el guard también los bloquea en
    // probe-time, con o sin allowlist).
    for (const blocked of [
      ["169.254.169.254"],
      ["100.100.100.200"],
      ["100.64.0.5"],
      ["fe80::1"],
      ["fd00:ec2::254"],
      ["fd00:0ec2:0:0:0:0:0:254"], // N1: forma expandida
      ["::ffff:169.254.169.254"],
    ]) {
      await setConfig(store.pg, "server", {
        ...server,
        probe_allowed_hosts: blocked,
      });
      const badRange = await validateConfig(store.pg);
      expect(badRange.ok).toBe(false);
      expect(
        badRange.errors.some((e) => e.includes("probe_allowed_hosts")),
      ).toBe(true);
    }
    // Privados y hostnames legítimos siguen aceptados.
    await setConfig(store.pg, "server", {
      ...server,
      probe_allowed_hosts: ["10.0.0.5", "192.168.1.10", "mi-llm.local"],
    });
    expect((await validateConfig(store.pg)).ok).toBe(true);
  });
});

describe("H9: probar conexión de providers", () => {
  it("LLM OK: request mínima y flash con latencia", async () => {
    await post("/ui/config/curator", {
      url: "http://llm.local/v1/chat/completions",
      model: "modelo-x",
      timeout_ms: "0",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const res = await post("/ui/config/curator/test", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("LLM OK");
    expect(html).toContain("modelo-x");
  });

  it("LLM con HTTP 401 muestra el status en el flash", async () => {
    await post("/ui/config/curator", {
      url: "http://llm.local/v1/chat/completions",
      model: "m",
      timeout_ms: "0",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unauthorized", { status: 401 })),
    );
    const res = await post("/ui/config/curator/test", {});
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("HTTP 401");
  });

  it("legacy (provider custom) OK con {yes, confidence}", async () => {
    await post("/ui/config/decision", {
      provider: "custom",
      url: "http://custom.local/decide",
      high: "0.9",
      low: "0.5",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ yes: false, confidence: 0.1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const res = await post("/ui/config/decision/test", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Decision provider OK");
    expect(html).toContain("confidence=0.1");
  });

  it("legacy con shape inválido → error claro", async () => {
    await post("/ui/config/decision", {
      provider: "custom",
      url: "http://custom.local/decide",
      high: "0.9",
      low: "0.5",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const res = await post("/ui/config/decision/test", {});
    expect(await res.text()).toContain("confianza inválida");
  });

  it("TypeSafe/Jev real: probe manda model/state/questions y lee answers", async () => {
    await post("/ui/config/decision", {
      provider: "jev",
      url: "https://api.typesafe.ai",
      model: "jev-latest",
      high: "0.9",
      low: "0.5",
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: "jev-1.14.0",
          answers: {
            duplicate: { type: "noul", noul: 0.93 },
            action: {
              type: "choice",
              choice: "merge",
              confidence: 0.9,
              probabilities: { merge: 0.9, store: 0.1 },
            },
          },
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await post("/ui/config/decision/test", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Decision provider OK");
    expect(html).toContain("yes=true");
    expect(html).toContain("action=merge");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    const body = JSON.parse(String(init.body)) as {
      model: string;
      state: unknown;
      questions: Record<string, { type: string }>;
    };
    expect(body.model).toBe("jev-latest");
    expect(body.questions.duplicate.type).toBe("noul");
    expect(body.questions.action.type).toBe("choice");
  });

  it("probar sin URL guardada → 400 con instrucción", async () => {
    const res = await post("/ui/config/curator/test", {});
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Ingresá la URL");
  });

  it("el probe no persiste cambios en config", async () => {
    await post("/ui/config/curator", {
      url: "http://llm.local/v1/chat/completions",
      model: "m",
      timeout_ms: "0",
      api_key: "sk-x",
    });
    const before = await getConfig(store.pg, "curator");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    await post("/ui/config/curator/test", {});
    expect(await getConfig(store.pg, "curator")).toEqual(before);
  });
});

describe("H9: adaptadores reales (LiteLLM + TypeSafe)", () => {
  it("chatCompletionsUrl normaliza base, /v1 y endpoint completo", () => {
    expect(chatCompletionsUrl("http://localhost:4000")).toBe(
      "http://localhost:4000/v1/chat/completions",
    );
    expect(chatCompletionsUrl("http://localhost:4000/")).toBe(
      "http://localhost:4000/v1/chat/completions",
    );
    expect(chatCompletionsUrl("https://openrouter.ai/api/v1")).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
    expect(
      chatCompletionsUrl("http://localhost:4000/v1/chat/completions"),
    ).toBe("http://localhost:4000/v1/chat/completions");
    // Ruta custom: no se adivina.
    expect(chatCompletionsUrl("http://host/custom/chat")).toBe(
      "http://host/custom/chat",
    );
  });

  it("OpenAICompatibleLLM con URL base postea al endpoint normalizado", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const llm = new OpenAICompatibleLLM("http://localhost:4000", "pico-agent");
    await llm.refreshProfile(null, []);
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:4000/v1/chat/completions");
  });

  it("createDecisionProvider elige TypeSafe para jev/typesafe y legacy para otros", () => {
    expect(
      createDecisionProvider({ provider: "jev", url: "http://x", model: "jev-latest" }),
    ).toBeInstanceOf(TypeSafeDecisionProvider);
    expect(
      createDecisionProvider({ provider: "typesafe", url: "http://x" }),
    ).toBeInstanceOf(TypeSafeDecisionProvider);
    expect(
      createDecisionProvider({ provider: "custom", url: "http://x" }),
    ).toBeInstanceOf(HttpDecisionProvider);
  });

  it("TypeSafe.type mapea choice/confidence a RecordType", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          answers: {
            type: {
              type: "choice",
              choice: "decision",
              confidence: 0.97,
              probabilities: { decision: 0.97, fact: 0.03 },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const dp = new TypeSafeDecisionProvider("https://x/v1/systemone", "jev-latest");
    const d = await dp.decide({ kind: "type", text: "decidimos usar PGlite" });
    expect(d).toMatchObject({ yes: true, type: "decision", confidence: 0.97 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://x/v1/systemone");
    const body = JSON.parse(String(init.body)) as {
      questions: { type: { type: string; criteria: Record<string, string> } };
    };
    expect(body.questions.type.type).toBe("choice");
    expect(body.questions.type.criteria).toHaveProperty("fact");
  });

  it("TypeSafe con respuesta sin answers → curator_unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const dp = new TypeSafeDecisionProvider("https://x/v1/systemone", "jev-latest");
    await expect(
      dp.decide({ kind: "duplicate", a: "a", b: "a" }),
    ).rejects.toMatchObject({ code: "curator_unavailable" });
  });
});

describe("H9: descubrir modelos del LLM (dropdown)", () => {
  it("lista modelos del endpoint con la URL/key del formulario (sin guardar)", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "pico-agent" }, { id: "deepseek" }, { id: "agent-balanced" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await post("/ui/config/curator/models", {
      url: "http://localhost:4000",
      model: "",
      timeout_ms: "0",
      api_key: "sk-tipada",
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<select name="model">');
    expect(html).toContain("pico-agent");
    expect(html).toContain("deepseek");
    expect(html).toContain("agent-balanced");
    // La key no se re-renderiza.
    expect(html).not.toContain("sk-tipada");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://localhost:4000/v1/models");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk-tipada",
    );
    // No se persistió nada al listar.
    const cfg = (await getConfig(store.pg, "curator")) as Record<string, unknown>;
    expect(cfg.url).toBe("");
  });

  it("guarda con el modelo elegido y conserva la key del draft", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // Descubrir con key tipeada → devuelve draft y select.
    const first = await post("/ui/config/curator/models", {
      url: "http://localhost:4000",
      model: "",
      timeout_ms: "0",
      api_key: "sk-draft",
    });
    const html = await first.text();
    const draft = /name="draft" value="([^"]+)"/.exec(html)?.[1];
    expect(draft).toBeTruthy();

    // Guardar desde la página del dropdown: la key va en el draft, no en el form.
    const save = await post("/ui/config/curator", {
      url: "http://localhost:4000",
      model: "m2",
      timeout_ms: "0",
      draft: draft ?? "",
    });
    expect(save.status).toBe(303);
    const cfg = (await getConfig(store.pg, "curator")) as Record<string, unknown>;
    expect(cfg.model).toBe("m2");
    expect(cfg.api_key).toBe("sk-draft");
  });

  it("HTTP 401 al listar → 400 con detalle y sin dropdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unauthorized", { status: 401 })),
    );
    const res = await post("/ui/config/curator/models", {
      url: "http://localhost:4000",
      api_key: "sk-mala",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("HTTP 401");
    expect(html).not.toContain('<select name="model">');
  });

  it("probar conexión usa la URL tipeada aunque no esté guardada", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await post("/ui/config/curator/test", {
      url: "http://localhost:4000",
      model: "pico-agent",
      timeout_ms: "0",
      api_key: "sk-tipeada",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("LLM OK");
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:4000/v1/chat/completions");
  });

  it("modelsUrl deriva /v1/models de base, /v1 y endpoint completo", async () => {
    const { modelsUrl } = await import("../src/settings/index.js");
    expect(modelsUrl("http://localhost:4000")).toBe(
      "http://localhost:4000/v1/models",
    );
    expect(modelsUrl("https://openrouter.ai/api/v1")).toBe(
      "https://openrouter.ai/api/v1/models",
    );
    expect(
      modelsUrl("http://localhost:4000/v1/chat/completions"),
    ).toBe("http://localhost:4000/v1/models");
  });
});

describe("H9-fix: draft de API key (P1-1 + P2-5)", () => {
  const DRAFT_RE = /name="draft" value="([^"]+)"/;
  // Loopback: el guard SSRF (P1-2) resuelve/sin DNS para 127.0.0.1.
  const URL_X = "http://127.0.0.1:9";

  it("P1-1: la key tipeada en Probar pisa la del draft y se persiste", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith("/models")
        ? new Response(JSON.stringify({ data: [{ id: "m1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response(
            JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
    );
    vi.stubGlobal("fetch", fetchMock);

    // 1) Ver modelos con key tipeada K1 → draft D1.
    const first = await post("/ui/config/curator/models", {
      url: URL_X,
      model: "",
      timeout_ms: "0",
      api_key: "K1!secreto",
    });
    expect(first.status).toBe(200);
    const d1 = DRAFT_RE.exec(await first.text())?.[1];
    expect(d1).toBeTruthy();

    // 2) Probar con el draft D1 y una key nueva tipeada K2 → hidden D2 ≠ D1.
    const second = await post("/ui/config/curator/test", {
      url: URL_X,
      model: "m1",
      draft: d1 ?? "",
      api_key: "K2!secreto",
    });
    expect(second.status).toBe(200);
    const html2 = await second.text();
    const d2 = DRAFT_RE.exec(html2)?.[1];
    expect(d2).toBeTruthy();
    expect(d2).not.toBe(d1);
    // La key tipeada nunca se re-renderiza en el HTML.
    expect(html2).not.toContain("K2!secreto");

    // 3) Guardar desde el draft D2 → persiste K2 (no la K1 del draft viejo).
    const save = await post("/ui/config/curator", {
      url: URL_X,
      model: "m1",
      timeout_ms: "0",
      draft: d2 ?? "",
    });
    expect(save.status).toBe(303);
    const cfg = (await getConfig(store.pg, "curator")) as Record<
      string,
      unknown
    >;
    expect(cfg.api_key).toBe("K2!secreto");
  });

  it("P2-5: el draft sobrevive al error de validación al guardar", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ data: [{ id: "m1" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const first = await post("/ui/config/curator/models", {
      url: URL_X,
      model: "",
      timeout_ms: "0",
      api_key: "K1!secreto",
    });
    const d1 = DRAFT_RE.exec(await first.text())?.[1];
    expect(d1).toBeTruthy();

    // timeout_ms=-5 → 400 y el hidden draft debe seguir presente.
    const res = await post("/ui/config/curator", {
      url: URL_X,
      model: "m1",
      timeout_ms: "-5",
      draft: d1 ?? "",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    const hidden = DRAFT_RE.exec(html)?.[1];
    expect(hidden).toBe(d1);
    // La key tampoco se re-renderiza en la página de error.
    expect(html).not.toContain("K1!secreto");
  });

  it("P2-5: el draft sobrevive si 'Ver modelos' falla", async () => {
    // 1) models OK con K1 → draft d1.
    const okFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "m1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", okFetch);
    const first = await post("/ui/config/curator/models", {
      url: URL_X,
      model: "",
      timeout_ms: "0",
      api_key: "K1!secreto",
    });
    const d1 = DRAFT_RE.exec(await first.text())?.[1];
    expect(d1).toBeTruthy();

    // 2) 'Ver modelos' con fetch que falla 500 → 400 y el hidden draft
    //    debe seguir siendo d1 (regresión de F1: los 2 caminos de error
    //    de /ui/config/curator/models deben propagar el draft).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    const res = await post("/ui/config/curator/models", {
      url: URL_X,
      draft: d1 ?? "",
    });
    expect(res.status).toBe(400);
    const hidden = DRAFT_RE.exec(await res.text())?.[1];
    expect(hidden).toBe(d1);
  });

  it("R5: el draft sobrevive al catch de validación de 'Ver modelos'", async () => {
    // Regresión del CAMINO catch (ToolError de validación) del handler
    // /ui/config/curator/models: la política P1-2 (URL ajena a la guardada
    // sin key tipeada) lanza ANTES de listar; el 400 debe llevar el hidden
    // draft. (El test F1 cubre el camino `!lookup.result.ok`.)
    await setConfig(store.pg, "curator", {
      url: URL_X,
      model: "m",
      timeout_ms: 0,
      api_key: "saved",
    });
    const okFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "m1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", okFetch);
    const first = await post("/ui/config/curator/models", {
      url: URL_X,
      model: "",
      timeout_ms: "0",
      api_key: "K1!secreto",
    });
    const d1 = DRAFT_RE.exec(await first.text())?.[1];
    expect(d1).toBeTruthy();

    // URL ajena a la guardada y sin key tipeada → validation antes de fetch.
    const fetchMock = vi.fn(async () => new Response("boom"));
    vi.stubGlobal("fetch", fetchMock);
    const res = await post("/ui/config/curator/models", {
      url: "http://evil.local",
      draft: d1 ?? "",
    });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    const html = await res.text();
    expect(html).toContain("API key explícitamente");
    const hidden = DRAFT_RE.exec(html)?.[1];
    expect(hidden).toBe(d1);
  });
});

describe("H9-fix: Cache-Control no-store (P2-4)", () => {
  it("las páginas HTML llevan Cache-Control: no-store", async () => {
    // HTML server-rendered con token CSRF: nada de esto debe ser cacheable.
    for (const p of ["/ui", "/ui/records", "/ui/config"]) {
      const res = await req(p);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
});

describe("H9-fix: key/URL + guard SSRF (P1-2)", () => {
  it("P1-2: la key guardada no se manda a otra URL; la URL guardada sí", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://llm.local/v1/chat/completions",
      model: "m",
      timeout_ms: 0,
      api_key: "saved",
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    // URL ajena a la guardada y sin key tipeada → 400, fetch NO llamado.
    const evil = await post("/ui/config/curator/test", {
      url: "http://evil.local",
      model: "m",
    });
    expect(evil.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    // La URL guardada sin key → 200 y manda la key guardada.
    const ok = await post("/ui/config/curator/test", {
      url: "http://llm.local/v1/chat/completions",
      model: "m",
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("LLM OK");
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer saved",
    );
  });

  it("P1-2: un 302 con Location a metadata no se sigue", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://127.0.0.1:9/v1/chat/completions",
      model: "m",
      timeout_ms: 0,
    });
    const fetchMock = vi.fn(async () =>
      new Response("", {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await post("/ui/config/curator/test", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("LLM OK");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("B1: la URL guardada de metadata no se probea (fetch NO llamado)", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://169.254.169.254/v1/chat/completions",
      model: "m",
      timeout_ms: 0,
      api_key: "saved",
    });
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const res = await post("/ui/config/curator/test", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("LLM OK");
    expect(html).toContain("destino");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("B1: URL privada sin probe_allowed_hosts se rechaza; con allowlist se permite", async () => {
    await setConfig(store.pg, "curator", {
      url: "http://10.0.0.5/v1/chat/completions",
      model: "m",
      timeout_ms: 0,
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const blocked = await post("/ui/config/curator/test", {});
    expect(await blocked.text()).toContain("destino");
    expect(fetchMock).not.toHaveBeenCalled();

    const server = (await getConfig(store.pg, "server")) as Record<
      string,
      unknown
    >;
    await setConfig(store.pg, "server", {
      ...server,
      probe_allowed_hosts: ["10.0.0.5"],
    });
    const allowed = await post("/ui/config/curator/test", {});
    expect(await allowed.text()).toContain("LLM OK");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("B2: decision/test a URL privada se rechaza sin fetch", async () => {
    await setConfig(store.pg, "decision", {
      provider: "jev",
      url: "http://10.0.0.5/v1/systemone",
      model: "jev-latest",
      thresholds: { high: 0.9, low: 0.5 },
    });
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const res = await post("/ui/config/decision/test", {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await res.text()).toContain("destino");
  });
});

// --- H10: política de ingesta/retención desde /ui/config -----------------

describe("H9: /ui/config — ingesta y retención", () => {
  it("renderiza el formulario con los valores actuales", async () => {
    // La ingesta tiene su propia pestaña.
    const html = await (await req("/ui/config?tab=ingesta")).text();
    expect(html).toContain("Ingesta y retención");
    expect(html).toContain('action="/ui/config/ingest"');
    expect(html).toContain('name="window_days"');
    expect(html).toContain('name="retention_days"');
    expect(html).toContain('name="archive_dir"');
    expect(html).toContain('name="dirs"');
    // Defaults sembrados por ensureDefaults.
    expect(html).toContain("captura activa");
    expect(html).toContain("ventana 90 días");
  });

  it("guarda una política válida y persiste", async () => {
    const res = await post("/ui/config/ingest", {
      enabled: "1",
      window_days: "30",
      retention_days: "365",
      cap_chars: "4000",
      archive_dir: "/mnt/nas/amh",
      dirs: "/ruta/uno\n/ruta/dos",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "ingest")) as Record<string, unknown>;
    expect(cfg).toMatchObject({
      enabled: true,
      window_days: 30,
      retention_days: 365,
      cap_chars: 4000,
      archive_dir: "/mnt/nas/amh",
      dirs: ["/ruta/uno", "/ruta/dos"],
    });
    const v = await validateConfig(store.pg);
    expect(v.ok, v.errors.join("; ")).toBe(true);
  });

  it("desactivar la captura persiste enabled=false", async () => {
    // Sin el checkbox en el POST → false.
    const res = await post("/ui/config/ingest", {
      window_days: "90",
      retention_days: "180",
      cap_chars: "6000",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "ingest")) as Record<string, unknown>;
    expect(cfg.enabled).toBe(false);
    // retention_days=0 es válido (nunca archivar).
    await post("/ui/config/ingest", {
      window_days: "90",
      retention_days: "0",
      cap_chars: "6000",
    });
    const cfg2 = (await getConfig(store.pg, "ingest")) as Record<string, unknown>;
    expect(cfg2.retention_days).toBe(0);
  });

  it("valores inválidos → 400 y NO persiste", async () => {
    const antes = await getConfig(store.pg, "ingest");
    const res = await post("/ui/config/ingest", {
      window_days: "-5",
      retention_days: "180",
      cap_chars: "6000",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("window_days");
    expect(await getConfig(store.pg, "ingest")).toEqual(antes);
  });

  it("exige CSRF", async () => {
    const res = await req("/ui/config/ingest", {
      method: "POST",
      body: new URLSearchParams({ csrf: "malo", window_days: "90" }),
    });
    expect(res.status).toBe(403);
  });
});
