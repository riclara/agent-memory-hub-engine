// La cola de revisión es la superficie del HUMANO (D13): resolver desde el
// dashboard, no solo por MCP.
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

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-review-"));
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

const get = (p: string) => app.fetch(new Request(`http://localhost${p}`));
const post = (p: string, body: Record<string, string>) =>
  app.fetch(
    new Request(`http://localhost${p}`, {
      method: "POST",
      body: new URLSearchParams(body),
    }),
  );

async function csrf(): Promise<string> {
  // /ui/config siempre trae el token; /ui/review sin items no tiene forms.
  const html = await (await get("/ui/config")).text();
  const m = CSRF.exec(html);
  if (!m) throw new Error("sin token CSRF en /ui/review");
  return m[1];
}

/** Item de contradicción con acción sugerida (retype) + candidato. */
async function seedContradiction(): Promise<{ itemId: string; recordId: string }> {
  const { id: recordId } = await service.remember({
    texto: "el refresh se rota en el cliente",
    tipo: "fact",
  });
  const itemId = randomUUID();
  await repo.insertReviewItem({
    id: itemId,
    kind: "contradiction",
    recordIds: [recordId],
    confidence: 0.62,
    payload: {
      resumen: "Posible contradicción: se rota en el gateway",
      evidencia: {
        candidato: { id: recordId, text: "el refresh se rota en el gateway" },
      },
      accion_sugerida: { tipo: "retype", record_id: recordId, tipo_destino: "decision" },
    },
  });
  return { itemId, recordId };
}

describe("/ui/review: se resuelve desde el dashboard", () => {
  it("ya no dice que sea solo lectura y explica la consecuencia", async () => {
    await seedContradiction();
    const html = await (await get("/ui/review")).text();
    expect(html).not.toContain("Solo lectura en v1");
    expect(html).toContain("Aceptar");
    expect(html).toContain("Descartar");
    // Explica qué hace aceptar, en castellano.
    expect(html).toContain("cambia el tipo");
    // Muestra el candidato para poder decidir.
    expect(html).toContain("el refresh se rota en el gateway");
  });

  it("ACEPTAR ejecuta la acción sugerida (retype) y audita la resolución", async () => {
    const { itemId, recordId } = await seedContradiction();
    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "accepted",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Aceptado");

    const rec = await service.get(recordId);
    expect(rec.tipo).toBe("decision"); // acción aplicada

    const item = await repo.getReviewItem(itemId);
    expect(item?.status).toBe("accepted");
    // `resolvedBy` = actor del servicio (la UI se construye con "ui").
    expect(item?.resolvedBy).toBe("ui");
  });

  it("ACEPTAR una promoción transiciona el estado y queda auditada", async () => {
    const { id: recordId } = await service.remember({
      texto: "el hub usa PGlite",
      tipo: "fact",
    });
    const itemId = randomUUID();
    await repo.insertReviewItem({
      id: itemId,
      kind: "promotion",
      recordIds: [recordId],
      confidence: null,
      payload: {
        resumen: "promoción sugerida a backed",
        accion_sugerida: { tipo: "promotion", estado: "backed" },
      },
    });
    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "accepted",
    });
    expect(res.status).toBe(200);
    expect((await service.get(recordId)).estado).toBe("backed");
    const hist = await repo.getStateHistory(recordId);
    // El historial usa los nombres del DTO (`de`/`a`), no los de la DB.
    expect(hist.some((h) => h.actor === "review:ui" && h.a === "backed")).toBe(true);
  });

  it("DESCARTAR no aplica la acción y deja el item en dismissed", async () => {
    const { itemId, recordId } = await seedContradiction();
    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "dismissed",
      nota: "falso positivo",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Descartado");
    expect((await service.get(recordId)).tipo).toBe("fact");
    const item = await repo.getReviewItem(itemId);
    expect(item?.status).toBe("dismissed");
    expect(item?.resolutionNote).toBe("falso positivo");
  });

  it("el item resuelto desaparece de la cola pendiente y queda el histórico", async () => {
    const { itemId } = await seedContradiction();
    await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "dismissed",
    });
    const pend = await (await get("/ui/review")).text();
    expect(pend).toContain("No hay items pending");
    const hist = await (await get("/ui/review?estado=dismissed")).text();
    expect(hist).toContain("Posible contradicción");
    // En el histórico no se ofrecen botones.
    expect(hist).not.toContain(`/ui/review/${itemId}/resolve`);
  });

  it("exige CSRF", async () => {
    const { itemId } = await seedContradiction();
    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: "malo",
      resolucion: "accepted",
    });
    expect(res.status).toBe(403);
    expect((await repo.getReviewItem(itemId))?.status).toBe("pending");
  });

  it("resolución inválida → 400 con el error y sigue pendiente", async () => {
    const { itemId } = await seedContradiction();
    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "quizas",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("No se pudo resolver");
    expect((await repo.getReviewItem(itemId))?.status).toBe("pending");
  });

  it("id inexistente → 404", async () => {
    const res = await post(`/ui/review/${randomUUID()}/resolve`, {
      csrf: await csrf(),
      resolucion: "accepted",
    });
    expect(res.status).toBe(404);
  });

  it("un item sin acción sugerida se puede aceptar (solo marca resuelto)", async () => {
    const itemId = randomUUID();
    await repo.insertReviewItem({
      id: itemId,
      kind: "low_confidence",
      recordIds: [],
      confidence: 0.2,
      payload: { resumen: "ruido revisable" },
    });
    const html = await (await get("/ui/review")).text();
    expect(html).toContain("No trae acción automática");

    const res = await post(`/ui/review/${itemId}/resolve`, {
      csrf: await csrf(),
      resolucion: "accepted",
    });
    expect(res.status).toBe(200);
    expect((await repo.getReviewItem(itemId))?.status).toBe("accepted");
  });
});
