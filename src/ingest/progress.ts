// Progreso de ingesta VIVO dentro del proceso del hub.
//
// La ingesta de un historial grande tarda horas y corre en background (al
// arrancar, en cada corrida del curador, desde el dashboard). Sin esta
// fuente, el operador no tiene ninguna señal de que el hub está ocupado:
// la consola del servicio no la ve y la UI estaba muda.
//
// Es un singleton de proceso (el data dir tiene lock de un dueño: hay UN
// hub por proceso) con un contador de profundidad: varias pasadas solapadas
// (p. ej. la del arranque y la de una corrida del curador) no se pisan —
// la primera que empieza inicializa, la última que termina cierra.
//
// Lo escribe `runBackfill` (el único embudo de ingesta de raws) y lo lee la
// UI (`/ui/estado`, con polling htmx mientras `active`).
export interface IngestProgressState {
  /** Hay al menos una pasada de ingesta en curso. */
  active: boolean;
  startedAt: number | null;
  /** Cuándo terminó la última pasada (para el banner de error/final). */
  finishedAt: number | null;
  /** Último error de una pasada (null = sin error). */
  error: string | null;
  /** Fuentes declaradas en la pasada. */
  sources: number;
  files: number;
  turns: number;
  ingested: number;
  duplicates: number;
  errors: number;
}

const initial = (): IngestProgressState => ({
  active: false,
  startedAt: null,
  finishedAt: null,
  error: null,
  sources: 0,
  files: 0,
  turns: 0,
  ingested: 0,
  duplicates: 0,
  errors: 0,
});

let state: IngestProgressState = initial();
let depth = 0;

/** Abre una pasada. La primera (depth 0→1) reinicia el estado. */
export function beginIngestProgress(sources: number): void {
  depth += 1;
  if (depth === 1) {
    state = { ...initial(), active: true, startedAt: Date.now(), sources };
  }
}

/**
 * Actualiza contadores. Mutación in-place (lo llama runBackfill por turno:
 * no puede costar una asignación por objeto).
 */
export function updateIngestProgress(p: Partial<IngestProgressState>): void {
  if (depth === 0) return;
  Object.assign(state, p);
}

/**
 * Cierra una pasada. Solo la última (depth 1→0) la da por terminada.
 * `error` marca el estado como fallido (el banner lo muestra).
 */
export function endIngestProgress(error?: string): void {
  depth = Math.max(0, depth - 1);
  if (depth === 0) {
    state = {
      ...state,
      active: false,
      finishedAt: Date.now(),
      error: error ?? null,
    };
  }
}

/** Registra un fallo de una pasada que NO pasó por runBackfill (p. ej. el
 *  callable del dashboard que lanza antes de entrar al backfill). */
export function failIngestProgress(msg: string): void {
  if (depth > 0) {
    state.error = msg;
  } else {
    state = { ...initial(), error: msg, finishedAt: Date.now() };
  }
}

/** Snapshot para la UI (objeto vivo; la UI solo lo lee al renderizar). */
export function getIngestProgress(): IngestProgressState {
  return state;
}

/** Solo tests: limpia el estado entre casos. */
export function resetIngestProgress(): void {
  state = initial();
  depth = 0;
}
