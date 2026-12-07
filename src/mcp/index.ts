// H8: bounded context MCP — transporte Streamable HTTP + adaptador de las
// 12 herramientas del contrato (docs/mcp-contract.md).
export {
  createMcpHandler,
  pickPrunableSessions,
  type McpDeps,
  type McpHttpHandler,
} from "./server.js";
export { registerTools, listToolDefinitions, type McpToolDeps } from "./tools.js";