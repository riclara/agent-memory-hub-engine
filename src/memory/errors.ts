/** Error de herramienta con código del contrato MCP (docs/mcp-contract.md). */
export class ToolError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "validation"
      | "invalid_transition"
      | "embedding_mismatch"
      | "curator_unavailable"
      // `run_curator` mientras otra corrida está en vuelo (migración 013).
      | "curator_busy"
      | "curator_timeout"
      // Corrida detenida por el usuario (`cancelCuratorRun`, migración 014).
      | "curator_cancelled"
      | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}