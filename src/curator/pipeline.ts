// H6: pipeline del curador (docs/curator.md).
//
// Corrida atómica por lote: cada lote de raws se procesa dentro de una
// transacción que incluye el avance del watermark. Si un provider cae,
// el lote revierte completo y el watermark no avanza → reintentar un
// job fallido NO re-procesa lo ya consolidado (aceptación H6).
//
// Patrones heredados de la review H5: lecturas dentro de la tx,
// transiciones validadas contra la matriz, auditoría en toda
// transición, ids validados antes de las queries.
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "../memory/errors.js";
import { PgMemoryRepository, type SqlExecutor } from "../memory/repository.js";
import {
  isValidTransition,
  RECORD_TYPES,
  type RecordState,
  type RecordType,
  type ReviewPayload,
} from "../memory/types.js";
import { CuratorStore } from "./store.js";
import {
  CURATOR_TASKS,
  type CuratorLLMProvider,
  type CuratorSummary,
  type CuratorTask,
  type DecisionProvider,
  type DecisionThresholds,
  type DistilledRecord,
} from "./types.js";

const DEFAULT_BATCH_SIZE = 20;
export const MAX_TRACKS = 20;
export const PROFILE_MAX_CHARS = 8000;
const WATERMARK_KEY = "watermark";
const LAST_TRACKS_KEY = "last_tracks_at";
const LAST_PROFILE_KEY = "last_profile_at";
const CORROBORATION_MIN = 2;

export interface CuratorDeps {
  /** Instancia raíz (abre transacciones). */
  pg: PGlite;
  decision: DecisionProvider;
  llm: CuratorLLMProvider;
  embeddings: EmbeddingProvider;
  thresholds: DecisionThresholds;
  candidateThreshold: number;
}

export interface RunCuratorOptions {
  tareas?: CuratorTask[];
  batchSize?: number;
}

export interface RunCuratorResult {
  jobId: string;
  resumen: CuratorSummary;
}

interface Watermark {
  at: string;
  id: string;
}

/**
 * Corre el pipeline completo (etapas filtradas por `tareas`).
 * Crea un job `curate`, lo marca running/done/failed y devuelve el
 * resumen del contrato MCP `run_curator`.
 */
export async function runCurator(
  deps: CuratorDeps,
  opts: RunCuratorOptions = {},
): Promise<RunCuratorResult> {
  const tareas = new Set<CuratorTask>(opts.tareas ?? [...CURATOR_TASKS]);
  for (const t of tareas) {
    if (!CURATOR_TASKS.includes(t)) {
      throw new ToolError(
        "validation",
        `tarea inválida: ${t}. Válidas: ${CURATOR_TASKS.join(", ")}`,
      );
    }
  }
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new ToolError("validation", "batchSize inválido");
  }

  const root = new CuratorStore(deps.pg as unknown as SqlExecutor);
  const jobId = await root.createJob("curate");
  await root.markJobRunning(jobId);

  const resumen: CuratorSummary = {
    raw_procesados: 0,
    records_creados: 0,
    records_actualizados: 0,
    transiciones_estado: 0,
    tracks_actualizados: 0,
    profile_refrescado: false,
    review_items_creados: 0,
  };

  try {
    const haceLotes = tareas.has("destilar") || tareas.has("reconciliar");
    if (haceLotes) {
      await runBatchLoop(deps, batchSize, resumen);
    }
    if (tareas.has("estados")) await runEstados(deps, resumen);
    if (tareas.has("tracks")) await runTracks(deps, resumen);
    if (tareas.has("profile")) await runProfile(deps, resumen);

    await root.markJobDone(jobId, resumen);
    return { jobId, resumen };
  } catch (err) {
    // Provider caído o error inesperado: el job queda failed con el
    // error; los lotes ya commiteados conservan su watermark (data
    // consistente, reintentable).
    await root
      .markJobFailed(jobId, err instanceof Error ? err.message : String(err))
      .catch(() => {});
    throw err;
  }
}

// --- Lote: ingest → destilar → reconciliar → estados (por lote) ---

