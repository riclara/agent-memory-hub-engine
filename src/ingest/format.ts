// Adaptadores de transcripts: un módulo por formato de agente.
//
// Un adapter declara DÓNDE vive su historial y CÓMO se convierte una línea
// en texto. El resto del pipeline (scan, plan, ingesta) no sabe de agentes.
//
// Regla de producto para harness nuevos (docs/ingesta.md):
// 1. Si el agente tiene adapter, se detecta solo en la próxima corrida y se
//    habilita con la misma ventana y la misma redacción (cero interacción).
// 2. Si no lo tiene, el usuario apunta el directorio una vez
//    (`amh ingest --dir <path>`) y se usa el adapter `generic`.
// 3. Si el formato cambia (archivos con 0 turnos), el plan lo muestra: nunca
//    falla en silencio.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export interface ParseOptions {
  /** Cap por turno, en caracteres. */
  capChars: number;
  /** Solo turnos con timestamp >= since (epoch ms). */
  since?: number;
  /** Solo turnos con timestamp <= until (epoch ms). */
  until?: number;
}

/** Resultado de parsear UN archivo. */
export interface FileStats {
  cwd: string;
  turns: number;
  chars: number;
  cappedChars: number;
  secrets: Record<string, number>;
  /** Primer/último timestamp visto (epoch ms), para el rango del plan. */
  firstTs: number | null;
  lastTs: number | null;
  /** Turnos descartados por la ventana temporal. */
  skippedByWindow: number;
}

export interface IngestAdapter {
  /** Id estable: va en `origin` ("<id>:<cwd>") y en el estado de ingesta. */
  id: string;
  label: string;
  /** Directorio raíz por defecto, o null si requiere `--dir` explícito. */
  root(home: string): string | null;
  parse(file: string, opts: ParseOptions): Promise<FileStats>;
}

/**
 * Heurísticas de secretos para el SCAN (solo cuentan, no redactan). La
 * redacción real usa el mismo set más los bloques `<private>`.
 */
export const SECRET_PATTERNS: Record<string, RegExp> = {
  "private-key": /BEGIN [A-Z ]*PRIVATE KEY/,
  "sk-": /\bsk-[A-Za-z0-9_-]{16,}/,
  ghp_: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  AKIA: /\bAKIA[0-9A-Z]{16}\b/,
  bearer: /Bearer\s+[A-Za-z0-9._-]{20,}/,
  "env-assign": /(^|\n)\s*[A-Z][A-Z0-9_]{2,}\s*=\s*\S{8,}/,
  "private-tag": /<private>/,
};

export function emptyStats(): FileStats {
  return {
    cwd: "",
    turns: 0,
    chars: 0,
    cappedChars: 0,
    secrets: {},
    firstTs: null,
    lastTs: null,
    skippedByWindow: 0,
  };
}

export function bumpSecrets(
  target: Record<string, number>,
  text: string,
): void {
  for (const [name, rx] of Object.entries(SECRET_PATTERNS)) {
    if (rx.test(text)) target[name] = (target[name] ?? 0) + 1;
  }
}

type Block = { type?: unknown; text?: unknown };

/** Texto visible de un mensaje: SOLO bloques `text`. Ignora thinking y tools. */
export function visibleText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content as Block[]) {
    if (b && typeof b === "object" && b.type === "text") {
      if (typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.join("\n");
}

/**
 * `true` si los bloques son resultados de tools. Claude Code marca los
 * `tool_result` como `type:"user"`, así que hay que distinguirlos para no
 * contar 2-3 turnos falsos por turno real.
 */
export function isToolResultOnly(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  let hasTool = false;
  for (const b of content as Block[]) {
    const t = (b as { type?: unknown })?.type;
    if (t === "tool_result" || t === "toolResult") hasTool = true;
    if (t === "text") {
      const s = (b as { text?: unknown }).text;
      if (typeof s === "string" && s.trim() !== "") return false;
    }
  }
  return hasTool;
}

export async function* linesOf(file: string): AsyncGenerator<string> {
  const rl = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
  }
}

/** Timestamp (epoch ms) de una entrada; `null` si no lo trae o no parsea. */
export function tsOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export function inWindow(
  ts: number | null,
  opts: ParseOptions,
): boolean {
  if (ts === null) return true; // sin fecha no se descarta: mejor de más
  if (opts.since !== undefined && ts < opts.since) return false;
  if (opts.until !== undefined && ts > opts.until) return false;
  return true;
}

/** Acumula un turno ya cerrado, aplicando ventana, cap y secretos. */
export function flushTurn(
  stats: FileStats,
  chars: number,
  text: string,
  ts: number | null,
  opts: ParseOptions,
): void {
  if (chars <= 0) return;
  if (ts !== null) {
    stats.firstTs = stats.firstTs === null ? ts : Math.min(stats.firstTs, ts);
    stats.lastTs = stats.lastTs === null ? ts : Math.max(stats.lastTs, ts);
  }
  if (!inWindow(ts, opts)) {
    stats.skippedByWindow += 1;
    return;
  }
  stats.turns += 1;
  stats.chars += chars;
  stats.cappedChars += Math.min(chars, opts.capChars);
  bumpSecrets(stats.secrets, text);
}
