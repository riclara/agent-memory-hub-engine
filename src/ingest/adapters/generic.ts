// Adapter: `generic` — el fallback agnóstico.
//
// Existe para una sola cosa: que un usuario con un harness que NO tenemos
// en el registry igual obtenga memoria. Se activa solo cuando apunta un
// directorio a mano (`amh ingest --dir <path>`), nunca por detección: no
// adivinamos rutas ajenas.
//
// Su contrato es deliberadamente pobre (y está bien):
// - 1 línea = 1 turno (no hay estructura de conversación que conozcamos).
// - El texto son los strings del JSON, priorizando claves conocidas
//   (`text`, `content`, `message`, `summary`) y cayendo a todos los strings
//   si no hay ninguna. Presupuesto acotado para no explotar con archivos
//   con blobs.
// - El `cwd` sale de una clave conocida o del directorio del archivo.
import path from "node:path";
import {
  emptyStats,
  flushTurn,
  linesOf,
  tsOf,
  type FileStats,
  type IngestAdapter,
  type ParseOptions,
} from "../format.js";

const TEXT_KEYS = ["text", "content", "summary", "output", "body", "prompt"];
const CWD_KEYS = ["cwd", "working_dir", "workingDir", "project", "projectPath", "root"];
const TS_KEYS = ["timestamp", "ts", "time", "createdAt", "created_at", "date"];

/** Junta strings de un valor, con tope de caracteres (evita blobs enormes). */
function collectStrings(value: unknown, budget: number): string {
  const out: string[] = [];
  let used = 0;
  const walk = (v: unknown, depth: number): void => {
    if (used >= budget || depth > 6 || v === null || v === undefined) return;
    if (typeof v === "string") {
      const s = v.slice(0, budget - used);
      out.push(s);
      used += s.length;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        // Metadatos: no aportan texto y ensucian el raw.
        if (k === "id" || k === "uuid" || k === "hash" || k === "model") continue;
        walk(x, depth + 1);
      }
    }
  };
  walk(value, 0);
  return out.join("\n");
}

function pickString(o: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return null;
}

/** Texto de una entrada genérica: claves conocidas primero, luego todo. */
function genericText(o: Record<string, unknown>, budget: number): string {
  const preferred: string[] = [];
  for (const k of TEXT_KEYS) {
    const v = o[k];
    if (typeof v === "string") preferred.push(v);
    else if (v && typeof v === "object") {
      if (Array.isArray(v)) {
        for (const b of v) {
          if (b && typeof b === "object") {
            const t = (b as { text?: unknown }).text;
            if (typeof t === "string") preferred.push(t);
          }
        }
      }
    }
  }
  const joined = preferred.join("\n").trim();
  if (joined) return joined.slice(0, budget);
  return collectStrings(o, budget);
}

/** Parser puro de una línea desconocida. `null` si no hay texto usable. */
export function parseGenericLine(
  line: string,
  budget: number,
): { text: string; ts: number | null; cwd: string | null } | null {
  const raw = line.trim();
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const text = genericText(o, budget);
    if (text.trim() === "") return null;
    return {
      text,
      ts: tsOf(pickString(o, TS_KEYS)),
      cwd: pickString(o, CWD_KEYS),
    };
  } catch {
    // No es JSON: se usa la línea cruda (logs/JSONL mixto).
    return { text: raw.slice(0, budget), ts: null, cwd: null };
  }
}

export const genericAdapter: IngestAdapter = {
  id: "generic",
  label: "genérico (JSONL)",
  root: () => null, // solo por `--dir` explícito
  async parse(file: string, opts: ParseOptions): Promise<FileStats> {
    const stats = emptyStats();
    const dir = path.dirname(file);
    let cwd = "";
    const budget = Math.max(opts.capChars * 2, 2000);

    for await (const line of linesOf(file)) {
      const parsed = parseGenericLine(line, budget);
      if (!parsed) continue;
      if (parsed.cwd) cwd = parsed.cwd;
      flushTurn(stats, parsed.text.length, parsed.text, parsed.ts, opts);
    }
    stats.cwd = cwd || dir;
    return stats;
  },
};
