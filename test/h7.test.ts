// H7 hermético (sin red, provider fake): UI MD solo lectura. Usa
// app.fetch() directo (in-process, sin TCP). Cubre la aceptación de
// plan.md §H7: 9 rutas 200, HTML escapado, badges de 5 colores, badge
// de revisión con conteo real, auth con token, y offline (sin recursos
// externos).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig, resolveUiBind } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, estadoTag } from "../src/ui/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let embeddings: FakeEmbeddingProvider;
let app: ReturnType<typeof createUiApp>;

function get(urlPath: string, init?: RequestInit): Promise<Response> {
  return app.fetch(new Request(`http://localhost${urlPath}`, init));
}

/**
 * Espera a que el servidor esté escuchando (polling al evento `listening`,
 * en vez de un `setTimeout` fijo) y devuelve su puerto asignado.
 */
async function listen(server: Server): Promise<number> {
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  }
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

/** Cierra el servidor esperando a que finalice (close con await). */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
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
  store = await openTestStore(dataDir);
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

  it("estadoTag aplica los 5 tonos del spec (forma+glifo+color+texto)", () => {
    const esperado: Record<string, string> = {
      learning: "tag tag--muted",
      backed: "tag tag--info",
      verified: "tag tag--ok",
      disputed: "tag tag--warn",
      debunked: "tag tag--danger tag--strike",
    };
    for (const e of Object.keys(esperado)) {
      const html = estadoTag(e as never);
      expect(html).toContain(esperado[e]);
      expect(html).toContain(`>${e}</span>`);
      expect(html).toContain("tag__glyph");
    }
  });

  it("el CSS embebido define los 5 tonos de estado", async () => {
    const res = await get("/ui");
    const html = await res.text();
    for (const tono of ["ok", "info", "warn", "danger", "muted"]) {
      expect(html).toContain(`.tag--${tono}`);
    }
  });

  it("el record renderiza su badge de estado real", async () => {
    const s = await seed();
    const res = await get(`/ui/records/${s.r1}`);
    const html = await res.text();
    expect(html).toContain(estadoTag("learning" as never));
  });

  it("no referencia recursos externos (funciona offline)", async () => {
    await seed();
    const res = await get("/ui");
    const html = await res.text();
    // <link> solo permitido same-origin bajo /ui/static/ (favicon, etc.).
    expect(html).not.toMatch(/<link[^>]+href=["'](?!\/ui\/static\/)/);
    expect(html).not.toMatch(/<script[^>]+src/);
    expect(html).not.toMatch(/@import/);
    expect(html).not.toMatch(/(src|href)=["']https?:\/\//);
  });

  it("el favicon se sirve same-origin como SVG", async () => {
    await seed();
    const res = await get("/ui/static/logo.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const body = await res.text();
    expect(body).toContain("Agent Memory Hub Engine");
  });
});

describe("H7: inicio y revisión (D13)", () => {
  it("el inicio muestra el badge de revisión con el conteo real", async () => {
    await seed(); // 1 item pendiente
    const res = await get("/ui");
    const html = await res.text();
    expect(html).toContain("Pendiente de revisión");
    expect(html).toContain('section__count">1</span>');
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
    expect(html).toContain('section__count">3</span>');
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

  it("esquema Bearer case-insensitive (`bearer` minúscula) → 200", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(
      new Request("http://localhost/ui", {
        headers: { Authorization: "bearer secret123" },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("cookie malformada no produce 500 (se descarta el par)", async () => {
    await seed();
    const appToken = createUiApp(service, { token: "secret123" });
    const res = await appToken.fetch(
      new Request("http://localhost/ui", {
        headers: { Cookie: "amh_token=%; otro=valor" },
      }),
    );
    // Cookie inválida → no autentica → 401 (nunca 500 por URIError).
    expect(res.status).toBe(401);
  });

  it("respuestas llevan encabezados de endurecimiento", async () => {
    await seed();
    const res = await get("/ui");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
  });

  it("token con solo espacios se normaliza a sin-auth en createUiApp", async () => {
    await seed();
    // Defensa en profundidad (residual #1): la API pública normaliza el
    // token igual que resolveUiBind; un token en blanco → null → libre.
    const appWs = createUiApp(service, { token: "   " });
    const res = await appWs.fetch(new Request("http://localhost/ui"));
    expect(res.status).toBe(200);
  });
});

// --- Review post-fix de H7 (commit f8a394a) --------------------------

describe("H7 post-fix P1-1: bind sin token fuerza loopback", () => {
  const fb = { host: "127.0.0.1", port: 8787 };

  it("token null + host 0.0.0.0 → fuerza 127.0.0.1", () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 8787, token: null },
      fb,
    );
    expect(bind.host).toBe("127.0.0.1");
    expect(bind.token).toBeNull();
  });

  it("token string vacío se normaliza a null y fuerza loopback", () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 8787, token: "" },
      fb,
    );
    expect(bind.token).toBeNull();
    expect(bind.host).toBe("127.0.0.1");
  });

  it("token solo espacios se normaliza a null", () => {
    const bind = resolveUiBind(
      { host: "192.168.1.5", port: 8787, token: "   " },
      fb,
    );
    expect(bind.token).toBeNull();
    expect(bind.host).toBe("127.0.0.1");
  });

  it("con token respeta el host configurado (la auth protege)", () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 9000, token: "abc" },
      fb,
    );
    expect(bind.host).toBe("0.0.0.0");
    expect(bind.port).toBe(9000);
    expect(bind.token).toBe("abc");
  });

  it("host loopback con token null se conserva", () => {
    const bind = resolveUiBind(
      { host: "127.0.0.1", port: 8787, token: null },
      fb,
    );
    expect(bind.host).toBe("127.0.0.1");
  });

  it("config ausente → usa el fallback", () => {
    const bind = resolveUiBind(null, fb);
    expect(bind).toEqual({ host: "127.0.0.1", port: 8787, token: null });
  });

  it("token con espacios se recorta", () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 8787, token: "  mi-token  " },
      fb,
    );
    expect(bind.token).toBe("mi-token");
    expect(bind.host).toBe("0.0.0.0");
  });

  it("host IPv6 loopback entre corchetes se normaliza sin corchetes", () => {
    // residual #2: node http espera `::1`, no `[::1]`.
    const bind = resolveUiBind({ host: "[::1]", port: 8787, token: null }, fb);
    expect(bind.host).toBe("::1");
  });

  it("host IPv6 no-loopback sin token se fuerza a 127.0.0.1", () => {
    const bind = resolveUiBind(
      { host: "[2001:db8::1]", port: 8787, token: null },
      fb,
    );
    expect(bind.host).toBe("127.0.0.1");
  });
});

