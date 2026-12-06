import { ToolError } from "./errors.js";

/**
 * Mapea errores de DB (no-ToolError) a `internal` del contrato MCP.
 * Compartido por MemoryService y los módulos de H5 (states/feedback/
 * reviews) para que todos envuelvan igual.
 */
export async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      "internal",
      `Error inesperado: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}