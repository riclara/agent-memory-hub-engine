// H8: adaptador MCP — registra las 12 herramientas del contrato
// (docs/mcp-contract.md) sobre un `McpServer` del SDK oficial.
//
// Reglas de la capa de transporte (heredadas de las reviews H4/H5):
// - La serialización SIEMPRE pasa por los presenters de `memory/presenters`
//   (fechas → ISO, claves → snake_case); nunca se serializan los objetos
//   del servicio directamente.
// - Los schemas zod son TOTALMENTE permisivos (`z.unknown().optional()`;
//   P1/P1-2 re-review H8): el SDK valida zod ANTES del handler (y un enum
//   o un campo requerido se rechaza con su propio formato -32602, fuera del
//   contrato; lo mismo pasa con un tipo incorrecto, p.ej. `texto: 123`).
//   Por eso zod no valida NADA y la validación vive en dos capas, ambas en
//   el formato del contrato `{ error: { code, message } }`:
//     1. Tipos (este módulo): los helpers `str`/`strReq`/`strArr`/`int`
//        rechazan tipos incorrectos con `ToolError("validation")`. El
//        servicio es compartido con la UI/CLI (que ya pasan tipos correctos
//        por estática), así que el chequeo de tipos pertenece al borde MCP.
//     2. Semántica (`MemoryService`/curador): enums, presencia, formato,
//        uuid… los campos ausentes se mandan como "" para que el servicio
//        los rechace con `validation`.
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
  type CuratorTask,
} from "../curator/index.js";

export interface McpToolDeps {
  /** PGlite (para `run_curator` → buildCuratorDeps). */
  pg: PGlite;
  repo: PgMemoryRepository;
  provider: EmbeddingProvider;
}

/**
 * Schema permisivo compartido: acepta cualquier valor (incluido tipos
 * "incorrectos") para que el SDK NUNCA rechace antes del handler. La
 * validación de tipos la hacen los helpers de abajo y la semántica,
 * `MemoryService` — ambas devuelven el contrato `{ error: { code } }`.
 */
const LOOSE = z.unknown().optional();

/** Nombre de tipo para los mensajes de error (sin depender de instanceof). */
function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** String opcional con chequeo de tipo: un tipo incorrecto es un error de
 * validación del CONTRATO (ToolError), no un rechazo -32602 del SDK. */
function str(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    throw new ToolError(
      "validation",
      `${field} debe ser string, recibido ${typeName(v)}`,
    );
  }
  return v;
}

/** String con sentinel: ausente → "" (el servicio valida presencia/formato). */
function strReq(v: unknown, field: string): string {
  return str(v, field) ?? "";
}

/** Array de strings opcional con chequeo de tipo (y de elementos). */
function strArr(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ToolError(
      "validation",
      `${field} debe ser un array de strings, recibido ${typeName(v)}`,
    );
  }
  return v;
}

