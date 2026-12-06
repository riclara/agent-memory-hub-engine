// H8: transporte MCP Streamable HTTP (D2/D14). Sirve `/mcp` en el MISMO
// proceso que el hub y la UI, usando el transporte Web-Standard del SDK
// oficial (`WebStandardStreamableHTTPServerTransport`), que conversa
// Request/Response y por eso encaja directo con Hono / @hono/node-server.
//
// Seguridad (residual #10 de la re-review de H7): el bind lo resuelve
// `resolveUiBind` (config.ts) — sin token fuerza loopback. Este módulo NO
// decide el bind; solo aplica auth bearer sobre las peticiones que llegan.
//
// Sesiones: modo stateful del transporte. Cada `initialize` crea un
// transport+server nuevos (las tools se registran por sesión); el
// `Mcp-Session-Id` rotea las requests siguientes. Las sesiones inactivas se
// podan periódicamente.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerTools, type McpToolDeps } from "./tools.js";

export interface McpDeps extends McpToolDeps {
  /** Token bearer estático (`config.server.token`). null = sin auth. */
  token: string | null;
}

interface McpSession {
  transport: WebStandardStreamableHTTPServerTransport;
  lastActive: number;
}

const SERVER_INFO = { name: "agent-memory-hub", version: "0.1.0" } as const;
const SESSION_IDLE_MS = 30 * 60_000;
const CLEANUP_INTERVAL_MS = 60_000;

function jsonError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Auth bearer (mismo esquema case-insensitive que la UI, P2 review H7).
 * Sin token configurado no se exige auth: el bind loopback (resolveUiBind)
 * es la protección. Los clientes MCP solo usan bearer (no cookie/query).
 */
function authorized(req: Request, token: string | null): boolean {
  if (!token) return true;
  const auth = req.headers.get("Authorization");
  const m = auth ? /^bearer\s+(.+)$/i.exec(auth) : null;
  return m !== null && m[1] === token;
}

export interface McpHttpHandler {
  /** Procesa una request Web targeted a `/mcp`. */
  handle(req: Request): Promise<Response>;
  /** Cierra todas las sesiones y el timer de limpieza. */
  close(): Promise<void>;
}

export function createMcpHandler(deps: McpDeps): McpHttpHandler {
  const sessions = new Map<string, McpSession>();

  // Poda de sesiones inactivas. `unref` para no mantener vivo el proceso.
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.lastActive < cutoff) {
        sessions.delete(id);
        void s.transport.close().catch(() => {});
      }
    }
  }, CLEANUP_INTERVAL_MS);
  cleanup.unref?.();

  const close = async (): Promise<void> => {
    clearInterval(cleanup);
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all(all.map((s) => s.transport.close().catch(() => {})));
  };

  const handle = async (req: Request): Promise<Response> => {
    if (!authorized(req, deps.token)) {
      return jsonError(401, -32000, "Unauthorized");
    }

    const sessionId = req.headers.get("mcp-session-id");

    // Request sobre una sesión existente.
    if (sessionId !== null) {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        return jsonError(404, -32001, "Session not found");
      }
      session.lastActive = Date.now();
      if (req.method === "DELETE") {
        const res = await session.transport.handleRequest(req);
        sessions.delete(sessionId);
        await session.transport.close().catch(() => {});
        return res;
      }
      return session.transport.handleRequest(req);
    }

    // Sin sesión: solo un `initialize` puede abrir una. Se crea un
    // transport+server por sesión y, tras atender la request, se registra la
    // sesión con el sessionId que generó el transporte. Si la request no es
    // un initialize válido el transporte responde 4xx y liberamos recursos.
    const server = new McpServer(SERVER_INFO);
    registerTools(server, deps);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
    });
    await server.connect(transport);

    let res: Response;
    try {
      res = await transport.handleRequest(req);
    } catch (err) {
      await server.close().catch(() => {});
      await transport.close().catch(() => {});
      throw err;
    }

    if (transport.sessionId !== undefined) {
      // initialize exitoso: la sesión queda viva para sus requests futuras.
      if (!sessions.has(transport.sessionId)) {
        sessions.set(transport.sessionId, { transport, lastActive: Date.now() });
      }
    } else {
      // No fue un initialize válido: liberar para no filtrar recursos.
      await server.close().catch(() => {});
      await transport.close().catch(() => {});
    }
    return res;
  };

  return { handle, close };
}