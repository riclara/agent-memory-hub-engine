// D15 fase 2: htmx vendorizado + fragmentos parciales.
// Reglas verificadas:
// - /ui/static/htmx.js se sirve same-origin (offline-safe).
// - Con `HX-Request: true` el servidor responde SOLO el fragmento
//   (#records-main, #search-main, #review-main), sin <html>.
// - Sin el header, todo sigue igual (página completa, forms clásicos).
// - El home NO carga htmx (solo las vistas con hx-*).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let repo: PgMemoryRepository;
let service: MemoryService;
let app: ReturnType<typeof createUiApp>;

const CSRF = /name="csrf" value="([^"]+)"/;
const HX = { "HX-Request": "true" };

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-htmx-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  repo = PgMemoryRepository.fromStore(store.pg);
  service = new MemoryService(
    repo,
    new FakeEmbeddingProvider("fake-model", 384),
    "ui",
  );
  app = createUiApp(service, {
    token: null,
    settings: new SettingsService(store.pg),
  });
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

const get = (p: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://localhost${p}`, { headers }));

async function csrf(): Promise<string> {
  const html = await (await get("/ui/config")).text();
  const m = CSRF.exec(html);
  if (!m) throw new Error("sin token CSRF en /ui/config");
  return m[1];
}

describe("asset vendorizado", () => {
  it("/ui/static/htmx.js se sirve same-origin como JavaScript", async () => {
    const res = await get("/ui/static/htmx.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/javascript");
    const body = await res.text();
    expect(body).toContain("htmx");
  });

  it("el home NO carga htmx (solo las vistas con hx-* lo necesitan)", async () => {
    const html = await (await get("/ui")).text();
    expect(html).not.toMatch(/<script[^>]+src/);
  });

  it("records/review/search sí cargan el script same-origin", async () => {
    for (const p of ["/ui/records", "/ui/review", "/ui/search"]) {
      const html = await (await get(p)).text();
      expect(html).toContain('<script src="/ui/static/htmx.js" defer></script>');
    }
  });
});

describe("fragmentos con HX-Request", () => {
  it("/ui/records responde solo #records-main", async () => {
    const full = await (await get("/ui/records")).text();
    expect(full).toContain("<!doctype html>");
    expect(full).toContain('id="records-main"');

    const frag = await (await get("/ui/records", HX)).text();
    expect(frag).not.toContain("<!doctype html>");
    expect(frag).toContain('id="records-main"');
    expect(frag).not.toContain("<html");
  });

  it("/ui/search responde solo #search-main", async () => {
    await service.remember({ texto: "usamos pglite con pgvector", tipo: "fact" });
    const frag = await (await get("/ui/search?q=pglite", HX)).text();
    expect(frag).not.toContain("<!doctype html>");
    expect(frag).toContain('id="search-main"');
    expect(frag).toContain("pglite");
  });

  it("los formularios emiten hx-* apuntando a su fragmento", async () => {
    const html = await (await get("/ui/records")).text();
    expect(html).toContain('hx-get="/ui/records"');
    expect(html).toContain('hx-target="#records-main"');
    const review = await (await get("/ui/review")).text();
    expect(review).toContain('hx-get="/ui/review"');
    expect(review).toContain('hx-target="#review-main"');
  });
});

describe("POST de revisión con HX-Request", () => {
  async function seedItem(): Promise<string> {
    const { id: recordId } = await service.remember({
      texto: "la config vive en ~/.config/amh",
      tipo: "fact",
    });
    const itemId = randomUUID();
    await repo.insertReviewItem({
      id: itemId,
      kind: "low_confidence",
      recordIds: [recordId],
      confidence: 0.4,
      payload: { resumen: "Duplicado posible de otra memoria" },
    });
    return itemId;
  }

  it("resolve devuelve el fragmento actualizado con 200", async () => {
    const itemId = await seedItem();
    const token = await csrf();
    const res = await app.fetch(
      new Request(`http://localhost/ui/review/${itemId}/resolve`, {
        method: "POST",
        headers: HX,
        body: new URLSearchParams({ csrf: token, resolucion: "dismissed" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("<!doctype html>");
    expect(body).toContain('id="review-main"');
    expect(body).toContain("Descartado");
    // El item ya no está pendiente.
    expect(body).not.toContain("Duplicado posible de otra memoria");
  });

  it("sin HX-Request el POST sigue devolviendo la página completa", async () => {
    const itemId = await seedItem();
    const token = await csrf();
    const res = await app.fetch(
      new Request(`http://localhost/ui/review/${itemId}/resolve`, {
        method: "POST",
        body: new URLSearchParams({ csrf: token, resolucion: "dismissed" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<!doctype html>");
    expect(body).toContain("Descartado");
  });

  it("un error de resolución con HX-Request llega como nota en el fragmento (200)", async () => {
    const token = await csrf();
    const res = await app.fetch(
      new Request(`http://localhost/ui/review/${randomUUID()}/resolve`, {
        method: "POST",
        headers: HX,
        body: new URLSearchParams({ csrf: token, resolucion: "dismissed" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("<!doctype html>");
    expect(body).toContain("No se pudo resolver");
  });
});
