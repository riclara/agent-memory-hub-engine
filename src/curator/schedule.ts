// H6: schedule del curador (D6, config.schedule).
//
// Cron mínimo de 5 campos (minute hour dom month dow) con *, listas,
// rangos y pasos — suficiente para "0 3 * * *" y variantes, sin
// dependencia externa. El scheduler revisa cada 30s y ejecuta como
// máximo una vez por minuto-caso (guarda el último minuto disparado).
import type { CuratorTask } from "./types.js";

export interface CronExpr {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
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
    const [range, stepStr] = trimmed.split("/");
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
      const [a, b] = range.split("-").map(Number);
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
      hi = stepStr ? max : n; // "5/2" en dow => desde 5 hasta el final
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
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12),
    dow: parseField(parts[4], 0, 6),
  };
}

/** ¿Corresponde este instantes al expr? (zona local del proceso) */
export function cronMatches(expr: CronExpr, when: Date): boolean {
  return (
    expr.minute.has(when.getMinutes()) &&
    expr.hour.has(when.getHours()) &&
    expr.dom.has(when.getDate()) &&
    expr.month.has(when.getMonth() + 1) &&
    expr.dow.has(when.getDay())
  );
}

export interface ScheduleOptions {
  cron: string;
  enabled: boolean;
  /** Ejecuta una corrida del curador. */
  run: (tareas?: CuratorTask[]) => Promise<void>;
  /** Intervalo de revisión (default 30s). */
  checkIntervalMs?: number;
  /** Inyectable para tests. */
  now?: () => Date;
}

export interface Scheduler {
  stop(): void;
  /** Dispara una revisión manual (tests). */
  tick(): Promise<void>;
}

/**
 * Arranca el schedule: revisa cada `checkIntervalMs` y, si el minuto
 * actual matchea el cron y no se ejecutó ya ese minuto, corre el
 * curador. Un fallo de corrida se loguea y no tumba el scheduler.
 */
export function startScheduler(opts: ScheduleOptions): Scheduler {
  if (!opts.enabled) {
    return {
      stop: () => {},
      tick: async () => {},
    };
  }
  const expr = parseCron(opts.cron);
  const now = opts.now ?? (() => new Date());
  let lastRunMinute = "";
  let running: Promise<void> | null = null;

  const tick = async (): Promise<void> => {
    const when = now();
    const key = `${when.getFullYear()}-${when.getMonth()}-${when.getDate()}-${when.getHours()}:${when.getMinutes()}`;
    if (lastRunMinute === key) return;
    if (!cronMatches(expr, when)) return;
    lastRunMinute = key;
    // Serializa corridas: si una está en vuelo, no arranca otra.
    if (running) return;
    running = opts
      .run().catch((err) => {
        console.error(`[amh] corrida del curador falló: ${String(err)}`);
      })
      .finally(() => {
        running = null;
      });
    await running;
  };

  const timer = setInterval(() => {
    void tick();
  }, opts.checkIntervalMs ?? 30_000);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    tick,
  };
}