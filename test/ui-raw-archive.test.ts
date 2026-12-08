// UI: un raw archivado se ve y se recupera desde /ui/raw/:id.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import { archiveDir, archiveOldRaws } from "../src/memory/archive.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let app: ReturnType<typeof createUiApp>;

const CSRF = /name="csrf" value="([^"]+)"/;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-ui-arch-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
    "test",
  );
  app = createUiApp(service, {
    token: null,
    settings: new SettingsService(store.pg),
    dataDir,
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

async function seedArchived(): Promise<string> {
  const { id } = await service.capture({ texto: "evidencia importante", source: "session" });
  await store.pg.query(
    "UPDATE raw_entries SET created_at = now() - interval '400 days' WHERE id = $1",
    [id],
  );
  await archiveOldRaws(store.pg as unknown as SqlExecutor, {
    dataDir,
    olderThanDays: 180,
  });
  return id;
}

describe("/ui/raw/:id con texto archivado", () => {
  it("avisa que está archivado, dice que es recuperable y ofrece el botón", async () => {
    const id = await seedArchived();
    const html = await (await get(`/ui/raw/${id}`)).text();
    expect(html).toContain("Texto archivado");
    expect(html).toContain("recuperable");
    expect(html).toContain(`action="/ui/raw/${id}/restore"`);
    expect(html).not.toContain("evidencia importante");
  });

  it("un raw normal se muestra sin aviso de archivo", async () => {
    const { id } = await service.capture({ texto: "reciente", source: "session" });
    const html = await (await get(`/ui/raw/${id}`)).text();
    expect(html).toContain("reciente");
    expect(html).not.toContain("Texto archivado");
  });

  it("el POST exige CSRF", async () => {
    const id = await seedArchived();
    const res = await post(`/ui/raw/${id}/restore`, { csrf: "malo" });
    expect(res.status).toBe(403);
    const r = await store.pg.query<{ text: string }>(
      "SELECT text FROM raw_entries WHERE id = $1",
      [id],
    );
    expect(r.rows[0].text).toBe("");
  });

  it("con CSRF recupera el texto y lo re-renderiza", async () => {
    const id = await seedArchived();
    const page = await (await get(`/ui/raw/${id}`)).text();
    const csrf = CSRF.exec(page)?.[1];
    expect(csrf).toBeTruthy();

    const res = await post(`/ui/raw/${id}/restore`, { csrf: csrf as string });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("evidencia importante");
    expect(html).not.toContain("Texto archivado");

    const r = await store.pg.query<{ text: string; archived_at: Date | null }>(
      "SELECT text, archived_at FROM raw_entries WHERE id = $1",
      [id],
    );
    expect(r.rows[0].text).toBe("evidencia importante");
    expect(r.rows[0].archived_at).toBeNull();
  });

  it("sin dataDir (UI v1) no hay formulario de recuperación", async () => {
    const id = await seedArchived();
    const sinDir = createUiApp(service, {
      token: null,
      settings: new SettingsService(store.pg),
    });
    const html = await (
      await sinDir.fetch(new Request(`http://localhost/ui/raw/${id}`))
    ).text();
    // El aviso sigue (es estado del dato), pero sin acción de escritura.
    expect(html).toContain("Texto archivado");
    expect(html).not.toContain(`action="/ui/raw/${id}/restore"`);
  });

  it("el archivo vive en <dataDir>/archive por defecto", async () => {
    await seedArchived();
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(archiveDir(dataDir));
    expect(files.some((f) => f.endsWith(".jsonl.gz"))).toBe(true);
  });
});
