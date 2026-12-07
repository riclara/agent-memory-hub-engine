// H6: schedule del curador (D6, config.schedule).
//
// Cron mínimo de 5 campos (minute hour dom month dow) con *, listas,
// rangos y pasos — suficiente para "0 3 * * *" y variantes, sin
// dependencia externa. El scheduler revisa cada 30s y ejecuta como
// máximo una vez por minuto-caso (guarda el último minuto disparado).
//
// H9: además de la config estática (tests), acepta `getSchedule`: una
// fuente dinámica que se re-lee en cada tick. Así el horario se puede
// cambiar desde `/ui/config` sin reiniciar el hub.
import type { CuratorTask } from "./types.js";

export interface CronExpr {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  /** true si el campo era `*` (sin restringir) —Needed para la OR dom/dow. */
  domAll: boolean;
  dowAll: boolean;
}

function parseField(
  field: string,
  min: number,
  max: number,
): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`campo cron vacío en "${field}"`);
    const slash = trimmed.split("/");
    if (slash.length > 2) {
      throw new Error(`segmento / malformado en "${field}"`);
    }
    const [range, stepStr] = slash;
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`paso cron inválido en "${field}"`);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      // P2: estricto — exactamente dos extremos (rechaza "1-2-3").
      const segs = range.split("-");
      if (segs.length !== 2) {
        throw new Error(`rango cron malformado en "${field}"`);
      }
      const [a, b] = segs.map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) {
        throw new Error(`rango cron inválido en "${field}"`);
      }
      lo = a;
      hi = b;
    } else {
      const n = Number(range);
      if (!Number.isInteger(n)) {
        throw new Error(`valor cron inválido en "${field}"`);
      }
      lo = n;
      hi = stepStr ? max : n; // "5/2" => desde 5 hasta el final
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`fuera de rango (${min}-${max}) en "${field}"`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new Error(`campo cron sin valores: "${field}"`);
  return out;
}