async function runBatchLoop(
  deps: CuratorDeps,
  batchSize: number,
  resumen: CuratorSummary,
): Promise<void> {
  let cursor: Watermark | null = await readWatermark(deps);
  for (;;) {
    const probe = new CuratorStore(deps.pg as unknown as SqlExecutor);
    const raws = await probe.listRawAfter(cursor, batchSize);
    if (raws.length === 0) break;

    // Embeddings fuera de la tx (provider externo/pesado).
    const destilados = await deps.llm.distill(
      raws.map((r) => ({ id: r.id, text: r.text })),
    );

    await deps.pg.transaction(async (tx) => {
      const exec = tx as unknown as SqlExecutor;
      const mem = new PgMemoryRepository(exec);
      const cur = new CuratorStore(exec);

      const idsLote = new Set(raws.map((r) => r.id));
      // El watermark avanza al último raw del lote (orden created_at,id).
      const last = raws[raws.length - 1];
      const cursorLote: Watermark = {
        at: last.createdAt.toISOString(),
        id: last.id,
      };

      for (const d of destilados) {
        await applyDistilled(mem, cur, deps, d, idsLote, resumen);
      }

      await cur.setCuratorState(WATERMARK_KEY, cursorLote);
    });

    cursor = await readWatermark(deps);
    resumen.raw_procesados += raws.length;
  }
}

async function readWatermark(deps: CuratorDeps): Promise<Watermark | null> {
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  return cur.getCuratorState<Watermark>(WATERMARK_KEY);
}

/**
 * Aplica un record destilado: valida provenance, pasa por el dictamen
 * de duplicado/contradicción y aplica la acción según confianza
 * (alta → autónoma y auditada; media → review_items; baja → ignora).
 */
async function applyDistilled(
  mem: PgMemoryRepository,
  cur: CuratorStore,
  deps: CuratorDeps,
  d: DistilledRecord,
  idsLote: Set<string>,
  resumen: CuratorSummary,
): Promise<void> {
  // Validaciones del output del LLM (prohibido inventar provenance).
  if (!d.texto || !d.texto.trim()) return;
  if (!RECORD_TYPES.includes(d.tipo)) {
    await queueReview(mem, {
      kind: "type",
      recordIds: [],
      resumen: `Record destilado con tipo inválido (${String(d.tipo)}): ${d.texto.slice(0, 120)}`,
      evidencia: { raw_ids: d.raw_ids },
      confidence: null,
    });
    resumen.review_items_creados += 1;
    return;
  }
  const rawIds = (d.raw_ids ?? []).filter((id) => idsLote.has(id));
  if (rawIds.length === 0) {
    // Provenance obligatoria: sin raw_ids reales del lote no se inserta.
    await queueReview(mem, {
      kind: "duplicate",
      recordIds: [],
      resumen: `Record destilado sin provenance válida: ${d.texto.slice(0, 120)}`,
      evidencia: { raw_ids: d.raw_ids },
      confidence: null,
    });
    resumen.review_items_creados += 1;
    return;
  }

  const [vec] = await deps.embeddings.embed([d.texto]);
  const candidatos = await mem.findDuplicateCandidates(
    vec,
    deps.candidateThreshold,
    d.keywords ?? [],
    5,
  );

  if (candidatos.length > 0) {
    const top = candidatos[0];
    const dup = await deps.decision.decide({
      kind: "duplicate",
      a: d.texto,
      b: top.text,
    });
    const resDup = classify(dup.confidence, deps.thresholds);

    if (resDup === "high" && dup.yes) {
      switch (dup.action ?? "store") {
        case "skip":
          return; // no se crea nada; la candidata existente gana.
        case "update": {
          await mem.updateRecordFields(top.id, {
            text: d.texto,
            keywords: d.keywords ?? [],
            embedding: vec,
          });
          for (const rawId of rawIds) await cur.insertRecordSource(top.id, rawId);
          resumen.records_actualizados += 1;
          return;
        }
        case "merge": {
          const id = await insertRecord(mem, cur, d, vec, rawIds);
          await mem.insertRelation({
            id: crypto.randomUUID(),
            fromId: id,
            toId: top.id,
            kind: "merged_into",
            note: "merge por dictamen del curador",
          });
          resumen.records_creados += 1;
          return;
        }
        case "store":
        default:
          await insertRecord(mem, cur, d, vec, rawIds);
          resumen.records_creados += 1;
          return;
      }
    }

    if (resDup === "mid") {
      // Confianza media: nada se pierde → cola de revisión (D13).
      await queueReview(mem, {
        kind: "duplicate",
        recordIds: [],
        resumen: `Posible duplicado (confianza ${dup.confidence.toFixed(2)}): ${d.texto.slice(0, 120)}`,
        evidencia: {
          candidato: { id: top.id, text: top.text },
          decision: dup,
          raw_ids: rawIds,
        },
        // El contrato solo admite promotion|link|merge|retype en
        // accion_sugerida; para un duplicado de confianza media la
        // sugerencia natural es fusionar (merge). El resto de acciones
        // (skip/update/store) quedan en la evidencia para el humano.
        accionSugerida:
          dup.action === "merge" || dup.action === "update"
            ? { tipo: "merge", record_id: top.id }
            : undefined,
        confidence: dup.confidence,
      });
      resumen.review_items_creados += 1;
      // La candidata se conserva; la destilada NO se inserta en silencio
      // (la decisión humana es la que resuelve, D13).
      return;
    }
    // Baja: se ignora el par de duplicado... pero si hay candidata
    // similar, igual preguntamos contradicción (preferimos ruido
    // revisable a perder una contradicción, curator.md).
  }

  // Contradicción contra el candidato más similar (si lo hay).
  const candidatosDup = await mem.findDuplicateCandidates(
    vec,
    deps.candidateThreshold,
    d.keywords ?? [],
    1,
  );
  if (candidatosDup.length > 0) {
    const top = candidatosDup[0];
    const con = await deps.decision.decide({
      kind: "contradiction",
      a: d.texto,
      b: top.text,
    });
    const resCon = classify(con.confidence, deps.thresholds);
    if (resCon === "high" && con.yes) {
      const id = await insertRecord(mem, cur, d, vec, rawIds);
      await mem.insertRelation({
        id: crypto.randomUUID(),
        fromId: id,
        toId: top.id,
        kind: "contradicts",
        note: con.reason ?? "contradicción detectada por el curador",
      });
      // Ambos a disputed (matriz validada; auditoría actor=curator:decision).
      await transitionTo(mem, id, "disputed", "curator:decision", "contradicción con dictamen de confianza alta");
      const other = await mem.getRecord(top.id);
      if (other && isValidTransition(other.state, "disputed")) {
        await transitionTo(mem, top.id, "disputed", "curator:decision", "contradicción con dictamen de confianza alta");
      }
      resumen.records_creados += 1;
      resumen.transiciones_estado += 2;
      return;
    }
    if (resCon === "mid") {
      await queueReview(mem, {
        kind: "contradiction",
        recordIds: [],
        resumen: `Posible contradicción (confianza ${con.confidence.toFixed(2)}): ${d.texto.slice(0, 120)}`,
        evidencia: {
          candidato: { id: top.id, text: top.text },
          decision: con,
          raw_ids: rawIds,
        },
        confidence: con.confidence,
      });
      resumen.review_items_creados += 1;
      // La candidata se conserva igual (nada se pierde).
      await insertRecord(mem, cur, d, vec, rawIds);
      resumen.records_creados += 1;
      return;
    }
  }

  // Sin señal fuerte: se guarda como record nuevo en learning.
  await insertRecord(mem, cur, d, vec, rawIds);
  resumen.records_creados += 1;
}

