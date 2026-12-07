/** Error de herramienta con código del contrato MCP (docs/mcp-contract.md). */
export class ToolError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "validation"
      | "invalid_transition"
      | "embedding_mismatch"
      | "curator_unavailable"
      | "curator_timeout"
      | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}