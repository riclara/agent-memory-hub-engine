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
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerTools, type McpToolDeps } from "./tools.js";
import { agentRulesBlock } from "./agent-rules.js";
import { VERSION } from "../version.js";

export interface McpDeps extends McpToolDeps {
  /** Token bearer maestro (`config.server.token`). null = sin auth. */
  token: string | null;
  /**
   * Tokens MCP adicionales (`config.server.mcp_tokens`): cada agente puede
   * llevar uno propio para revocarlo sin mover el maestro. Se resuelve en
   * cada request (thunk) para que un token alta/baja desde /ui/config aplique
   * sin reiniciar el hub. Vacío/ausente = solo el token maestro.
   */
  tokens?: () => string[] | Promise<string[]>;
  /**
   * Allowlists de Host/Origin para la protección contra DNS rebinding
   * (P1 review H8). Si se Proveen, se activa
   * `enableDnsRebindingProtection` en el transporte. Vacías = sin chequeo
   * (útil en tests que llaman createMcpHandler directo).
   */
  allowedHosts?: string[];
  allowedOrigins?: string[];
  /** Máximo de sesiones MCP vivas (P2 review H8). Default 100. */
  maxSessions?: number;
  /**
   * Exigir credencial aunque NO haya token configurado. El CLI lo pone en
   * true cuando el bind es no-loopback (LAN/Tailscale): la clave del
   * operador protege la UI pero los clientes MCP no pueden usarla, así que
   * un bind expuesto sin token debe rechazar a todos (mejor 401 que abrir
   * la memoria a la red). En loopback queda false (comportamiento D2).
   */
  requireAuth?: boolean;
  /** Test seam: idle timeout de sesiones en ms (default 30 min). */
  sessionIdleMs?: number;
  /** Test seam: intervalo de la poda en ms (default 60 s). */
  cleanupIntervalMs?: number;
}

/**
 * Poda pura (testeable sin timers — P2 re-review H8): ids de sesiones
 * inactivas más de `idleMs` SIN requests en vuelo. Una sesión con
 * `inFlight > 0` (p.ej. un run_curator largo) se conserva aunque supere el
 * idle timeout.
 */
export function pickPrunableSessions(
  sessions: Map<string, { inFlight: number; lastActive: number }>,
  now: number,
  idleMs: number,
): string[] {
  const cutoff = now - idleMs;
  const prunable: string[] = [];
  for (const [id, s] of sessions) {
    if (s.inFlight === 0 && s.lastActive < cutoff) prunable.push(id);
  }
  return prunable;
}

interface McpSession {
  transport: WebStandardStreamableHTTPServerTransport;
  lastActive: number;
  /** Requests en vuelo; una sesión ocupada (pej. run_curator) no se poda. */
  inFlight: number;
}

const SERVER_INFO = { name: "agent-memory-hub", version: VERSION };
const SESSION_IDLE_MS = 30 * 60_000;
const CLEANUP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_SESSIONS = 100;

function jsonError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Auth bearer (mismo esquema case-insensitive que la UI, P2 review H7).
 * Sin token configurado (ni adicionales) no se exige auth: el bind loopback
 * (resolveUiBind) es la protección. Los clientes MCP solo usan bearer (no
 * cookie/query). Acepta el token maestro O cualquiera de los tokens
 * adicionales (`server.mcp_tokens`), comparados en tiempo constante.
 */
async function authorized(
  req: Request,
  token: string | null,
  tokens?: () => string[] | Promise<string[]>,
  requireAuth = false,
): Promise<boolean> {
  const auth = req.headers.get("Authorization");
  const m = auth ? /^bearer\s+(.+)$/i.exec(auth) : null;
  const presented = m?.[1];
  const extra = tokens === undefined ? [] : await tokens();
  if (token === null && extra.length === 0) {
    // Sin credenciales configuradas: libre solo si el bind es local
    // (resolveUiBind lo garante) o el operador no marco requireAuth.
    return !requireAuth;
  }
  if (presented === undefined) return false;
  const candidates = [...(token === null ? [] : [token]), ...extra];
  const got = Buffer.from(presented);
  return candidates.some((want) => {
    const w = Buffer.from(want);
    return got.length === w.length && timingSafeEqual(got, w);
  });
}

export interface McpHttpHandler {
  /** Procesa una request Web targeted a `/mcp`. */
  handle(req: Request): Promise<Response>;
  /** Cierra todas las sesiones y el timer de limpieza. */
  close(): Promise<void>;
  /**
   * Estado de conexión para el dashboard (`/ui/estado`). Es la única forma
   * de responder "¿algún agente se conectó alguna vez?" sin adivinar: el
   * hub solo ve una sesión cuando un cliente MCP hace `initialize`.
   */
  stats(): McpStats;
}

export interface McpStats {
  activeSessions: number;
  /** true si alguna sesión se abrió desde que arrancó el proceso. */
  everConnected: boolean;
  /** Epoch ms de la última request MCP atendida. */
  lastActivity: number | null;
}

