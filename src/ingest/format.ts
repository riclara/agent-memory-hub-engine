// Núcleo del formato: leer líneas con offsets en BYTES, componer turnos y
// agregar estadísticas. Los adapters solo saben convertir una línea en
// mensajes; el resto es común.
//
// Por qué offsets en bytes: el estado de ingesta guarda hasta dónde se
// procesó cada archivo (`ingest_state.offset_bytes`) y la próxima corrida
// retoma desde ahí con `createReadStream({ start })`, que busca por bytes.
//
// Por qué se parte en Buffers: los offsets tienen que ser exactos con
// texto multibyte. En UTF-8 ningún byte de continuación vale 0x0A, así que
// cortar por '\n' sobre bytes es seguro; decodificar cada línea completa
// después no puede romper un carácter.
import { createReadStream } from "node:fs";

export interface ParseOptions {
  /** Cap por turno, en caracteres. */
  capChars: number;
  /** Solo turnos con timestamp >= since (epoch ms). */
  since?: number;
  until?: number;
  /** Byte desde el que empezar a leer (reanudar una ingesta). */
  fromOffset?: number;
}

/** Un turno de conversación: la unidad que se ingesta como 1 raw. */
export interface Turn {
  /** Id estable para idempotencia (`raw_entries.origin_event_id`). */
  id: string;
  cwd: string;
  /** Texto capado (lo que se guarda / embebe). */
  text: string;
  /** Longitud SIN capar (para métricas del scan). */
  chars: number;
  /** Epoch ms del mensaje del usuario, o null. */
  ts: number | null;
  /** Byte donde empieza el turno (mensaje del usuario). */
  startOffset: number;
  /** Byte después de la última línea del turno. */
  endOffset: number;
}

export interface IngestAdapter {
  /** Id estable: va en `origin` ("<id>:<cwd>") y en `ingest_state`. */
  id: string;
  label: string;
  /** Directorio raíz por defecto, o null si requiere `--dir` explícito. */
  root(home: string): string | null;
  /** Genera los turnos del archivo, en orden. */
  turns(file: string, opts: ParseOptions): AsyncGenerator<Turn>;
}

/** Estadísticas agregadas de un archivo (fase scan). */
export interface FileStats {
  cwd: string;
  turns: number;
  chars: number;
  cappedChars: number;
  secrets: Record<string, number>;
  firstTs: number | null;
  lastTs: number | null;
  skippedByWindow: number;
  /** Prefijos repetidos (60 chars) → veces, para descubrir boilerplate. */
  prefixes: Record<string, number>;
}

/**
 * Heurísticas de secretos. El scan cuenta y la ingesta REDACTА con el mismo
 * set (más los bloques `<private>`): si se agrega una regla, aplica a los
 * dos caminos.
 */