async function insertRecord(
  mem: PgMemoryRepository,
  cur: CuratorStore,
  d: DistilledRecord,
  vec: Float32Array,
  rawIds: string[],
): Promise<string> {
  const id = crypto.randomUUID();
  await mem.insertRecord({
    id,
    type: d.tipo,
    text: d.texto,
    keywords: d.keywords ?? [],
    embedding: vec,
    source: "curator",
    createdBy: "curator",
  });
  for (const rawId of rawIds) await cur.insertRecordSource(id, rawId);
  await mem.insertStateChange({
    id: crypto.randomUUID(),
    recordId: id,
    fromState: null,
    toState: "learning",
    actor: "curator",
    justification: "alta por destilación",
  });
  return id;
}

// --- Etapa 6: estados (promoción por corroboración) ---

async function runEstados(
  deps: CuratorDeps,
  resumen: CuratorSummary,
): Promise<void> {
  await deps.pg.transaction(async (tx) => {
    const exec = tx as unknown as SqlExecutor;
    const mem = new PgMemoryRepository(exec);
    const cur = new CuratorStore(exec);

    const promotables = await cur.listPromotableRecords(CORROBORATION_MIN);
    for (const r of promotables) {
      if (isValidTransition("learning", "backed")) {
        await transitionTo(
          mem,
          r.id,
          "backed",
          "curator",
          `corroboración: ≥${CORROBORATION_MIN} feedbacks useful distintos`,
        );
        resumen.transiciones_estado += 1;
      }
    }
  });
}

// --- Etapa 7: tracks ---