describe("H7 post-fix P1-2: debunked excluido por defecto", () => {
  it("listRecords sin filtro de estado excluye debunked", async () => {
    const s = await seed();
    await service.setState({
      id: s.r2,
      estado: "debunked",
      justificacion: "refutado en test",
    });
    const all = await service.listRecords({ limite: 50 });
    expect(all.map((r) => r.id)).toContain(s.r1); // learning
    expect(all.map((r) => r.id)).not.toContain(s.r2); // debunked oculto
  });

  it("listRecords con estado=debunked explícito lo incluye", async () => {
    const s = await seed();
    await service.setState({
      id: s.r2,
      estado: "debunked",
      justificacion: "refutado en test",
    });
    const only = await service.listRecords({
      estados: ["debunked"],
      limite: 50,
    });
    expect(only.map((r) => r.id)).toContain(s.r2);
  });

  it("/ui/records sin filtro no muestra debunked; con ?estado=debunked sí", async () => {
    const s = await seed();
    await service.setState({
      id: s.r2,
      estado: "debunked",
      justificacion: "refutado en test",
    });
    const def = await get("/ui/records");
    const defHtml = await def.text();
    expect(defHtml).not.toContain(`/ui/records/${s.r2}`);

    const expl = await get("/ui/records?estado=debunked");
    const explHtml = await expl.text();
    expect(explHtml).toContain(`/ui/records/${s.r2}`);
  });

  it("el inicio (records recientes) tampoco muestra debunked", async () => {
    const s = await seed();
    await service.setState({
      id: s.r2,
      estado: "debunked",
      justificacion: "refutado en test",
    });
    const res = await get("/ui");
    const html = await res.text();
    expect(html).not.toContain(`/ui/records/${s.r2}`);
  });

  it("listRecords escapa comodines LIKE en q (no matchea todo)", async () => {
    const s = await seed();
    const r3 = await service.remember({
      texto: "token con % literal",
      tipo: "fact",
    });
    // q="%" debe matchear SOLO el record con "%" literal, no todos
    // (si el comodín no se escapara, ILIKE '%%%' devolvería todo).
    const pct = await service.listRecords({ q: "%", limite: 50 });
    expect(pct.map((r) => r.id)).toContain(r3.id);
    expect(pct.map((r) => r.id)).not.toContain(s.r1);
    // q="_" (comodín de un carácter) escapado: nadie lo tiene literal → 0.
    const underscore = await service.listRecords({ q: "_", limite: 50 });
    expect(underscore).toHaveLength(0);
  });
});

