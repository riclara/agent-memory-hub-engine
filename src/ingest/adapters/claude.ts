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
// trabajo del agente principal. El `uuid` de la entrada identifica el turno.
import path from "node:path";
import {
  composeTurns,
  isToolResultOnly,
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
    const type = o.type;
    if (type !== "user" && type !== "assistant") continue;
    if (o.isSidechain === true) continue;
    if (typeof o.cwd === "string" && o.cwd) onCwd(o.cwd);

    const content = (o.message as { content?: unknown } | undefined)?.content;
    if (type === "user" && isToolResultOnly(content)) continue;
    const text = visibleText(content);
    if (text.trim() === "") continue; // sin texto: no abre turno
    yield {
      role: type,
      text,
      ts: tsOf(o.timestamp),
      id:
        typeof o.uuid === "string" && o.uuid
          ? o.uuid
          : `claude:${file}:${start}`,
      start,
      end,
    };
  }
}

export const claudeAdapter: IngestAdapter = {
  id: "claude",
  label: "Claude Code",
  root: (home) => path.join(home, ".claude", "projects"),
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
