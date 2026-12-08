// Adapter: pi (`~/.pi/agent/sessions`).
//
// Formato: JSONL con una entrada por línea.
// - `{"type":"session", cwd}` abre la sesión (de ahí sale el `origin`).
// - `{"type":"message", message:{role, content:[bloques]}}`.
//   Bloques relevantes: `text` (se ingesta), `thinking` y `toolCall`
//   (fuera). Los mensajes `role:"toolResult"` quedan fuera: son el 93% de
//   los bytes y donde viven las claves privadas del corpus real.
// - `{"type":"compaction", summary}` es un digest que el propio pi hizo de
//   la sesión: no se ingesta como turno (el contenido ya está en los
//   turnos), pero se cuenta por si más adelante se quiere como raw aparte.
import path from "node:path";
import {
  emptyStats,
  flushTurn,
  isToolResultOnly,
  linesOf,
  tsOf,
  visibleText,
  type FileStats,
  type IngestAdapter,
  type ParseOptions,
} from "../format.js";

export const piAdapter: IngestAdapter = {
  id: "pi",
  label: "pi",
  root: (home) => path.join(home, ".pi", "agent", "sessions"),
  async parse(file: string, opts: ParseOptions): Promise<FileStats> {
    const stats = emptyStats();
    let cwd = "";
    let chars = 0;
    let text = "";
    let ts: number | null = null;

    for await (const line of linesOf(file)) {
      if (!line.includes('"type"')) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line) as Record<string, unknown>;
      } catch {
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
        // Un turno = desde el mensaje del usuario hasta el próximo.
        if (chars > 0) flushTurn(stats, chars, text, ts, opts);
        ts = tsOf(o.timestamp);
        const t = visibleText(msg.content);
        chars = t.length;
        text = t;
        continue;
      }
      if (role === "assistant") {
        const t = visibleText(msg.content);
        chars += t.length;
        text += t;
      }
      // toolResult / system: fuera.
    }
    if (chars > 0) flushTurn(stats, chars, text, ts, opts);
    stats.cwd = cwd;
    return stats;
  },
};

// `isToolResultOnly` no aplica en pi (los toolResult son `role` del
// mensaje, no bloques): se referencia para que el import no quede muerto
// si en el futuro cambia el formato.
void isToolResultOnly;
