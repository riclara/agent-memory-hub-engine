// Horario narrativo del curador: cron APARTE para estados/tracks/profile.
//
// Decisiones que fija:
// 1. `config.schedule.narrative` es opcional (configs legacy siguen válidas)
//    y se valida igual que el principal cuando viene.
// 2. Guardar el horario narrativo NO pisa el cron principal (y viceversa):
//    son dos forms distintos en /ui/config.
// 3. El lanzador manual de la UI acepta un preset de tareas
//    (todas / destilado / narrativas) y lo pasa al pipeline.
// 4. Trazabilidad: el job registra sus `tareas` en el payload y
//    `markJobDone` FUSIONA el resumen sin borrarlas; «Última corrida» las
//    muestra.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, getConfig, setConfig, validateScheduleValue } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp, type UiAppOptions } from "../src/ui/index.js";
import { SettingsService } from "../src/settings/index.js";
import { CuratorStore, NARRATIVE_TASKS, type CuratorTask } from "../src/curator/index.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-narrative-"));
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

const post = (
  a: ReturnType<typeof app>,
  urlPath: string,
  body: Record<string, string>,
) =>
  a.request(urlPath, {
    method: "POST",
    headers: {
      Host: "127.0.0.1:8787",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "http://127.0.0.1:8787",
    },
    body: new URLSearchParams(body).toString(),
  });

describe("config.schedule.narrative", () => {
  it("acepta configs legacy (sin narrative) y válidas con narrative", () => {
    expect(
      validateScheduleValue({ cron: "0 3 * * *", enabled: false }),
    ).toEqual([]);
    expect(
      validateScheduleValue({
        cron: "0 3 * * *",
        enabled: true,
        narrative: { cron: "0 */6 * * *", enabled: false },
      }),
    ).toEqual([]);
  });

  it("rechaza narrative inválido (cron malo o tipos)", () => {
    const errs = validateScheduleValue({
      cron: "0 3 * * *",
      enabled: true,
      narrative: { cron: "no-es-cron", enabled: false },
    });
    expect(errs.join(" ")).toContain("narrative");
    expect(
      validateScheduleValue({
        cron: "0 3 * * *",
        enabled: true,
        narrative: { cron: "0 4 * * *", enabled: "sí" },
      }).join(" "),
    ).toContain("narrative");
  });

  it("el default siembra narrative desactivado", async () => {
    const cfg = (await getConfig(store.pg, "schedule")) as {
      narrative?: { cron: string; enabled: boolean };
    };
    expect(cfg.narrative?.enabled).toBe(false);
    expect(cfg.narrative?.cron).toBeTruthy();
  });
});

describe("SettingsService · horarios independientes", () => {
  it("updateNarrativeSchedule conserva el cron principal", async () => {
    const settings = new SettingsService(store.pg);
    await setConfig(store.pg, "schedule", {
      cron: "0 3 * * *",
      enabled: true,
      narrative: { cron: "0 4 * * *", enabled: false },
    });
    await settings.updateNarrativeSchedule({
      cron: "0 */6 * * *",
      enabled: "1",
    });
    const cfg = (await getConfig(store.pg, "schedule")) as {
      cron: string;
      enabled: boolean;
      narrative: { cron: string; enabled: boolean };
    };
    expect(cfg.cron).toBe("0 3 * * *");
    expect(cfg.enabled).toBe(true);
    expect(cfg.narrative).toEqual({ cron: "0 */6 * * *", enabled: true });
  });

  it("updateSchedule conserva narrative", async () => {
    const settings = new SettingsService(store.pg);
    await setConfig(store.pg, "schedule", {
      cron: "0 3 * * *",
      enabled: false,
      narrative: { cron: "0 4 * * *", enabled: true },
    });
    await settings.updateSchedule({ cron: "30 2 * * *", enabled: "1" });
    const cfg = (await getConfig(store.pg, "schedule")) as {
      cron: string;
      narrative: { cron: string; enabled: boolean };
    };
    expect(cfg.cron).toBe("30 2 * * *");
    expect(cfg.narrative.enabled).toBe(true);
  });
});

describe("/ui/config · horario narrativo y presets de corrida", () => {
  it("la pestaña Horario renderiza el form narrativo", async () => {
    const a = app();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain('action="/ui/config/schedule/narrative"');
    expect(html).toContain("Horario narrativo");
  });

  it("POST narrativo guarda y redirige con flash propio", async () => {
    const a = app();
    const res = await post(a, "/ui/config/schedule/narrative", {
      csrf: await csrf(a),
      cron: "0 */6 * * *",
      enabled: "1",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/ui/config?saved=schedule_narrative&tab=horario",
    );
    const cfg = (await getConfig(store.pg, "schedule")) as {
      narrative: { cron: string; enabled: boolean };
    };
    expect(cfg.narrative).toEqual({ cron: "0 */6 * * *", enabled: true });
  });

  it("el lanzador manual pasa el preset de tareas al pipeline", async () => {
    const llamadas: (CuratorTask[] | undefined)[] = [];
    const a = app({
      curator: {
        start: async (tareas?: CuratorTask[]) => {
          llamadas.push(tareas);
          return { done: Promise.resolve() };
        },
      },
    });
    // preset narrativas → las tareas NARRATIVE_TASKS
    let res = await post(a, "/ui/config/curate", {
      csrf: await csrf(a),
      preset: "narrativas",
    });
    expect(res.status).toBe(303);
    // preset omitido → todas (sin filtrar)
    res = await post(a, "/ui/config/curate", { csrf: await csrf(a) });
    expect(res.status).toBe(303);
    // preset inválido → página de error, no se lanza nada
    res = await post(a, "/ui/config/curate", {
      csrf: await csrf(a),
      preset: "cualcosa",
    });
    expect(res.status).not.toBe(303);
    expect(llamadas).toEqual([
      [...NARRATIVE_TASKS],
      undefined,
    ]);
  });

  it("«Última corrida» muestra las tareas del job", async () => {
    const jobId = randomUUID();
    await store.pg.query(
      `INSERT INTO jobs (id, kind, status, started_at, payload)
       VALUES ($1, 'curate', 'running', now(), $2::jsonb)`,
      [jobId, JSON.stringify({ tareas: ["estados", "tracks", "profile"] })],
    );
    const a = app();
    const html = await (
      await a.request("/ui/config?tab=horario", {
        headers: { Host: "127.0.0.1:8787" },
      })
    ).text();
    expect(html).toContain("tareas: estados, tracks, profile");
    expect(html).toContain("Corrida del curador en curso");
  });
});

describe("CuratorStore · trazabilidad de tareas en el job", () => {
  it("markJobDone fusiona el resumen sin borrar las tareas", async () => {
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const jobId = await cur.createJob("curate");
    await cur.markJobRunning(jobId, { tareas: ["tracks", "profile"] });
    await cur.markJobDone(jobId, { records_creados: 3 });
    const res = await store.pg.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(res.rows[0].payload.tareas).toEqual(["tracks", "profile"]);
    expect(res.rows[0].payload.records_creados).toBe(3);
  });
});