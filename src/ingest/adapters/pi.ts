// Adapter: pi (`~/.pi/agent/sessions`).
//
// Formato: JSONL con una entrada por línea.
// - `{"type":"session", cwd}` abre la sesión (de ahí sale el `origin`).
// - `{"type":"message", id, timestamp, message:{role, content:[bloques]}}`.
//   Bloques relevantes: `text` (se ingesta), `thinking` y `toolCall`
//   (fuera). Los mensajes `role:"toolResult"` quedan fuera: son el 93% de
//   los bytes y donde viven las claves privadas del corpus real.
// - El `id` del mensaje del usuario identifica el turno (idempotencia).
import path from "node:path";
import {
  composeTurns,
  linesWithOffsets,
  tsOf,
  visibleText,
  type IngestAdapter,
  type ParseOptions,
  type RawMessage,
  type Turn,
} from "../format.js";

async function* messages(
  file: string,
  opts: ParseOptions,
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
    if (o.type === "session") {
      if (typeof o.cwd === "string" && o.cwd) onCwd(o.cwd);
      continue;
    }
    if (o.type !== "message") continue;
    const msg = (o.message ?? {}) as { role?: unknown; content?: unknown };
    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = visibleText(msg.content);
    if (text.trim() === "") continue;
    yield {
      role,
      text,
      ts: tsOf(o.timestamp),
      id: typeof o.id === "string" && o.id ? o.id : `pi:${file}:${start}`,
      start,
      end,
    };
  }
}

export const piAdapter: IngestAdapter = {
  id: "pi",
  label: "pi",
  root: (home) => path.join(home, ".pi", "agent", "sessions"),
  async *turns(file: string, opts: ParseOptions): AsyncGenerator<Turn> {
    let cwd = "";
    yield* composeTurns(
      messages(file, opts, (c) => {
        cwd = c;
      }),
      opts,
      () => cwd,
    );
  },
};
