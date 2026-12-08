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
//
// Fixes de la review H6 (commit 1c7c3c1):
// - P0-1: lock de corrida (mutex in-process; D2 = un solo proceso).
// - P0-2: D4 — assertEmbeddingSealed + sealIndexMeta antes/escribiendo.
// - P0-3: duplicado de confianza media inserta el record y encola con
//   record_ids=[nuevo, top] → el merge sugerido es ejecutable al aceptar.
// - P0-4: candidatos por similitud pura (findSimilarRecords), sin
//   exigir keywords solapadas.
// - P1-1: `accion`/`target_id` de la destilación se usan como hint validado.
// - P1-2: merge une provenance (copy de las fuentes del target al nuevo).
// - P1-3: contradicción de confianza baja también va a revisión.
// - P1-4: provenance estricta — un raw_id fuera del lote rechaza el record.
// - P1-5: transiciones_estado cuenta solo transiciones reales.
// - P1-6: dictamen de tipo (si el tipo destilado es inválido) y de
//   corroboración (promueve al candidato a `verified` con confianza alta).
import type { PGlite } from "@electric-sql/pglite";
import {
  assertEmbeddingSealed,
  sealIndexMeta,
  type Pg as EmbeddingPg,
} from "../embeddings/assert.js";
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
import { isUuid } from "../memory/uuid.js";
import { CuratorStore } from "./store.js";
import {
  CURATOR_MAX_TIMEOUT_MS,
  CURATOR_TASKS,
  type CuratorDecisionKind,
  type CuratorLLMProvider,
  type CuratorSummary,
  type CuratorTask,
  type Decision,
  type DecisionProvider,
  type DecisionThresholds,
  type DistilledRecord,
  type TrackProposal,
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
  /**
   * Provider de decisiones (Jev). Opcional en el tipo para construirlo
   * de forma lazy según `tareas` (P1-9); las etapas que lo usan pasan
   * por `requireDecision`.
   */
  decision?: DecisionProvider;
  /** LLM generativo (destilar/tracks/profile). Opcional (P1-9). */
  llm?: CuratorLLMProvider;
  embeddings: EmbeddingProvider;
  thresholds: DecisionThresholds;
  candidateThreshold: number;
  /**
   * Timeout por defecto de la corrida (ms; 0 = sin timeout). Default de
   * `config.curator.timeout_ms`; `run_curator`/`amh curate` pueden
   * sobreescribirlo por corrida.
   */
  timeoutMs?: number;
}

export interface RunCuratorOptions {
  tareas?: CuratorTask[];
  batchSize?: number;
  /** Timeout de ESTA corrida (ms; 0 = sin timeout). Si se omite, vale `deps.timeoutMs`. */
  timeoutMs?: number;
}

export interface RunCuratorResult {
  jobId: string;
  resumen: CuratorSummary;
}

interface Watermark {
  at: string;
  id: string;
}

// --- P0-1: lock de corrida ---
//
// El hub es un solo proceso dueño del data dir (D2), así que un mutex
// in-process basta para que scheduler + CLI + MCP no procesen el mismo
// raw en paralelo. Las corridas se serializan: la segunda espera a que
// la primera termine (y para entonces el watermark ya avanzó, así que
// no re-procesa). Si una corrida falla, la siguiente igual arranca.
let runLock: Promise<unknown> = Promise.resolve();

function withRunLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = runLock.then(fn, fn);
  runLock = run.then(
    () => {},
    () => {},
  );
  return run;
}

function requireDecision(deps: CuratorDeps): DecisionProvider {
  if (!deps.decision) {
    throw new ToolError(
      "curator_unavailable",
      "el provider de decisiones no está configurado (config.decision.url)",
    );
  }
  return deps.decision;
}

function requireLLM(deps: CuratorDeps): CuratorLLMProvider {
  if (!deps.llm) {
    throw new ToolError(
      "curator_unavailable",
      "el curador LLM no está configurado (config.curator.url)",
    );
  }
  return deps.llm;
}

