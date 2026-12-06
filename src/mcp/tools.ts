// H8: adaptador MCP — registra las 12 herramientas del contrato
// (docs/mcp-contract.md) sobre un `McpServer` del SDK oficial.
//
// Reglas de la capa de transporte (heredadas de las reviews H4/H5):
// - La serialización SIEMPRE pasa por los presenters de `memory/presenters`
//   (fechas → ISO, claves → snake_case); nunca se serializan los objetos
//   del servicio directamente.
// - La validación de input vive en el schema zod de cada tool (el SDK la
//   aplica antes del handler → error de tool, no `internal`). Las reglas de
//   negocio las re-valida `MemoryService`.
// - Identidad por conexión (D10): el `actor` se lee del `clientInfo.name`
//   que declara el cliente MCP; si no se identifica, `anonymous`.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import {
  MemoryService,
  type PgMemoryRepository,
  ToolError,
  RECORD_TYPES,
  RECORD_STATES,
  REVIEW_STATUSES,
  FEEDBACK_VERDICTS,
  presentRecord,
  presentTrack,
  presentProfile,
  presentTrackSummaries,
  presentSetState,
  presentFeedback,
  presentReviewQueue,
  presentResolveReview,
  presentUpdateRecord,
} from "../memory/index.js";
import {
  buildCuratorDeps,
  runCuratorTool,
  CURATOR_TASKS,
} from "../curator/index.js";

export interface McpToolDeps {
  /** PGlite (para `run_curator` → buildCuratorDeps). */
  pg: PGlite;
  repo: PgMemoryRepository;
  provider: EmbeddingProvider;
}

