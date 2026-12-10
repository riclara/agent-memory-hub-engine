// El bloque de reglas que usan los agentes (fuente única en
// `src/mcp/agent-rules.ts`, de la que salen la `instructions` del MCP,
// `amh memory-file` y la UI) no puede desactualizarse respecto del contrato.
// Estos tests lo afirman contra `src/mcp/tools.ts` + `src/memory/types.ts`:
// si el contrato renombra/borra una tool o agrega un enum, el test rompe y
// obliga a actualizar el bloque (la deriva que motivó generarlo).
import { describe, it, expect } from "vitest";
import {
  agentRulesBlock,
  agentRulesFile,
  syncMemoryFile,
  MEMORY_START,
  MEMORY_END,
} from "../src/mcp/agent-rules.js";
import {
  RECORD_TYPES,
  RECORD_STATES,
  FEEDBACK_VERDICTS,
} from "../src/memory/types.js";
import { SEARCH_CAPAS, READ_DESTINOS, listToolDefinitions } from "../src/mcp/tools.js";

// Tools que el bloque debe cubrir (las de uso diario del agente; las ops —
// update_record/set_state/review_queue/resolve_review/run_curator— son de
// curador/humano y no van en la convención del agente).
const AGENT_TOOLS = [
  "search",
  "get",
  "remember",
  "capture",
  "feedback",
  "list_tracks",
  "read",
];

describe("agent-rules (bloque generado para los agentes)", () => {
  it("cita las tools agent-facing y todas existen en el contrato", () => {
    const block = agentRulesBlock();
    const real = new Set(listToolDefinitions().map((d) => d.name));
    for (const t of AGENT_TOOLS) {
      expect(block).toContain(`\`${t}\``);
      expect(real.has(t)).toBe(true);
    }
  });

  it("inyecta los enums de dominio (tipos y estados) desde el contrato", () => {
    const block = agentRulesBlock();
    for (const t of RECORD_TYPES) expect(block).toContain(`\`${t}\``);
    for (const s of RECORD_STATES) expect(block).toContain(`\`${s}\``);
  });

  it("los enums curados (capa/destino/veredicto) matchean el contrato", () => {
    const block = agentRulesBlock();
    for (const c of SEARCH_CAPAS) expect(block).toContain(`"${c}"`);
    for (const d of READ_DESTINOS) expect(block).toContain(`"${d}"`);
    for (const v of FEEDBACK_VERDICTS) expect(block).toContain(`"${v}"`);
  });

  it("es determinista (misma entrada, mismo bloque)", () => {
    expect(agentRulesBlock()).toBe(agentRulesBlock());
  });

  it("agentRulesFile envuelve el bloque con los marcadores de idempotencia", () => {
    const file = agentRulesFile();
    expect(file.startsWith(MEMORY_START)).toBe(true);
    expect(file.trimEnd().endsWith(MEMORY_END)).toBe(true);
    expect(file).toContain(agentRulesBlock());
  });
});

describe("syncMemoryFile", () => {
  it("en un archivo vacío produce el bloque con marcadores", () => {
    const out = syncMemoryFile("");
    expect(out.startsWith(MEMORY_START)).toBe(true);
    expect(out.trimEnd().endsWith(MEMORY_END)).toBe(true);
    expect(out).toContain("long-term memory hub");
  });

  it("es idempotente: aplicarlo dos veces no cambia nada", () => {
    const once = syncMemoryFile("");
    const twice = syncMemoryFile(once);
    expect(twice).toBe(once);
  });

  it("conserva el resto del archivo y sólo regenera la región de marcadores", () => {
    const original =
      `# Mi proyecto\n\nProsa del proyecto.\n\n${MEMORY_START}\nCONTENIDO VIEJO\n${MEMORY_END}\n\nPie de página.\n`;
    const out = syncMemoryFile(original);
    expect(out).toContain("# Mi proyecto");
    expect(out).toContain("Prosa del proyecto.");
    expect(out).toContain("Pie de página.");
    expect(out).not.toContain("CONTENIDO VIEJO"); // la región vieja se regeneró
    expect(out).toContain("long-term memory hub"); // el bloque nuevo, sí
  });

  it("agrega el bloque al final si no hay marcadores, sin pisar el contenido", () => {
    const out = syncMemoryFile("# Título\n\ncontenido existente\n");
    expect(out).toContain("# Título");
    expect(out).toContain("contenido existente");
    expect(out).toContain(MEMORY_START);
    expect(out.indexOf("contenido existente")).toBeLessThan(
      out.indexOf(MEMORY_START),
    );
  });

  it("es idempotente también sobre un archivo con prosa alrededor", () => {
    // Sincronizar dos veces seguidas debe dar el mismo resultado (el input
    // ya sincronizado es punto fijo), conservando la prosa de los bordes.
    const once = syncMemoryFile("# Título\n\nintro\n\nfinal\n");
    const twice = syncMemoryFile(once);
    expect(twice).toBe(once);
    expect(once).toContain("# Título");
    expect(once).toContain("intro");
    expect(once).toContain("final");
  });
});