/** Entero opcional con chequeo de tipo. */
function int(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new ToolError(
      "validation",
      `${field} debe ser un entero, recibido ${typeName(v)}`,
    );
  }
  return v;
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
      texto: LOOSE,
      tipo: LOOSE,
      keywords: LOOSE,
      fuente: LOOSE,
    },
    async (args) =>
      run(() =>
        service().remember({
          texto: strReq(args.texto, "texto"),
          tipo: strReq(args.tipo, "tipo"),
          keywords: strArr(args.keywords, "keywords"),
          fuente: str(args.fuente, "fuente"),
        }),
      ),
  );

  server.tool(
    "capture",
    "Vuelcado barato a la capa raw; lo destila el curador (D6/D10). No promueve nada.",
    {
      texto: LOOSE,
      fuente: LOOSE,
      source: LOOSE,
      session_id: LOOSE,
    },
    async (args) =>
      run(() =>
        service().capture({
          texto: strReq(args.texto, "texto"),
          fuente: str(args.fuente, "fuente"),
          source: str(args.source, "source") as
            | "capture"
            | "session"
            | "manual"
            | undefined,
          session_id: str(args.session_id, "session_id"),
        }),
      ),
  );

  server.tool(
    "update_record",
    "Edita contenido/metadata de un record. No cambia el estado (eso es set_state). Re-vectoriza solo si cambió el texto.",
    {
      id: LOOSE,
      texto: LOOSE,
      tipo: LOOSE,
      keywords: LOOSE,
    },
    async (args) =>
      run(async () =>
        presentUpdateRecord(
          await service().updateRecord({
            id: strReq(args.id, "id"),
            texto: str(args.texto, "texto"),
            tipo: str(args.tipo, "tipo"),
            keywords: strArr(args.keywords, "keywords"),
          }),
        ),
      ),
  );

  server.tool(
    "set_state",
    "Cambia el estado epistémico con justificación obligatoria (auditada). Reactivar desde debunked exige justificación.",
    {
      id: LOOSE,
      estado: LOOSE,
      justificacion: LOOSE,
    },
    async (args) =>
      run(async () =>
        presentSetState(
          await service().setState({
            id: strReq(args.id, "id"),
            estado: strReq(args.estado, "estado"),
            justificacion: strReq(args.justificacion, "justificacion"),
          }),
        ),
      ),
  );

  server.tool(
    "feedback",
    "Reporta uso real de un record (bucle de confianza, D10). contradicts con contradice_id marca la otra cara y transiciona a disputed.",
    {
      id: LOOSE,
      veredicto: LOOSE,
      nota: LOOSE,
      contradice_id: LOOSE,
    },
    async (args) =>
      run(async () =>
        presentFeedback(
          await service().feedback({
            id: strReq(args.id, "id"),
            veredicto: strReq(args.veredicto, "veredicto"),
            nota: str(args.nota, "nota"),
            contradice_id: str(args.contradice_id, "contradice_id"),
          }),
        ),
      ),
  );

  // --- Lectura ---------------------------------------------------------

  server.tool(
    "search",
    "Búsqueda híbrida (pgvector + FTS, RRF k=60). Capa records|raw|all (grafo primero). debunked excluido salvo filtro explícito.",
    {
      query: LOOSE,
      capa: LOOSE,
      tipos: LOOSE,
      estados: LOOSE,
      limite: LOOSE,
    },
    async (args) =>
      run(() =>
        service().search({
          query: strReq(args.query, "query"),
          capa: str(args.capa, "capa") as
            | "records"
            | "raw"
            | "all"
            | undefined,
          tipos: strArr(args.tipos, "tipos"),
          estados: strArr(args.estados, "estados"),
          limite: int(args.limite, "limite"),
        }),
      ),
  );

  server.tool(
    "get",
    "Record completo + provenance descendente (NapMem exact-fetch).",
    { id: LOOSE },
    async (args) =>
      run(async () => presentRecord(await service().get(strReq(args.id, "id")))),
  );

  server.tool(
    "read",
    "Capa narrativa alta: un topic track (destino=track, id) o el profile (destino=profile).",
    {
      destino: LOOSE,
      id: LOOSE,
    },
    async (args) =>
      run(async () => {
        const r = await service().read({
          destino: strReq(args.destino, "destino") as "profile" | "track",
          id: str(args.id, "id"),
        });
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
      estado: LOOSE,
      limite: LOOSE,
    },
    async (args) =>
      run(async () =>
        presentReviewQueue(
          await service().reviewQueue({
            estado: str(args.estado, "estado"),
            limite: int(args.limite, "limite"),
          }),
        ),
      ),
  );

  server.tool(
    "resolve_review",
    "Cierra un item de revisión. accepted ejecuta la acción sugerida en la misma tx (promotion/link/merge/retype); si falla, se revierte.",
    {
      id: LOOSE,
      resolucion: LOOSE,
      nota: LOOSE,
    },
    async (args) =>
      run(async () =>
        presentResolveReview(
          await service().resolveReview({
            id: strReq(args.id, "id"),
            resolucion: strReq(args.resolucion, "resolucion"),
            nota: str(args.nota, "nota"),
          }),
        ),
      ),
  );

  // --- Ops -------------------------------------------------------------

  server.tool(
    "run_curator",
    "Dispara una corrida del curador manualmente (el schedule ya corre solo). Corridas concurrentes se serializan (lock in-process).",
    {
      tareas: LOOSE,
      batch_size: LOOSE,
    },
    async (args) =>
      run(async () => {
        // Validar TODOS los inputs antes de tocar el curador: un tipo
        // incorrecto debe volver `validation`, no `curator_unavailable`.
        const tareas = strArr(args.tareas, "tareas") as CuratorTask[] | undefined;
        const batchSize = int(args.batch_size, "batch_size");
        const curatorDeps = await buildCuratorDeps(deps.pg, deps.provider, {
          tareas,
        });
        return runCuratorTool(curatorDeps, { tareas, batchSize });
      }),
  );
}