/**
 * Corre el pipeline completo (etapas filtradas por `tareas`).
 * Crea un job `curate`, lo marca running/done/failed y devuelve el
 * resumen del contrato MCP `run_curator`.
 *
 * `destilar` y `reconciliar` son una unidad indivisible (el lote se
 * destila y se reconcilia en la misma tx); pedir una u otra corre el
 * pipeline de lotes. `estados`, `tracks` y `profile` son independientes.
 *
 * **Timeout cooperativo** (deuda de H8 cerrada): si `timeoutMs > 0`, al
 * vencer se aborta un `AbortController` cuyo `reason` es
 * `ToolError("curator_timeout")`. El abort se chequea en las fronteras
 * de etapa y dentro de las tx: la corrida SE DETIENE de verdad (no solo
 * responde antes al cliente), el job queda `failed` y el watermark solo
 * avanza en tx commiteadas → reintentar es seguro. Nota: el timer
 * arranca DESPUÉS de adquirir el lock de corrida (cubrir la espera de
 * otra corrida haría falta un lock signal-aware; fuera de alcance).
 */
export async function runCurator(
  deps: CuratorDeps,
  opts: RunCuratorOptions = {},
): Promise<RunCuratorResult> {
  return withRunLock(() => {
    const timeoutMs = opts.timeoutMs ?? deps.timeoutMs ?? 0;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > CURATOR_MAX_TIMEOUT_MS
    ) {
      throw new ToolError(
        "validation",
        `timeoutMs inválido: ${String(timeoutMs)}. Debe ser entero entre 0 y ${CURATOR_MAX_TIMEOUT_MS}`,
      );
    }
    const ac = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(
            () =>
              ac.abort(
                new ToolError(
                  "curator_timeout",
                  `run_curator excedió ${timeoutMs} ms`,
                ),
              ),
            timeoutMs,
          )
        : null;
    timer?.unref?.();
    return runCuratorInner(deps, opts, ac.signal).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  });
}

async function runCuratorInner(
  deps: CuratorDeps,
  opts: RunCuratorOptions,
  signal: AbortSignal,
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

  // P0-2 (D4): fail-loud ANTES de escribir cualquier embedding. Solo se
  // valida si la corrida escribe vectores (destilar/reconciliar/tracks);
  // estados/profile solo leen records y no deben fallar por un índice
  // legacy sin sellar (P2-6, decisión documentada en curator.md).
  const escribeEmbeddings =
    tareas.has("destilar") || tareas.has("reconciliar") || tareas.has("tracks");
  if (escribeEmbeddings) {
    await assertEmbeddingSealed(deps.pg as unknown as EmbeddingPg, deps.embeddings);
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
      await runBatchLoop(deps, batchSize, resumen, signal, jobId);
    }
    throwIfAborted(signal);
    if (tareas.has("estados")) await runEstados(deps, resumen, signal);
    throwIfAborted(signal);
    if (tareas.has("tracks")) await runTracks(deps, resumen, signal);
    throwIfAborted(signal);
    if (tareas.has("profile")) await runProfile(deps, resumen, signal);
    // Chequeo FINAL antes de marcar done: `runProfile` puede retornar
    // temprano (early-return por "sin records nuevos") con el timeout ya
    // disparado; sin este chequeo el job quedaría `done` pese a haber
    // expirado (P1 de la review del cierre).
    throwIfAborted(signal);

    await root.markJobDone(jobId, resumen);
    return { jobId, resumen };
  } catch (err) {
    // Provider caído, error inesperado o TIMEOUT de la corrida: el job
    // queda failed con el error; los lotes ya commiteados conservan su
    // watermark (data consistente, reintentable).
    await root
      .markJobFailed(jobId, err instanceof Error ? err.message : String(err))
      .catch(() => {});
    throw err;
  }
}

/**
 * Aborto cooperativo del timeout: si el signal se abortó, propaga el
 * `reason` (que `runCurator` arma como ToolError("curator_timeout")) o
 * arma uno genérico si el abort vino de otra fuente.
 */
function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const reason = signal.reason;
  if (reason instanceof ToolError) throw reason;
  throw new ToolError("curator_timeout", "run_curator abortado por timeout");
}

// --- Lote: ingest → destilar → reconciliar → estados (por lote) ---