export const SECRET_PATTERNS: Record<string, RegExp> = {
  "private-key": /BEGIN [A-Z ]*PRIVATE KEY[\s\S]{0,4000}?END [A-Z ]*PRIVATE KEY/,
  "sk-": /\bsk-[A-Za-z0-9_-]{16,}/,
  ghp_: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  AKIA: /\bAKIA[0-9A-Z]{16}\b/,
  bearer: /Bearer\s+[A-Za-z0-9._-]{20,}/,
  "env-assign": /(^|\n)\s*[A-Z][A-Z0-9_]{2,}\s*=\s*\S{8,}/,
  "private-tag": /<\/?private>/i,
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
    prefixes: {},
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

/** Timestamp (epoch ms) de un valor; `null` si no se puede interpretar. */
export function tsOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export function inWindow(ts: number | null, opts: ParseOptions): boolean {
  if (ts === null) return true; // sin fecha no se descarta: mejor de más
  if (opts.since !== undefined && ts < opts.since) return false;
  if (opts.until !== undefined && ts > opts.until) return false;
  return true;
}

export interface LineWithOffset {
  line: string;
  /** Byte donde empieza la línea. */
  start: number;
  /** Byte después del '\n' (o del final del archivo). */
  end: number;
}

/**
 * Itera las líneas de un archivo con sus offsets en bytes, empezando en
 * `fromOffset` (debe caer en un límite de línea, que es lo que se guarda).
 */
export async function* linesWithOffsets(
  file: string,
  fromOffset = 0,
): AsyncGenerator<LineWithOffset> {
  const stream = createReadStream(file, { start: fromOffset });
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let base = fromOffset;
  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      let from = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, from);
        if (nl === -1) {
          if (from < buf.length) {
            pending.push(buf.subarray(from));
            pendingLen += buf.length - from;
          }
          break;
        }
        const piece = buf.subarray(from, nl);
        const line =
          pendingLen > 0
            ? Buffer.concat([...pending, piece]).toString("utf8")
            : piece.toString("utf8");
        const start = base;
        const end = base + pendingLen + piece.length + 1;
        pending = [];
        pendingLen = 0;
        base = end;
        yield { line, start, end };
        from = nl + 1;
      }
    }
    if (pendingLen > 0) {
      const line = Buffer.concat(pending).toString("utf8");
      yield { line, start: base, end: base + pendingLen };
    }
  } finally {
    stream.destroy();
  }
}

/** Mensaje de entrada al compositor de turnos. */
export interface RawMessage {
  role: "user" | "assistant";
  text: string;
  ts: number | null;
  /** Id estable del mensaje (el del usuario identifica el turno). */
  id: string;
  start: number;
  end: number;
}

/**
 * Compone turnos a partir de mensajes: el del usuario abre el turno, los
 * del asistente se acumulan hasta el próximo usuario. El texto del usuario
 * va PRIMERO: el embedder trunca a ~512 tokens (~2 KB) y si otra cosa va
 * adelante, el vector no ve la intención.
 */
export async function* composeTurns(
  msgs: AsyncGenerator<RawMessage>,
  opts: ParseOptions,
  getCwd: () => string,
): AsyncGenerator<Turn> {
  let cur: Turn | null = null;
  let text = "";

  const close = (t: Turn): Turn => {
    const joined = text.replace(/\s+$/, "");
    return {
      ...t,
      text: joined.slice(0, opts.capChars),
      chars: joined.length,
      cwd: getCwd(),
    };
  };

  for await (const m of msgs) {
    if (m.role === "user") {
      if (cur !== null) yield close(cur);
      cur = {
        id: m.id,
        cwd: "",
        text: "",
        chars: 0,
        ts: m.ts,
        startOffset: m.start,
        endOffset: m.end,
      };
      text = m.text;
      continue;
    }
    if (cur === null) continue; // assistant sin turno abierto: se ignora
    text += "\n" + m.text;
    cur.endOffset = m.end;
  }
  if (cur !== null) yield close(cur);
}

/** Agrega un archivo entero a `FileStats` (fase scan). */
export async function collectStats(
  adapter: IngestAdapter,
  file: string,
  opts: ParseOptions,
  stats: FileStats = emptyStats(),
): Promise<FileStats> {
  for await (const t of adapter.turns(file, opts)) {
    stats.cwd = t.cwd;
    if (t.ts !== null) {
      stats.firstTs =
        stats.firstTs === null ? t.ts : Math.min(stats.firstTs, t.ts);
      stats.lastTs =
        stats.lastTs === null ? t.ts : Math.max(stats.lastTs, t.ts);
    }
    if (!inWindow(t.ts, opts)) {
      stats.skippedByWindow += 1;
      continue;
    }
    stats.turns += 1;
    stats.chars += t.chars;
    stats.cappedChars += t.text.length;
    bumpSecrets(stats.secrets, t.text);
    const prefix = t.text.replace(/\s+/g, " ").trim().slice(0, 60);
    if (prefix.length >= 12) {
      stats.prefixes[prefix] = (stats.prefixes[prefix] ?? 0) + 1;
    }
  }
  return stats;
}
