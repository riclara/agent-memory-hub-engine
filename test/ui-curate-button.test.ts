// Botón «Lanzar una corrida ahora» (/ui/config → Horario).
//
// Decisiones que fija:
// 1. El POST responde YA: la corrida sigue en segundo plano (tarda minutos; el
//    request no puede esperar y el navegador tampoco).
// 2. Si ya hay una en vuelo no se encola otra: 409 con el mismo criterio que
//    `run_curator` (`curator_busy`).
// 3. Sin lanzador (hub sin curador en proceso) el botón no aparece y el POST
//    avisa en vez de fallar raro.
// 4. CSRF obligatorio.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, type UiAppOptions } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-curate-ui-"));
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

function app(extra: Partial<UiAppOptions> = {}) {
  return createUiApp(service, {
    token: null,
    allowedHosts: ["127.0.0.1:8787"],
    settings: new SettingsService(store.pg),
    ...extra,
  });
}

async function csrf(a: ReturnType<typeof app>): Promise<string> {
  const html = await (
    await a.request("/ui/config?tab=horario", {
      headers: { Host: "127.0.0.1:8787" },
    })
  ).text();
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("sin csrf");
  return m[1];
}

const post = (a: ReturnType<typeof app>, body: Record<string, string>) =>
  a.request("/ui/config/curate", {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "http://127.0.0.1:8787",
    },
    body: new URLSearchParams(body).toString(),
  });

// Simula una corrida `running` (la que ve la UI): job curate en curso.
const insertRunningJob = () =>
  store.pg.query(
    `INSERT INTO jobs (id, kind, status, started_at)
     VALUES ($1, 'curate', 'running', now())`,
    [randomUUID()],
  );

describe("/ui/config · lanzar una corrida", () => {
  it("con lanzador: aparece el botón y el POST responde 303 sin esperar", async () => {
    let arrancada = false;
    const a = app({
      curator: {
        start: async () => ({
          done: (async () => {
            arrancada = true;
          })(),
        }),
      },
    });
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("Lanzar una corrida ahora");
    expect(html).toContain('action="/ui/config/curate"');

    const res = await post(a, { csrf: await csrf(a) });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/ui/config?saved=curate&tab=horario",
    );
    // Se lanzó en background (no bloqueó el request).
    await new Promise((ok) => setTimeout(ok, 10));
    expect(arrancada).toBe(true);
  });

  it("un error de la corrida no rompe el request (se loguea)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const a = app({
        curator: {
          start: async () => ({
            done: Promise.reject(new Error("boom")),
          }),
        },
      });
      const res = await post(a, { csrf: await csrf(a) });
      expect(res.status).toBe(303);
      await new Promise((ok) => setTimeout(ok, 10));
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("sin lanzador el botón no aparece y el POST avisa con 409", async () => {
    const a = app();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).not.toContain("Lanzar una corrida ahora");
    expect(html).toContain("amh curate");
    const res = await post(a, { csrf: await csrf(a) });
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/no está disponible/);
  });

  it("exige CSRF", async () => {
    const a = app({ curator: { start: async () => ({ done: Promise.resolve() }) } });
    const res = await post(a, {});
    expect(res.status).toBe(403);
  });
});

describe("/ui/config · preparación fallida", () => {
  it("si no se puede preparar (curador sin URL), no dice 'lanzada': 409 con el motivo", async () => {
    const a = app({
      curator: {
        start: async () => {
          throw new Error("config.curator.url no configurada");
        },
      },
    });
    const res = await post(a, { csrf: await csrf(a) });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toMatch(/No se pudo lanzar la corrida/);
    expect(html).toContain("config.curator.url no configurada");
    expect(html).not.toContain("Corrida lanzada");
  });
});

describe("/ui/config · «Última corrida» en vivo", () => {
  it("con corrida en curso: banner destacado + polling de 5s", async () => {
    const a = app({
      curator: { start: async () => ({ done: Promise.resolve() }) },
    });
    await insertRunningJob();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("Corrida del curador en curso");
    expect(html).toContain('id="amh-last-job"');
    expect(html).toContain('hx-get="/ui/config/last-job"');
    expect(html).toContain('hx-trigger="every 5s"');
  });

  it("sin corrida en curso: el bloque existe pero no hace polling", async () => {
    const a = app();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain('id="amh-last-job"');
    expect(html).not.toContain('hx-trigger="every 5s"');
  });

  it("GET /ui/config/last-job devuelve el bloque re-renderizado (con polling si running)", async () => {
    const a = app();
    await insertRunningJob();
    const res = await a.request("/ui/config/last-job", {
      headers: { Host: "127.0.0.1:8787" },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('id="amh-last-job"');
    expect(body).toContain("Corrida del curador en curso");
    expect(body).toContain('hx-trigger="every 5s"');
  });
});

describe("/ui/config · detener una corrida", () => {
  const postCancel = (
    a: ReturnType<typeof app>,
    body: Record<string, string>,
  ) =>
    a.request("/ui/config/curate/cancel", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://127.0.0.1:8787",
      },
      body: new URLSearchParams(body).toString(),
    });

  it("con corrida en curso: aparece «Detener corrida» (y no el de lanzar)", async () => {
    const a = app({
      curator: { start: async () => ({ done: Promise.resolve() }) },
    });
    await insertRunningJob();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("Detener corrida");
    expect(html).toContain('action="/ui/config/curate/cancel"');
    // La corrida en curso tiene prioridad sobre el botón de lanzar.
    expect(html).not.toContain("Lanzar una corrida ahora");
  });

  it("sin corrida en curso: no aparece «Detener» (sí el de lanzar, con lanzador)", async () => {
    const a = app({
      curator: { start: async () => ({ done: Promise.resolve() }) },
    });
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).not.toContain("Detener corrida");
    expect(html).toContain("Lanzar una corrida ahora");
  });

  it("el POST de cancel exige CSRF", async () => {
    const a = app();
    const res = await postCancel(a, {});
    expect(res.status).toBe(403);
  });

  it("POST cancel sin corrida en curso → 303 a saved=curate_no_running", async () => {
    const a = app();
    const res = await postCancel(a, { csrf: await csrf(a) });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/ui/config?saved=curate_no_running&tab=horario",
    );
  });
});
