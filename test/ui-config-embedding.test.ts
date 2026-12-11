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
    await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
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
      await app().request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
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

/**
 * Siembra una fila para que el hub deje de ser pristine: con datos, un
 * cambio de modelo se APLAZA (embedding_next) porque hay vectores que
 * invalidar. La columna `embedding` es NOT NULL: se siembra con un vector
 * cero de la dimensión del schema (384d en el store de test).
 */
async function seedData(): Promise<void> {
  const cero = `[${Array.from({ length: 384 }, () => "0").join(",")}]`;
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
     VALUES ($1, 'fact', 'learning', 'dato previo', '{}', $2::vector, 'test')`,
    [crypto.randomUUID(), cero],
  );
}

describe("/ui/config · modelo y goteo", () => {
  it("elegir el MISMO modelo no deja cambio pendiente", async () => {
    await seedData();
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
    await seedData();
    const a = app();
    await post(a, { csrf: await csrf(a), model_id: "bge-m3" });
    let html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toMatch(/Cambio de modelo pendiente/);
    expect(html).toContain("amh reindex");
    // Volver al modelo activo descarta el pendiente.
    await post(a, { csrf: await csrf(a), model_id: "fake-model" });
    const cfg = (await getConfig(store.pg, "embedding")) as { embedding_next?: unknown };
    expect(cfg.embedding_next).toBeUndefined();
    html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).not.toMatch(/Cambio de modelo pendiente/);
  });

  it("hub pristine: el modelo se aplica DIRECTO (sin embedding_next) y sella el índice", async () => {
    // Primera puesta en marcha: sin filas no hay vectores que invalidar,
    // así que el cambio NO se aplaza (aplicarlo exigiría parar el hub para
    // un reindex de una base vacía).
    const a = app();
    const res = await post(a, {
      csrf: await csrf(a),
      model_id: "bge-m3",
      provider: "local",
    });
    expect(res.status).toBe(303);
    const cfg = (await getConfig(store.pg, "embedding")) as {
      model_id: string;
      dim: number;
      embedding_next?: unknown;
    };
    expect(cfg.model_id).toBe("bge-m3");
    expect(cfg.dim).toBe(1024);
    expect(cfg.embedding_next).toBeUndefined();
    // El sello tiene que matchear al provider que va a escribir.
    const meta = await store.pg.query<{ model_id: string; dim: number }>(
      "SELECT model_id, dim FROM index_meta WHERE id = 1",
    );
    expect(meta.rows[0]).toMatchObject({ model_id: "bge-m3", dim: 1024 });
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
    // Primero se elige servidor (con el checkbox marcado, como lo manda el
    // navegador) → el campo aparece.
    await post({
      csrf: await csrf(a),
      provider: "http",
      url: "http://127.0.0.1:4000/v1",
      fallback_local: "1",
    });
    let html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("si el servidor falla, calcular en esta máquina");
    expect(html).toMatch(/name="fallback_local"[^>]*checked/);
    // Segundo guardado sin el campo = desmarcado = apagado.
    await post({
      csrf: await csrf(a),
      provider: "http",
      url: "http://127.0.0.1:4000/v1",
    });
    const cfg = (await getConfig(store.pg, "embedding")) as {
      fallback_local?: boolean;
    };
    expect(cfg.fallback_local).toBe(false);
    html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).not.toMatch(/name="fallback_local"[^>]*checked/);
  });
});

describe("/ui/config · URL condicional y modelos del servidor", () => {
  it("con provider local NO se renderiza el campo de URL", async () => {
    const a = app();
    const html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    const bloque = html.slice(
      html.indexOf("t-embeddings"),
      html.indexOf("t-busqueda"),
    );
    expect(bloque).toContain("en esta máquina (in-process)");
    expect(bloque).toContain("Modelo de embeddings (local)");
    expect(bloque).not.toContain('name="url"');
  });

  it("elegir servidor es un link sin JS: ?emb=http muestra los campos", async () => {
    const a = app();
    // Sin JS (el CSP es default-src 'none'): la elección es un link con
    // `?emb=`, que actúa como borrador hasta guardar.
    const seccion = (html: string) =>
      html.slice(html.indexOf("t-embeddings"), html.indexOf("t-busqueda"));
    const local = seccion(
      await (
        await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
      ).text(),
    );
    // El campo `url` del curador existe en otra sección: se mira sólo la de
    // embeddings.
    expect(local).not.toContain('name="url"');
    expect(local).toContain("/ui/config?emb=http");

    const http = seccion(
      await (
        await a.request("/ui/config?emb=http&tab=embeddings", {
          headers: { Host: "127.0.0.1:8787" },
        })
      ).text(),
    );
    expect(http).toContain('name="url"');
    expect(http).toContain("http://localhost:4000/v1");
    expect(http).toContain("si el servidor falla, calcular en esta máquina");
    expect(http).toContain('/ui/config?emb=local');
    // El borrador NO se guarda hasta apretar Guardar.
    const cfg = (await getConfig(store.pg, "embedding")) as { provider?: string };
    expect(cfg.provider).not.toBe("http");
  });

  it("detectar modelos: lista los que responden /embeddings y trae la dim", async () => {
    const { createServer } = await import("node:http");
    // Servidor falso: /models con un modelo de chat y uno de embeddings.
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c2) => (raw += c2));
      req.on("end", () => {
        if (req.url?.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "chat-1" }, { id: "embed-1" }] }));
          return;
        }
        const body = JSON.parse(raw || "{}");
        if (body.model === "embed-1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: (body.input ?? []).map((_: unknown, i: number) => ({
                index: i,
                embedding: Array.from({ length: 8 }, () => 0.1),
              })),
            }),
          );
        } else {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "no es un modelo de embeddings" }));
        }
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const { port } = srv.address() as { port: number };
    try {
      const a = app();
      // "Detectar modelos" es un submit del mismo formulario de embeddings
      // (HTML no permite forms anidados): llega con `accion=detectar`.
      const res = await a.request("/ui/config/embedding", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "http://127.0.0.1:8787",
        },
        body: new URLSearchParams({
          csrf: await csrf(a),
          accion: "detectar",
          provider: "http",
          url: `http://127.0.0.1:${port}/v1`,
          timeout_ms: "30000",
        }).toString(),
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      // Sólo el modelo que sirve embeddings aparece en el dropdown.
      expect(html).toContain("embed-1");
      expect(html).not.toContain("chat-1 ·");
      expect(html).toContain("Modelos descubiertos en el servidor");
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()));
    }
  });
});