export function createMcpHandler(deps: McpDeps): McpHttpHandler {
  // Normalización del token (P2 re-review H8): ""/espacios → null = sin
  // auth, igual que resolveUiBind/createUiApp (defensa en profundidad en la
  // API pública: createMcpHandler({ token: "" }) NO debe dejar /mcp libre).
  const token = deps.token?.trim() || null;

  const sessions = new Map<string, McpSession>();
  const maxSessions = deps.maxSessions ?? DEFAULT_MAX_SESSIONS;
  // Inicializaciones en vuelo: reservan su slot ANTES del primer await.
  // Sin esto, dos `initialize` concurrentes pasaban ambos el chequeo
  // `sessions.size` (la sesión solo se registra tras el await de
  // server.connect) y se superaba maxSessions (race — P2 re-review H8).
  let initializing = 0;
  // Telemetría de conexión para el onboarding: `sessions.size` no alcanza
  // (una sesión se poda a los 30 min y parecería que nunca hubo nadie).
  let everConnected = false;
  let lastActivity: number | null = null;

  // Poda de sesiones inactivas. `unref` para no mantener vivo el proceso.
  // Una sesión con requests en vuelo (inFlight > 0, p.ej. un run_curator
  // largo) NO se poda aunque supere el idle timeout.
  const idleMs = deps.sessionIdleMs ?? SESSION_IDLE_MS;
  const cleanup = setInterval(() => {
    for (const id of pickPrunableSessions(sessions, Date.now(), idleMs)) {
      const s = sessions.get(id);
      if (s === undefined) continue;
      sessions.delete(id);
      void s.transport.close().catch(() => {});
    }
  }, deps.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS);
  cleanup.unref?.();

  const close = async (): Promise<void> => {
    clearInterval(cleanup);
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all(all.map((s) => s.transport.close().catch(() => {})));
  };

  const handle = async (req: Request): Promise<Response> => {
    if (
      !(await authorized(req, token, deps.tokens, deps.requireAuth === true))
    ) {
      // 401 con WWW-Authenticate (estándar HTTP; P2 review H8).
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized" }, id: null }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": "Bearer",
          },
        },
      );
    }

    const sessionId = req.headers.get("mcp-session-id");

    // Request sobre una sesión existente.
    if (sessionId !== null) {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        return jsonError(404, -32001, "Session not found");
      }
      session.inFlight += 1;
      try {
        if (req.method === "DELETE") {
          const res = await session.transport.handleRequest(req);
          sessions.delete(sessionId);
          await session.transport.close().catch(() => {});
          return res;
        }
        return await session.transport.handleRequest(req);
      } finally {
        session.inFlight -= 1;
        session.lastActive = Date.now();
        everConnected = true;
        lastActivity = session.lastActive;
      }
    }

    // Sin sesión: solo un `initialize` puede abrir una. Se crea un
    // transport+server por sesión y, tras atender la request, se registra la
    // sesión con el sessionId que generó el transporte. Si la request no es
    // un initialize válido el transporte responde 4xx y liberamos recursos.
    // Chequeo + reserva de slot SIN awaits en medio: atómico en el modelo
    // de un solo hilo de Node (cierra el race de maxSessions).
    if (sessions.size + initializing >= maxSessions) {
      return jsonError(503, -32002, "Too many MCP sessions");
    }
    initializing += 1;
    try {
      // Server de bajo nivel (P1 post-fix): los handlers de tools/list y
      // tools/call son nuestros (ver tools.ts), así el schema tipado sirve al
      // contrato machine-readable Y a la validación en el formato del
      // contrato.
      let server: Server | null = null;
      let transport: WebStandardStreamableHTTPServerTransport | null = null;
      try {
        // `instructions`: la convención de uso de la memoria, generada desde
        // el mismo contrato que `amh memory-file` y la UI (agent-rules.ts).
        // Claude Code y Codex la inyectan al modelo al conectar; pi solo muestra
        // su primera línea (el resto vive en el AGENTS.md del proyecto).
        server = new Server(SERVER_INFO, {
          capabilities: { tools: {} },
          instructions: agentRulesBlock(),
        });
        registerTools(server, deps);
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          // Protección contra DNS rebinding (P1 review H8): rechaza Host/Origin
          // ajenos; las requests sin Origin (clientes no-browser) pasan. Listas
          // vacías (bind wildcard + token, P1-1 re-review) = sin chequeo.
          enableDnsRebindingProtection: true,
          allowedHosts: deps.allowedHosts ?? [],
          allowedOrigins: deps.allowedOrigins ?? [],
        });
        await server.connect(transport);
        const res = await transport.handleRequest(req);
        const sessionId = transport.sessionId;
        if (sessionId !== undefined) {
          // initialize exitoso: la sesión queda viva para sus requests futuras.
          if (!sessions.has(sessionId)) {
            sessions.set(sessionId, {
              transport,
              lastActive: Date.now(),
              inFlight: 0,
            });
          }
          // Un `initialize` es la prueba de que un agente se conectó: es lo
          // que el onboarding reporta (aunque la sesión se pode después).
          everConnected = true;
          lastActivity = Date.now();
          // Hand-off a `sessions`: el `finally` no debe cerrar estos recursos.
          transport = null;
          server = null;
        }
        return res;
      } finally {
        // Cierra lo que no quedó vivo en `sessions` (initialize fallido,
        // connect/registerTools que lanzan, handleRequest que lanza): así no
        // se filtran server/transport en NINGÚN camino de error (P2 post-fix).
        if (transport !== null) await transport.close().catch(() => {});
        if (server !== null) await server.close().catch(() => {});
      }
    } finally {
      initializing -= 1;
    }
  };

  return {
    handle,
    close,
    stats: () => ({
      activeSessions: sessions.size,
      everConnected,
      lastActivity,
    }),
  };
}