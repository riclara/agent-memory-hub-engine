// Adapter: Codex CLI (`~/.codex/sessions/AAAA/MM/DD/rollout-*.jsonl`).
//
// Formato (rollout JSONL), una entrada por línea:
//   {"timestamp", "type": "session_meta"|"turn_context"|"response_item"|"event_msg", "payload": {...}}
//
// - `session_meta.payload.cwd` (y `turn_context.payload.cwd`) dan el
//   proyecto → `origin`.
// - `response_item` con `payload.type === "message"` y `role`
//   `user`/`assistant`: el stream canónico que ve el modelo. El texto vive
//   en `payload.content[]` como bloques con `text` (`input_text`,
//   `output_text`).
// - `event_msg` con `payload.type === "user_message"|"agent_message"`
//   espeja lo mismo para la UI. Se usa SOLO si el archivo no trajo ningún
//   mensaje por `response_item` (evita contar dos veces el mismo turno).
// - `function_call` / `function_call_output` / `reasoning` quedan fuera:
//   misma regla que en el resto (las salidas de tools son el 93% de los
//   bytes y el lugar donde viven los secretos).
//
// El formato se implementó contra la especificación pública de Codex y se
// valida con fixtures que replican esas entradas; si Codex cambia el
// formato, el scan lo reporta como "archivos sin turnos" (nunca falla en
// silencio).
import path from "node:path";
import {
  composeTurns,
  linesWithOffsets,
  tsOf,
  type IngestAdapter,
  type ParseOptions,
  type RawMessage,
  type Turn,
} from "../format.js";

type Mode = "items" | "events";

/** Texto de `payload.content[]` (bloques con `text`). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object") {
      const t = (b as { type?: unknown }).type;
      // input_text / output_text / text: los tres traen `text`.
      if (t === "input_text" || t === "output_text" || t === "text") {
        const s = (b as { text?: unknown }).text;
        if (typeof s === "string") parts.push(s);
      }
    }
  }
  return parts.join("\n");
}

async function* messages(
  file: string,
  opts: ParseOptions,
  mode: Mode,
  onCwd: (cwd: string) => void,
): AsyncGenerator<RawMessage> {
  for await (const { line, start, end } of linesWithOffsets(
    file,
    opts.fromOffset,
  )) {
    if (!line.includes('"type"')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = (o.payload ?? {}) as Record<string, unknown>;
    if (o.type === "session_meta" || o.type === "turn_context") {
      if (typeof payload.cwd === "string" && payload.cwd) onCwd(payload.cwd);
      continue;
    }

    if (mode === "items") {
      if (o.type !== "response_item") continue;
      if (payload.type !== "message") continue;
      const role = payload.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = contentText(payload.content);
      if (text.trim() === "") continue;
      yield {
        role,
        text,
        ts: tsOf(o.timestamp),
        id:
          typeof payload.id === "string" && payload.id
            ? payload.id
            : `codex:${file}:${start}`,
        start,
        end,
      };
      continue;
    }

    if (o.type !== "event_msg") continue;
    const kind = payload.type;
    if (kind !== "user_message" && kind !== "agent_message") continue;
    const text = typeof payload.message === "string" ? payload.message : "";
    if (text.trim() === "") continue;
    yield {
      role: kind === "user_message" ? "user" : "assistant",
      text,
      ts: tsOf(o.timestamp),
      id: `codex:${file}:${start}`,
      start,
      end,
    };
  }
}

export const codexAdapter: IngestAdapter = {
  id: "codex",
  label: "Codex CLI",
  root: (home) => path.join(home, ".codex", "sessions"),
  async *turns(file: string, opts: ParseOptions): AsyncGenerator<Turn> {
    let cwd = "";
    let n = 0;
    for await (const t of composeTurns(
      messages(file, opts, "items", (c) => {
        cwd = c;
      }),
      opts,
      () => cwd,
    )) {
      n += 1;
      yield t;
    }
    if (n > 0) return;
    // Sin mensajes canónicos: el archivo es de una versión que solo emite
    // los eventos de UI. Se relee en modo `events` (los archivos son chicos
    // y esto ocurre como mucho una vez por archivo).
    yield* composeTurns(
      messages(file, opts, "events", (c) => {
        cwd = c;
      }),
      opts,
      () => cwd,
    );
  },
};