async function runBatchLoop(
  deps: CuratorDeps,
  batchSize: number,
  resumen: CuratorSummary,
  signal: AbortSignal,
  jobId: string,
): Promise<void> {
  const llm = requireLLM(deps);
  let cursor: Watermark | null = await readWatermark(deps);
  for (;;) {
    // Timeout antes de leer el lote: si ya expiró, no se abre nada.
    throwIfAborted(signal);
    const probe = new CuratorStore(deps.pg as unknown as SqlExecutor);
    const raws = await probe.listRawAfter(cursor, batchSize);
    if (raws.length === 0) break;

    // Embeddings fuera de la tx (provider externo/pesado); el signal le
    // viaja al provider (timeout HTTP propio + abort externo).
    const destilados = await llm.distill(
      raws.map((r) => ({ id: r.id, text: r.text })),
      { signal },
    );
    throwIfAborted(signal);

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
        await applyDistilled(mem, cur, deps, d, idsLote, resumen, signal, jobId);
      }

      // Timeout dentro de la tx: el throw revierte la transacción y el
      // watermark NO avanza (el lote siguiente lo re-procesará).
      throwIfAborted(signal);

      // P0-2 (D4): sellar index_meta en la MISMA tx que escribe el
      // primer embedding (idempotente; la primera corrida lo sella).
      await sealIndexMeta(tx as unknown as EmbeddingPg, deps.embeddings);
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
 * Aplica un record destilado: valida provenance (estricta), usa el hint
 * `accion`/`target_id` si viene válido, pasa por el dictamen de
 * duplicado/contradicción/corroboración y aplica la acción según
 * confianza (alta → autónoma y auditada; media/baja contradicción →
 * review_items; nada se pierde).
 */
async function applyDistilled(
  mem: PgMemoryRepository,
  cur: CuratorStore,
  deps: CuratorDeps,
  d: DistilledRecord,
  idsLote: Set<string>,
  resumen: CuratorSummary,
  signal: AbortSignal,
  jobId: string,
): Promise<void> {
  // Timeout cooperativo: dentro de la tx, el throw revierte todo el lote.
  throwIfAborted(signal);
  // Validaciones del output del LLM (prohibido inventar provenance).
  if (!d.texto || !d.texto.trim()) return;

  // P1-4: provenance ESTRICTA. Si algún raw_id no pertenece al lote, se
  // rechaza el record completo (va a revisión); no se filtran los
  // inválidos y se sigue (eso permitía provenance inventada parcial).
  const rawIds = d.raw_ids ?? [];
  if (rawIds.length === 0) {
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
  const foráneos = rawIds.filter((id) => !idsLote.has(id));
  if (foráneos.length > 0) {
    await queueReview(mem, {
      kind: "duplicate",
      recordIds: [],
      resumen: `Record destilado con provenance inválida (raw_ids ajenos al lote): ${d.texto.slice(0, 120)}`,
      evidencia: { raw_ids: d.raw_ids, foráneos },
      confidence: null,
    });
    resumen.review_items_creados += 1;
    return;
  }

  // Tipo (P1-6): se resuelve/valida ANTES del hint de accion/target para
  // que un tipo inválido nunca llegue a insertRecord (review H6: el hint
  // de merge salteaba la validación de tipo y reventaba el enum con un
  // error 22P02 que dejaba el job failed y bloqueaba el reintento).
  let tipo = d.tipo;
  if (!RECORD_TYPES.includes(tipo)) {
    const decision = requireDecision(deps);
    throwIfAborted(signal);
    const q = await decision.decide(
      { kind: "type", text: d.texto },
      { signal },
    );
    // P2-8: auditar el dictamen (antes de aplicar; el skip también).
    await auditDecision(
      cur,
      jobId,
      "type",
      d.texto,
      null,
      q,
      [],
      rawIds,
      decision.id,
      deps.thresholds,
    );
    if (
      q.type &&
      RECORD_TYPES.includes(q.type) &&
      classify(q.confidence, deps.thresholds) === "high"
    ) {
      tipo = q.type;
    } else {
      await queueReview(mem, {
        kind: "type",
        recordIds: [],
        resumen: `Record destilado con tipo inválido (${String(d.tipo)}): ${d.texto.slice(0, 120)}`,
        evidencia: { raw_ids: rawIds, decision: q },
        confidence: q.confidence ?? null,
      });
      resumen.review_items_creados += 1;
      return;
    }
  }
  const dValido: DistilledRecord = { ...d, tipo };

  // P1-1: `accion`/`target_id` de la destilación como hint validado.
  // Si el LLM pidió update/merge sobre un target existente y válido, se
  // aplica directamente (sin depender de la similitud vectorial). Usa
  // dValido (tipo ya resuelto) para no insertar un enum inválido.
  if (
    (dValido.accion === "update" || dValido.accion === "merge") &&
    dValido.target_id &&
    isUuid(dValido.target_id)
  ) {
    const target = await mem.getRecord(dValido.target_id);
    if (target) {
      // embed() (transformers.js) no acepta abort: se chequea antes; un
      // embed en curso terminará aunque el timeout ya haya disparado
      // (documentado en curator.md).
      throwIfAborted(signal);
      const [vecHint] = await deps.embeddings.embed([dValido.texto]);
      if (dValido.accion === "update") {
        await mem.updateRecordFields(dValido.target_id, {
          text: dValido.texto,
          keywords: dValido.keywords ?? [],
          embedding: vecHint,
        });
        for (const rawId of rawIds) {
          await cur.insertRecordSource(dValido.target_id, rawId);
        }
        resumen.records_actualizados += 1;
      } else {
        // merge: el contenido destilado entra como record nuevo fusionado
        // en el target (merged_into) y se UNE la provenance (P1-2).
        const id = await insertRecord(mem, cur, dValido, vecHint, rawIds);
        await mem.insertRelation({
          id: crypto.randomUUID(),
          fromId: id,
          toId: dValido.target_id,
          kind: "merged_into",
          note: "merge guiado por la destilación (accion=merge)",
        });
        await unionProvenance(cur, dValido.target_id, id);
        resumen.records_creados += 1;
      }
      return;
    }
    // target inexistente → cae al dictamen por similitud (más abajo).
  }

  throwIfAborted(signal);
  const [vec] = await deps.embeddings.embed([d.texto]);
  // P0-4: candidatos por similitud pura (sin exigir keywords solapadas).
  const candidatos = await mem.findSimilarRecords(
    vec,
    deps.candidateThreshold,
    5,
  );

  if (candidatos.length > 0) {
    const top = candidatos[0];
    const decision = requireDecision(deps);
    throwIfAborted(signal);
    const dup = await decision.decide(
      {
        kind: "duplicate",
        a: dValido.texto,
        b: top.text,
      },
      { signal },
    );
    // P2-8: auditar el dictamen (antes de aplicar; el skip también).
    await auditDecision(
      cur,
      jobId,
      "duplicate",
      dValido.texto,
      top.text,
      dup,
      [top.id],
      rawIds,
      decision.id,
      deps.thresholds,
    );
    const resDup = classify(dup.confidence, deps.thresholds);

    if (resDup === "high" && dup.yes) {
      switch (dup.action ?? "store") {
        case "skip":
          return; // no se crea nada; la candidata existente gana.
        case "update": {
          await mem.updateRecordFields(top.id, {
            text: dValido.texto,
            keywords: dValido.keywords ?? [],
            embedding: vec,
          });
          for (const rawId of rawIds) await cur.insertRecordSource(top.id, rawId);
          resumen.records_actualizados += 1;
          return;
        }
        case "merge": {
          const id = await insertRecord(mem, cur, dValido, vec, rawIds);
          await mem.insertRelation({
            id: crypto.randomUUID(),
            fromId: id,
            toId: top.id,
            kind: "merged_into",
            note: "merge por dictamen del curador",
          });
          await unionProvenance(cur, top.id, id);
          resumen.records_creados += 1;
          return;
        }
        case "store":
        default:
          await insertRecord(mem, cur, dValido, vec, rawIds);
          resumen.records_creados += 1;
          return;
      }
    }

    if (resDup === "mid") {
      // P0-3: confianza media → nada se pierde. Se inserta el record
      // destilado como `learning` y se encola con record_ids=[nuevo,
      // top] para que la acción sugerida (merge) sea EJECUTABLE al
      // aceptarse (applyAccionSugerida usa recordIds[0] y [1]).
      const id = await insertRecord(mem, cur, dValido, vec, rawIds);
      await queueReview(mem, {
        kind: "duplicate",
        recordIds: [id, top.id],
        resumen: `Posible duplicado (confianza ${dup.confidence.toFixed(2)}): ${dValido.texto.slice(0, 120)}`,
        evidencia: {
          candidato: { id: top.id, text: top.text },
          decision: dup,
          raw_ids: rawIds,
        },
        accionSugerida: { tipo: "merge", record_id: top.id },
        confidence: dup.confidence,
      });
      resumen.review_items_creados += 1;
      // El record destilado SÍ se creó (queda en learning como evidencia
      // pendiente de la decisión humana); se cuenta como creado.
      resumen.records_creados += 1;
      return;
    }
    // Baja: se ignora el par de duplicado, pero se sigue al dictamen de
    // contradicción (preferimos ruido revisable a perder una
    // contradicción, curator.md).
  }

  // Contradicción / corroboración contra el candidato más similar.
  if (candidatos.length > 0) {
    const top = candidatos[0];
    const decision = requireDecision(deps);
    throwIfAborted(signal);
    const con = await decision.decide(
      {
        kind: "contradiction",
        a: dValido.texto,
        b: top.text,
      },
      { signal },
    );
    // P2-8: auditar el dictamen (antes de aplicar).
    await auditDecision(
      cur,
      jobId,
      "contradiction",
      dValido.texto,
      top.text,
      con,
      [top.id],
      rawIds,
      decision.id,
      deps.thresholds,
    );
    const resCon = classify(con.confidence, deps.thresholds);

    if (resCon === "high" && con.yes) {
      const id = await insertRecord(mem, cur, dValido, vec, rawIds);
      await mem.insertRelation({
        id: crypto.randomUUID(),
        fromId: id,
        toId: top.id,
        kind: "contradicts",
        note: con.reason ?? "contradicción detectada por el curador",
      });
      // P1-5: contar SOLO transiciones realmente aplicadas.
      let transitions = 0;
      if (
        await transitionTo(
          mem,
          id,
          "disputed",
          "curator:decision",
          "contradicción con dictamen de confianza alta",
        )
      ) {
        transitions += 1;
      }
      if (
        await transitionTo(
          mem,
          top.id,
          "disputed",
          "curator:decision",
          "contradicción con dictamen de confianza alta",
        )
      ) {
        transitions += 1;
      }
      resumen.records_creados += 1;
      resumen.transiciones_estado += transitions;
      return;
    }

    if (resCon === "mid") {
      // Confianza media: se conserva el record (nada se pierde) y va a
      // revisión con la evidencia. P2-2: el item lleva [nuevo, top] para
      // que la UI/agente pueda navegar desde el item a los records.
      const idCon = await insertRecord(mem, cur, dValido, vec, rawIds);
      await queueReview(mem, {
        kind: "contradiction",
        recordIds: [idCon, top.id],
        resumen: `Posible contradicción (confianza ${con.confidence.toFixed(2)}): ${dValido.texto.slice(0, 120)}`,
        evidencia: {
          candidato: { id: top.id, text: top.text },
          decision: con,
          raw_ids: rawIds,
        },
        confidence: con.confidence,
      });
      resumen.review_items_creados += 1;
      resumen.records_creados += 1;
      return;
    }

    if (resCon === "low" && con.yes) {
      // P1-3: contradicción de confianza baja TAMBIÉN va a revisión
      // (curator.md: "preferimos ruido revisable a perder una
      // contradicción"). El record se conserva como learning.
      const idCon = await insertRecord(mem, cur, dValido, vec, rawIds);
      await queueReview(mem, {
        kind: "low_confidence",
        recordIds: [idCon, top.id],
        resumen: `Posible contradicción de baja confianza (${con.confidence.toFixed(2)}): ${dValido.texto.slice(0, 120)}`,
        evidencia: {
          candidato: { id: top.id, text: top.text },
          decision: con,
          raw_ids: rawIds,
        },
        confidence: con.confidence,
      });
      resumen.review_items_creados += 1;
      resumen.records_creados += 1;
      return;
    }

    // P1-6: si no fue duplicado ni contradicción (los casos above ya
    // retornaron), se pregunta corroboración. Con confianza alta, el
    // candidato existente se promueve a `verified` y el record destilado
    // entra como evidencia (relación `supports`).
    throwIfAborted(signal);
    const cor = await decision.decide(
      {
        kind: "corroboration",
        record: top.text,
        evidence: [dValido.texto],
      },
      { signal },
    );
    // P2-8: auditar el dictamen (antes de aplicar).
    await auditDecision(
      cur,
      jobId,
      "corroboration",
      top.text,
      dValido.texto,
      cor,
      [top.id],
      rawIds,
      decision.id,
      deps.thresholds,
    );
    if (classify(cor.confidence, deps.thresholds) === "high" && cor.yes) {
      if (
        await transitionTo(
          mem,
          top.id,
          "verified",
          "curator:decision",
          "corroboración con dictamen de confianza alta",
        )
      ) {
        resumen.transiciones_estado += 1;
      }
      const id = await insertRecord(mem, cur, dValido, vec, rawIds);
      await mem.insertRelation({
        id: crypto.randomUUID(),
        fromId: id,
        toId: top.id,
        kind: "supports",
        note: cor.reason ?? "corroboración detectada por el curador",
      });
      resumen.records_creados += 1;
      return;
    }
  }

  // Sin señal fuerte: se guarda como record nuevo en learning.
  throwIfAborted(signal);
  await insertRecord(mem, cur, dValido, vec, rawIds);
  resumen.records_creados += 1;
}

/**
 * P2-8: registra el dictamen en `curator_decisions` DENTRO de la misma
 * tx que va a aplicar la acción. Si el insert falla, la tx revienta:
 * no queremos decisiones sin auditoría (incluido el skip, que antes
 * descartaba un record sin dejar rastro más allá del raw).
 */
async function auditDecision(
  cur: CuratorStore,
  jobId: string,
  kind: CuratorDecisionKind,
  a: string | null,
  b: string | null,
  decision: Decision,
  recordIds: string[],
  rawIds: string[],
  provider: string,
  thresholds: DecisionThresholds,
): Promise<void> {
  await cur.insertDecision({
    id: crypto.randomUUID(),
    jobId,
    kind,
    a,
    b,
    answer: decision,
    confidence: decision.confidence,
    provider,
    thresholds,
    recordIds,
    rawIds,
  });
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

/**
 * P1-2: une la provenance del `target` al record `nuevo` (línea de
 * linaje completa). Idempotente (insertRecordSource usa ON CONFLICT).
 */
async function unionProvenance(
  cur: CuratorStore,
  targetId: string,
  nuevoId: string,
): Promise<void> {
  const fuentes = await cur.listRecordSources(targetId);
  for (const rawId of fuentes) {
    await cur.insertRecordSource(nuevoId, rawId);
  }
}

// --- Etapa 6: estados (promoción por corroboración de feedback) ---

async function runEstados(
  deps: CuratorDeps,
  resumen: CuratorSummary,
  signal: AbortSignal,
): Promise<void> {
  await deps.pg.transaction(async (tx) => {
    const exec = tx as unknown as SqlExecutor;
    const mem = new PgMemoryRepository(exec);
    const cur = new CuratorStore(exec);

    const promotables = await cur.listPromotableRecords(CORROBORATION_MIN);
    for (const r of promotables) {
      throwIfAborted(signal);
      if (
        await transitionTo(
          mem,
          r.id,
          "backed",
          "curator",
          `corroboración: ≥${CORROBORATION_MIN} feedbacks useful distintos`,
          signal,
        )
      ) {
        resumen.transiciones_estado += 1;
      }
    }
    // Timeout disparado DURANTE la última transición: la tx debe
    // revertir, no commitear (P2 de la review del cierre).
    throwIfAborted(signal);
  });
}

// --- Etapa 7: tracks ---

async function runTracks(
  deps: CuratorDeps,
  resumen: CuratorSummary,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const llm = requireLLM(deps);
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
  const proposals = await llm.consolidateTracks(
    // P2-11: el input lleva state (learning = tentativo en el prompt).
    records.map((r) => ({
      id: r.id,
      text: r.text,
      type: r.type as RecordType,
      state: r.state as RecordState,
    })),
    existing,
    { signal },
  );
  throwIfAborted(signal);

  // Budget duro: ≤ MAX_TRACKS en total (existentes + nuevos).
  const slots = Math.max(0, MAX_TRACKS - (await cur.countTracks()));
  const nuevas = proposals.filter((p) => p.id === null).slice(0, slots);
  // P2-1: dedupe por id — el LLM puede repetir el mismo track en varias
  // propuestas; gana la última (la evidencia queda consistente con la
  // propuesta ganadora y `tracks_actualizados` no se infla).
  const byId = new Map<string, TrackProposal>();
  for (const p of proposals) if (p.id !== null) byId.set(p.id, p);
  const actualizaciones = [...byId.values()];

  await deps.pg.transaction(async (tx) => {
    const exec = tx as unknown as SqlExecutor;
    const c = new CuratorStore(exec);

    const existentes = new Set(
      (await c.listTracksLite()).map((t) => t.id),
    );
    for (const p of actualizaciones) {
      if (!existentes.has(p.id as string)) continue;
      throwIfAborted(signal);
      await c.updateTrack({
        id: p.id as string,
        titulo: p.titulo,
        resumen: p.resumen,
        narrativa: p.narrativa,
      });
      // P1-7: validar uuids del LLM antes de la query (un id no-UUID
      // tumbaría la transacción entera) y reemplazar la evidencia.
      const validos = await c.filterExistingRecordIds(p.record_ids ?? []);
      await c.replaceTrackEvidence(p.id as string, validos);
      resumen.tracks_actualizados += 1;
    }
    for (const p of nuevas) {
      const id = crypto.randomUUID();
      throwIfAborted(signal);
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
    throwIfAborted(signal);
    // P0-2 (D4): los tracks también llevan embedding; sellar el índice.
    await sealIndexMeta(tx as unknown as EmbeddingPg, deps.embeddings);
    await c.setCuratorState(LAST_TRACKS_KEY, new Date().toISOString());
  });
}

// --- Etapa 8: profile ---

async function runProfile(
  deps: CuratorDeps,
  resumen: CuratorSummary,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const llm = requireLLM(deps);
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  const last = await cur.getCuratorState<string>(LAST_PROFILE_KEY);
  if (last) {
    const nuevos = await cur.countRecordsSince(last);
    if (nuevos === 0) return;
  }
  const current = await cur.getProfileContent();
  const records = await cur.listRecordsForCurator(50);

  const texto = await llm.refreshProfile(
    current?.content ?? null,
    // P2-11: el input lleva state (learning = tentativo en el prompt).
    records.map((r) => ({
      id: r.id,
      text: r.text,
      type: r.type as RecordType,
      state: r.state as RecordState,
    })),
    { signal },
  );
  throwIfAborted(signal);

  // Budget + validación: salida inválida → history valid=false y se
  // conserva la versión anterior (curator.md, D7).
  const valido =
    typeof texto === "string" &&
    texto.trim().length > 0 &&
    texto.length <= PROFILE_MAX_CHARS;
  const version = (current?.version ?? 0) + 1;

  await deps.pg.transaction(async (tx) => {
    throwIfAborted(signal);
    const c = new CuratorStore(tx as unknown as SqlExecutor);
    // P1-11: el historial guarda el contenido INTENTADO (aunque sea
    // inválido) para poder auditar qué propuso el LLM; el profile
    // vigente se conserva cuando no valida.
    await c.saveProfileVersion({
      content: typeof texto === "string" ? texto : (current?.content ?? ""),
      version,
      valid: valido,
    });
    await c.setCuratorState(LAST_PROFILE_KEY, new Date().toISOString());
    // Timeout disparado durante la escritura: revertir (no commitear el
    // nuevo profile ni el LAST_PROFILE_KEY) — P2 de la review del cierre.
    throwIfAborted(signal);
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

/**
 * Aplica una transición de estado validada contra la matriz D9 +
 * auditoría. Devuelve `true` si la transición se aplicó realmente
 * (P1-5: el resumen cuenta solo las reales).
 */
async function transitionTo(
  mem: PgMemoryRepository,
  recordId: string,
  to: RecordState,
  actor: string,
  justification: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const record = await mem.getRecord(recordId);
  if (!record || !isValidTransition(record.state, to)) return false;
  if (signal) throwIfAborted(signal);
  await mem.updateRecordState(recordId, to);
  await mem.insertStateChange({
    id: crypto.randomUUID(),
    recordId,
    fromState: record.state,
    toState: to,
    actor,
    justification,
  });
  return true;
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
    tipo_destino?: RecordType;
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