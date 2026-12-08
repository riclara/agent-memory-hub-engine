// Ingesta de transcripts de agentes — FASE SCAN (solo lectura).
//
// Objetivo: medir qué hay en los .jsonl que los agentes ya escriben, sin
// tocar la base. Es el paso previo a `amh ingest --backfill` y el que
// decide si la ingesta tiene sentido.
//
// Diseño (medido sobre el corpus real, ver docs/bench.md):
// - **1 raw por turno** = texto del usuario + texto del asistente.
// - NO se ingiere: `thinking`, salidas de tools (`read`/`grep`/`bash`), ni
//   las tools del propio hub. Motivo: el 93% de los bytes son salidas de
//   tools y ahí viven las 18 claves privadas detectadas; excluirlas baja
//   el volumen ~98% y elimina el grueso del riesgo.
// - El texto del usuario va primero porque el embedder trunca a ~512
//   tokens (~2 KB): si el tool output va adelante, el vector no ve la
//   intención.
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

export type IngestAgent = "pi" | "claude";

/** Directorio a escanear + formato de sus `.jsonl`. */
export interface ScanSource {
  agent: IngestAgent;
  dir: string;
}

export interface ScanOptions {
  sources?: ScanSource[];
  /** Cap por turno, en caracteres (default 6000). */
  capChars?: number;
}

export interface OriginStats {
  /** `"<agente>:<cwd>"` — el scope con el que se persistiría el raw. */
  origin: string;
  agent: IngestAgent;
  cwd: string;
  files: number;
  turns: number;
  chars: number;
  cappedChars: number;
  secrets: Record<string, number>;
}

export interface ScanResult {
  origins: OriginStats[];
  totals: {
    files: number;
    turns: number;
    chars: number;
    cappedChars: number;
    secrets: Record<string, number>;
  };
  /** Líneas que no parsean (JSON inválido): no es error, se cuentan. */
  skippedLines: number;
  /** Archivos `.jsonl` recorridos (incluye los que no aportaron turnos). */
  filesScanned: number;
  capChars: number;
}

export const DEFAULT_CAP_CHARS = 6000;

/**
 * Heurísticas de secretos para el SCAN: solo cuentan, no redactan. La
 * redacción real (que sí transforma el texto) usa el mismo set más el
 * contenido de bloques `<private>`.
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

/** Directorios por defecto de cada agente (los que existen en disco hoy). */
export function defaultSources(home = process.env.HOME ?? ""): ScanSource[] {
  return [
    { agent: "pi", dir: path.join(home, ".pi", "agent", "sessions") },
    { agent: "claude", dir: path.join(home, ".claude", "projects") },
  ];
}

/** Estadísticas de UN archivo (luego se agregan por `origin`). */
export interface FileStats {
  cwd: string;
  turns: number;
  chars: number;
  cappedChars: number;
  secrets: Record<string, number>;
}

function emptyStats(): FileStats {
  return { cwd: "", turns: 0, chars: 0, cappedChars: 0, secrets: {} };
}

type Block = { type?: unknown; text?: unknown };