export function parseCron(expr: string): CronExpr {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron de 5 campos esperado, recibido: "${expr}"`);
  }
  const dom = parseField(parts[2], 1, 31);
  const dow = parseField(parts[4], 0, 6);
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom,
    month: parseField(parts[3], 1, 12),
    dow,
    // P2-3: "sin restringir" no es solo `*`: también `*/1` (o cualquier
    // campo que cubra todo el rango) cuenta como dom/dow irrestricto.
    domAll: parts[2].trim() === "*" || dom.size === 31,
    dowAll: parts[4].trim() === "*" || dow.size === 7,
  };
}

/** ¿Corresponde este instante al expr? (zona local del proceso) */
export function cronMatches(expr: CronExpr, when: Date): boolean {
  if (!expr.minute.has(when.getMinutes())) return false;
  if (!expr.hour.has(when.getHours())) return false;
  if (!expr.month.has(when.getMonth() + 1)) return false;
  const domMatch = expr.dom.has(when.getDate());
  const dowMatch = expr.dow.has(when.getDay());
  // P2: cron estándar — si dom y dow están AMBOS restringidos, se
  // matchea con OR (un lunes que no es día 1 SÍ matchea "0 3 1 * 1").
  if (expr.domAll && expr.dowAll) return true;
  if (expr.domAll) return dowMatch;
  if (expr.dowAll) return domMatch;
  return domMatch || dowMatch;
}

/** Configuración mínima del schedule (subconjunto de config.schedule). */
export interface ScheduleConfig {
  cron: string;
  enabled: boolean;
}

export interface ScheduleOptions {
  /** Config estática (tests / usos sin DB). Ignorada si hay getSchedule. */
  cron?: string;
  enabled?: boolean;
  /**
   * Fuente dinámica: se re-lee en CADA tick (30 s por defecto). Permite
   * cambiar el horario desde la UI (`/ui/config`) sin reiniciar el hub.
   * Una config inválida desactiva el schedule y se loguea (no tumba el
   * proceso).
   */
  getSchedule?: () => Promise<ScheduleConfig>;
  /** Ejecuta una corrida del curador. */
  run: (tareas?: CuratorTask[]) => Promise<void>;
  /** Intervalo de revisión (default 30s). */
  checkIntervalMs?: number;
  /** Inyectable para tests. */
  now?: () => Date;
  /** Inyectable para tests/logs. */
  onError?: (err: unknown) => void;
}

export interface Scheduler {
  stop(): void;
  /** Dispara una revisión manual (tests). */
  tick(): Promise<void>;
  /** Aplica una config sin esperar al próximo tick (cron/enabled). */
  reload(cfg: ScheduleConfig): void;
}

/**
 * Próximas `count` ocurrencias de `expr` desde `from` (zona local del
 * proceso). Se usa en `/ui/config` para previsualizar el horario. El
 * tope de 366 días evita un loop infinito con expresiones que nunca
 * matchean (p. ej. 30 de febrero).
 */
export function nextRuns(
  expr: CronExpr,
  from: Date,
  count = 3,
  maxDays = 366,
): Date[] {
  const out: Date[] = [];
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = maxDays * 24 * 60;
  for (let i = 0; i < limit && out.length < count; i += 1) {
    if (cronMatches(expr, cursor)) out.push(new Date(cursor));
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return out;
}

/**
 * Arranca el schedule: revisa cada `checkIntervalMs` y, si el minuto
 * actual matchea el cron y no se ejecutó ya ese minuto, corre el
 * curador. Un fallo de corrida se loguea y no tumba el scheduler.
 */
export function startScheduler(opts: ScheduleOptions): Scheduler {
  const now = opts.now ?? (() => new Date());
  const log =
    opts.onError ??
    ((err: unknown) =>
      console.error(`[amh] schedule del curador: ${String(err)}`));
  let enabled = false;
  let expr: CronExpr | null = null;
  let staticApplied = false;
  let lastRunMinute = "";
  let running: Promise<void> | null = null;
  // P2-3: con config inválida el refresh corre cada `checkIntervalMs`
  // (30 s) y logueaba el mismo error una y otra vez. Log-once por
  // mensaje; se resetea cuando la config vuelve a ser válida.
  let lastLogged: string | null = null;
  const logOnce = (err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === lastLogged) return;
    lastLogged = msg;
    log(err);
  };

  /** Aplica una config; lanza si el cron es inválido. */
  const apply = (cfg: ScheduleConfig): void => {
    if (!cfg.enabled) {
      enabled = false;
      expr = null;
      return;
    }
    const parsed = parseCron(cfg.cron);
    enabled = true;
    expr = parsed;
  };

  // Config estática: fail loud al arrancar (comportamiento histórico).
  if (!opts.getSchedule) {
    apply({ cron: opts.cron ?? "", enabled: opts.enabled ?? false });
    staticApplied = true;
  }

  const refresh = async (): Promise<void> => {
    if (!opts.getSchedule) return;
    try {
      apply(await opts.getSchedule());
      // Config válida otra vez: el "once" se resetea para que un error
      // nuevo (aunque repita el mensaje viejo) se loguee de nuevo.
      lastLogged = null;
    } catch (err) {
      // Config inválida o DB caída: se desactiva hasta que vuelva a ser
      // válida (nunca se corre con un cron que no se pudo parsear).
      enabled = false;
      expr = null;
      logOnce(err);
    }
  };

  const tick = async (): Promise<void> => {
    if (!staticApplied) await refresh();
    if (!enabled || !expr) return;
    const when = now();
    const key = `${when.getFullYear()}-${when.getMonth()}-${when.getDate()}-${when.getHours()}:${when.getMinutes()}`;
    if (lastRunMinute === key) return;
    if (!cronMatches(expr, when)) return;
    lastRunMinute = key;
    // Serializa corridas: si una está en vuelo, no arranca otra.
    if (running) return;
    running = Promise.resolve()
      .then(() => opts.run())
      .catch((err) => {
        log(err);
      })
      .finally(() => {
        running = null;
      });
    await running;
  };

  // El timer corre siempre: con `getSchedule` es la única forma de
  // reaccionar a un `enabled` que cambia desde la UI sin reiniciar.
  const timer = setInterval(() => {
    void tick();
  }, opts.checkIntervalMs ?? 30_000);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    tick,
    reload: apply,
  };
}
