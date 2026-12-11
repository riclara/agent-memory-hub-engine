// Destilación progresiva con grounding (causa raíz de los duplicados, dic
// 2026): la extracción (4a) va sin contexto de memoria y el grounding (4b)
// juzga cada candidato contra SU vecindario dirigido (top-N records
// relacionados, texto completo). El hecho cubierto se marca `skip` +
// `target_id` desde el grounding, en vez de re-destilarlo. Esto evita el
// trabajo humano de la cola de duplicados.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { runCurator, type CuratorDeps } from "../src/curator/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import {
  MockCuratorLLM,
  MockDecisionProvider,
} from "./helpers/curator-mocks.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let embeddings: FakeEmbeddingProvider;
let llm: MockCuratorLLM;
let decision: MockDecisionProvider;

// Pareja con prefijo compartido: el embedding fake les da similitud ~0.85,
// suficiente para que el vecindario dirigido (piso 0.5) encuentre el record.
const TEXTO_VIEJO = "LiteLLM de valle fijado por digest en v1.106.12";
const TEXTO_NUEVO = "LiteLLM de valle actualizado por digest a v1.109.5";
const UUID_CERO = "00000000-0000-0000-0000-000000000000";

function deps(candidateThreshold = 0.3): CuratorDeps {
  return {
    pg: store.pg,
    embeddings,
    decision,
    llm,
    thresholds: { high: 0.9, low: 0.5 },
    candidateThreshold,
    autoSkipSimilarity: 0.85,
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-distill-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  embeddings = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    embeddings,
    "pi",
  );
  llm = new MockCuratorLLM();
  decision = new MockDecisionProvider();
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function countRecords(): Promise<number> {
  const res = await store.pg.query("SELECT count(*)::int AS n FROM records");
  return res.rows[0].n as number;
}

describe("destilación progresiva: grounding dirigido por candidato", () => {
  // Candidato scripteado SIN el prefijo del mock ("destilado de: "): el
  // embedding fake es posicional y el prefijo desplaza la similitud (0.85 →
  // 0.28, bajo el piso 0.5). Con el texto alineado el hit vectorial queda
  // garantizado; en producción el candidato ES el record extraído (sin prefijo).
  function candidatoTextoNuevos(rawId: string) {
    llm.distilled = [
      {
        texto: TEXTO_NUEVO,
        tipo: "fact",
        keywords: [],
        raw_ids: [rawId],
        accion: "store",
        target_id: null,
      },
    ];
  }

  it("el groundizador recibe el vecindario dirigido del candidato (texto completo)", async () => {
    const r1 = await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
    const raw = await service.capture({ texto: TEXTO_NUEVO });
    candidatoTextoNuevos(raw.id);

    // candidateThreshold alto para que el flujo posterior no dependa del
    // dictamen: este test mira SOLO que el contexto dirigido llegue a ground().
    await runCurator(deps(0.99));

    expect(llm.groundCalls.length).toBeGreaterThanOrEqual(1);
    const contexto = llm.groundCalls[0].contexto;
    const entrado = contexto.find((e) => e.id === r1.id);
    expect(entrado, "el record relacionado debe entrar al contexto").toBeDefined();
    expect(entrado!.texto).toBe(TEXTO_VIEJO); // texto completo, sin truncado
  });

  it("skip con target_id válido → no se inserta, no ensucia la cola y queda auditado", async () => {
    const r1 = await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
    const raw = await service.capture({ texto: TEXTO_NUEVO });
    candidatoTextoNuevos(raw.id);

    // El grounding marca el hecho como CUBIERTO por el record existente.
    llm.grounded = [{ indice: 0, accion: "skip", target_id: r1.id }];

    const { resumen } = await runCurator(deps());

    expect(resumen.records_creados).toBe(0);
    expect(resumen.review_items_creados).toBe(0); // cero trabajo humano
    expect(await countRecords()).toBe(1); // solo el existente

    // Trazabilidad: el "ya estaba cubierto" queda auditado.
    const aud = await store.pg.query<{ kind: string }>(
      "SELECT kind FROM curator_decisions WHERE kind = 'duplicate'",
    );
    expect(aud.rows.length).toBeGreaterThanOrEqual(1);
  });

  it("skip con target_id fuera del contexto → degrada a store (no explota)", async () => {
    await service.remember({ texto: TEXTO_VIEJO, tipo: "fact" });
    const raw = await service.capture({ texto: TEXTO_NUEVO });
    candidatoTextoNuevos(raw.id);

    // El target no figura en el contexto dirigido: prohibido inventar ids.
    llm.grounded = [{ indice: 0, accion: "skip", target_id: UUID_CERO }];

    const { resumen } = await runCurator(deps(0.99));

    expect(resumen.records_creados).toBe(1);
    expect(await countRecords()).toBe(2); // el existente + el nuevo
  });

  it("sin vecinos sobre el piso → fast-path: no se llama a ground()", async () => {
    // Memoria con un record de OTRO dominio: el candidato no tiene vecinos.
    await service.remember({
      texto: "zzqwx otro dominio irrelevante",
      tipo: "fact",
    });
    await service.capture({ texto: TEXTO_NUEVO });

    await runCurator(deps(0.99));

    expect(llm.distillCalls).toBe(1);
    expect(llm.groundCalls.length).toBe(0); // fast-path
    expect(await countRecords()).toBe(2); // el ajeno + el nuevo (store)
  });
});
