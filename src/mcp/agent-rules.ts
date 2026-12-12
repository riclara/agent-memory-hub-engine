/**
 * Fuente única de la convención de uso de la memoria para los agentes.
 *
 * De aquí salen las tres formas de entregar la misma regla (para que nunca
 * diverjan entre sí):
 *   A) el campo `instructions` del server MCP (`src/mcp/server.ts`),
 *   B) `amh memory-file` — el bloque AGENTS.md / CLAUDE.md del proyecto,
 *   C) la sección del hub UI que guía la conexión del agente.
 *
 * El prose es curado (la guía de cuándo usar cada tool se lee mejor escrita a
 * mano que inferida del schema). Los valores de los enums que SÍ cambian con
 * el dominio (`tipo`, estados epistémicos) se inyectan desde el contrato
 * (`src/memory/types.ts`), y los hints son `Record<RecordType, string>` /
 * `Record<RecordState, string>`: si el contrato agrega un valor, el compilador
 * exige el hint — la deriva no pasa sin un error de tipos. El resto de los
 * enums (`capa`, `destino`, `veredicto`) aparece curado en el prose y lo
 * verifican los tests contra el contrato.
 */
import {
  RECORD_STATES,
  RECORD_TYPES,
  type RecordState,
  type RecordType,
} from "../memory/types.js";

/** Marcadores del bloque generado (idempotencia de `amh memory-file`). */
export const MEMORY_START = "<!-- amh:memory:start -->";
export const MEMORY_END = "<!-- amh:memory:end -->";

/** Guía curada por `tipo` (el "para qué sirve" de cada uno). */
const TYPE_HINTS: Record<RecordType, string> = {
  decision: "design/architecture choices",
  preference: "user or team tastes",
  instruction: "rules to follow",
  fact: "stable project facts",
  event: "things that happened",
  link: "references",
};

/** Guía curada por estado epistémico. */
const STATE_HINTS: Record<RecordState, string> = {
  learning:
    "tentative. Do not present it as established fact; say it is tentative if it matters.",
  backed: "corroborated by independent uses. Safe to assert.",
  verified: "corroborated by independent uses. Safe to assert.",
  disputed: "two sources disagree. Show both sides and do not pick one.",
  superseded:
    "outdated: replaced by a newer record. Do not assert it as current; mention it only as history.",
  debunked: "retracted. Never assert it.",
};

/**
 * El bloque de reglas (sin marcadores). Lo consumen la UI y `instructions`;
 * `amh memory-file` le agrega los marcadores via `agentRulesFile()`.
 */
export function agentRulesBlock(): string {
  const tipos = RECORD_TYPES.map((t) => `\`${t}\` (${TYPE_HINTS[t]})`).join(", ");
  const estados = RECORD_STATES.map((s) => `- \`${s}\` — ${STATE_HINTS[s]}`).join("\n");
  return `## Project memory (MCP: \`amh\`)

This project has a long-term memory hub, exposed as MCP tools by the \`amh\`
server. Use them to recall and persist knowledge across sessions:

- \`search\` before answering anything about past decisions, conventions, or
  bugs, and before editing a file that has history. \`capa: "records"\` for
  distilled knowledge, \`"raw"\` for original material, \`"all"\` when unsure.
- \`get\` when a search hit is not enough: full record plus provenance (the raw
  entries it came from) and its state history.
- \`list_tracks\` / \`read\` for the narrative layer: list the topic tracks, then
  \`read\` one (\`destino: "track"\` with its \`id\`) or the whole profile
  (\`destino: "profile"\`) when you want synthesis, not individual records.
- \`remember\` for durable conclusions. Pick the closest \`tipo\`: ${tipos}.
  Prefer few, well-written records over many fragments.
- \`capture\` for raw material (logs, excerpts, notes) that should be distilled
  later. It is cheap and does not promote anything.
- \`feedback\` after using a record: \`veredicto: "useful"\` when it helped;
  \`veredicto: "contradicts"\` plus \`contradice_id\` when you find something
  that contradicts it.

Records carry an epistemic state, and it is not decoration:

${estados}

If you cannot find a record for something you are about to assert, say so
instead of inventing it.`;
}

/** El bloque listo para escribir en AGENTS.md / CLAUDE.md, con marcadores. */
export function agentRulesFile(): string {
  return `${MEMORY_START}\n${agentRulesBlock()}\n${MEMORY_END}\n`;
}

/**
 * Devuelve el contenido de un archivo de reglas con el bloque de memoria
 * sincronizado: reemplaza la región entre marcadores si ya existe, o lo
 * agrega al final. El resto del archivo (título, prosa, secciones) no se
 * toca. Idempotente: aplicarlo dos veces da el mismo resultado (no acumula
 * saltos de línea), que es lo que permite correrlo una y otra vez sin ensuciar
 * el AGENTS.md/CLAUDE.md del proyecto.
 */
export function syncMemoryFile(existing: string): string {
  // Sin el salto final: el join de abajo lo maneja para no acumular líneas.
  const block = agentRulesFile().trimEnd();
  const startIdx = existing.indexOf(MEMORY_START);
  const endIdx = existing.indexOf(MEMORY_END);
  let core: string;
  if (startIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trim();
    const after = existing.slice(endIdx + MEMORY_END.length).trim();
    core = [before, block, after].filter((s) => s !== "").join("\n\n");
  } else {
    const trimmed = existing.trim();
    core = trimmed === "" ? block : `${trimmed}\n\n${block}`;
  }
  return `${core}\n`;
}