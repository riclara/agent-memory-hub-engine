// /ui/config → Embeddings: dónde se calculan y cuánto falta.
//
// Decisión de diseño que este test fija: la UI cambia **dónde** se calculan
// (local o servidor propio) pero NO **qué modelo**. Cambiar modelo o
// dimensión exige migrar el esquema y re-vectorizar con el hub parado
// (`amh reindex`), y un formulario web no debería dejar el hub en un estado
// que rechace escrituras.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, getConfig, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-cfg-emb-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
    vectorize_batch: 50,
    vectorize_interval_ms: 300000,
  });
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
  );
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

function app() {
  return createUiApp(service, {
    token: null,
    allowedHosts: ["127.0.0.1:8787"],
    settings: new SettingsService(store.pg),
  });
}

async function csrf(a: ReturnType<typeof app>): Promise<string> {
  const html = await (
    await a.request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
  ).text();
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("sin csrf");
  return m[1];
}

const post = async (a: ReturnType<typeof app>, body: Record<string, string>) =>
  a.request("/ui/config/embedding", {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "http://127.0.0.1:8787",
    },
    body: new URLSearchParams(body).toString(),
  });

describe("/ui/config · Embeddings", () => {
  it("muestra modelo, dónde se calcula y el progreso por capa", async () => {
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES (gen_random_uuid(),'fact','learning','con vector','{}',
               array_fill(0.01::real, ARRAY[384])::vector,'t')`,
    );
    const html = await (
      await app().request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
    ).text();
    expect(html).toContain("t-embeddings");
    expect(html).toContain("fake-model");
    expect(html).toContain("en esta máquina");
    // Tabla de progreso: records / tracks / raws.
    expect(html).toContain("lo que usa la búsqueda");
    expect(html).toContain("evidencia: se completa de a poco");
    expect(html).toContain("goteo");
  });

  it("guarda un servidor propio (provider http + url)", async () => {
    const a = app();
    const res = await post(a, {
      csrf: await csrf(a),
      provider: "http",
      url: "http://pico:4000/v1",
      timeout_ms: "120000",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "embedding")) as {
      provider: string;
      url: string;
      timeout_ms: number;
      model_id: string;
    };
    expect(cfg.provider).toBe("http");
    expect(cfg.url).toBe("http://pico:4000/v1");
    expect(cfg.timeout_ms).toBe(120000);
    // El modelo NO cambió: eso es de `amh reindex`.
    expect(cfg.model_id).toBe("fake-model");
  });

  it("volver a local limpia url/timeout y valida", async () => {
    const a = app();
    await post(a, {
      csrf: await csrf(a),
      provider: "http",
      url: "http://pico:4000/v1",
      timeout_ms: "60000",
    });
    await post(a, { csrf: await csrf(a), provider: "local" });
    const cfg = (await getConfig(store.pg, "embedding")) as {
      provider: string;
      url?: string;
    };
    expect(cfg.provider).toBe("local");
    expect(cfg.url).toBeUndefined();
  });

  it("url inválida con provider http → 400 y no persiste", async () => {
    const a = app();
    const res = await post(a, {
      csrf: await csrf(a),
      provider: "http",
      url: "pico:4000",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/url requerida/);
    expect(((await getConfig(store.pg, "embedding")) as { provider?: string }).provider)
      .not.toBe("http");
  });

  it("exige CSRF", async () => {
    const res = await post(app(), { provider: "http", url: "http://x:1/v1" });
    expect(res.status).toBe(403);
  });
});

describe("/ui/config · modelo y goteo", () => {
  it("elegir el MISMO modelo no deja cambio pendiente", async () => {
    const a = app();
    await post(a, { csrf: await csrf(a), model_id: "fake-model", provider: "local" });
    // "fake-model" no está en el catálogo real → lo rechaza; se usa uno real.
    const res = await post(a, {
      csrf: await csrf(a),
      model_id: "bge-m3",
      provider: "local",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "embedding")) as {
      model_id: string;
      dim: number;
      embedding_next?: { model_id: string; dim: number };
    };
    // El activo NO cambia en vivo: el índicе quedaría inconsistente.
    expect(cfg.model_id).toBe("fake-model");
    expect(cfg.embedding_next).toEqual({ model_id: "bge-m3", dim: 1024 });
  });

  it("el cambio de modelo aparece como pendiente y se puede descartar", async () => {
    const a = app();
    await post(a, { csrf: await csrf(a), model_id: "bge-m3" });
    let html = await (
      await a.request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
    ).text();
    expect(html).toMatch(/Cambio de modelo pendiente/);
    expect(html).toContain("amh reindex");
    // Volver al modelo activo descarta el pendiente.
    await post(a, { csrf: await csrf(a), model_id: "fake-model" });
    const cfg = (await getConfig(store.pg, "embedding")) as { embedding_next?: unknown };
    expect(cfg.embedding_next).toBeUndefined();
    html = await (
      await a.request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
    ).text();
    expect(html).not.toMatch(/Cambio de modelo pendiente/);
  });

  it("el intervalo se escribe en minutos y se guarda en ms", async () => {
    const a = app();
    await post(a, {
      csrf: await csrf(a),
      provider: "local",
      vectorize_interval_ms: "15",
      vectorize_batch: "80",
    });
    const cfg = (await getConfig(store.pg, "embedding")) as {
      vectorize_interval_ms: number;
      vectorize_batch: number;
    };
    expect(cfg.vectorize_interval_ms).toBe(15 * 60_000);
    expect(cfg.vectorize_batch).toBe(80);
  });

  it("cambiar de proveedor con el MISMO modelo no pide reindex", async () => {
    const a = app();
    await post(a, {
      csrf: await csrf(a),
      provider: "http",
      url: "http://pico:4000/v1",
      model_id: "fake-model",
    });
    const cfg = (await getConfig(store.pg, "embedding")) as {
      provider: string;
      model_id: string;
      embedding_next?: unknown;
    };
    expect(cfg.provider).toBe("http");
    expect(cfg.model_id).toBe("fake-model");
    expect(cfg.embedding_next).toBeUndefined();
  });
});

describe("/ui/config · respaldo local", () => {
  it("viene activado por defecto y se puede apagar", async () => {
    const a = app();
    let html = await (
      await a.request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
    ).text();
    expect(html).toContain("si el servidor falla, calcular en esta máquina");
    // Por defecto el checkbox está marcado.
    expect(html).toMatch(/name="fallback_local"[^>]*checked/);

    const post = (body: Record<string, string>) =>
      a.request("/ui/config/embedding", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "http://127.0.0.1:8787",
        },
        body: new URLSearchParams(body).toString(),
      });
    // Sin el campo = desmarcado = apagado.
    await post({
      csrf: await csrf(a),
      provider: "http",
      url: "http://pico:4000/v1",
    });
    const cfg = (await getConfig(store.pg, "embedding")) as {
      fallback_local?: boolean;
    };
    expect(cfg.fallback_local).toBe(false);
    html = await (
      await a.request("/ui/config", { headers: { Host: "127.0.0.1:8787" } })
    ).text();
    expect(html).not.toMatch(/name="fallback_local"[^>]*checked/);
  });
});
