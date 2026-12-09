// Sección «Búsqueda» de /ui/config: piso de similitud + reranker.
//
// Es la única forma de prender el cross-encoder sin editar JSON. La UI escribe
// `config.search` y el mismo validador que usa `amh config set` decide si
// entra: una preferencia del dashboard no puede dejar el hub con una config
// que el arranque rechazaría.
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
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-cfg-search-"));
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
  if (!m) throw new Error("sin csrf en /ui/config");
  return m[1];
}

const post = async (a: ReturnType<typeof app>, body: Record<string, string>) =>
  a.request("/ui/config/search", {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "http://127.0.0.1:8787",
    },
    body: new URLSearchParams(body).toString(),
  });

describe("/ui/config · sección Búsqueda", () => {
  it("la página muestra el estado actual y el dato medido", async () => {
    const html = await (
      await app().request("/ui/config?tab=busqueda", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("t-busqueda");
    expect(html).toContain("Piso de similitud");
    expect(html).toContain("re-rankear con cross-encoder");
    // Los números que justifican el toggle y la elección de modelo, por
    // idioma (docs/bench.md).
    expect(html).toContain("50,1%");
    expect(html).toContain("66,7%");
    expect(html).toContain("85,2%");
    expect(html).toContain("93,0%");
    expect(html).toContain("Modelo del reranker");
    expect(html).toContain("bge-reranker-base");
  });

  it("guarda el rerank y el piso; el validador es el mismo de la CLI", async () => {
    const a = app();
    const res = await post(a, {
      csrf: await csrf(a),
      min_similarity: "0.35",
      rerank_enabled: "1",
      rerank_candidates: "30",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "search")) as {
      min_similarity: number;
      rerank: { enabled: boolean; model_id: string; candidates: number };
    };
    expect(cfg.min_similarity).toBe(0.35);
    expect(cfg.rerank.enabled).toBe(true);
    expect(cfg.rerank.candidates).toBe(30);
    // El modelo por defecto se conserva.
    expect(cfg.rerank.model_id).toBe("ms-marco-MiniLM-L-6-v2");
  });

  it("guarda el modelo multilingüe (el que sirve para español)", async () => {
    const a = app();
    await post(a, {
      csrf: await csrf(a),
      min_similarity: "0.3",
      rerank_enabled: "1",
      rerank_candidates: "8",
      rerank_model: "bge-reranker-base",
    });
    const cfg = (await getConfig(store.pg, "search")) as {
      rerank: { model_id: string; candidates: number };
    };
    expect(cfg.rerank.model_id).toBe("bge-reranker-base");
    expect(cfg.rerank.candidates).toBe(8);
  });

  it("un modelo inventado no se guarda", async () => {
    const a = app();
    const res = await post(a, {
      csrf: await csrf(a),
      min_similarity: "0.3",
      rerank_enabled: "1",
      rerank_candidates: "20",
      rerank_model: "modelo-inventado",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/model_id desconocido/);
  });

  it("desmarcar el checkbox lo apaga", async () => {
    const a = app();
    await post(a, {
      csrf: await csrf(a),
      min_similarity: "0.3",
      rerank_enabled: "1",
      rerank_candidates: "20",
    });
    // Segundo POST sin `rerank_enabled`: checkbox ausente = apagado.
    await post(a, {
      csrf: await csrf(a),
      min_similarity: "0.3",
      rerank_candidates: "20",
    });
    const cfg = (await getConfig(store.pg, "search")) as {
      rerank: { enabled: boolean };
    };
    expect(cfg.rerank.enabled).toBe(false);
  });

  it("un valor inválido no se guarda y la página informa el error", async () => {
    const a = app();
    const antes = (await getConfig(store.pg, "search")) as {
      min_similarity: number;
    };
    const res = await post(a, {
      csrf: await csrf(a),
      min_similarity: "9",
      rerank_candidates: "0",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("min_similarity");
    expect((await getConfig(store.pg, "search")) as { min_similarity: number })
      .toMatchObject({ min_similarity: antes.min_similarity });
  });

  it("exige CSRF", async () => {
    const res = await post(app(), {
      min_similarity: "0.3",
      rerank_enabled: "1",
      rerank_candidates: "20",
    });
    expect(res.status).toBe(403);
  });
});
