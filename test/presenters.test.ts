// M2: los presenters serializan EXACTAMENTE la forma del contrato
// (docs/mcp-contract.md §Lectura): snake_case, fechas ISO, sin
// campos camelCase del dominio.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import {
  MemoryService,
  PgMemoryRepository,
  presentRecord,
  presentTrack,
  presentProfile,
  presentTrackSummaries,
} from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import { vecToSql } from "../src/memory/types.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-pres-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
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

const ISO_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("M2: forma contractual de los presenters", () => {
  it("presentRecord emite exactamente las claves del contrato", async () => {
    const cap = await service.capture({ texto: "fuente del hecho" });
    const recId = crypto.randomUUID();
    const provider = new FakeEmbeddingProvider("fake-model", 384);
    const [vec] = await provider.embed(["hecho documentado"]);
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES ($1, 'fact', 'backed', 'hecho documentado', $2, $3::vector, 'pi')`,
      [recId, ["k"], vecToSql(vec)],
    );
    await store.pg.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)`,
      [recId, cap.id],
    );
    await store.pg.query(
      `INSERT INTO record_state_changes (id, record_id, from_state, to_state, actor, justification)
       VALUES ($1, $2, NULL, 'learning', 'pi', 'alta')`,
      [crypto.randomUUID(), recId],
    );
    await store.pg.query(
      `INSERT INTO feedback (id, record_id, verdict, agent_id)
       VALUES ($1, $2, 'useful', 'pi')`,
      [crypto.randomUUID(), recId],
    );

    const detail = await service.get(recId);
    const dto = presentRecord(detail);

    expect(Object.keys(dto).sort()).toEqual(
      [
        "actualizado_en",
        "creado_en",
        "creado_por",
        "evidencia",
        "estado",
        "feedback_resumen",
        "historial_estados",
        "id",
        "keywords",
        "relaciones",
        "texto",
        "tipo",
      ].sort(),
    );
    expect(dto.creado_en).toMatch(ISO_RE);
    expect(dto.actualizado_en).toMatch(ISO_RE);
    expect(dto.evidencia[0]).toEqual({
      raw_id: cap.id,
      texto: "fuente del hecho",
      fuente: null,
      fecha: expect.stringMatching(ISO_RE),
    });
    expect(dto.historial_estados[0]).toEqual({
      de: null,
      a: "learning",
      actor: "pi",
      fecha: expect.stringMatching(ISO_RE),
    });
    expect(dto.feedback_resumen).toEqual({ useful: 1, contradicts: 0 });
    // Sin camelCase del dominio.
    expect(JSON.stringify(dto)).not.toMatch(
      /creadoPor|creadoEn|actualizadoEn|historialEstados|feedbackResumen|rawId/,
    );
  });

  it("presentTrack y presentProfile emiten la forma del contrato", async () => {
    const trackId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO topic_tracks (id, title, summary, narrative)
       VALUES ($1, 'T', 'S', 'N')`,
      [trackId],
    );
    await store.pg.query(
      `INSERT INTO profile (id, content, version) VALUES (1, 'P', 2)`,
    );

    const track = await service.read({ destino: "track", id: trackId });
    if (track.destino !== "track") throw new Error("destino inesperado");
    const trackDTO = presentTrack(track);
    expect(Object.keys(trackDTO).sort()).toEqual(
      ["actualizado_en", "evidencia", "id", "narrativa", "resumen", "titulo"].sort(),
    );
    expect(trackDTO.actualizado_en).toMatch(ISO_RE);
    expect(JSON.stringify(trackDTO)).not.toMatch(/actualizadoEn|recordId/);

    const profile = await service.read({ destino: "profile" });
    if (profile.destino !== "profile") throw new Error("destino inesperado");
    const profileDTO = presentProfile(profile);
    expect(Object.keys(profileDTO).sort()).toEqual(
      ["actualizado_en", "contenido", "version"].sort(),
    );
    expect(profileDTO.actualizado_en).toMatch(ISO_RE);
  });

  it("presentTrackSummaries emite la forma de list_tracks", async () => {
    const trackId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO topic_tracks (id, title, summary, narrative)
       VALUES ($1, 'T', 'S', 'N')`,
      [trackId],
    );
    const { tracks } = await service.listTracks();
    const dto = presentTrackSummaries(tracks);
    expect(dto.tracks).toHaveLength(1);
    expect(Object.keys(dto.tracks[0]).sort()).toEqual(
      ["actualizado_en", "id", "resumen", "titulo"].sort(),
    );
    expect(dto.tracks[0].actualizado_en).toMatch(ISO_RE);
  });
});