// Plan de ingesta: lo que se va a hacer, ANTES de escribir nada.
//
// Es el paso que hace que el proceso sea agnóstico: un usuario que instala
// la app no sabe qué harness tiene, cuánto historial acumuló, ni cuánto le
// va a costar. El plan se lo dice, propone defaults seguros y pide una sola
// confirmación. Después de eso, la ingesta corre sola.
import type { ScanResult } from "./scan.js";

export interface PlanOptions {
  /** Raws por lote del curador (default 20, el mismo del pipeline). */
  batchSize?: number;
  /** Modelo configurado, solo para mostrar. */
  model?: string | null;
  /** Días de ventana aplicados (null = sin ventana). */
  windowDays?: number | null;
  /** Si la escritura está implementada (hoy no). */
  writable?: boolean;
}

export interface IngestPlan {
  sources: ScanResult["sources"];
  origins: number;
  turns: number;
  kbCapped: number;
  kbRaw: number;
  firstTs: number | null;
  lastTs: number | null;
  windowDays: number | null;
  excludedTemp: ScanResult["excludedTemp"];
  secretHits: number;
  secrets: Record<string, number>;
  filesWithoutTurns: number;
  filesScanned: number;
  batches: number;
  /** Orígenes cuyo `cwd` ya no existe: proyectos movidos/renombrados. */
  missingCwdOrigins: number;
  warnings: string[];
  hasSomething: boolean;
  writable: boolean;
}

export interface PlanInput {
  scan: ScanResult;
  /** Cwd que ya no existen (se calcula fuera: el plan no toca el FS). */
  missingCwd?: number;
}

export function buildPlan(
  { scan, missingCwd = 0 }: PlanInput,
  opts: PlanOptions = {},
): IngestPlan {
  const batchSize = opts.batchSize ?? 20;
  const turns = scan.totals.turns;
  const batches = Math.ceil(turns / batchSize);
  const secretHits = Object.values(scan.totals.secrets).reduce(
    (a, b) => a + b,
    0,
  );

  const firstTs = scan.origins.reduce<number | null>(
    (min, o) => (o.firstTs === null ? min : min === null ? o.firstTs : Math.min(min, o.firstTs)),
    null,
  );
  const lastTs = scan.origins.reduce<number | null>(
    (max, o) => (o.lastTs === null ? max : max === null ? o.lastTs : Math.max(max, o.lastTs)),
    null,
  );

  const warnings: string[] = [];
  if (scan.sources.length === 0) {
    warnings.push(
      "No detecté ningún harness conocido. Si usás uno distinto, apuntá su directorio con `--dir <path>`.",
    );
  }
  if (scan.filesWithoutTurns > 0) {
    warnings.push(
      `${scan.filesWithoutTurns} de ${scan.filesScanned} archivos no aportaron turnos: vacíos o con un formato que cambió.`,
    );
  }
  if (missingCwd > 0) {
    warnings.push(
      `${missingCwd} orígenes tienen un cwd que ya no existe (proyecto movido o renombrado). Se ingestan igual: suele ser la mejor historia.`,
    );
  }
  for (const p of scan.topPrefixes ?? []) {
    if (p.count >= 20) {
      warnings.push(
        `${p.count} raws empiezan con «${p.prefix.slice(0, 48)}…»: si es un prompt inyectado (no una conversación real), excluilo con config.ingest.skip_patterns.`,
      );
    }
  }
  if (scan.totals.secrets["private-key"]) {
    warnings.push(
      `Se detectaron ${scan.totals.secrets["private-key"]} claves privadas en el texto a ingestar: la redacción es obligatoria antes de escribir.`,
    );
  }

  return {
    sources: scan.sources,
    origins: scan.origins.length,
    turns,
    kbCapped: Math.round(scan.totals.cappedChars / 1024),
    kbRaw: Math.round(scan.totals.chars / 1024),
    firstTs,
    lastTs,
    windowDays: opts.windowDays ?? null,
    excludedTemp: scan.excludedTemp,
    secretHits,
    secrets: scan.totals.secrets,
    filesWithoutTurns: scan.filesWithoutTurns,
    filesScanned: scan.filesScanned,
    batches,
    missingCwdOrigins: missingCwd,
    warnings,
    hasSomething: turns > 0,
    writable: opts.writable ?? false,
  };
}

function day(ts: number | null): string {
  return ts === null ? "—" : new Date(ts).toISOString().slice(0, 10);
}

/** Texto del plan (el que el usuario confirma). */
export function formatPlan(
  plan: IngestPlan,
  opts: PlanOptions = {},
): string {
  const L: string[] = [];
  L.push("Plan de ingesta");
  L.push("");

  if (plan.sources.length === 0) {
    L.push("  (no se detectó ningún harness)");
  } else {
    L.push("  detectado:");
    for (const s of plan.sources) {
      const rango =
        s.firstTs || s.lastTs
          ? `   ${day(s.firstTs)} → ${day(s.lastTs)}`
          : "";
      L.push(
        `    ${s.label.padEnd(14)} ${String(s.files).padStart(6)} archivos  ` +
          `${String(s.turns).padStart(6)} turnos  ${String(Math.round(s.cappedChars / 1024)).padStart(6)} KB${rango}`,
      );
    }
  }

  L.push("");
  L.push(
    `  a ingestar: ${plan.origins} proyectos · ${plan.turns} raws · ${plan.kbCapped} KB ` +
      `(de ${plan.kbRaw} KB de conversación)`,
  );
  if (plan.firstTs || plan.lastTs) {
    L.push(`  historial:  ${day(plan.firstTs)} → ${day(plan.lastTs)}`);
  }
  L.push(
    `  ventana:    ${plan.windowDays === null ? "todo el historial" : `últimos ${plan.windowDays} días`}`,
  );

  const extras: string[] = [];
  if (plan.excludedTemp.turns > 0) {
    extras.push(
      `${plan.excludedTemp.turns} turnos en directorios temporales del SO`,
    );
  }
  if (plan.filesWithoutTurns > 0) {
    extras.push(`${plan.filesWithoutTurns} archivos sin turnos`);
  }
  if (extras.length > 0) L.push(`  excluido:   ${extras.join(" · ")}`);

  L.push(
    `  redacción:  ${plan.secretHits === 0 ? "sin coincidencias" : `${plan.secretHits} coincidencias de secretos → se redactan antes de guardar`}`,
  );

  const model = opts.model ? ` con ${opts.model}` : "";
  L.push(
    `  costo:      ${plan.batches} lotes de ${opts.batchSize ?? 20} raws ≈ ` +
      `${plan.batches} llamadas de destilado${model} + hasta ${plan.batches * 3} de dictamen`,
  );

  if (plan.warnings.length > 0) {
    L.push("");
    for (const w of plan.warnings) L.push(`  ! ${w}`);
  }

  L.push("");
  if (!plan.writable) {
    L.push(
      "  (la escritura todavía no está habilitada: falta `--backfill`. Este plan no escribe nada.)",
    );
  }
  return L.join("\n");
}