async function runTracks(
  deps: CuratorDeps,
  resumen: CuratorSummary,
): Promise<void> {
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  const last = await cur.getCuratorState<string>(LAST_TRACKS_KEY);
  // Trigger estilo NapMem evaluado en batch: solo si hay records
  // nuevos/actualizados desde la última corrida de tracks.
  if (last) {
    const nuevos = await cur.countRecordsSince(last);
    if (nuevos === 0) return;
  }
  const records = await cur.listRecordsForCurator(100);

  const existing = await cur.listTracksLite();
  const proposals = await deps.llm.consolidateTracks(
    records.map((r) => ({ id: r.id, text: r.text, type: r.type as RecordType })),
    existing,
  );

  // Budget duro: ≤ MAX_TRACKS en total (existentes + nuevos).
  const slots = Math.max(0, MAX_TRACKS - (await cur.countTracks()));
  const nuevas = proposals.filter((p) => p.id === null).slice(0, slots);
  const actualizaciones = proposals.filter((p) => p.id !== null);

  await deps.pg.transaction(async (tx) => {
    const exec = tx as unknown as SqlExecutor;
    const c = new CuratorStore(exec);

    const existentes = new Set(
      (await c.listTracksLite()).map((t) => t.id),
    );
    for (const p of actualizaciones) {
      if (!existentes.has(p.id as string)) continue;
      await c.updateTrack({
        id: p.id as string,
        titulo: p.titulo,
        resumen: p.resumen,
        narrativa: p.narrativa,
      });
      const validos = await c.filterExistingRecordIds(p.record_ids ?? []);
      await c.replaceTrackEvidence(p.id as string, validos);
      resumen.tracks_actualizados += 1;
    }
    for (const p of nuevas) {
      const id = crypto.randomUUID();
      const [vec] = await deps.embeddings.embed([p.narrativa]);
      await c.insertTrack({
        id,
        titulo: p.titulo,
        resumen: p.resumen,
        narrativa: p.narrativa,
        embedding: vec,
      });
      const validos = await c.filterExistingRecordIds(p.record_ids ?? []);
      await c.replaceTrackEvidence(id, validos);
      resumen.tracks_actualizados += 1;
    }
    await c.setCuratorState(LAST_TRACKS_KEY, new Date().toISOString());
  });
}

// --- Etapa 8: profile ---

async function runProfile(
  deps: CuratorDeps,
  resumen: CuratorSummary,
): Promise<void> {
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  const last = await cur.getCuratorState<string>(LAST_PROFILE_KEY);
  if (last) {
    const nuevos = await cur.countRecordsSince(last);
    if (nuevos === 0) return;
  }
  const current = await cur.getProfileContent();
  const records = await cur.listRecordsForCurator(50);

  const texto = await deps.llm.refreshProfile(
    current?.content ?? null,
    records.map((r) => ({ id: r.id, text: r.text, type: r.type as RecordType })),
  );

  // Budget + validación: salida inválida → history valid=false y se
  // conserva la versión anterior (curator.md, D7).
  const valido =
    typeof texto === "string" &&
    texto.trim().length > 0 &&
    texto.length <= PROFILE_MAX_CHARS;
  const version = (current?.version ?? 0) + 1;

  await deps.pg.transaction(async (tx) => {
    const c = new CuratorStore(tx as unknown as SqlExecutor);
    await c.saveProfileVersion({
      content: valido ? texto : (current?.content ?? ""),
      version,
      valid: valido,
    });
    await c.setCuratorState(LAST_PROFILE_KEY, new Date().toISOString());
    if (valido) resumen.profile_refrescado = true;
  });
}

// --- helpers ---

type Confianza = "high" | "mid" | "low";

function classify(
  confidence: number,
  th: DecisionThresholds,
): Confianza {
  if (confidence >= th.high) return "high";
  if (confidence >= th.low) return "mid";
  return "low";
}

async function transitionTo(
  mem: PgMemoryRepository,
  recordId: string,
  to: RecordState,
  actor: string,
  justification: string,
): Promise<void> {
  const record = await mem.getRecord(recordId);
  if (!record || !isValidTransition(record.state, to)) return;
  await mem.updateRecordState(recordId, to);
  await mem.insertStateChange({
    id: crypto.randomUUID(),
    recordId,
    fromState: record.state,
    toState: to,
    actor,
    justification,
  });
}

interface QueueReviewArgs {
  kind: "promotion" | "contradiction" | "duplicate" | "low_confidence" | "type";
  recordIds: string[];
  resumen: string;
  evidencia?: Record<string, unknown>;
  accionSugerida?: {
    tipo: "promotion" | "link" | "merge" | "retype";
    record_id?: string;
    estado?: RecordState;
  };
  confidence: number | null;
}

async function queueReview(
  mem: PgMemoryRepository,
  args: QueueReviewArgs,
): Promise<void> {
  const payload: ReviewPayload = { resumen: args.resumen };
  if (args.evidencia) payload.evidencia = args.evidencia;
  if (args.accionSugerida) payload.accion_sugerida = args.accionSugerida;
  await mem.insertReviewItem({
    id: crypto.randomUUID(),
    kind: args.kind,
    recordIds: args.recordIds,
    payload,
    confidence: args.confidence,
  });
}