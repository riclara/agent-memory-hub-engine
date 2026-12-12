// H5 hermético (fake embeddings, sin red): set_state, feedback
// (decisión A: contradice_id opcional), review_queue y resolve_review.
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
  presentSetState,
  presentFeedback,
  presentReviewQueue,
  presentResolveReview,
  presentUpdateRecord,
} from "../src/memory/index.js";
import {
  STATE_TRANSITIONS,
  RECORD_STATES,
  type RecordState,
} from "../src/memory/types.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h5-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
  });
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
    "pi",
  );
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function nuevoRecord(texto = "hecho de prueba"): Promise<string> {
  const r = await service.remember({ texto, tipo: "fact" });
  return r.id;
}

async function estadoDe(id: string): Promise<string> {
  const res = await store.pg.query<{ state: string }>(
    "SELECT state FROM records WHERE id = $1",
    [id],
  );
  return res.rows[0].state;
}

describe("H5: set_state", () => {
  it("transición válida actualiza estado y audita (actor + justificación)", async () => {
    const id = await nuevoRecord();
    const res = await service.setState({
      id,
      estado: "backed",
      justificacion: "corroborado por dos fuentes",
    });
    expect(res).toEqual({ id, estado_anterior: "learning", estado: "backed" });
    expect(await estadoDe(id)).toBe("backed");

    const hist = await store.pg.query<{
      from_state: string | null;
      to_state: string;
      actor: string;
      justification: string;
    }>(
      `SELECT from_state, to_state, actor, justification
       FROM record_state_changes WHERE record_id = $1
       ORDER BY created_at`,
      [id],
    );
    // alta (remember) + la transición explícita.
    expect(hist.rows).toHaveLength(2);
    expect(hist.rows[1]).toEqual({
      from_state: "learning",
      to_state: "backed",
      actor: "pi",
      justification: "corroborado por dos fuentes",
    });
  });

  it("transición inválida → invalid_transition y no toca nada", async () => {
    const id = await nuevoRecord();
    // learning → learning no existe en la matriz (from === to).
    await expect(
      service.setState({ id, estado: "learning", justificacion: "x" }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(await estadoDe(id)).toBe("learning");
    const hist = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM record_state_changes WHERE record_id = $1",
      [id],
    );
    expect(Number(hist.rows[0].n)).toBe(1); // solo la auditoría de alta
  });

  it("justificación vacía → validation (incluida reactivar desde debunked)", async () => {
    const id = await nuevoRecord();
    await service.setState({
      id,
      estado: "debunked",
      justificacion: "error confirmado",
    });
    await expect(
      service.setState({ id, estado: "learning", justificacion: "   " }),
    ).rejects.toMatchObject({ code: "validation" });
    // Reactivación con justificación sí funciona y queda auditada.
    const res = await service.setState({
      id,
      estado: "learning",
      justificacion: "se detectó que el debunking era erróneo",
    });
    expect(res.estado_anterior).toBe("debunked");
    expect(await estadoDe(id)).toBe("learning");
  });

  it("estado destino inválido → validation; record inexistente → not_found", async () => {
    const id = await nuevoRecord();
    await expect(
      service.setState({ id, estado: "otro", justificacion: "x" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.setState({
        id: crypto.randomUUID(),
        estado: "backed",
        justificacion: "x",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("H5: feedback (decisión A)", () => {
  it("useful registra fila y NO cambia el estado", async () => {
    const id = await nuevoRecord();
    const res = await service.feedback({
      id,
      veredicto: "useful",
      nota: "me sirvió",
    });
    expect(res).toEqual({ id, registrado: true });
    expect(await estadoDe(id)).toBe("learning");
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback WHERE record_id = $1",
      [id],
    );
    expect(Number(fb.rows[0].n)).toBe(1);
  });

  it("contradicts CON target: relación + disputed + auditoría en una transacción", async () => {
    const fuente = await nuevoRecord("afirmación discutible");
    const target = await nuevoRecord("afirmación contraria");
    await service.feedback({
      id: fuente,
      veredicto: "contradicts",
      contradice_id: target,
      nota: "los datos no cuadran",
    });

    expect(await estadoDe(fuente)).toBe("disputed");
    // El target NO cambia de estado.
    expect(await estadoDe(target)).toBe("learning");

    const rel = await store.pg.query<{ kind: string }>(
      `SELECT kind FROM record_relations WHERE from_id = $1 AND to_id = $2`,
      [fuente, target],
    );
    expect(rel.rows).toHaveLength(1);
    expect(rel.rows[0].kind).toBe("contradicts");

    const audit = await store.pg.query<{
      to_state: string;
      actor: string;
      justification: string;
    }>(
      `SELECT to_state, actor, justification FROM record_state_changes
       WHERE record_id = $1 ORDER BY created_at`,
      [fuente],
    );
    expect(audit.rows[1]).toEqual({
      to_state: "disputed",
      actor: "feedback",
      justification: "los datos no cuadran",
    });
  });

  it("contradicts sin target: disputed + review item contradiction (D13)", async () => {
    const id = await nuevoRecord();
    await service.feedback({
      id,
      veredicto: "contradicts",
      nota: "suena falso pero no sé contra qué",
    });
    expect(await estadoDe(id)).toBe("disputed");
    const items = await store.pg.query<{
      kind: string;
      record_ids: string[];
      payload: { resumen: string };
    }>(`SELECT kind, record_ids, payload FROM review_items`);
    expect(items.rows).toHaveLength(1);
    expect(items.rows[0].kind).toBe("contradiction");
    expect(items.rows[0].record_ids).toEqual([id]);
    expect(items.rows[0].payload.resumen).toContain("suena falso");
  });

  it("relación contradicts no se duplica (feedback repetido es señal)", async () => {
    const a = await nuevoRecord("cara A");
    const b = await nuevoRecord("cara B");
    await service.feedback({ id: a, veredicto: "contradicts", contradice_id: b });
    await service.feedback({ id: a, veredicto: "contradicts", contradice_id: b });
    const rel = await store.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_relations
       WHERE from_id = $1 AND to_id = $2 AND kind = 'contradicts'`,
      [a, b],
    );
    expect(Number(rel.rows[0].n)).toBe(1);
    // Dos filas de feedback (señal repetida se conserva).
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback WHERE record_id = $1",
      [a],
    );
    expect(Number(fb.rows[0].n)).toBe(2);
  });

  it("validaciones: veredicto, contradice_id inválido/mismo/ausente, record inexistente", async () => {
    const id = await nuevoRecord();
    await expect(
      service.feedback({ id, veredicto: "love" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.feedback({ id, veredicto: "contradicts", contradice_id: "no-uuid" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.feedback({ id, veredicto: "contradicts", contradice_id: id }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.feedback({
        id,
        veredicto: "contradicts",
        contradice_id: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      service.feedback({ id: crypto.randomUUID(), veredicto: "useful" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("rollback: si falla la relación, no queda feedback ni disputed", async () => {
    const a = await nuevoRecord("cara A");
    const b = await nuevoRecord("cara B");
    // Trigger que rompe el insert de relaciones (como el test A4).
    await store.pg.query(
      `CREATE FUNCTION amh_block_relations() RETURNS trigger
       LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.kind = 'contradicts' THEN
           RAISE EXCEPTION 'block test';
         END IF;
         RETURN NEW;
       END $$`,
    );
    await store.pg.query(
      `CREATE TRIGGER trg_block BEFORE INSERT ON record_relations
       FOR EACH ROW EXECUTE FUNCTION amh_block_relations()`,
    );
    await expect(
      service.feedback({ id: a, veredicto: "contradicts", contradice_id: b }),
    ).rejects.toMatchObject({ code: "internal" });

    await store.pg.query(`DROP TRIGGER trg_block ON record_relations`);
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback WHERE record_id = $1",
      [a],
    );
    expect(Number(fb.rows[0].n)).toBe(0);
    expect(await estadoDe(a)).toBe("learning");
  });
});

describe("H5: review_queue y resolve_review", () => {
  async function insertItem(
    kind = "promotion",
    confidence: number | null = 0.71,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload, confidence)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        id,
        kind,
        [crypto.randomUUID()],
        JSON.stringify({ resumen: `item ${kind}` }),
        confidence,
      ],
    );
    return id;
  }

  it("review_queue: filtro, limite, total independiente y confidence numérico", async () => {
    const pendiente = await insertItem();
    await insertItem();
    // Un item ya resuelto no aparece en pending pero sí cuenta en
    // pendientes_total=false… verifiquemos el conteo:
    await store.pg.query(
      `UPDATE review_items SET status = 'accepted' WHERE id = $1`,
      [pendiente],
    );
    const res = await service.reviewQueue({});
    expect(res.items).toHaveLength(1); // quedó 1 pending (el otro se aceptó)
    expect(res.pendientes_total).toBe(1); // independientes del filtro
    expect(res.items[0].confidence).toBe(0.71);
    expect(typeof res.items[0].confidence).toBe("number");
    expect(res.items[0].record_ids.length).toBe(1);
    expect(res.items[0].creado_en).toMatch(
      /^\d{4}-\d{2}-\d{2}T/,
    );

    const aceptados = await service.reviewQueue({ estado: "accepted" });
    expect(aceptados.items).toHaveLength(1);
    expect(aceptados.items[0].id).toBe(pendiente);
  });

  it("review_queue valida estado y limite", async () => {
    await expect(
      service.reviewQueue({ estado: "otro" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.reviewQueue({ limite: 0 }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.reviewQueue({ limite: 101 }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("resolve_review marca accepted/dismissed con resolved_by y nota, sin borrar", async () => {
    const id = await insertItem();
    const res = await service.resolveReview({
      id,
      resolucion: "accepted",
      nota: "procedé con la promoción",
    });
    expect(res).toEqual({ id, resolucion: "accepted" });

    const row = await store.pg.query<{
      status: string;
      resolved_by: string;
      resolution_note: string;
      resolved_at: Date | null;
    }>(
      `SELECT status, resolved_by, resolution_note, resolved_at
       FROM review_items WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toMatchObject({
      status: "accepted",
      resolved_by: "pi",
      resolution_note: "procedé con la promoción",
    });
    expect(row.rows[0].resolved_at).toBeInstanceOf(Date);

    // Segunda resolución sobre item ya resuelto → validation.
    await expect(
      service.resolveReview({ id, resolucion: "dismissed" }),
    ).rejects.toMatchObject({ code: "validation" });
    // Not found y resolucion inválida.
    await expect(
      service.resolveReview({ id: crypto.randomUUID(), resolucion: "accepted" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      service.resolveReview({ id: await insertItem(), resolucion: "maybe" }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

describe("H5: concurrencia y validación de inputs (review H5)", () => {
  it("set_state concurrente: la matriz se evalúa contra el estado recién leído (P0-1)", async () => {
    const id = await nuevoRecord();
    // PGlite serializa queries; sin el fix (lectura fuera de la tx)
    // ambas auditarían learning→X. Con el fix, la segunda ve el
    // estado que dejó la primera.
    const results = await Promise.allSettled([
      service.setState({ id, estado: "backed", justificacion: "a" }),
      service.setState({ id, estado: "verified", justificacion: "b" }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok.length).toBe(2);

    const hist = await store.pg.query<{
      from_state: string | null;
      to_state: string;
    }>(
      `SELECT from_state, to_state FROM record_state_changes
       WHERE record_id = $1 AND from_state IS NOT NULL
       ORDER BY created_at, id`,
      [id],
    );
    // La cadena de auditoría es consistente: cada from_state es el
    // to_state anterior (nunca dos desde 'learning').
    expect(hist.rows).toHaveLength(2);
    const froms = hist.rows.map((r) => r.from_state);
    expect(new Set(froms).size).toBe(2); // p.ej. learning y backed
    // El segundo desde_state debe ser el primer to_state.
    expect(hist.rows[1].from_state).toBe(hist.rows[0].to_state);
  });

  it("feedback concurrente: una sola transición a disputed auditada (P0-1)", async () => {
    const fuente = await nuevoRecord();
    const t1 = await nuevoRecord("cara 1");
    const t2 = await nuevoRecord("cara 2");
    const results = await Promise.allSettled([
      service.feedback({ id: fuente, veredicto: "contradicts", contradice_id: t1 }),
      service.feedback({ id: fuente, veredicto: "contradicts", contradice_id: t2 }),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    const audit = await store.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_state_changes
       WHERE record_id = $1 AND to_state = 'disputed'`,
      [fuente],
    );
    // Solo una transición learning→disputed: la segunda ve disputed y
    // la matriz no permite disputed→disputed.
    expect(Number(audit.rows[0].n)).toBe(1);
    // Pero las dos señales de feedback y las dos relaciones quedan.
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback WHERE record_id = $1",
      [fuente],
    );
    expect(Number(fb.rows[0].n)).toBe(2);
    const rel = await store.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_relations
       WHERE from_id = $1 AND kind = 'contradicts'`,
      [fuente],
    );
    expect(Number(rel.rows[0].n)).toBe(2);
  });

  it("resolve_review concurrente: solo una resolución gana (P0-2)", async () => {
    const itemId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload)
       VALUES ($1, 'promotion', $2, $3::jsonb)`,
      [itemId, [], JSON.stringify({ resumen: "x" })],
    );
    const results = await Promise.allSettled([
      service.resolveReview({ id: itemId, resolucion: "accepted", nota: "uno" }),
      service.resolveReview({ id: itemId, resolucion: "dismissed", nota: "dos" }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    // La decisión ganadora es la única persistida.
    const row = await store.pg.query<{
      status: string;
      resolution_note: string;
    }>(`SELECT status, resolution_note FROM review_items WHERE id = $1`, [
      itemId,
    ]);
    expect(row.rows[0].status).toBe(
      (ok[0] as PromiseFulfilledResult<{ resolucion: string }>).value.resolucion,
    );
  });

  it("useful + contradice_id → validation, no se descarta en silencio (P1-1)", async () => {
    const id = await nuevoRecord();
    const target = await nuevoRecord();
    await expect(
      service.feedback({ id, veredicto: "useful", contradice_id: target }),
    ).rejects.toMatchObject({ code: "validation" });
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback",
    );
    expect(Number(fb.rows[0].n)).toBe(0);
  });

  it("uuid malformado → validation en set_state/feedback/resolve_review/get/read/update_record (P1-2)", async () => {
    await expect(
      service.setState({ id: "abc", estado: "backed", justificacion: "x" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.feedback({ id: "abc", veredicto: "useful" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.resolveReview({ id: "abc", resolucion: "accepted" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(service.get("abc")).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      service.read({ destino: "track", id: "abc" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.updateRecord({ id: "abc", texto: "x" }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("feedback sin target repetido: un solo review item pendiente (P2 dedupe)", async () => {
    const id = await nuevoRecord();
    await service.feedback({ id, veredicto: "contradicts", nota: "primera" });
    await service.feedback({ id, veredicto: "contradicts", nota: "segunda" });
    const items = await store.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM review_items
       WHERE kind = 'contradiction' AND status = 'pending'
         AND $1 = ANY(record_ids)`,
      [id],
    );
    expect(Number(items.rows[0].n)).toBe(1);
    // Las dos señales de feedback sí quedan.
    const fb = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feedback WHERE record_id = $1",
      [id],
    );
    expect(Number(fb.rows[0].n)).toBe(2);
  });

  it("matriz completa: todos los pares inválidos son self-transitions → invalid_transition", async () => {
    // STATE_TRANSITIONS permite todo par from≠to; los inválidos son
    // exactamente los self-pairs (uno por estado).
    const id = await nuevoRecord();
    for (const from of RECORD_STATES) {
      // Llevar el record a `from` (todas las transiciones cross son
      // válidas desde learning, salvo debunked→debunked que no existe).
      if (from !== "learning") {
        await service.setState({
          id,
          estado: from,
          justificacion: "setup",
        });
      }
      await expect(
        service.setState({ id, estado: from, justificacion: "self" }),
      ).rejects.toMatchObject({ code: "invalid_transition" });
      // Sanity: la matriz coincide con la regla (solo self es inválido).
      for (const to of RECORD_STATES) {
        const esperada = from === to ? false : true;
        expect(
          STATE_TRANSITIONS[from as RecordState].includes(to as RecordState),
        ).toBe(esperada);
      }
    }
  });

  it("review_queue: orden created_at DESC y limite=100", async () => {
    const base = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < 3; i++) {
      const when = new Date(base.getTime() + i * 60_000).toISOString();
      await store.pg.query(
        `INSERT INTO review_items (id, kind, record_ids, payload, created_at)
         VALUES ($1, 'promotion', $2, $3::jsonb, $4)`,
        [crypto.randomUUID(), [], JSON.stringify({ resumen: `item ${i}` }), when],
      );
    }
    const res = await service.reviewQueue({ limite: 100 });
    expect(res.items).toHaveLength(3);
    // DESC: el más reciente primero.
    const fechas = res.items.map((i) => i.creado_en);
    expect(fechas).toEqual([...fechas].sort().reverse());
  });

  it("presentUpdateRecord: claves exactas y fecha ISO", async () => {
    const id = await nuevoRecord();
    const dto = presentUpdateRecord(
      await service.updateRecord({ id, texto: "texto actualizado" }),
    );
    expect(Object.keys(dto).sort()).toEqual(["changed", "id", "updated_at"]);
    expect(dto.changed).toBe(true);
    expect(dto.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });
});

describe("H5: presenters", () => {
  it("forma contractual de set_state/feedback/review_queue/resolve_review", async () => {
    const id = await nuevoRecord();
    const setState = presentSetState(
      await service.setState({ id, estado: "backed", justificacion: "ok" }),
    );
    expect(Object.keys(setState).sort()).toEqual(
      ["estado", "estado_anterior", "id"].sort(),
    );

    const fb = presentFeedback(
      await service.feedback({ id, veredicto: "useful" }),
    );
    expect(Object.keys(fb).sort()).toEqual(["id", "registrado"]);

    const itemId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO review_items (id, kind, record_ids, payload, confidence)
       VALUES ($1, 'duplicate', $2, $3::jsonb, NULL)`,
      [itemId, [id], JSON.stringify({ resumen: "dup" })],
    );
    const queue = presentReviewQueue(await service.reviewQueue({}));
    expect(Object.keys(queue).sort()).toEqual(["items", "pendientes_total"]);
    expect(Object.keys(queue.items[0]).sort()).toEqual(
      ["confidence", "creado_en", "id", "kind", "record_ids", "resumen"].sort(),
    );
    expect(queue.items[0].confidence).toBeNull();

    const resolved = presentResolveReview(
      await service.resolveReview({ id: itemId, resolucion: "dismissed" }),
    );
    expect(Object.keys(resolved).sort()).toEqual(["id", "resolucion"]);
  });
});