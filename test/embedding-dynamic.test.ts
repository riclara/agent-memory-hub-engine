// DynamicEmbeddingProvider: el provider del hub se resuelve de
// `config.embedding` en cada uso (cacheado por snapshot), así los cambios
// desde /ui/config no exigen reiniciar el hub.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { DynamicEmbeddingProvider } from "../src/embeddings/dynamic.js";

let dataDir: string;
let store: Store;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-dyn-emb-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "bge-m3",
    dim: 1024,
    provider: "local",
  });
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("DynamicEmbeddingProvider", () => {
  it("resuelve el provider de la config vigente y lo refresca al cambiar", async () => {
    const dyn = new DynamicEmbeddingProvider(store.pg, dataDir);
    // Antes del primer refresh no hay provider resuelto.
    expect(dyn.modelId).toBe("(sin resolver)");

    await dyn.refresh();
    expect(dyn.modelId).toBe("bge-m3");
    expect(dyn.dim).toBe(1024);

    // Cambio de config (p. ej. guardado desde /ui/config): el siguiente
    // refresh reconstruye el provider con el modelo nuevo.
    await setConfig(store.pg, "embedding", {
      model_id: "multilingual-e5-small",
      dim: 384,
      provider: "local",
    });
    await dyn.refresh();
    expect(dyn.modelId).toBe("multilingual-e5-small");
    expect(dyn.dim).toBe(384);
  });

  it("embed() sincroniza antes de delegar (no usa un provider viejo)", async () => {
    const dyn = new DynamicEmbeddingProvider(store.pg, dataDir);
    // Config rota a un modelo remoto inexistente: embed() debe resolver la
    // config VIGENTE y fallar contra ella, no contra el snapshot viejo.
    await setConfig(store.pg, "embedding", {
      model_id: "bge-m3",
      dim: 1024,
      provider: "http",
      url: "http://127.0.0.1:1/v1",
      // Sin fallback local: el test no quiere pagar la carga de bge-m3
      // in-process tras el fallo de conexión.
      fallback_local: false,
    });
    // No se testea la red: basta que el provider resuelto sea el HTTP (el
    // error de embed vendría de la conexión, no de un modelo viejo).
    await expect(dyn.embed(["x"])).rejects.toThrow();
    expect(dyn.modelId).toBe("bge-m3");
  });

  it("refresh() con config ausente no rompe (el assert correspondiente falla loud)", async () => {
    await store.pg.query("DELETE FROM config WHERE key = 'embedding'");
    const dyn = new DynamicEmbeddingProvider(store.pg, dataDir);
    await dyn.refresh();
    expect(dyn.modelId).toBe("(sin resolver)");
    await expect(dyn.embed(["x"])).rejects.toThrow(/config.embedding falta/);
  });
});