/** Texto visible de un mensaje: SOLO bloques `text`. Ignora thinking y tools. */
function visibleText(content: unknown): string {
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
function isToolResultOnly(content: unknown): boolean {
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

function bumpSecrets(target: Record<string, number>, text: string): void {
  for (const [name, rx] of Object.entries(SECRET_PATTERNS)) {
    if (rx.test(text)) target[name] = (target[name] ?? 0) + 1;
  }
}

async function* linesOf(file: string): AsyncGenerator<string> {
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

/** Cierra el turno en curso: cuenta y escanea secretos. */
function flushTurn(
  stats: FileStats,
  turnChars: number,
  turnText: string,
  capChars: number,
): void {
  if (turnChars <= 0) return;
  stats.turns += 1;
  stats.chars += turnChars;
  stats.cappedChars += Math.min(turnChars, capChars);
  bumpSecrets(stats.secrets, turnText);
}

async function scanPiFile(
  file: string,
  capChars: number,
  counter: { skipped: number },
): Promise<FileStats> {
  const stats = emptyStats();
  let cwd = "";
  let turnChars = 0;
  let turnText = "";

  for await (const line of linesOf(file)) {
    if (!line.includes('"type"')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      counter.skipped += 1;
      continue;
    }
    if (o.type === "session") {
      if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;
      continue;
    }
    if (o.type !== "message") continue;
    const msg = (o.message ?? {}) as { role?: unknown; content?: unknown };
    const role = msg.role;
    if (role === "user") {
      if (turnChars > 0) {
        flushTurn(stats, turnChars, turnText, capChars);
      }
      const t = visibleText(msg.content);
      turnChars = t.length;
      turnText = t;
      continue;
    }
    if (role === "assistant") {
      const t = visibleText(msg.content);
      turnChars += t.length;
      turnText += t;
    }
    // toolResult / system: fuera del turno (son el 93% de los bytes).
  }
  if (turnChars > 0) flushTurn(stats, turnChars, turnText, capChars);
  stats.cwd = cwd;
  return stats;
}

async function scanClaudeFile(
  file: string,
  capChars: number,
  counter: { skipped: number },
): Promise<FileStats> {
  const stats = emptyStats();
  let cwd = "";
  let turnChars = 0;
  let turnText = "";

  for await (const line of linesOf(file)) {
    if (!line.includes('"type"')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      counter.skipped += 1;
      continue;
    }
    const type = o.type;
    // api-request, file-history-snapshot, cost-state, …: no son mensajes.
    if (type !== "user" && type !== "assistant") continue;
    // Subagentes: se excluyen para no duplicar el trabajo del principal.
    if (o.isSidechain === true) continue;
    if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;

    const content = (o.message as { content?: unknown } | undefined)?.content;
    if (type === "user" && !isToolResultOnly(content)) {
      const t = visibleText(content);
      if (t.trim() === "") continue; // sin texto: no abre turno
      if (turnChars > 0) flushTurn(stats, turnChars, turnText, capChars);
      turnChars = t.length;
      turnText = t;
      continue;
    }
    if (type === "assistant") {
      const t = visibleText(content);
      turnChars += t.length;
      turnText += t;
    }
  }
  if (turnChars > 0) flushTurn(stats, turnChars, turnText, capChars);
  stats.cwd = cwd;
  return stats;
}

/** Lista los `.jsonl` de un directorio (recursivo); tolera que no exista. */
export async function listJsonl(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true, recursive: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    out.push(path.join(e.parentPath ?? dir, e.name));
  }
  return out.sort();
}

/**
 * Recorre los transcripts y devuelve estadísticas por `origin`
 * (`"<agente>:<cwd>"`). NO escribe nada: es seguro correrlo con el hub
 * arriba.
 */
export async function scanTranscripts(
  opts: ScanOptions = {},
): Promise<ScanResult> {
  const capChars = opts.capChars ?? DEFAULT_CAP_CHARS;
  if (!Number.isInteger(capChars) || capChars < 1) {
    throw new Error(`capChars inválido: ${String(opts.capChars)}`);
  }
  const sources = opts.sources ?? defaultSources();
  const byOrigin = new Map<string, OriginStats>();
  const counter = { skipped: 0 };
  let files = 0;

  for (const src of sources) {
    const scan = src.agent === "pi" ? scanPiFile : scanClaudeFile;
    for (const file of await listJsonl(src.dir)) {
      files += 1;
      const st = await scan(file, capChars, counter);
      if (st.turns === 0) continue; // archivo sin turnos: no aporta origin
      const origin = `${src.agent}:${st.cwd || "(sin cwd)"}`;
      let o = byOrigin.get(origin);
      if (!o) {
        o = {
          origin,
          agent: src.agent,
          cwd: st.cwd,
          files: 0,
          turns: 0,
          chars: 0,
          cappedChars: 0,
          secrets: {},
        };
        byOrigin.set(origin, o);
      }
      o.files += 1;
      o.turns += st.turns;
      o.chars += st.chars;
      o.cappedChars += st.cappedChars;
      for (const [k, v] of Object.entries(st.secrets)) {
        o.secrets[k] = (o.secrets[k] ?? 0) + v;
      }
    }
  }

  const origins = [...byOrigin.values()].sort(
    (a, b) => b.cappedChars - a.cappedChars,
  );
  const totals = {
    files: 0,
    turns: 0,
    chars: 0,
    cappedChars: 0,
    secrets: {} as Record<string, number>,
  };
  for (const o of origins) {
    totals.files += o.files;
    totals.turns += o.turns;
    totals.chars += o.chars;
    totals.cappedChars += o.cappedChars;
    for (const [k, v] of Object.entries(o.secrets)) {
      totals.secrets[k] = (totals.secrets[k] ?? 0) + v;
    }
  }

  return { origins, totals, skippedLines: counter.skipped, filesScanned: files, capChars };
}

/** Tabla legible del scan (la que imprime `amh ingest --scan`). */
export function formatScan(result: ScanResult, top = 0): string {
  const pad = (s: string, n: number) => s.padEnd(n);
  const padl = (s: string, n: number) => s.padStart(n);
  const kb = (chars: number) => (chars / 1024).toFixed(0);
  const secOf = (s: Record<string, number>) =>
    Object.entries(s)
      .map(([k, v]) => `${k}:${v}`)
      .join(",") || "-";

  const shown = top > 0 ? result.origins.slice(0, top) : result.origins;
  const lines: string[] = [];
  lines.push(
    `${pad("origen", 60)} ${padl("turnos", 7)} ${padl("KB", 7)} ${padl("KB cap", 7)}  secretos`,
  );
  lines.push("-".repeat(60 + 1 + 7 + 1 + 7 + 1 + 7 + 2 + 8));
  for (const o of shown) {
    lines.push(
      `${pad(o.origin.slice(0, 60), 60)} ${padl(String(o.turns), 7)} ${padl(kb(o.chars), 7)} ${padl(kb(o.cappedChars), 7)}  ${secOf(o.secrets)}`,
    );
  }
  if (top > 0 && result.origins.length > shown.length) {
    lines.push(`… ${result.origins.length - shown.length} orígenes más`);
  }
  lines.push("");
  lines.push(
    `total: ${result.origins.length} orígenes · ${result.totals.files} archivos · ` +
      `${result.totals.turns} turnos · ${kb(result.totals.chars)} KB → ` +
      `${kb(result.totals.cappedChars)} KB con cap ${result.capChars} chars`,
  );
  const sinTurnos = result.filesScanned - result.totals.files;
  if (sinTurnos > 0) {
    lines.push(`(${sinTurnos} archivos sin turnos, ignorados)`);
  }
  lines.push(
    `secretos (heurística, solo sobre texto que SÍ se ingestaría): ${secOf(result.totals.secrets)}`,
  );
  if (result.skippedLines > 0) {
    lines.push(`(${result.skippedLines} líneas ilegibles ignoradas)`);
  }
  return lines.join("\n");
}
