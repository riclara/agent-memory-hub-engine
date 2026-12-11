// Progreso de la VECTORIZACIÓN en background (el goteo) dentro del proceso
// del hub.
//
// Complementa a `src/ingest/progress.ts` (ingesta de raws): el goteo
// vectoriza de a tandas cada `vectorize_interval_ms`, y entre tandas el hub
// puede llevar horas con miles de filas pendientes. La UI (/ui/estado) usa
// este estado + `vectorStats` para mostrar "quedan N por vectorizar" y el
// avance de la tanda en curso.
//
// Singleton de proceso (el data dir tiene lock de un dueño). Lo escribe
// `vectorizePending` (el único embudo de vectorización incremental) y lo
// lee la UI con polling htmx. `amh vectorize`/`amh reindex` desde CLI corren
// en proceso aparte: su indicador es la consola.
export interface VectorProgressState {
  /** Hay una tanda en curso AHORA. */
  active: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  /** Vectores creados en la tanda en curso (o en la última terminada). */
  hechos: number;
  /** Pendientes al empezar la tanda (null = el llamador no lo sabía). */
  alEmpezar: number | null;
  /** Último error de una tanda (null = sin error). */
  error: string | null;
}

const initial = (): VectorProgressState => ({
  active: false,
  startedAt: null,
  finishedAt: null,
  hechos: 0,
  alEmpezar: null,
  error: null,
});

let state: VectorProgressState = initial();
let depth = 0;

/** Abre una tanda. La primera (depth 0→1) reinicia el estado. */
export function beginVectorizeTick(alEmpezar: number | null): void {
  depth += 1;
  if (depth === 1) {
    state = {
      ...initial(),
      active: true,
      startedAt: Date.now(),
      alEmpezar,
    };
  }
}

/** Actualiza el contador de la tanda (mutación in-place, por lote). */
export function updateVectorizeTick(hechos: number): void {
  if (depth === 0) return;
  state.hechos = hechos;
}

/**
 * Cierra una tanda. Solo la última (depth 1→0) la da por terminada.
 * `error` marca el estado como fallido (el banner lo muestra).
 */
export function endVectorizeTick(error?: string): void {
  depth = Math.max(0, depth - 1);
  if (depth === 0) {
    state = { ...state, active: false, finishedAt: Date.now(), error: error ?? null };
  }
}

/** Snapshot para la UI (objeto vivo; la UI solo lo lee al renderizar). */
export function getVectorProgress(): VectorProgressState {
  return state;
}

/** Solo tests: limpia el estado entre casos. */
export function resetVectorProgress(): void {
  state = initial();
  depth = 0;
}
