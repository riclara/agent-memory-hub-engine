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
  type RelationKind,
  type RecordState,
  type ReviewAction,
  type RecordType,
  type ReviewPayload,
} from "../memory/types.js";
import { isUuid } from "../memory/uuid.js";
import { CuratorStore, type RecordLiteRow } from "./store.js";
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
  type DistillContextRecord,
  type DistilledRecord,
  type TrackContextRecord,
  type TrackDictamen,
} from "./types.js";

const DEFAULT_BATCH_SIZE = 20;
export const MAX_TRACKS = 20;
export const PROFILE_MAX_CHARS = 8000;
const WATERMARK_KEY = "watermark";
const LAST_TRACKS_KEY = "last_tracks_at";
const LAST_PROFILE_KEY = "last_profile_at";
const CORROBORATION_MIN = 2;
// Grounding progresivo (destilación en dos etapas, dic 2026): el contexto
// que juzga a cada candidato es SU vecindario (top-K por candidato, texto
// completo), acotado por N — no por el tamaño de la memoria. El requisito
// vectorial descarta el ruido léxico (medido: los solo-FTS tienen RRF
// 0.03–0.05, indistinguibles de un texto ajeno); el presupuesto de
// caracteres es una red de seguridad ante records patológicos.
const GROUND_K_POR_CANDIDATO = 3;
const GROUND_TOPE = 12;
const DEFAULT_GROUNDING_MIN_SIMILARITY = 0.5;
const DEFAULT_GROUNDING_CHARS = 12_000;

// Consolidación incremental de tracks (etapa 7 v2, dic 2026): mismo patrón
// que el 4b — cada record NUEVO desde el último checkpoint se juzga contra
// su vecindario dirigido de tracks (top-K por embedding), no contra los 20
// en una llamada monolítica. El monolito (100 records + 20 tracks, payloads
// de 50–85 KB) superaba el timeout HTTP de 180 s con un reasoning model
// (medido con pico-agent: 56–86 s típico, >180 s en la corrida real).
const TRACKS_BATCH = 60;
const TRACKS_COLD_START = 100;
const TRACK_K = 2;
const TRACK_TOPE = 8;
const TRACK_NARRATIVA_MAX = 4000;
// Trozo máximo de records por llamada a `groundTracks`. Medido en la prueba
// de dic 2026: un grupo gigante (cold start sin tracks —los 103 records
// caen en el grupo de contexto vacío—) produce UNA llamada que supera el
// timeout HTTP de 180 s. Con chunks de ≤25 records (~10 KB de payload) las
// llamadas bajan a 15-30 s.
const TRACKS_GRUPO_MAX = 25;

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
   * Similitud vectorial a partir de la cual un duplicado de confianza
   * media se auto-salte (no se crea record ni va a revisión humana).
   * Default 0,85 (casi idéntico o paráfrasis fuerte). Config
   * `dedupe.auto_skip_similarity`. Corrige corpus repetitivos (p.ej. CSS
   * re-destilado por sesión) que llenaban la cola de confianza media.
   */
  autoSkipSimilarity: number;
  /**
   * Gap 2.2 (dic 2026): verificación de fidelidad record↔raw por lote. Si el
   * provider implementa `verificarFidelidad` y esto no es `false`, cada lote
   * destilado se verifica antes de escribir; lo no-fiel entra como `learning`
   * y va a revisión (`low_confidence`). Default: true (1 llamada por lote).
   */
  fidelityCheck?: boolean;
  /**
   * Timeout por defecto de la corrida (ms; 0 = sin timeout). Default de
   * `config.curator.timeout_ms`; `run_curator`/`amh curate` pueden
   * sobreescribirlo por corrida.
   */
  timeoutMs?: number;
  /**
   * Gancho ANTES de destilar (ingesta de transcripts). Best-effort: si
   * falla, la corrida sigue — la memoria es valiosa pero no puede tumbar
   * la curación.
   */
  /**
   * Presupuesto de caracteres por lote de destilado. La latencia del LLM
   * crece superlineal con el prompt (medido: 19 KB → 120 s), así que el lote
   * se corta por TAMAÑO; `batch_size` queda como tope de cantidad.
   */
  batchChars?: number;
  /** Timeout HTTP por request al LLM (`config.curator.http_timeout_ms`). */
  httpTimeoutMs?: number;
  /**
   * Piso de similitud vectorial del vecindario de grounding
   * (`config.curator.grounding_min_similarity`). Default 0.5.
   */
  groundingMinSimilarity?: number;
  /**
   * Presupuesto total de caracteres del contexto de grounding
   * (`config.curator.grounding_chars`). Red de seguridad; el contexto ya
   * viene acotado por N (cantidad de records). Default 12000.
   */
  groundingChars?: number;
  beforeRun?: (signal?: AbortSignal) => Promise<void>;
  /** Gancho DESPUÉS de aplicar (retención: archivar lo vencido). */
  afterRun?: () => Promise<void>;
}

export interface RunCuratorOptions {
  tareas?: CuratorTask[];
  batchSize?: number;
  /**
   * Test seam: epoch ms en el que el bucle de lotes deja de tomar trabajo
   * (lo normal es que `runCurator` lo derive del timeout reservando tiempo
   * para las etapas narrativas).
   */
  batchDeadlineAt?: number;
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

// --- P0-1: lock de corrida (fail-fast) ---
//
// El hub es un solo proceso dueño del data dir (D2), así que un mutex
// in-process basta para que scheduler + CLI + MCP no procesen el mismo raw en
// paralelo. Antes la segunda corrida ESPERABA a que terminara la primera; con
// corridas de minutos eso deja a un agente colgado (y su `run_curator` sin
// respuesta hasta el timeout del cliente). Ahora falla al instante con
// `curator_busy`, que dice desde cuándo corre y dónde mirar.
//
// El scheduler no se ve afectado: ya serializa sus propias corridas y dispara
// como máximo una por minuto, así que un cron corto NO duplica la curación.
let enCursoDesde: Date | null = null;

/** Ventana en la que una corrida está en vuelo (diagnóstico y tests). */
export function curatorEnCurso(): Date | null {
  return enCursoDesde;
}

// Manejador de la corrida en curso, para `cancelCuratorRun`. Como `withRunLock`
// garantiza UNA sola corrida a la vez, basta un slot (no un mapa por job). Se
// registra apenas creado el AbortController de `runCurator` y se libera al
// terminar. La cancelación es cooperativa: abortar el signal hace que el
// pipeline lo chequee en el próximo checkpoint y aborta las llamadas al
// provider que estén en vuelo (el signal les viaja).
let runCancel: ((err: ToolError) => void) | null = null;

/**
 * Detiene la corrida del curador en curso. Devuelve `true` si había una corrida
 * detenable (el job queda `cancelled`, estado terminal propio — migración 014);
 * `false` si no había ninguna. Best-effort: el stop se materializa en el
 * próximo checkpoint del pipeline (o al abortar una llamada al provider en
 * vuelo), no en el instante exacto de la llamada.
 */
export function cancelCuratorRun(
  motivo = "corrida detenida por el usuario",
): boolean {
  if (runCancel === null) return false;
  runCancel(new ToolError("curator_cancelled", motivo));
  return true;
}

function withRunLock<T>(fn: () => Promise<T>): Promise<T> {
  if (enCursoDesde !== null) {
    return Promise.reject(
      new ToolError(
        "curator_busy",
        `Ya hay una corrida del curador en curso (desde ${enCursoDesde.toISOString()}). ` +
          "Esperá a que termine o mirá el progreso en /ui/config → Última corrida.",
      ),
    );
  }
  enCursoDesde = new Date();
  // `fn` se ejecuta de forma SÍNCRONA (no vía `.then`): así el manejador de
  // cancelación (`runCancel`, que se registra adentro de `fn`) queda disponible
  // en el mismo tick en que `enCursoDesde` pasa a no-null. Si corriera en un
  // microtask posterior, habría una ventana donde la corrida figura «en curso»
  // pero `cancelCuratorRun` todavía no la encuentra (devolvería false). Un
  // `throw` síncrono de `fn` (p. ej. `timeoutMs` inválido) se propaga como
  // rejection y libera el candado.
  let result: Promise<T>;
  try {
    result = fn();
  } catch (err) {
    enCursoDesde = null;
    return Promise.reject(err);
  }
  return result.finally(() => {
    enCursoDesde = null;
  });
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
    // Habilita la cancelación externa (cancelCuratorRun) sobre ESTA corrida.
    runCancel = (err) => ac.abort(err);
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
    // Reserva para las etapas narrativas (estados/tracks/profile): el bucle de
    // lotes se corta ANTES del timeout para que esas etapas corran siempre.
    // Sin esto, con un backlog grande el bucle se come el timeout entero y
    // tracks/profile no corren nunca (medido en el E2E: 120 raws → 0 tracks).
    const reserveMs = batchReserveMs(timeoutMs);
    const batchDeadlineAt =
      opts.batchDeadlineAt ??
      (timeoutMs > 0
        ? Date.now() + timeoutMs - reserveMs
        : Number.POSITIVE_INFINITY);
    return runCuratorInner(deps, opts, ac.signal, batchDeadlineAt).finally(() => {
      if (timer !== null) clearTimeout(timer);
      runCancel = null;
    });
  });
}

