// `GET /health` (docs/produccion.md §4): chequeo barato para
// `ExecStartPost` de systemd y para monitores externos.
//
// Decisiones:
// - NO pide token: un monitor no tiene credenciales. La protección que sí se
//   mantiene es la allowlist de Host (DNS rebinding) y que la respuesta no
//   expone nada de la memoria: solo booleanos, versión y uptime.
// - 503 cuando la base no responde, para que un monitor pueda alertar.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, type UiAppOptions } from "../src/ui/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-health-"));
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

function app(opts: Partial<UiAppOptions> = {}) {
  return createUiApp(service, {
    token: null,
    allowedHosts: ["127.0.0.1:8787"],
    health: {
      version: "0.0.0-test",
      startedAt: Date.now() - 5_000,
      ping: async () => true,
    },
    ...opts,
  });
}

const get = (a: ReturnType<typeof app>, p = "/health") =>
  a.request(p, { headers: { Host: "127.0.0.1:8787" } });

describe("GET /health", () => {
  it("200 con versión, uptime y estado de la base — sin token", async () => {
    const res = await get(app());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.version).toBe("0.0.0-test");
    expect(body.db).toBe("ok");
    expect(Number(body.uptime_s)).toBeGreaterThanOrEqual(5);
    expect(body.mcp).toEqual({ ever_connected: false, active_sessions: 0 });
    // Nada de la memoria en la respuesta.
    expect(JSON.stringify(body)).not.toMatch(/records|tracks|profile/i);
  });

  it("sirve con token configurado (no lo pide)", async () => {
    const res = await get(app({ token: "secreto" }));
    expect(res.status).toBe(200);
  });

  it("503 cuando la base no responde", async () => {
    const res = await get(
      app({
        health: {
          version: "0.0.0-test",
          startedAt: Date.now(),
          ping: async () => {
            throw new Error("db caída");
          },
        },
      }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.status).toBe("degraded");
    expect(body.db).toBe("error");
  });

  it("sigue validando Host (anti rebinding) y no cachea", async () => {
    const a = app();
    const bad = await a.request("/health", {
      headers: { Host: "evil.example" },
    });
    expect(bad.status).toBe(403);
    const ok = await get(a);
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });

  it("sin deps de health la ruta no existe (compatibilidad)", async () => {
    const a = createUiApp(service, {
      token: null,
      allowedHosts: ["127.0.0.1:8787"],
    });
    const res = await a.request("/health", {
      headers: { Host: "127.0.0.1:8787" },
    });
    expect(res.status).toBe(404);
  });
});
