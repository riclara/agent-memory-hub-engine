import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { PgMemoryRepository } from "../src/memory/index.js";

let dataDir: string;
let store: Store | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-test-"));
});

afterEach(async () => {
  await store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

const insertRaw = (text: string, createdAt: string) =>
  store!.pg.query(
    `INSERT INTO raw_entries (id, text, embedding, created_at)
     VALUES (gen_random_uuid(), $1, array_fill(0.0::real, ARRAY[384])::vector, $2::timestamptz)`,
    [text, createdAt],
  );

describe("raws pendientes (watermark del curador)", () => {
  it("sin watermark, todos los raws están pendientes", async () => {
    store = await openTestStore(dataDir);
    await insertRaw("a", "2026-01-01T00:00:00Z");
    await insertRaw("b", "2026-01-02T00:00:00Z");

    const repo = PgMemoryRepository.fromStore(store.pg);
    expect(await repo.countPendingRaws()).toBe(2);

    const stats = await repo.getStats();
    expect(stats.raws).toBe(2);
    expect(stats.pendingRaws).toBe(2);
  });

  it("cuenta solo los raws posteriores al watermark", async () => {
    store = await openTestStore(dataDir);
    await insertRaw("viejo", "2026-01-01T00:00:00Z");
    await insertRaw("nuevo", "2026-01-02T00:00:00Z");

    // Watermark sobre el raw viejo: el nuevo queda pendiente.
    const wm = await store.pg.query<{ id: string; created_at: Date }>(
      `SELECT id, created_at FROM raw_entries WHERE text = 'viejo'`,
    );
    const { id, created_at } = wm.rows[0];
    await store.pg.query(
      `INSERT INTO curator_state (key, value) VALUES ('watermark', $1::jsonb)`,
      [JSON.stringify({ at: created_at.toISOString(), id })],
    );

    const repo = PgMemoryRepository.fromStore(store.pg);
    expect(await repo.countPendingRaws()).toBe(1);

    const stats = await repo.getStats();
    expect(stats.raws).toBe(2);
    expect(stats.pendingRaws).toBe(1);
  });

  it("desempata timestamps iguales por id (mismo criterio que listRawAfter)", async () => {
    store = await openTestStore(dataDir);
    const t = "2026-01-01T00:00:00Z";
    await insertRaw("uno", t);
    await insertRaw("dos", t);

    const rows = await store.pg.query<{ id: string }>(
      `SELECT id FROM raw_entries ORDER BY created_at, id`,
    );
    const [primero, segundo] = rows.rows;
    await store.pg.query(
      `INSERT INTO curator_state (key, value) VALUES ('watermark', $1::jsonb)`,
      [JSON.stringify({ at: t, id: primero.id })],
    );

    const repo = PgMemoryRepository.fromStore(store.pg);
    // El segundo raw tiene el mismo created_at pero id mayor → pendiente.
    expect(await repo.countPendingRaws()).toBe(1);
    expect(segundo.id).toBeTruthy();
  });
});