/** Serializa un resultado de servicio al shape de `CallToolResult` del SDK. */
function ok(result: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

/** ToolError → `{ error: { code, message } }` del contrato, con isError. */
function fail(e: unknown): CallToolResult {
  const te = e instanceof ToolError ? e : null;
  const code = te?.code ?? "internal";
  const message = te?.message ?? String(e);
  return {
    content: [
      { type: "text", text: JSON.stringify({ error: { code, message } }) },
    ],
    isError: true,
  };
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
}

export function registerTools(server: McpServer, deps: McpToolDeps): void {
  // Identidad por conexión: clientInfo.name del cliente MCP (D10). Se lee
  // por llamada (el cliente se identifica en `initialize`, previo a todo
  // tool call). Un MemoryService es un wrapper liviano (repo+provider
  // compartidos), así que construirlo por llamada es barato.
  const service = (): MemoryService => {
    const name = server.server.getClientVersion()?.name?.trim();
    return new MemoryService(
      deps.repo,
      deps.provider,
      name && name.length > 0 ? name : "anonymous",
    );
  };

  // --- Escritura -------------------------------------------------------

  server.tool(
    "remember",
    "Crea un record curado directamente (estado inicial learning). Dedupe lite: reporta duplicados posibles (similitud ≥ umbral y keywords solapadas) pero el record se crea igual.",
    {
      // La validación semántica (texto vacío, enums) la hace el servicio
      // para que el error salga en el formato del contrato
      // `{ error: { code, message } }`; zod sólo fija el tipo en el
      // inputSchema. (Un `min`/`enum` de zod se rechaza antes del handler
      // y el SDK lo devuelve con su propio formato.)
      texto: z.string(),
      tipo: z.enum(RECORD_TYPES),
      keywords: z.array(z.string()).optional(),
      fuente: z.string().optional(),
    },
    async (args) =>
      run(() =>
        service().remember({
          texto: args.texto,
          tipo: args.tipo,
          keywords: args.keywords,
          fuente: args.fuente,
        }),
      ),
  );

  server.tool(
    "capture",
    "Vuelcado barato a la capa raw; lo destila el curador (D6/D10). No promueve nada.",
    {
      texto: z.string(),
      fuente: z.string().optional(),
      source: z.enum(["capture", "session", "manual"]).optional(),
      session_id: z.string().optional(),
    },
    async (args) =>
      run(() =>
        service().capture({
          texto: args.texto,
          fuente: args.fuente,
          source: args.source,
          session_id: args.session_id,
        }),
      ),
  );

  server.tool(
    "update_record",
    "Edita contenido/metadata de un record. No cambia el estado (eso es set_state). Re-vectoriza solo si cambió el texto.",
    {
      id: z.string(),
      texto: z.string().optional(),
      tipo: z.string().optional(),
      keywords: z.array(z.string()).optional(),
    },
    async (args) =>
      run(async () =>
        presentUpdateRecord(
          await service().updateRecord({
            id: args.id,
            texto: args.texto,
            tipo: args.tipo,
            keywords: args.keywords,
          }),
        ),
      ),
  );

  server.tool(
    "set_state",
    "Cambia el estado epistémico con justificación obligatoria (auditada). Reactivar desde debunked exige justificación.",
    {
      id: z.string(),
      estado: z.enum(RECORD_STATES),
      justificacion: z.string(),
    },
    async (args) =>
      run(async () =>
        presentSetState(
          await service().setState({
            id: args.id,
            estado: args.estado,
            justificacion: args.justificacion,
          }),
        ),
      ),
  );

  server.tool(
    "feedback",
    "Reporta uso real de un record (bucle de confianza, D10). contradicts con contradice_id marca la otra cara y transiciona a disputed.",
    {
      id: z.string(),
      veredicto: z.enum(FEEDBACK_VERDICTS),
      nota: z.string().optional(),
      contradice_id: z.string().optional(),
    },
    async (args) =>
      run(async () =>
        presentFeedback(
          await service().feedback({
            id: args.id,
            veredicto: args.veredicto,
            nota: args.nota,
            contradice_id: args.contradice_id,
          }),
        ),
      ),
  );

  // --- Lectura ---------------------------------------------------------

  server.tool(
    "search",
    "Búsqueda híbrida (pgvector + FTS, RRF k=60). Capa records|raw|all (grafo primero). debunked excluido salvo filtro explícito.",
    {
      query: z.string(),
      capa: z.enum(["records", "raw", "all"]).optional(),
      tipos: z.array(z.enum(RECORD_TYPES)).optional(),
      estados: z.array(z.enum(RECORD_STATES)).optional(),
      limite: z.number().int().optional(),
    },
    async (args) =>
      run(() =>
        service().search({
          query: args.query,
          capa: args.capa,
          tipos: args.tipos,
          estados: args.estados,
          limite: args.limite,
        }),
      ),
  );

  server.tool(
    "get",
    "Record completo + provenance descendente (NapMem exact-fetch).",
    { id: z.string() },
    async (args) =>
      run(async () => presentRecord(await service().get(args.id))),
  );

  server.tool(
    "read",
    "Capa narrativa alta: un topic track (destino=track, id) o el profile (destino=profile).",
    {
      destino: z.enum(["profile", "track"]),
      id: z.string().optional(),
    },
    async (args) =>
      run(async () => {
        const r = await service().read({ destino: args.destino, id: args.id });
        return r.destino === "profile" ? presentProfile(r) : presentTrack(r);
      }),
  );

  server.tool("list_tracks", "Lista los topic tracks de la capa narrativa.", async () =>
    run(async () => presentTrackSummaries((await service().listTracks()).tracks)),
  );

  server.tool(
    "review_queue",
    "Lista items pendientes de revisión humana (promociones, contradicciones, duplicados, baja confianza). D13.",
    {
      estado: z.enum(REVIEW_STATUSES).optional(),
      limite: z.number().int().optional(),
    },
    async (args) =>
      run(async () =>
        presentReviewQueue(
          await service().reviewQueue({
            estado: args.estado,
            limite: args.limite,
          }),
        ),
      ),
  );

  server.tool(
    "resolve_review",
    "Cierra un item de revisión. accepted ejecuta la acción sugerida en la misma tx (promotion/link/merge/retype); si falla, se revierte.",
    {
      id: z.string(),
      resolucion: z.enum(["accepted", "dismissed"]),
      nota: z.string().optional(),
    },
    async (args) =>
      run(async () =>
        presentResolveReview(
          await service().resolveReview({
            id: args.id,
            resolucion: args.resolucion,
            nota: args.nota,
          }),
        ),
      ),
  );

  // --- Ops -------------------------------------------------------------

  server.tool(
    "run_curator",
    "Dispara una corrida del curador manualmente (el schedule ya corre solo). Corridas concurrentes se serializan (lock in-process).",
    {
      tareas: z.array(z.enum(CURATOR_TASKS)).optional(),
      batch_size: z.number().int().optional(),
    },
    async (args) =>
      run(async () => {
        const curatorDeps = await buildCuratorDeps(deps.pg, deps.provider, {
          tareas: args.tareas,
        });
        return runCuratorTool(curatorDeps, {
          tareas: args.tareas,
          batchSize: args.batch_size,
        });
      }),
  );
}
