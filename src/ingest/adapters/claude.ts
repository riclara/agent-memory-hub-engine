// Adapter: Claude Code (`~/.claude/projects`).
//
// Formato: JSONL con MUCHOS tipos de entrada (`mode`, `permission-mode`,
// `api-request`, `file-history-snapshot`, `cost-state`, …). Solo interesan
// `user` y `assistant`.
//
// Trampa del formato: los resultados de tools llegan como `type:"user"` con
// bloques `tool_result`. Si no se distinguen, el conteo de turnos se infla
// 2,5× (medido: 2.580 → 1.027 reales). `isToolResultOnly` los separa.
// Los subagentes (`isSidechain: true`) se excluyen para no duplicar el
// trabajo del agente principal.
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

export const claudeAdapter: IngestAdapter = {
  id: "claude",
  label: "Claude Code",
  root: (home) => path.join(home, ".claude", "projects"),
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
      const type = o.type;
      if (type !== "user" && type !== "assistant") continue;
      if (o.isSidechain === true) continue;
      if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;

      const content = (o.message as { content?: unknown } | undefined)?.content;
      if (type === "user" && !isToolResultOnly(content)) {
        const t = visibleText(content);
        if (t.trim() === "") continue; // sin texto: no abre turno
        if (chars > 0) flushTurn(stats, chars, text, ts, opts);
        chars = t.length;
        text = t;
        ts = tsOf(o.timestamp);
        continue;
      }
      if (type === "assistant") {
        const t = visibleText(content);
        chars += t.length;
        text += t;
      }
    }
    if (chars > 0) flushTurn(stats, chars, text, ts, opts);
    stats.cwd = cwd;
    return stats;
  },
};