/**
 * Cuánto tiempo se reserva al final de la corrida para las etapas narrativas.
 *
 * Solo aplica con timeouts "de verdad" (≥1 min): reserva el 20 % con tope de
 * 2 min. Con timeouts cortos (tests, corridas manuales chicas) no se reserva
 * para no dejar el bucle de lotes sin tiempo.
 */
export function batchReserveMs(timeoutMs: number): number {
  if (timeoutMs < 60_000) return 0;
  return Math.min(120_000, Math.floor(timeoutMs * 0.2));
}

async function runCuratorInner(
  deps: CuratorDeps,
  opts: RunCuratorOptions,
  signal: AbortSignal,
  batchDeadlineAt: number = Number.POSITIVE_INFINITY,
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
  // Single-flight: si ya hay una corrida en vuelo (cron + `run_curator` por
  // MCP, o dos agentes a la vez), se falla con un error accionable en vez de
  // duplicar la destilación. El candado real es el índice de la migración 013.
  const jobId = await root.createJob("curate");
  // Trazabilidad: qué tareas pidió ESTA corrida queda en el payload del job
  // (lo conserva `markJobDone` al fusionar el resumen), así «Última corrida»
  // distingue una corrida de destilado de una corrida narrativa.
  await root.markJobRunning(jobId, { tareas: [...tareas] });

  const resumen: CuratorSummary = {
    raw_procesados: 0,
    records_creados: 0,
    records_actualizados: 0,
    transiciones_estado: 0,
    tracks_actualizados: 0,
    profile_refrescado: false,
    review_items_creados: 0,
  };

  // Gancho de ingesta: trae los transcripts nuevos ANTES de leer el
  // watermark, así el mismo run los destila. Corre fuera de cualquier tx.
  if (deps.beforeRun !== undefined) {
    try {
      await deps.beforeRun(signal);
    } catch (err) {
      console.warn(`[amh] ingesta previa a la curación: ${String(err)}`);
    }
    throwIfAborted(signal);
  }

  try {
    const haceLotes = tareas.has("destilar") || tareas.has("reconciliar");
    if (haceLotes) {
      await runBatchLoop(deps, batchSize, resumen, signal, jobId, batchDeadlineAt);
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

    // Retención después de aplicar: el texto se archiva una vez que el
    // curador ya pudo usarlo. También best-effort.
    if (deps.afterRun !== undefined) {
      try {
        await deps.afterRun();
      } catch (err) {
        console.warn(`[amh] retención posterior a la curación: ${String(err)}`);
      }
    }
    return { jobId, resumen };
  } catch (err) {
    // Cancelada por el usuario (`cancelCuratorRun`) → estado terminal
    // `cancelled` (una acción válida, no un error; migración 014). Timeout,
    // provider caído o error inesperado → failed con el error. En ambos casos
    // los lotes ya commiteados conservan su watermark (data consistente,
    // reintentable). Se mira `signal.reason` (no `err`) porque una llamada al
    // provider en vuelo puede tirar un AbortError propio en vez del ToolError.
    const reason = signal.reason;
    if (reason instanceof ToolError && reason.code === "curator_cancelled") {
      await root.markJobCancelled(jobId).catch(() => {});
    } else {
      await root
        .markJobFailed(jobId, err instanceof Error ? err.message : String(err))
        .catch(() => {});
    }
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

// --- Lote: ingest → destilar → preparar (sin tx) → aplicar (tx corta) ---
//
// Cambio de escala (medido con tools/bench-scale.mts): el pipeline se
// parte en DOS fases explícitas.
//
//   FASE 1 — `prepareDistilled` (SIN transacción): lecturas + llamadas al
//   DecisionProvider + embeddings. PGlite serializa TODO con un único
//   mutex (`_runExclusiveTransaction`), así que tener I/O de red de
//   segundos dentro de la tx bloqueaba el hub entero: medido, un
//   `SELECT 1` externo esperaba 906 ms con una tx abierta 1 s. Con esta
//   fase afuera, el hub sigue respondiendo mientras el curador consulta
//   al LLM.
//
//   FASE 2 — `applyOp` (dentro de la tx): SOLO escrituras + avance del
//   watermark. Nada de red adentro: la tx dura lo que duran los INSERT.
//
// Trade-off documentado: las lecturas de la fase 1 quedan fuera de la tx,
// así que un agente puede escribir entre medio. Por eso la fase 2
// re-valida lo indispensable: `transitionTo` re-lee el estado actual
// (matriz D9) y un target de `update`/`merge` que desapareció degrada a
// un insert simple (nada se pierde). Las decisiones del curador son
// sugerencias auditadas, no invariantes de integridad.
//
// La atomicidad por lote se conserva y de hecho se endurece: si la fase 1
// falla a mitad de camino, la fase 2 nunca empieza → cero escrituras y el
// watermark no avanza (reintento seguro, criterio H6).

/**
 * Operación ya decidida que la fase 2 solo tiene que escribir. Todos los
 * ids (record nuevo, relaciones, auditoría) se generan en la fase 1 para
 * que una operación posterior pueda referenciarlos.
 */
type PreparedOp =
  | {
      op: "audit";
      kind: CuratorDecisionKind;
      a: string | null;
      b: string | null;
      decision: Decision;
      recordIds: string[];
      rawIds: string[];
      provider: string;
    }
  | {
      op: "insert";
      id: string;
      record: DistilledRecord;
      vec: Float32Array;
      rawIds: string[];
      /** Gap 2.3 fase 2: event-time de inicio (fecha del raw más reciente). */
      tValid?: Date | null;
    }
  | {
      op: "update";
      targetId: string;
      record: DistilledRecord;
      vec: Float32Array;
      rawIds: string[];
      /** Gap 2.3 fase 2: nuevo event-time de inicio del hecho. */
      tValid?: Date | null;
    }
  | { op: "mergedInto"; fromId: string; toId: string; note: string }
  | {
      op: "link";
      fromId: string;
      toId: string;
      kind: RelationKind;
      note: string;
    }
  | {
      op: "transition";
      recordId: string;
      to: RecordState;
      justification: string;
      /** Gap 2.3 fase 2: event-time de fin (solo al pasar a `superseded`). */
      tInvalid?: Date | null;
    }
  | ({ op: "review" } & QueueReviewArgs);

interface ApplyCtx {
  jobId: string;
  thresholds: DecisionThresholds;
  resumen: CuratorSummary;
}

/**
 * Parte una lista de raws en grupos cuyo total de caracteres no supere
 * `maxChars` (un raw que ya lo supera va solo: no se puede partir).
 * Mantiene el orden, que es lo que exige el watermark.
 */
export function splitByChars<T extends { text: string }>(
  raws: readonly T[],
  maxChars: number,
): T[][] {
  if (maxChars <= 0) return [raws.slice()];
  const out: T[][] = [];
  let cur: T[] = [];
  let used = 0;
  for (const r of raws) {
    const n = r.text.length;
    if (cur.length > 0 && used + n > maxChars) {
      out.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(r);
    used += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * Recorta una lista por PRESUPUESTO DE CARACTERES acumulando desde el
 * frente y cortando en el primer ítem que no entre (no se salta ítems
 * grandes para meter ítems chicos: el orden de la lista es semántico —
 * en la evidencia del profile es `updated_at DESC`, así que lo que se
 * descarta es lo más viejo).
 *
 * `charsOf` debe medir lo que el ítem cuesta en el JSON del prompt
 * (incluyendo sus claves), no solo el texto, para que el presupuesto
 * sea realista.
 */
export function recortarPorPresupuesto<T>(
  items: readonly T[],
  charsOf: (item: T) => number,
  presupuesto: number,
): { kept: T[]; usados: number; descartados: number } {
  const kept: T[] = [];
  let usados = 0;
  for (const item of items) {
    const n = charsOf(item);
    if (usados + n > presupuesto) break;
    kept.push(item);
    usados += n;
  }
  return { kept, usados, descartados: items.length - kept.length };
}

const DEFAULT_BATCH_CHARS = 24_000;

async function runBatchLoop(
  deps: CuratorDeps,
  batchSize: number,
  resumen: CuratorSummary,
  signal: AbortSignal,
  jobId: string,
  deadlineAt: number = Number.POSITIVE_INFINITY,
): Promise<void> {
  // ¿Se cortó por reserva de tiempo (no por timeout real)? Se loguea para que
  // el operador sepa que quedan raws para la próxima corrida.
  let cortadoPorReserva = false;
  const llm = requireLLM(deps);
  // Repositorio de LECTURA de la fase 1: conexión raíz, sin tx abierta.
  const readMem = new PgMemoryRepository(deps.pg as unknown as SqlExecutor);
  let cursor: Watermark | null = await readWatermark(deps);
  for (;;) {
    // Timeout antes de leer el lote: si ya expiró, no se abre nada.
    throwIfAborted(signal);
    // Deadline de la fase de lotes: se corta ANTES del timeout de la corrida
    // para que estados/tracks/profile alcancen a correr. No es un error: lo
    // pendiente se procesa en la próxima corrida (el watermark es el avance).
    if (Date.now() >= deadlineAt) {
      cortadoPorReserva = true;
      break;
    }
    const probe = new CuratorStore(deps.pg as unknown as SqlExecutor);
    const raws = await probe.listRawAfter(cursor, batchSize);
    if (raws.length === 0) break;

    // Sub-lotes por PRESUPUESTO DE CARACTERES: un lote de 20 raws reales puede
    // ser 120 KB de prompt (latencia >2 min y timeout del provider). Cada
    // sub-lote se destila y commitea por separado (el watermark avanza con
    // cada uno), así un fallo no pierde lo anterior.
    const grupos = splitByChars(
      raws,
      deps.batchChars ?? DEFAULT_BATCH_CHARS,
    );
    for (const grupo of grupos) {
    // Destilación progresiva en dos etapas (dic 2026):
    //   4a. extracción SIN contexto de memoria (el prompt es solo el lote);
    //   4b. grounding por grupo de candidatos: cada uno se juzga contra SU
    //       vecindario dirigido (top-N records relacionados, texto completo)
    //       — acotado por N, no por el tamaño de la memoria.
    const candidatos = await llm.distill(
      grupo.map((r) => ({ id: r.id, text: r.text })),
      { signal },
    );
    const destilados = await groundCandidatos(
      readMem,
      deps,
      candidatos,
      signal,
    );
    throwIfAborted(signal);

    // Gap 2.2: verificación de fidelidad record↔raw, UNA llamada por grupo.
    // Marca los índices no-fieles; `prepareDistilled` los manda a revisión en
    // vez de storearlos limpios (no se descarta nada). Tolerante: los índices
    // que el verificador no devuelva se consideran fieles.
    const infieles = new Set<number>();
    if (deps.fidelityCheck !== false && llm.verificarFidelidad !== undefined && destilados.length > 0) {
      const veredictos = await llm.verificarFidelidad(
        grupo.map((r) => ({ id: r.id, text: r.text })),
        destilados.map((d) => ({ texto: d.texto, raw_ids: d.raw_ids })),
        { signal },
      );
      for (const v of veredictos) {
        if (!v.fiel) infieles.add(v.indice);
      }
    }
    throwIfAborted(signal);

    const idsLote = new Set(grupo.map((r) => r.id));
    const rawsAt = new Map(grupo.map((r) => [r.id, r.createdAt]));
    // El watermark avanza al último raw del grupo (orden created_at,id).
    const last = grupo[grupo.length - 1];
    const cursorLote: Watermark = {
      at: last.createdAt.toISOString(),
      id: last.id,
    };

    // FASE 1: decisiones + lecturas + embeddings. Sin escrituras.
    const ops: PreparedOp[] = [];
    for (const [i, d] of destilados.entries()) {
      throwIfAborted(signal);
      ops.push(
        ...(await prepareDistilled(
          readMem,
          deps,
          d,
          idsLote,
          rawsAt,
          signal,
          infieles.has(i),
        )),
      );
    }
    throwIfAborted(signal);

    // FASE 2: una sola tx corta, solo escrituras.
    await deps.pg.transaction(async (tx) => {
      const exec = tx as unknown as SqlExecutor;
      const mem = new PgMemoryRepository(exec);
      const cur = new CuratorStore(exec);
      const ctx: ApplyCtx = { jobId, thresholds: deps.thresholds, resumen };

      for (const op of ops) {
        // Timeout dentro de la tx: el throw revierte la transacción y el
        // watermark NO avanza (el lote siguiente lo re-procesará).
        throwIfAborted(signal);
        await applyOp(mem, cur, op, ctx);
      }

      throwIfAborted(signal);

      // P0-2 (D4): sellar index_meta en la MISMA tx que escribe el
      // primer embedding (idempotente; la primera corrida lo sella).
      await sealIndexMeta(tx as unknown as EmbeddingPg, deps.embeddings);
      await cur.setCuratorState(WATERMARK_KEY, cursorLote);
    });

    // El watermark es exactamente lo que la tx commiteó (misma instancia
    // de proceso + lock de corrida): no hace falta re-leerlo.
      // Avanza por GRUPO: lo ya destilado no se reprocesa si el siguiente
      // falla (misma garantía que antes, con granularidad más fina).
      cursor = cursorLote;
      resumen.raw_procesados += grupo.length;
    }
  }
  if (cortadoPorReserva) {
    console.warn(
      "[amh] curador: se reservó tiempo para estados/tracks/profile; " +
        "quedan raws pendientes para la próxima corrida",
    );
  }
}

async function readWatermark(deps: CuratorDeps): Promise<Watermark | null> {
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  return cur.getCuratorState<Watermark>(WATERMARK_KEY);
}

/**
 * FASE 1: evalúa un record destilado y devuelve las operaciones que hay
 * que escribir, en orden. NO escribe nada (solo lee y consulta providers).
 *
 * Espeja la semántica del pipeline H6: provenance estricta, hint
 * `accion`/`target_id` validado, dictamen de tipo, y la cascada
 * duplicado → contradicción → corroboración → store. Cada rama termina en
 * un conjunto de ops (inserts/links/transiciones/review) o en vacío.
 */
/**
 * Evaluador de dictámenes sobre un par (nueva vs existente).
 *
 * Si el provider soporta `decideTriplet`, los CUATRO dictámenes se piden en UNA
 * llamada y se cachean; si no, cada `judge(kind)` delega al `decide` de
 * siempre. La lógica de ramas de `prepareDistilled` no cambia: pide los
 * mismos tres kinds en el mismo orden, solo que con el provider real salen
 * de un único request (3× menos llamadas).
 */
/** Date → "YYYY-MM-DD" (o undefined). Contexto temporal de los dictámenes. */
function isoFecha(d: Date | null | undefined): string | undefined {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().slice(0, 10);
}

type DecisionKind =
  | "duplicate"
  | "contradiction"
  | "corroboration"
  | "supersede";

/**
 * Evaluador de dictámenes de un par + acceso de solo lectura al dictamen ya
 * cacheado. `peek` no dispara el prefetch: sirve para consultar, sin costo,
 * un dictamen que el provider ya devolvió en el único request del par
 * (`decideTriplet`).
 */
type Judge = ((kind: DecisionKind) => Promise<Decision>) & {
  peek: (kind: DecisionKind) => Decision | undefined;
};

function makeJudge(
  decision: DecisionProvider,
  nueva: string,
  existente: string,
  signal: AbortSignal,
  /**
   * Fechas (YYYY-MM-DD) de cada lado del par, cuando se conocen: el
   * provider las usa para distinguir evolución temporal de contradicción
   * real (dogfood dic 2026: progresiones tipo «rollback → nueva adopción»
   * entraban a revisión como falsas contradicciones).
   */
  fechas?: { nueva?: string; existente?: string },
): Judge {
  let cache: Partial<Record<DecisionKind, Decision>> | null = null;
  let prefetch: Promise<void> | null = null;
  // Camino legacy (sin `decideTriplet`): memo por kind para no pagar dos
  // veces una consulta que la cascada pide en dos puntos (p. ej.
  // «contradiction» en el gate de auto-skip y luego en la rama de
  // contradicción).
  const memo = new Map<DecisionKind, Promise<Decision>>();

  const run = async (): Promise<void> => {
    if (decision.decideTriplet === undefined) return;
    const t = await decision.decideTriplet(
      {
        nueva,
        existente,
        nuevaFecha: fechas?.nueva,
        existenteFecha: fechas?.existente,
      },
      { signal },
    );
    cache = { ...t };
  };

  const judge = (async (kind: DecisionKind): Promise<Decision> => {
    if (decision.decideTriplet === undefined) {
      const memoized = memo.get(kind);
      if (memoized !== undefined) return memoized;
      const p = decision.decide(
        kind === "corroboration"
          ? { kind, record: existente, evidence: [nueva] }
          : {
              kind,
              a: nueva,
              b: existente,
              aFecha: fechas?.nueva,
              bFecha: fechas?.existente,
            },
        { signal },
      );
      memo.set(kind, p);
      // Si la consulta falla, se descarta el memo para permitir reintento.
      void p.catch(() => memo.delete(kind));
      return p;
    }
    prefetch ??= run();
    await prefetch;
    const hit = cache?.[kind];
    if (hit === undefined) {
      throw new ToolError(
        "curator_unavailable",
        `el provider no devolvió el dictamen ${kind}`,
      );
    }
    return hit;
  }) as Judge;
  judge.peek = (kind) => cache?.[kind];
  return judge;
}

/**
 * Gate del auto-skip (fix dic 2026, gap 2.1): un par casi idéntico
 * (similitud >= `auto_skip_similarity`) puede además ser una ACTUALIZACIÓN
 * («la playlist era X» → «ahora es Y», ~85 % similares). Si el mismo par ya
 * trae un dictamen de contradicción o supersede de confianza alta, skipear
 * perdería la actualización. Se consulta el dictamen cacheado (`peek`, sin
 * costo cuando el provider soporta `decideTriplet`) y, en el camino legacy,
 * se paga la consulta una sola vez (memoizada).
 *
 * Devuelve true si alguno de los dos dictámenes es `high` + `yes`: en ese
 * caso el auto-skip NO debe aplicarse y la cascada sigue hacia
 * contradicción/supersede, que deciden la acción correcta.
 */
async function hayConflictoAlto(judge: Judge, deps: CuratorDeps): Promise<boolean> {
  for (const kind of ["contradiction", "supersede"] as const) {
    const d = judge.peek(kind) ?? (await judge(kind));
    if (classify(d.confidence, deps.thresholds) === "high" && d.yes) {
      return true;
    }
  }
  return false;
}

/**
 * Contexto de grounding (etapa 4b de la destilación progresiva): por cada
 * candidato trae sus K vecinos más relevantes (búsqueda híbrida con piso de
 * similitud vectorial) y devuelve la unión deduplicada con texto COMPLETO.
 * El contexto es dirigido por ítem: acotado por N (cantidad de records), no
 * por el tamaño de la memoria — ésa es la diferencia con el `existing` por
 * lote (dic 2026), que crecía sin cota y dominaba el prompt (29–41 KB vs
 * 24 KB de raws).
 *
 * - requisito vectorial: entran solo hits con componente vectorial
 *   (`origen` ≠ "fts"). Los solo-FTS son ruido léxico medido (RRF
 *   0.03–0.05, indistinguible de un texto ajeno).
 * - `groundingMinSimilarity`: piso de similitud de la rama vectorial.
 * - `groundingChars`: presupuesto total como red de seguridad; el primer
 *   record entra siempre (el contexto no puede quedar vacío).
 *
 * Best-effort: un candidato cuya búsqueda falle no tumba el lote.
 */
async function contextoGrounding(
  mem: PgMemoryRepository,
  deps: CuratorDeps,
  candidatos: DistilledRecord[],
  signal: AbortSignal,
): Promise<DistillContextRecord[]> {
  if (candidatos.length === 0) return [];
  throwIfAborted(signal);
  const piso =
    deps.groundingMinSimilarity ?? DEFAULT_GROUNDING_MIN_SIMILARITY;
  const presupuesto = deps.groundingChars ?? DEFAULT_GROUNDING_CHARS;
  const vecs = await deps.embeddings.embed(candidatos.map((c) => c.texto));
  const vistos = new Set<string>();
  const out: DistillContextRecord[] = [];
  let usados = 0;
  for (
    let i = 0;
    i < candidatos.length &&
    out.length < GROUND_TOPE &&
    usados < presupuesto;
    i++
  ) {
    throwIfAborted(signal);
    let hits;
    try {
      hits = await mem.searchRecords({
        query: candidatos[i].texto,
        embedding: vecs[i],
        limite: GROUND_K_POR_CANDIDATO,
        minSimilarity: piso,
      });
    } catch {
      continue; // best-effort
    }
    for (const h of hits) {
      // Requisito vectorial: sin componente semántico el hit es ruido
      // léxico (medido dic 2026).
      if (h.origen === "fts") continue;
      if (vistos.has(h.id)) continue;
      vistos.add(h.id);
      // El primero entra siempre; el resto solo si entera dentro del
      // presupuesto (los siguientes son menos relevantes).
      if (out.length > 0 && usados + h.text.length > presupuesto) break;
      usados += h.text.length;
      out.push({ id: h.id, texto: h.text, tipo: h.type, state: h.state });
      if (out.length >= GROUND_TOPE) break;
    }
  }
  return out;
}

/**
 * Etapa 4b de la destilación progresiva: agrupa los candidatos por
 * provenance (los del mismo raw comparten vecindario), construye el
 * contexto dirigido de cada grupo y llama a `ground` UNA vez por grupo
 * (store/skip/merge/update por candidato). Las decisiones se validan
 * contra el contexto: un `target_id` que no figura ahí degrada a "store"
 * (prohibido inventar ids — misma regla que la extracción).
 *
 * Sin vecinos sobre el piso no hay nada que juzgar: los candidatos pasan
 * tal cual ("store") sin llamada al LLM (fast-path).
 */
async function groundCandidatos(
  mem: PgMemoryRepository,
  deps: CuratorDeps,
  candidatos: DistilledRecord[],
  signal: AbortSignal,
): Promise<DistilledRecord[]> {
  if (candidatos.length === 0) return candidatos;
  const llm = requireLLM(deps);
  const grupos = new Map<string, DistilledRecord[]>();
  for (const c of candidatos) {
    const clave = [...(c.raw_ids ?? [])].sort().join(",");
    const g = grupos.get(clave);
    if (g === undefined) grupos.set(clave, [c]);
    else g.push(c);
  }
  const out: DistilledRecord[] = [];
  for (const grupo of grupos.values()) {
    throwIfAborted(signal);
    const contexto = await contextoGrounding(mem, deps, grupo, signal);
    if (contexto.length === 0) {
      out.push(...grupo); // fast-path: sin vecinos no hay nada que juzgar
      continue;
    }
    const decisiones = await llm.ground(
      grupo.map((c) => ({
        texto: c.texto,
        tipo: c.tipo,
        keywords: c.keywords,
      })),
      contexto,
      { signal },
    );
    const idsContexto = new Set(contexto.map((e) => e.id));
    for (let i = 0; i < grupo.length; i++) {
      const dec = decisiones.find((d) => d.indice === i);
      const c = grupo[i];
      if (dec === undefined) {
        out.push(c);
        continue;
      }
      const targetValido =
        dec.target_id !== null && idsContexto.has(dec.target_id);
      out.push({
        ...c,
        accion: targetValido ? dec.accion : "store",
        target_id: targetValido ? dec.target_id : null,
      });
    }
  }
  return out;
}

async function prepareDistilled(
  mem: PgMemoryRepository,
  deps: CuratorDeps,
  d: DistilledRecord,
  idsLote: Set<string>,
  /** rawId → created_at del lote (contexto temporal del record nuevo). */
  rawsAt: Map<string, Date>,
  signal: AbortSignal,
  /** Gap 2.2: el verificador de fidelidad marcó este record como no-fiel. */
  infiel = false,
): Promise<PreparedOp[]> {
  // Validaciones del output del LLM (prohibido inventar provenance).
  if (!d.texto || !d.texto.trim()) return [];

  // P1-4: provenance ESTRICTA. Si algún raw_id no pertenece al lote, se
  // rechaza el record completo (va a revisión); no se filtran los
  // inválidos y se sigue (eso permitía provenance inventada parcial).
  const rawIds = d.raw_ids ?? [];
  if (rawIds.length === 0) {
    return [
      reviewOp({
        kind: "duplicate",
        recordIds: [],
        resumen: `Record destilado sin provenance válida: ${d.texto.slice(0, 120)}`,
        evidencia: { raw_ids: d.raw_ids },
        confidence: null,
      }),
    ];
  }
  const foráneos = rawIds.filter((id) => !idsLote.has(id));
  if (foráneos.length > 0) {
    return [
      reviewOp({
        kind: "duplicate",
        recordIds: [],
        resumen: `Record destilado con provenance inválida (raw_ids ajenos al lote): ${d.texto.slice(0, 120)}`,
        evidencia: { raw_ids: d.raw_ids, foráneos },
        confidence: null,
      }),
    ];
  }

  // Contexto temporal del record nuevo: fecha del raw MÁS RECIENTE que cita
  // (aproxima cuándo se registró el hecho). Los dictámenes la usan para no
  // confundir evolución temporal con contradicción (dogfood dic 2026).
  let ultimoRaw: Date | undefined;
  for (const id of rawIds) {
    const fecha = rawsAt.get(id);
    if (
      fecha !== undefined &&
      (ultimoRaw === undefined || fecha.getTime() > ultimoRaw.getTime())
    ) {
      ultimoRaw = fecha;
    }
  }

  const ops: PreparedOp[] = [];

  // Gap 2.3 fase 2: todo insert/update nace con event-time = fecha del raw
  // más reciente que lo respalda (aproximación del momento en que el hecho
  // empezó a ser verdadero). `fin` lo rellena en TODAS las ramas de salida.
  const fin = (o: PreparedOp[]): PreparedOp[] => {
    for (const op of o) {
      if (
        (op.op === "insert" || op.op === "update") &&
        op.tValid === undefined
      ) {
        op.tValid = ultimoRaw ?? null;
      }
    }
    return o;
  };

  // Tipo (P1-6): se resuelve/valida ANTES del hint de accion/target para
  // que un tipo inválido nunca llegue a insertRecord (review H6: el hint
  // de merge salteaba la validación de tipo y reventaba el enum con un
  // error 22P02 que dejaba el job failed y bloqueaba el reintento).
  let tipo = d.tipo;
  if (!RECORD_TYPES.includes(tipo)) {
    const decision = requireDecision(deps);
    throwIfAborted(signal);
    const q = await decision.decide({ kind: "type", text: d.texto }, { signal });
    // P2-8: auditar el dictamen (antes de aplicar; el skip también).
    ops.push(
      auditOp("type", d.texto, null, q, [], rawIds, decision.id),
    );
    if (
      q.type &&
      RECORD_TYPES.includes(q.type) &&
      classify(q.confidence, deps.thresholds) === "high"
    ) {
      tipo = q.type;
    } else {
      ops.push(
        reviewOp({
          kind: "type",
          recordIds: [],
          resumen: `Record destilado con tipo inválido (${String(d.tipo)}): ${d.texto.slice(0, 120)}`,
          evidencia: { raw_ids: rawIds, decision: q },
          confidence: q.confidence ?? null,
        }),
      );
      return fin(ops);
    }
  }
  const dValido: DistilledRecord = { ...d, tipo };

  // Gap 2.2: verificación de fidelidad del lote. Un record NO fiel al raw no
  // aplica hints ni cascada: se conserva como `learning` (nada se pierde) y
  // va a revisión humana con su proveniencia. Preferimos ruido revisable a
  // contaminar la memoria con un hecho fabricado. Se hace antes de los hints
  // update/merge/skip para que un record inventado no los dispare.
  if (infiel) {
    throwIfAborted(signal);
    const [vecFiel] = await deps.embeddings.embed([dValido.texto]);
    const idFiel = crypto.randomUUID();
    ops.push({ op: "insert", id: idFiel, record: dValido, vec: vecFiel, rawIds });
    ops.push(
      reviewOp({
        kind: "low_confidence",
        recordIds: [idFiel],
        resumen: `Posible infidelidad al raw (verificación de fidelidad): ${dValido.texto.slice(0, 120)}`,
        evidencia: { raw_ids: rawIds, verificacion: "fidelidad" },
        confidence: null,
      }),
    );
    return fin(ops);
  }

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
        ops.push({
          op: "update",
          targetId: dValido.target_id,
          record: dValido,
          vec: vecHint,
          rawIds,
        });
      } else {
        // merge: el contenido destilado entra como record nuevo fusionado
        // en el target (merged_into) y se UNE la provenance (P1-2).
        const id = crypto.randomUUID();
        ops.push({ op: "insert", id, record: dValido, vec: vecHint, rawIds });
        ops.push({
          op: "mergedInto",
          fromId: id,
          toId: dValido.target_id,
          note: "merge guiado por la destilación (accion=merge)",
        });
      }
      return fin(ops);
    }
    // target inexistente → cae al dictamen por similitud (más abajo).
  }

  // Causa raíz dic 2026: el destilador marcó el hecho como CUBIERTO por un
  // record existente (accion=skip + target_id válido). No se inserta nada;
  // se audita (trazabilidad: qué hecho quedó cubierto por qué record) y el
  // raw queda trazable por el watermark. Target inexistente → cae al dictamen.
  if (
    dValido.accion === "skip" &&
    dValido.target_id &&
    isUuid(dValido.target_id)
  ) {
    const target = await mem.getRecord(dValido.target_id);
    if (target) {
      ops.push(
        auditOp(
          "duplicate",
          dValido.texto,
          target.text,
          {
            yes: true,
            confidence: 1.0,
            reason: "el destilador lo marcó como cubierto por un record existente",
          },
          [target.id],
          rawIds,
          deps.llm?.id ?? "destilador",
        ),
      );
      return fin(ops);
    }
  }

  throwIfAborted(signal);
  const [vec] = await deps.embeddings.embed([d.texto]);
  // P0-4: candidatos por similitud pura (sin exigir keywords solapadas).
  const candidatos = await mem.findSimilarRecords(
    vec,
    deps.candidateThreshold,
    5,
  );

  // Evaluador ÚNICO para el par (nueva, top): con un provider que soporta
  // `decideTriplet`, los cuatro dictámenes sobre ese par salen de UNA
  // llamada (~1 por record). Sin candidatos no se instancia ni se exige
  // provider.
  const topCandidato = candidatos[0];
  const judge =
    topCandidato === undefined
      ? null
      : makeJudge(requireDecision(deps), dValido.texto, topCandidato.text, signal, {
          nueva: isoFecha(ultimoRaw),
          existente: isoFecha(topCandidato.createdAt),
        });

  if (candidatos.length > 0) {
    const top = candidatos[0];
    const decision = requireDecision(deps);
    throwIfAborted(signal);
    const dup = await judge!("duplicate");
    // P2-8: auditar el dictamen (antes de aplicar; el skip también).
    ops.push(
      auditOp("duplicate", dValido.texto, top.text, dup, [top.id], rawIds, decision.id),
    );
    const resDup = classify(dup.confidence, deps.thresholds);

    if (resDup === "high" && dup.yes) {
      switch (dup.action ?? "store") {
        case "skip":
          return fin(ops); // no se crea nada; la candidata existente gana.
        case "update":
          ops.push({
            op: "update",
            targetId: top.id,
            record: dValido,
            vec,
            rawIds,
          });
          return fin(ops);
        case "merge": {
          const id = crypto.randomUUID();
          ops.push({ op: "insert", id, record: dValido, vec, rawIds });
          ops.push({
            op: "mergedInto",
            fromId: id,
            toId: top.id,
            note: "merge por dictamen del curador",
          });
          return fin(ops);
        }
        case "store":
        default:
          ops.push({
            op: "insert",
            id: crypto.randomUUID(),
            record: dValido,
            vec,
            rawIds,
          });
          return fin(ops);
      }
    }

    if (resDup === "mid") {
      // Auto-skip por similitud (fix dic 2026): si el texto nuevo es casi
      // idéntico o paráfrasis fuerte del candidato (similitud vectorial >=
      // auto_skip_similarity, default 0,85) y Jev confirmó duplicado, el
      // record existente ya lo captura: no se crea nada ni va a revisión.
      // El dictamen de Jev ya quedó auditado arriba. Evita que corpus
      // repetitivos (p.ej. CSS re-destilado por sesión) llenen la cola de
      // confianza media.
      //
      // Gap 2.1 (fix dic 2026): el auto-skip NO es ciego. Un par puede ser
      // ~85 % similar y a la vez una actualización; si el mismo par trae un
      // dictamen de contradicción/supersede de confianza alta, skipear
      // perdería la actualización. En ese caso no se crea nada acá y la
      // cascada sigue a contradicción/supersede (abajo), que decide.
      if (dup.yes && top.similitud >= deps.autoSkipSimilarity) {
        if (!(await hayConflictoAlto(judge!, deps))) {
          return fin(ops); // no se crea nada; la candidata existente gana.
        }
        // Conflicto latente: se cae a contradicción/supersede con los
        // dictámenes ya auditados. Nada se pierde.
      } else {
        // P0-3: confianza media → nada se pierde. Se inserta el record
        // destilado como `learning` y se encola con record_ids=[nuevo,
        // top] para que la acción sugerida (merge) sea EJECUTABLE al
        // aceptarse (applyAccionSugerida usa recordIds[0] y [1]).
        const id = crypto.randomUUID();
        ops.push({ op: "insert", id, record: dValido, vec, rawIds });
        ops.push(
          reviewOp({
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
          }),
        );
        return fin(ops);
      }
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
    const con = await judge!("contradiction");
    // P2-8: auditar el dictamen (antes de aplicar).
    ops.push(
      auditOp("contradiction", dValido.texto, top.text, con, [top.id], rawIds, decision.id),
    );
    const resCon = classify(con.confidence, deps.thresholds);

    if (resCon === "high" && con.yes) {
      const id = crypto.randomUUID();
      ops.push({ op: "insert", id, record: dValido, vec, rawIds });
      ops.push({
        op: "link",
        fromId: id,
        toId: top.id,
        kind: "contradicts",
        note: con.reason ?? "contradicción detectada por el curador",
      });
      // P1-5: la fase 2 cuenta SOLO transiciones realmente aplicadas.
      ops.push({
        op: "transition",
        recordId: id,
        to: "disputed",
        justification: "contradicción con dictamen de confianza alta",
      });
      ops.push({
        op: "transition",
        recordId: top.id,
        to: "disputed",
        justification: "contradicción con dictamen de confianza alta",
      });
      return fin(ops);
    }

    if (resCon === "mid") {
      // Confianza media: se conserva el record (nada se pierde) y va a
      // revisión con la evidencia. P2-2: el item lleva [nuevo, top] para
      // que la UI/agente pueda navegar desde el item a los records.
      const idCon = crypto.randomUUID();
      ops.push({ op: "insert", id: idCon, record: dValido, vec, rawIds });
      ops.push(
        reviewOp({
          kind: "contradiction",
          recordIds: [idCon, top.id],
          resumen: `Posible contradicción (confianza ${con.confidence.toFixed(2)}): ${dValido.texto.slice(0, 120)}`,
          evidencia: {
            candidato: { id: top.id, text: top.text },
            decision: con,
            raw_ids: rawIds,
          },
          confidence: con.confidence,
        }),
      );
      return fin(ops);
    }

    if (resCon === "low" && con.yes) {
      // P1-3: contradicción de confianza baja TAMBIÉN va a revisión
      // (curator.md: "preferimos ruido revisable a perder una
      // contradicción"). El record se conserva como learning.
      const idCon = crypto.randomUUID();
      ops.push({ op: "insert", id: idCon, record: dValido, vec, rawIds });
      ops.push(
        reviewOp({
          kind: "low_confidence",
          recordIds: [idCon, top.id],
          resumen: `Posible contradicción de baja confianza (${con.confidence.toFixed(2)}): ${dValido.texto.slice(0, 120)}`,
          evidencia: {
            candidato: { id: top.id, text: top.text },
            decision: con,
            raw_ids: rawIds,
          },
          confidence: con.confidence,
        }),
      );
      return fin(ops);
    }

    // Supersede (opción 2, dogfood dic 2026): la contradicción NO disparó
    // (confianza baja: el par es evolución temporal o señales distintas).
    // Se pregunta si el record nuevo REEMPLAZA al existente (versión
    // posterior, decisión tomada después, estado actualizado). Con
    // confianza alta se aplica la misma semántica que la resolución
    // humana «keep» de una contradicción (review-actions): el nuevo entra
    // como record y el existente pasa a `debunked` con relación
    // `supersedes` — el estado viejo deja de aparecer como vigente y la
    // linaje queda visible. Sin confianza alta se sigue a corroboración /
    // sin señal (comportamiento previo: los dos records conviven).
    const sup = await judge!("supersede");
    // P2-8: auditar el dictamen (antes de aplicar).
    ops.push(
      auditOp("supersede", dValido.texto, top.text, sup, [top.id], rawIds, decision.id),
    );
    if (classify(sup.confidence, deps.thresholds) === "high" && sup.yes) {
      const id = crypto.randomUUID();
      ops.push({ op: "insert", id, record: dValido, vec, rawIds });
      ops.push({
        op: "link",
        fromId: id,
        toId: top.id,
        kind: "supersedes",
        note: "supersede por dictamen del curador (evolución temporal)",
      });
      ops.push({
        op: "transition",
        recordId: top.id,
        // Gap 2.3: el record viejo NO es falso; es reemplazado. `superseded`
        // conserva la historia sin hacerlo pasar por refutado (antes
        // `debunked` mezclaba «viejo» con «falso»).
        to: "superseded",
        justification:
          "superseded por el record nuevo (dictamen supersede de confianza alta)",
        tInvalid: ultimoRaw ?? null,
      });
      return fin(ops);
    }

    // P1-6: si no fue duplicado, contradicción ni supersede (los casos
    // above ya retornaron), se pregunta corroboración. Con confianza alta,
    // el candidato existente se promueve a `verified` y el record destilado
    // entra como evidencia (relación `supports`).
    throwIfAborted(signal);
    const cor = await judge!("corroboration");
    // P2-8: auditar el dictamen (antes de aplicar).
    ops.push(
      auditOp("corroboration", top.text, dValido.texto, cor, [top.id], rawIds, decision.id),
    );
    if (classify(cor.confidence, deps.thresholds) === "high" && cor.yes) {
      ops.push({
        op: "transition",
        recordId: top.id,
        to: "verified",
        justification: "corroboración con dictamen de confianza alta",
      });
      const id = crypto.randomUUID();
      ops.push({ op: "insert", id, record: dValido, vec, rawIds });
      ops.push({
        op: "link",
        fromId: id,
        toId: top.id,
        kind: "supports",
        note: cor.reason ?? "corroboración detectada por el curador",
      });
      return fin(ops);
    }
  }

  // Sin señal fuerte: se guarda como record nuevo en learning.
  const idNuevo = crypto.randomUUID();
  ops.push({
    op: "insert",
    id: idNuevo,
    record: dValido,
    vec,
    rawIds,
  });
  // Gap 2.8: link ASOCIATIVO con el vecino más similar (no afirma verdad ni
  // cambia estado; solo conecta para navegación/contexto). Se inserta DESPUÉS
  // del record (FK from_id). Un solo link por record para no inflar el grafo.
  if (candidatos.length > 0) {
    ops.push({
      op: "link",
      fromId: idNuevo,
      toId: candidatos[0].id,
      kind: "related",
      note: `asociación por similitud ${candidatos[0].similitud.toFixed(2)} (${deps.llm?.id ?? "curador"})`,
    });
  }
  return fin(ops);
}

/**
 * FASE 2: aplica una operación preparada. Solo DB (sin red). Los
 * contadores del resumen se incrementan acá, o sea cuentan lo que
 * realmente se aplicó.
 */
async function applyOp(
  mem: PgMemoryRepository,
  cur: CuratorStore,
  op: PreparedOp,
  ctx: ApplyCtx,
): Promise<void> {
  switch (op.op) {
    case "audit":
      // P2-8: el dictamen se audita en la MISMA tx que aplica la acción.
      // Si el insert falla, la tx revienta: no queremos decisiones sin
      // auditoría (incluido el skip, que antes descartaba un record sin
      // dejar rastro más allá del raw).
      await cur.insertDecision({
        id: crypto.randomUUID(),
        jobId: ctx.jobId,
        kind: op.kind,
        a: op.a,
        b: op.b,
        answer: op.decision,
        confidence: op.decision.confidence,
        provider: op.provider,
        thresholds: ctx.thresholds,
        recordIds: op.recordIds,
        rawIds: op.rawIds,
      });
      return;
    case "insert": {
      await mem.insertRecord({
        id: op.id,
        type: op.record.tipo,
        text: op.record.texto,
        keywords: op.record.keywords ?? [],
        embedding: op.vec,
        source: "curator",
        createdBy: "curator",
        tValid: op.tValid ?? null,
      });
      for (const rawId of op.rawIds) {
        await cur.insertRecordSource(op.id, rawId);
      }
      await mem.insertStateChange({
        id: crypto.randomUUID(),
        recordId: op.id,
        fromState: null,
        toState: "learning",
        actor: "curator",
        justification: "alta por destilación",
      });
      ctx.resumen.records_creados += 1;
      return;
    }
    case "update": {
      // El target se leyó en la fase 1, fuera de la tx: si desapareció,
      // se degrada a un insert simple en vez de romper el FK de
      // record_sources (nada se pierde).
      const target = await mem.getRecord(op.targetId);
      if (!target) {
        await applyOp(
          mem,
          cur,
          { op: "insert", id: crypto.randomUUID(), record: op.record, vec: op.vec, rawIds: op.rawIds },
          ctx,
        );
        return;
      }
      await mem.updateRecordFields(
        op.targetId,
        {
          text: op.record.texto,
          keywords: op.record.keywords ?? [],
          embedding: op.vec,
        },
        op.tValid ?? null,
      );
      for (const rawId of op.rawIds) {
        await cur.insertRecordSource(op.targetId, rawId);
      }
      ctx.resumen.records_actualizados += 1;
      return;
    }
    case "mergedInto": {
      // Idem: si el target desapareció entre fases, el record nuevo queda
      // solo (sin relación ni provenance unida) en vez de violar el FK.
      const target = await mem.getRecord(op.toId);
      if (!target) return;
      await mem.insertRelation({
        id: crypto.randomUUID(),
        fromId: op.fromId,
        toId: op.toId,
        kind: "merged_into",
        note: op.note,
      });
      await unionProvenance(cur, op.toId, op.fromId);
      return;
    }
    case "link":
      await mem.insertRelation({
        id: crypto.randomUUID(),
        fromId: op.fromId,
        toId: op.toId,
        kind: op.kind,
        note: op.note,
      });
      return;
    case "transition":
      if (
        await transitionTo(
          mem,
          op.recordId,
          op.to,
          "curator:decision",
          op.justification,
          undefined,
          { tInvalid: op.tInvalid ?? null },
        )
      ) {
        ctx.resumen.transiciones_estado += 1;
      }
      return;
    case "review": {
      const { op: _ignored, ...args } = op;
      await queueReview(mem, args);
      ctx.resumen.review_items_creados += 1;
      return;
    }
  }
}

function auditOp(
  kind: CuratorDecisionKind,
  a: string | null,
  b: string | null,
  decision: Decision,
  recordIds: string[],
  rawIds: string[],
  provider: string,
): PreparedOp {
  return { op: "audit", kind, a, b, decision, recordIds, rawIds, provider };
}

function reviewOp(args: QueueReviewArgs): PreparedOp {
  return { op: "review", ...args };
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

/**
 * Contexto dirigido por record para la consolidación incremental (etapa 7
 * v2): sus tracks relacionados (top-K por embedding, texto completo), con
 * el mismo piso de similitud que el 4b. Tracks no tienen rama FTS: el piso
 * es el único filtro (los ajenos quedan fuera por distancia).
 * Best-effort: una búsqueda que falla deja al record sin contexto (el LLM
 * solo podrá create/skip) sin tumbar la corrida.
 */
async function contextoTracks(
  cur: CuratorStore,
  deps: CuratorDeps,
  candidatos: { id: string; text: string }[],
  signal: AbortSignal,
): Promise<Map<string, TrackContextRecord[]>> {
  const piso =
    deps.groundingMinSimilarity ?? DEFAULT_GROUNDING_MIN_SIMILARITY;
  const vecs = await deps.embeddings.embed(candidatos.map((c) => c.text));
  const out = new Map<string, TrackContextRecord[]>();
  for (let i = 0; i < candidatos.length; i++) {
    throwIfAborted(signal);
    try {
      out.set(
        candidatos[i].id,
        await cur.searchTracks({
          embedding: vecs[i],
          limite: TRACK_K,
          minSimilarity: piso,
        }),
      );
    } catch {
      out.set(candidatos[i].id, []);
    }
  }
  return out;
}

/**
 * Unión de contextos de un grupo (records que comparten vecindario de
 * tracks), acotada por TRACK_TOPE y por el presupuesto de caracteres como
 * red de seguridad ante narrativas patológicas.
 */
function unirContextoTracks(
  grupo: { id: string }[],
  contextoPorRecord: Map<string, TrackContextRecord[]>,
  presupuesto: number,
): TrackContextRecord[] {
  const out: TrackContextRecord[] = [];
  const vistos = new Set<string>();
  let usados = 0;
  for (const r of grupo) {
    for (const t of contextoPorRecord.get(r.id) ?? []) {
      if (out.length >= TRACK_TOPE) return out;
      if (vistos.has(t.id)) continue;
      const largo = t.titulo.length + t.resumen.length + t.narrativa.length;
      if (out.length > 0 && usados + largo > presupuesto) continue;
      vistos.add(t.id);
      usados += largo;
      out.push(t);
    }
  }
  return out;
}

async function runTracks(
  deps: CuratorDeps,
  resumen: CuratorSummary,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const llm = requireLLM(deps);
  const cur = new CuratorStore(deps.pg as unknown as SqlExecutor);
  const last = await cur.getCuratorState<string>(LAST_TRACKS_KEY);

  // Entrada: cold start vs incremental (etapa 7 v2). El checkpoint es el
  // `updated_at` del lote (no now()): si el cap cortó la tanda, la próxima
  // corrida retoma exactamente donde quedó (mismo principio que el
  // watermark de la destilación).
  let records: (RecordLiteRow & { updatedAt: Date })[];
  if (last === null) {
    // Cold start: bootstrap con los más recientes (como el monolito viejo).
    records = await cur.listRecordsMostRecent(TRACKS_COLD_START);
    if (records.length === 0) return;
    if (records.length === TRACKS_COLD_START) {
      // Expansión de empates en el borde más viejo de la ventana.
      const borde = records[records.length - 1].updatedAt;
      records.push(
        ...(await cur.listRecordsAt(borde, records.map((r) => r.id))),
      );
    }
  } else {
    // Trigger estilo NapMem evaluado en batch: solo si hay records
    // nuevos/actualizados desde la última corrida de tracks.
    const nuevos = await cur.countRecordsSince(last);
    if (nuevos === 0) return;
    records = await cur.listRecordsSince(last, TRACKS_BATCH);
    if (records.length === TRACKS_BATCH) {
      // Expansión de empates: la ingesta y las transiciones en masa comparten
      // updated_at; si el cap corta en MEDIO de un grupo, el checkpoint
      // (consultado con `>`) se saltaría el resto para siempre.
      const borde = records[records.length - 1].updatedAt;
      records.push(
        ...(await cur.listRecordsAt(borde, records.map((r) => r.id))),
      );
    }
    if (records.length === 0) return;
  }

  // Checkpoint de la tanda: el `updated_at` MÁS NUEVO del lote. Los records
  // creados DURANTE la corrida son más nuevos que este checkpoint → los
  // toma la próxima. Si un chunk falla, `checkpointEfectivo` (abajo)
  // retrocede a 1 ms debajo del chunk fallido: el checkpoint NUNCA avanza
  // sobre trabajo no hecho (medido en la prueba de dic 2026: guardarlo
  // incondicionalmente perdía para siempre la tanda de un grupo fallido).
  const checkpointTanda = records.reduce(
    (max, r) => (r.updatedAt > max ? r.updatedAt : max),
    records[0].updatedAt,
  );

  // La ventana narrativa: lo ÚNICO que el LLM ve en esta corrida. Sirve
  // para no borrar evidencia de records que no juzgó (la fusión conserva
  // lo que quedó fuera de la ventana).
  const ventana = new Set(records.map((r) => r.id));

  // Contexto dirigido + agrupación por vecindario de tracks (espejo del
  // 4b: los records que comparten vecindario van a la misma llamada).
  const contextoPorRecord = await contextoTracks(cur, deps, records, signal);
  const grupos = new Map<string, typeof records>();
  for (const r of records) {
    const ctx = contextoPorRecord.get(r.id) ?? [];
    const clave = ctx.map((t) => t.id).sort().join(",");
    const g = grupos.get(clave);
    if (g === undefined) grupos.set(clave, [r]);
    else g.push(r);
  }

  // Orden de trabajo: los grupos ASC por su record más viejo y, dentro de
  // cada grupo, los records también ASC. Motivo: el checkpoint es un único
  // timestamp — si un chunk falla la etapa se DETIENE ahí (no se saltea y
  // sigue: los records de los grupos posteriores no se pueden distinguir de
  // los no procesados) y el checkpoint queda 1 ms debajo del chunk fallido,
  // así la próxima corrida reintenta exacto.
  const cmpAsc = (
    a: { updatedAt: Date; id: string },
    b: { updatedAt: Date; id: string },
  ): number =>
    a.updatedAt < b.updatedAt
      ? -1
      : a.updatedAt > b.updatedAt
        ? 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0;
  const gruposAsc = [...grupos.values()]
    .map((g) => [...g].sort(cmpAsc))
    .sort((a, b) => cmpAsc(a[0], b[0]));
  // Trozado: los grupos gigantes (medido: cold start sin tracks, 103
  // records en el grupo de contexto vacío) producen una sola llamada que
  // supera el timeout HTTP. Chunks de ≤ TRACKS_GRUPO_MAX records con el
  // mismo contexto dirigido.
  const trabajos: { chunk: typeof records; n: number }[] = [];
  for (const g of gruposAsc) {
    for (let i = 0; i < g.length; i += TRACKS_GRUPO_MAX) {
      trabajos.push({
        chunk: g.slice(i, i + TRACKS_GRUPO_MAX),
        n: trabajos.length,
      });
    }
  }

  // Dictámenes localizados por chunk (update/create/skip), no reescritura
  // global. Un chunk que falla de forma persistente (chatJson agotó los
  // reintentos) detiene la etapa: se loguea, el checkpoint no avanza más
  // allá y la corrida SIGUE (profile/jobs); el tramo fallido se reintenta
  // en la próxima. Los chunks ya dictaminados se aplican igual: sus
  // escrituras son seguras de re-procesar (los updates fusionan evidencia y
  // los tracks creados entran al contexto de la próxima tanda → el LLM los
  // ve y no los duplica).
  const presupuesto = deps.groundingChars ?? DEFAULT_GROUNDING_CHARS;
  const updates = new Map<
    string,
    { titulo: string; resumen: string; narrativa: string; evidencias: string[] }
  >();
  const creates: {
    titulo: string;
    resumen: string;
    narrativa: string;
    evidencias: string[];
  }[] = [];
  let checkpointEfectivo = checkpointTanda;
  for (const { chunk, n } of trabajos) {
    throwIfAborted(signal);
    const contexto = unirContextoTracks(chunk, contextoPorRecord, presupuesto);
    let dictamenes: TrackDictamen[];
    try {
      dictamenes = await llm.groundTracks(
        // P2-11: el input lleva state (learning = tentativo en el prompt).
        chunk.map((r) => ({
          texto: r.text,
          tipo: r.type as RecordType,
          state: r.state,
        })),
        contexto,
        { signal },
      );
    } catch (err) {
      throwIfAborted(signal); // la cancelación se propaga, no se saltea
      console.warn(
        `[amh] tracks: chunk ${n + 1}/${trabajos.length} falló ` +
          `(${chunk.length} records) — etapa detenida, checkpoint sin ` +
          `avanzar sobre el fallo: ` +
          String(err).replace(/\s+/g, " ").slice(0, 120),
      );
      checkpointEfectivo = new Date(chunk[0].updatedAt.getTime() - 1);
      break;
    }
    const idsContexto = new Set(contexto.map((t) => t.id));
    for (let i = 0; i < chunk.length; i++) {
      const dec = dictamenes.find((d) => d.indice === i);
      if (dec === undefined) continue;
      const r = chunk[i];
      if (dec.accion === "update") {
        // Prohibido inventar ids: el track_id debe figure en el contexto
        // (misma regla que 4b); narrativa inválida → se conserva la previa.
        if (
          dec.track_id === null ||
          !idsContexto.has(dec.track_id) ||
          !dec.narrativa.trim() ||
          dec.narrativa.length > TRACK_NARRATIVA_MAX
        ) {
          continue;
        }
        const prev = updates.get(dec.track_id);
        updates.set(dec.track_id, {
          titulo: dec.titulo.trim() || prev?.titulo || "",
          resumen: dec.resumen.trim() || prev?.resumen || "",
          narrativa: dec.narrativa,
          evidencias: [...(prev?.evidencias ?? []), r.id],
        });
      } else if (dec.accion === "create") {
        if (
          !dec.narrativa.trim() ||
          dec.narrativa.length > TRACK_NARRATIVA_MAX
        ) {
          continue;
        }
        creates.push({
          titulo: dec.titulo,
          resumen: dec.resumen,
          narrativa: dec.narrativa,
          evidencias: [r.id],
        });
      }
      // "skip": no toca nada.
    }
  }

  // Budget duro: ≤ MAX_TRACKS en total (existentes + nuevos).
  const slots = Math.max(0, MAX_TRACKS - (await cur.countTracks()));
  const nuevas = creates.slice(0, slots);

  // Embeddings de tracks nuevos/ACTUALIZADOS fuera de la tx (mismo motivo
  // que en el lote: PGlite serializa todo con un mutex y un embed en frío
  // son segundos de hub bloqueado). Los updates re-embedean: cambiar la
  // narrativa sin re-embedear deja la búsqueda del track vieja.
  const textos = [
    ...nuevas.map((c) => c.narrativa),
    ...[...updates.values()].map((u) => u.narrativa),
  ];
  const vecs = textos.length > 0 ? await deps.embeddings.embed(textos) : [];
  throwIfAborted(signal);
  const nuevasConVec = nuevas.map((c, i) => ({ c, vec: vecs[i] }));
  const updatesConVec = [...updates.entries()].map(([id, u], i) => ({
    id,
    u,
    vec: vecs[nuevas.length + i],
  }));

  await deps.pg.transaction(async (tx) => {
    const exec = tx as unknown as SqlExecutor;
    const c = new CuratorStore(exec);

    const existentes = new Set(
      (await c.listTracksLite()).map((t) => t.id),
    );
    for (const { id, u, vec } of updatesConVec) {
      if (!existentes.has(id)) continue;
      throwIfAborted(signal);
      await c.updateTrack({
        id,
        titulo: u.titulo,
        resumen: u.resumen,
        narrativa: u.narrativa,
        embedding: vec,
      });
      // P1-7: validar uuids antes de la query (un id no-UUID tumbaría la
      // transacción entera) y reemplazar la evidencia.
      const validos = await c.filterExistingRecordIds(u.evidencias);
      // E2E dic2026: el LLM solo vio la ventana (los records de esta
      // corrida). Reemplazar la evidencia a secas borraba los links a
      // records viejos que nunca estuvieron en el prompt: en un hub grande
      // la evidencia se erosionaba en cada corrida. Se conserva lo que el
      // LLM no pudo juzgar y se reemplaza el resto (su dictamen sobre lo
      // que SÍ vio se respeta).
      const previos = await c.listTrackEvidenceIds(id);
      const fueraDeVentana = previos.filter((rid) => !ventana.has(rid));
      const fusion = [...new Set([...fueraDeVentana, ...validos])];
      await c.replaceTrackEvidence(id, fusion);
      resumen.tracks_actualizados += 1;
    }
    for (const { c: propuesta, vec } of nuevasConVec) {
      const id = crypto.randomUUID();
      throwIfAborted(signal);
      await c.insertTrack({
        id,
        titulo: propuesta.titulo,
        resumen: propuesta.resumen,
        narrativa: propuesta.narrativa,
        embedding: vec,
      });
      const validos = await c.filterExistingRecordIds(propuesta.evidencias);
      await c.replaceTrackEvidence(id, validos);
      resumen.tracks_actualizados += 1;
    }
    throwIfAborted(signal);
    // P0-2 (D4): los tracks también llevan embedding; sellar el índice.
    await sealIndexMeta(tx as unknown as EmbeddingPg, deps.embeddings);
    await c.setCuratorState(LAST_TRACKS_KEY, checkpointEfectivo.toISOString());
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
  const lastTracks = await cur.getCuratorState<string>(LAST_TRACKS_KEY);
  // Trigger: records nuevos desde el último profile O tracks más recientes
  // que él (etapa 8 v2: el profile sigue a la capa media — si los tracks
  // se movieron y el profile no, se refresca aunque no haya records
  // nuevos).
  const tracksCambiaron =
    lastTracks !== null && (last === null || lastTracks > last);
  if (last !== null && !tracksCambiaron) {
    const nuevos = await cur.countRecordsSince(last);
    if (nuevos === 0) return;
  }
  const current = await cur.getProfileContent();
  const tracks = await cur.listTracksLite();
  const records = await cur.listRecordsForCurator(50);

  // Presupuesto de caracteres para la evidencia (misma filosofía que los
  // sub-lotes de destilado, dic 2026): `refreshProfile` era el ÚNICO paso
  // del curador sin acotar — su payload crecía con la memoria (profile +
  // TODOS los tracks + 50 records ≈ 40–50 KB) y el timeout HTTP caía
  // exacto (medido: 180 s de `curator LLM: timeout HTTP`, job c6dd962c).
  // Prioridad: tracks (el profile se revisa a partir de la capa media),
  // después records con lo que quede. Ambas listas vienen ordenadas
  // `updated_at DESC`, así que lo que se descarta es lo más viejo — el
  // profile_actual conserva ese contexto de largo plazo.
  const presupuesto = Math.max(
    (deps.batchChars ?? DEFAULT_BATCH_CHARS) - (current?.content.length ?? 0),
    4_000, // piso: la evidencia nunca se queda en cero
  );
  const tracksRec = recortarPorPresupuesto(
    tracks,
    (t) => JSON.stringify({ titulo: t.titulo, resumen: t.resumen }).length,
    presupuesto,
  );
  const recordsRec = recortarPorPresupuesto(
    records,
    (r) => JSON.stringify(r).length,
    presupuesto - tracksRec.usados,
  );
  if (tracksRec.descartados > 0 || recordsRec.descartados > 0) {
    console.warn(
      `[amh] curador: profile recortado por presupuesto ` +
        `(${presupuesto} chars): ${tracksRec.descartados} track(s) y ` +
        `${recordsRec.descartados} record(s) descartados (los más viejos)`,
    );
  }

  const texto = await llm.refreshProfile(
    current?.content ?? null,
    // Etapa 8 v2: el profile se REVISA a partir de los tracks (capa
    // media), no se regenera desde los records crudos.
    tracksRec.kept.map((t) => ({ titulo: t.titulo, resumen: t.resumen })),
    // P2-11: el input lleva state (learning = tentativo en el prompt).
    recordsRec.kept.map((r) => ({
      id: r.id,
      text: r.text,
      type: r.type as RecordType,
      state: r.state as RecordState,
    })),
    { signal },
    PROFILE_MAX_CHARS,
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
  opts: { tInvalid?: Date | null } = {},
): Promise<boolean> {
  const record = await mem.getRecord(recordId);
  if (!record || !isValidTransition(record.state, to)) return false;
  if (signal) throwIfAborted(signal);
  await mem.updateRecordState(recordId, to, { tInvalid: opts.tInvalid });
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
  accionSugerida?: ReviewAction;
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