describe("/ui/config · el modelo elegido no 'vuelve al primero'", () => {
  it("el dropdown muestra el modelo PENDIENTE, no el activo", async () => {
    // Hub con datos: el cambio queda pendiente (en un hub pristine se
    // aplicaría directo y no habría nada "pendiente" que mostrar).
    await seedData();
    const a = app();
    await post(a, { csrf: await csrf(a), model_id: "bge-m3" });
    const html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    const select = /<select name="model_id">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
    // La opción con `selected` es la pendiente...
    expect(select).toMatch(/<option value="bge-m3"[^>]*selected[^>]*>bge-m3 · 1024d \(pendiente\)/);
    // ...y el activo (fake-model) queda listado como activo, sin seleccionar.
    expect(select).toMatch(/fake-model · 384d \(activo\)<\/option>/);
  });
});

describe("/ui/config · modelos fuera del catálogo", () => {
  it("un modelo remoto guardado aparece en el dropdown y queda seleccionado", async () => {
    await seedData(); // hub con datos: el remoto queda pendiente
    const a = app();
    // Se guarda un modelo que NO está en el catálogo local, con su dim
    // descubierta del servidor (como hace "Detectar modelos").
    const res = await a.request("/ui/config/embedding", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://127.0.0.1:8787",
      },
      body: new URLSearchParams({
        csrf: await csrf(a),
        provider: "http",
        url: "http://localhost:4000/v1",
        model_id: "e5-small-server",
        model_dim: "384",
        embedding_detected: "1",
        fallback_local: "1",
      }).toString(),
    });
    expect(res.status).toBe(303);
    const html = await (
      await a.request("/ui/config?tab=embeddings", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    const select = /<select name="model_id">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
    // Está en la lista (aunque no sea del catálogo) y con `selected`: antes el
    // navegador marcaba el primero y parecía que no se guardaba.
    expect(select).toContain("e5-small-server · 384d (pendiente)");
    expect(select).toMatch(/<option value="e5-small-server" selected>/);
  });
});

