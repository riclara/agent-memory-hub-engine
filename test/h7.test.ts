// H7 hermético (sin red, provider fake): UI MD solo lectura. Usa
// app.fetch() directo (in-process, sin TCP). Cubre la aceptación de
// plan.md §H7: 9 rutas 200, HTML escapado, badges de 5 colores, badge
// de revisión con conteo real, auth con token, y offline (sin recursos
// externos).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore, type Store } from "../src/db/store.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, estadoBadge } from "../src/ui/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let embeddings: FakeEmbeddingProvider;
let app: ReturnType<typeof createUiApp>;

function get(urlPath: string, init?: RequestInit): Promise<Response> {
  return app.fetch(new Request(`http://localhost${urlPath}`, init));
}

interface Seed {
  rawId: string;
  r1: string;
  r2: string;
  reviewId: string;
  trackId: string;
}

async function seed(): Promise<Seed> {
  // Raw (evidencia cruda) + records (uno con HTML para el test de escape).
  const raw = await service.capture({ texto: "material original #1" });
  const r1 = await service.remember({
    texto: "París es la capital de Francia",
    tipo: "fact",
    keywords: ["paris", "francia"],
  });
  const r2 = await service.remember({
    texto: "<script>alert('xss')</script> contenido malicioso",
    tipo: "event",
    keywords: ["xss"],
  });
  // Item de revisión pendiente (badge + cola).
  const reviewId = crypto.randomUUID();
  await store.pg.query(
    `INSERT INTO review_items (id, kind, record_ids, payload, confidence)
     VALUES ($1, 'promotion', $2, $3::jsonb, $4)`,
    [
      reviewId,
      [r1.id],
      JSON.stringify({ resumen: "posible promoción a backed" }),
      0.75,
    ],
  );
  // Track con evidencia apuntando a r1 (backlink en el record).
  const trackId = crypto.randomUUID();
  await store.pg.query(
    `INSERT INTO topic_tracks (id, title, summary, narrative)
     VALUES ($1, 'Track de prueba', 'resumen del track', 'Narrativa **MD** del track')`,
    [trackId],
  );
  await store.pg.query(
    `INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2)`,
    [trackId, r1.id],
  );
  // Profile (capa narrativa alta).
  await store.pg.query(
    `INSERT INTO profile (id, content, version) VALUES (1, 'Profile **global**', 1)`,
  );
  return { rawId: raw.id, r1: r1.id, r2: r2.id, reviewId, trackId };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h7-"));
  store = await openStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
    "pi",
  );
  app = createUiApp(service, { token: null });
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("H7: las 9 rutas de /ui", () => {
  it("responden 200 con datos de prueba", async () => {
    const s = await seed();
    const routes = [
      "/ui",
      "/ui/records",
      `/ui/records/${s.r1}`,
      `/ui/raw/${s.rawId}`,
      "/ui/tracks",
      `/ui/tracks/${s.trackId}`,
      "/ui/profile",
      "/ui/search?q=paris",
      "/ui/review",
    ];
    for (const r of routes) {
      const res = await get(r);
      expect(res.status, `ruta ${r}`).toBe(200);
      const html = await res.text();
      expect(html, `ruta ${r} debe ser HTML`).toContain("<!doctype html>");
    }
  });

  it("record inexistente → 404 con página de error", async () => {
    await seed();
    const res = await get(`/ui/records/${crypto.randomUUID()}`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("not_found");
  });

  it("raw inexistente → 404", async () => {
    await seed();
    const res = await get(`/ui/raw/${crypto.randomUUID()}`);
    expect(res.status).toBe(404);
  });
});

describe("H7: render y seguridad", () => {
  it("escapa el HTML del contenido (no renderiza <script>)", async () => {
    const s = await seed();
    const res = await get(`/ui/records/${s.r2}`);
    const html = await res.text();
    // markdown-it html:false + esc(): el script aparece escapado.
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<script>alert/);
  });

  it("estadoBadge aplica los 5 colores del spec", () => {
    for (const e of ["learning", "backed", "verified", "disputed", "debunked"]) {
      expect(estadoBadge(e as never)).toBe(
        `<span class="badge badge-estado-${e}">${e}</span>`,
      );
    }
  });

  it("el CSS embebido define los 5 colores de estado", async () => {
    const res = await get("/ui");
    const html = await res.text();
    for (const e of ["learning", "backed", "verified", "disputed", "debunked"]) {
      expect(html).toContain(`.badge-estado-${e}`);
    }
  });

  it("el record renderiza su badge de estado real", async () => {
    const s = await seed();
    const res = await get(`/ui/records/${s.r1}`);
    const html = await res.text();
    expect(html).toContain(
      '<span class="badge badge-estado-learning">learning</span>',
    );
  });

  it("no referencia recursos externos (funciona offline)", async () => {
    await seed();
    const res = await get("/ui");
    const html = await res.text();
    expect(html).not.toMatch(/<link[^>]+href/);
    expect(html).not.toMatch(/<script[^>]+src/);
    expect(html).not.toMatch(/@import/);
    expect(html).not.toMatch(/(src|href)=["']https?:\/\//);
  });
});

describe("H7: inicio y revisión (D13)", () => {
  it("el inicio muestra el badge de revisión con el conteo real", async () => {
    await seed(); // 1 item pendiente
    const res = await get("/ui");
    const html = await res.text();
    expect(html).toContain("Pendiente de revisión");
    expect(html).toContain('count-pill">1</span>');
  });

  it("el conteo refleje varios items pendientes", async () => {
    await seed();
    // Agrega 2 items más pendientes.
    for (let i = 0; i < 2; i++) {
      await store.pg.query(
        `INSERT INTO review_items (id, kind, record_ids, payload)
         VALUES ($1, 'duplicate', $2, $3::jsonb)`,
        [crypto.randomUUID(), [], JSON.stringify({ resumen: `extra ${i}` })],
      );
    }
    const res = await get("/ui");
    const html = await res.text();
    expect(html).toContain('count-pill">3</span>');
  });

  it("con 0 pendientes muestra 'nada pendiente'", async () => {
    // Sin seed: la DB está vacía.
    const res = await get("/ui");
    const html = await res.text();
    expect(html).toContain("Nada pendiente de revisión");
  });

  it("/ui/review lista los items pendientes con sus records", async () => {
    const s = await seed();
    const res = await get("/ui/review");
    const html = await res.text();
    expect(html).toContain("promotion");
    expect(html).toContain("posible promoción a backed");
    expect(html).toContain(`/ui/records/${s.r1}`);
  });
});

describe("H7: contenido y navegación", () => {
  it("el record muestra evidencia, relaciones e historial", async () => {
    const s = await seed();
    // remember no crea provenance; la conectamos para probar evidencia.
    await store.pg.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)`,
      [s.r1, s.rawId],
    );
    const res = await get(`/ui/records/${s.r1}`);
    const html = await res.text();
    // Evidencia: link al raw.
    expect(html).toContain(`/ui/raw/${s.rawId}`);
    // Historial de estados: el alta a learning queda auditada.
    expect(html).toContain("Historial de estados");
    // Backlink al track que lo cita.
    expect(html).toContain(`/ui/tracks/${s.trackId}`);
  });

  it("el raw muestra los records que lo citan", async () => {
    const s = await seed();
    // r1 cita el raw vía remember? No: remember no crea record_sources.
    // Conectamos r1 → raw manualmente para probar la provenance inversa.
    await store.pg.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)`,
      [s.r1, s.rawId],
    );
    const res = await get(`/ui/raw/${s.rawId}`);
    const html = await res.text();
    expect(html).toContain(`/ui/records/${s.r1}`);
  });

  it("el track muestra narrativa MD y evidencia", async () => {
    const s = await seed();
    const res = await get(`/ui/tracks/${s.trackId}`);
    const html = await res.text();
    expect(html).toContain("Track de prueba");
    // La narrativa MD se renderiza (**MD** → <strong>).
    expect(html).toContain("<strong>MD</strong>");
    expect(html).toContain(`/ui/records/${s.r1}`);
  });

  it("el profile renderiza su contenido MD", async () => {
    await seed();
    const res = await get("/ui/profile");
    const html = await res.text();
    expect(html).toContain("<strong>global</strong>");
  });

  it("el listado filtra por tipo y q", async () => {
    const s = await seed();
    const res = await get("/ui/records?tipo=fact&q=capital");
    const html = await res.text();
    expect(html).toContain(`/ui/records/${s.r1}`);
    // r2 es event → no aparece con tipo=fact.
    expect(html).not.toContain(`/ui/records/${s.r2}`);
  });

  it("el search híbrido devuelve hits linkeados", async () => {
    const s = await seed();
    const res = await get("/ui/search?q=capital");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("resultado(s)");
    expect(html).toContain(`/ui/records/${s.r1}`);
  });
});

describe("H7: auth con token (ui-spec §Auth)", () => {
  it("con token, /ui sin credencial → 401 y pide login", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(new Request("http://localhost/ui"));
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain("Acceso restringido");
  });

  it("con token, ?token= correcto → 200 y setea cookie HttpOnly", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(
      new Request("http://localhost/ui?token=secret123"),
    );
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie");
    expect(cookie).toContain("amh_token=secret123");
    expect(cookie).toContain("HttpOnly");
  });

  it("con token, header Bearer → 200", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(
      new Request("http://localhost/ui", {
        headers: { Authorization: "Bearer secret123" },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("con token, cookie válida → 200", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(
      new Request("http://localhost/ui", {
        headers: { Cookie: "amh_token=secret123" },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("sin token configurado, /ui es libre", async () => {
    await seed();
    const res = await get("/ui");
    expect(res.status).toBe(200);
  });
});