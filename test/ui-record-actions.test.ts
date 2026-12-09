// Escritura desde el detalle de un record: editar contenido y cambiar de
// estado (incluida la reactivación de un `debunked`).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
// Este test necesita un store REAL (no el template): abre con openStore y
// ajusta la dimensión a la que usan los embeddings fake de 384.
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
let emb: FakeEmbeddingProvider;

const CSRF = /name="csrf" value="([^"]+)"/;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-recedit-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  repo = PgMemoryRepository.fromStore(store.pg);
  emb = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(repo, emb, "ui");
  app = createUiApp(service, {
    token: null,
    settings: new SettingsService(store.pg),
  });
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

const get = (p: string) => app.fetch(new Request(`http://localhost${p}`));
const post = (p: string, body: Record<string, string>) =>
  app.fetch(
    new Request(`http://localhost${p}`, {
      method: "POST",
      body: new URLSearchParams(body),
    }),
  );

async function csrfOf(id: string): Promise<string> {
  const html = await (await get(`/ui/records/${id}`)).text();
  const m = CSRF.exec(html);
  if (!m) throw new Error("sin CSRF en el detalle");
  return m[1];
}

const nuevo = (texto = "el refresh se rota en el cliente") =>
  service.remember({ texto, tipo: "fact" });

describe("/ui/records/:id: editar", () => {
  it("muestra el formulario con los valores actuales", async () => {
    const { id } = await nuevo();
    const html = await (await get(`/ui/records/${id}`)).text();
    expect(html).toContain("Editar contenido");
    expect(html).toContain(`action="/ui/records/${id}/edit"`);
    expect(html).toContain("el refresh se rota en el cliente");
    expect(html).toContain("Cambiar estado");
  });

  it("guarda texto/tipo/keywords y re-vectoriza", async () => {
    const { id } = await nuevo();
    let embeds = 0;
    const original = emb.embed.bind(emb);
    emb.embed = async (t: string[]) => {
      embeds += 1;
      return original(t);
    };
    const res = await post(`/ui/records/${id}/edit`, {
      csrf: await csrfOf(id),
      texto: "el refresh se rota en el gateway",
      tipo: "decision",
      keywords: "auth, refresh",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Record actualizado");

    const d = await service.get(id);
    expect(d.texto).toContain("gateway");
    expect(d.tipo).toBe("decision");
    expect(d.keywords).toEqual(["auth", "refresh"]);
    expect(embeds).toBeGreaterThan(0); // re-vectorizado
  });

  it("texto vacío → 400 y no cambia nada", async () => {
    const { id } = await nuevo();
    const antes = await service.get(id);
    const res = await post(`/ui/records/${id}/edit`, {
      csrf: await csrfOf(id),
      texto: "   ",
    });
    expect(res.status).toBe(400);
    expect((await service.get(id)).texto).toBe(antes.texto);
  });

  it("tipo inválido → 400", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/edit`, {
      csrf: await csrfOf(id),
      texto: "x",
      tipo: "no-existe",
    });
    expect(res.status).toBe(400);
    expect((await service.get(id)).tipo).toBe("fact");
  });

  it("exige CSRF", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/edit`, {
      csrf: "malo",
      texto: "otro",
    });
    expect(res.status).toBe(403);
  });
});

describe("/ui/records/:id: cambiar estado (matriz D9)", () => {
  it("promueve con justificación y la audita", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/state`, {
      csrf: await csrfOf(id),
      estado: "verified",
      justificacion: "revisado a mano contra el código",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Estado actualizado a verified");
    expect((await service.get(id)).estado).toBe("verified");

    const hist = await repo.getStateHistory(id);
    const ultima = hist[hist.length - 1];
    expect(ultima.a).toBe("verified");
    expect(ultima.actor).toBe("ui");
    expect(ultima.justificacion).toContain("revisado a mano");
  });

  it("REACTIVA un debunked (con justificación) y lo deja auditado", async () => {
    const { id } = await nuevo();
    await service.setState({
      id,
      estado: "debunked",
      justificacion: "se creía falso",
    });
    const html = await (await get(`/ui/records/${id}`)).text();
    expect(html).toContain("está <code>debunked</code>");
    // Desde debunked la matriz permite volver a learning/backed/verified/disputed.
    expect(html).toContain("Cambiar estado");

    const res = await post(`/ui/records/${id}/state`, {
      csrf: await csrfOf(id),
      estado: "learning",
      justificacion: "apareció evidencia nueva",
    });
    expect(res.status).toBe(200);
    expect((await service.get(id)).estado).toBe("learning");
  });

  it("sin justificación → 400 y el estado no cambia", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/state`, {
      csrf: await csrfOf(id),
      estado: "backed",
      justificacion: "",
    });
    expect(res.status).toBe(400);
    expect((await service.get(id)).estado).toBe("learning");
  });

  it("transición no permitida por la matriz → 400/409 y no cambia", async () => {
    const { id } = await nuevo();
    // learning → learning no es una transición (mismo estado).
    const res = await post(`/ui/records/:id`.replace(":id", id) + "/state", {
      csrf: await csrfOf(id),
      estado: "learning",
      justificacion: "mismo estado",
    });
    expect([400, 409]).toContain(res.status);
    expect((await service.get(id)).estado).toBe("learning");
  });

  it("estado inexistente → 400", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/state`, {
      csrf: await csrfOf(id),
      estado: "inventado",
      justificacion: "porque sí",
    });
    expect(res.status).toBe(400);
  });

  it("exige CSRF", async () => {
    const { id } = await nuevo();
    const res = await post(`/ui/records/${id}/state`, {
      csrf: "malo",
      estado: "backed",
      justificacion: "x",
    });
    expect(res.status).toBe(403);
    expect((await service.get(id)).estado).toBe("learning");
  });
});