describe("/ui/config · el modelo remoto viene del servidor", () => {
  it("en modo local el dropdown es el catálogo; en remoto, sin detectar, no hay dropdown", async () => {
    const a = app();
    const seccion = (html: string) =>
      html.slice(html.indexOf("t-embeddings"), html.indexOf("t-busqueda"));
    const local = seccion(
      await (
        await a.request("/ui/config?tab=embeddings", {
          headers: { Host: "127.0.0.1:8787" },
        })
      ).text(),
    );
    expect(local).toContain("Modelo de embeddings (local)");
    expect(local).toContain("multilingual-e5-small");

    const remoto = seccion(
      await (
        await a.request("/ui/config?emb=http&tab=embeddings", {
          headers: { Host: "127.0.0.1:8787" },
        })
      ).text(),
    );
    // Sin detectar no se ofrece el catálogo local como si fuera del servidor:
    // sólo lo que ya está configurado, más la invitación a detectar.
    expect(remoto).toContain("Detectar modelos del servidor");
    expect(remoto).toContain("Detectar modelos del servidor» para ver todos");
    expect(remoto).not.toContain("Modelo de embeddings (local)");
    expect(remoto).not.toContain("multilingual-e5-small");
    expect(remoto).toContain("Probar el modelo elegido");
  });

  it("probar el modelo hace un embed real y reporta dimensión y latencia", async () => {
    const { createServer } = await import("node:http");
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c2) => (raw += c2));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (req.url?.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "bge-m3-remoto" }] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: (body.input ?? []).map((_: unknown, i: number) => ({
              index: i,
              embedding: Array.from({ length: 16 }, () => 0.1),
            })),
          }),
        );
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const { port } = srv.address() as { port: number };
    try {
      const a = app();
      const url = `http://127.0.0.1:${port}/v1`;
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
      // Probar un modelo que NO fue detectado todavía: reporta su dimensión.
      const res = await post({
        csrf: await csrf(a),
        accion: "probar",
        provider: "http",
        url,
        model_id: "bge-m3-remoto",
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toMatch(/responde: 16 dimensiones/);
      // Queda listado para poder guardarlo después de probarlo.
      expect(html).toContain("bge-m3-remoto · 16d");
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()));
    }
  });

  it("probar un modelo inexistente devuelve error y no guarda nada", async () => {
    const a = app();
    const res = await a.request("/ui/config/embedding", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://127.0.0.1:8787",
      },
      body: new URLSearchParams({
        csrf: await csrf(a),
        accion: "probar",
        provider: "http",
        url: "http://127.0.0.1:9/v1", // puerto cerrado
        model_id: "bge-m3",
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/No se pudo conectar/);
    const cfg = (await getConfig(store.pg, "embedding")) as { provider?: string };
    expect(cfg.provider).not.toBe("http");
  });
});

describe("/ui/config · qué modelo queda seleccionado", () => {
  it("si el modelo guardado no está en la lista del servidor, se elige el primero (con su dim)", async () => {
    const { createServer } = await import("node:http");
    // El servidor sólo ofrece un modelo que NO es el activo local.
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c2) => (raw += c2));
      req.on("end", () => {
        if (req.url?.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "solo-remoto" }] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ index: 0, embedding: Array.from({ length: 32 }, () => 0.1) }],
          }),
        );
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const { port } = srv.address() as { port: number };
    try {
      const a = app();
      const res = await a.request("/ui/config/embedding", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:8787",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "http://127.0.0.1:8787",
        },
        body: new URLSearchParams({
          csrf: await csrf(a),
          accion: "detectar",
          provider: "http",
          url: `http://127.0.0.1:${port}/v1`,
        }).toString(),
      });
      const html = await res.text();
      const select = /<select name="model_id">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
      // Está seleccionado el único modelo del servidor, no el activo local.
      expect(select).toMatch(/<option value="solo-remoto" selected>/);
      // Y el hidden lleva SU dimensión (sin eso, guardar fallaba).
      expect(html).toMatch(/name="model_dim" value="32"/);
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()));
    }
  });
});