describe("H7 post-fix P2: vistas alineadas a ui-spec", () => {
  it("el historial del record muestra la justificación (D9)", async () => {
    const s = await seed();
    await service.setState({
      id: s.r1,
      estado: "verified",
      justificacion: "confirmado por dos fuentes",
    });
    const res = await get(`/ui/records/${s.r1}`);
    const html = await res.text();
    expect(html).toContain("justificación");
    expect(html).toContain("confirmado por dos fuentes");
  });

  it("el record muestra las últimas notas de feedback", async () => {
    const s = await seed();
    await service.feedback({
      id: s.r1,
      veredicto: "useful",
      nota: "me resolvió la duda",
    });
    const res = await get(`/ui/records/${s.r1}`);
    const html = await res.text();
    expect(html).toContain("Últimas notas");
    expect(html).toContain("me resolvió la duda");
  });

  it("/ui/tracks muestra el conteo de evidencia por track", async () => {
    await seed(); // el track de prueba cita 1 record (r1)
    const res = await get("/ui/tracks");
    const html = await res.text();
    expect(html).toContain("1 evidencia(s)");
  });

  it("el form de search tiene controles de tipo y estado", async () => {
    await seed();
    const res = await get("/ui/search?q=x");
    const html = await res.text();
    expect(html).toContain('name="tipo"');
    expect(html).toContain('name="estado"');
  });

  it("estado inválido en search/records se ignora (no 400)", async () => {
    await seed();
    const search = await get("/ui/search?q=capital&estado=basura");
    expect(search.status).toBe(200);
    const records = await get("/ui/records?estado=basura");
    expect(records.status).toBe(200);
  });

  it("/ui/review?estado=accepted refleja el listado en el encabezado", async () => {
    await seed();
    const res = await get("/ui/review?estado=accepted");
    const html = await res.text();
    expect(html).toContain("Revisión (accepted)");
  });

  it("/ui/review?estado=basura se ignora (no 400), vuelve a pending", async () => {
    await seed();
    // Residual #3: consistencia con /ui/records y /ui/search.
    const res = await get("/ui/review?estado=basura");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Cola de revisión");
  });
});

describe("H7 post-fix P2-6: smoke HTTP real (@hono/node-server)", () => {
  it("serve en puerto efímero responde por HTTP real y cierra", async () => {
    await seed();
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    const port = await listen(server);
    expect(port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${port}/ui`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Pendiente de revisión");
    await closeServer(server);
  });

  it("el bind resuelto sin token es loopback (reachable en 127.0.0.1)", async () => {
    await seed();
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 0, token: null },
      { host: "127.0.0.1", port: 8787 },
    );
    expect(bind.host).toBe("127.0.0.1");
    const server = serve({ fetch: app.fetch, port: 0, hostname: bind.host });
    const port = await listen(server);
    const res = await fetch(`http://127.0.0.1:${port}/ui`);
    expect(res.status).toBe(200);
    await closeServer(server);
  });
});