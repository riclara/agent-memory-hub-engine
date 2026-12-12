// H8: adaptador MCP — declara las 12 herramientas del contrato
// (docs/mcp-contract.md) sobre el `Server` de bajo nivel del SDK oficial.
//
// ¿Por qué el Server de bajo nivel y no `McpServer.registerTool`? (P1
// post-fix H8). Porque `registerTool` usa el MISMO schema zod para dos cosas
// incompatibles:
//   1. generar el `inputSchema` de `tools/list` (queremos tipos, enums y
//      `required` reales: es el contrato machine-readable que leen los
//      clientes/LLMs), y
//   2. validar `tools/call`, donde un fallo se convierte en
//      `McpError(-32602)` con el texto del SDK — fuera del contrato
//      `{ error: { code, message } }`.
// Relajar zod para evitar (2) degradaba (1): `z.unknown()` emitía
// `properties.texto = {}`. Con handlers propios usamos el schema tipado para
// AMBAS cosas: `z.toJSONSchema` para `tools/list` y `safeParse` aquí, cuyo
// fallo se devuelve como `ToolError("validation")` — tipos incorrectos Y
// semántica en el formato del contrato.
//
// Reglas de la capa de transporte (heredadas de las reviews H4/H5):
// - La serialización SIEMPRE pasa por los presenters de `memory/presenters`
//   (fechas → ISO, claves → snake_case); nunca se serializan los objetos
//   del servicio directamente.
// - La semántica (presencia, formato, uuid, enums de negocio) vive en
//   `MemoryService`/curador; zod solo valida tipos y enums del contrato en
//   el borde MCP. El servicio es compartido con la UI/CLI (que ya pasan
//   tipos correctos por estática).
// - Identidad por conexión (D10): el `actor` se lee del `clientInfo.name`
//   que declara el cliente MCP; si no se identifica, `anonymous`.
import { z } from "zod";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import type { RerankerProvider } from "../embeddings/reranker.js";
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
  RECORD_STATES,
  RECORD_TYPES,
  FEEDBACK_VERDICTS,
  REVIEW_STATUSES,
  SEARCH_MAX_LIMITE,
  REVIEW_QUEUE_MAX_LIMITE,
  type RecordState,
  type RecordType,
  type FeedbackVerdict,
  type ReviewStatus,
} from "../memory/types.js";
import {
  buildCuratorDeps,
  runCuratorTool,
  CURATOR_TASKS,
  CURATOR_MAX_BATCH_SIZE,
  CURATOR_MAX_TIMEOUT_MS,
  type CuratorTask,
} from "../curator/index.js";

export interface McpToolDeps {
  /** PGlite (para `run_curator` → buildCuratorDeps). */
  pg: PGlite;
  repo: PgMemoryRepository;
  provider: EmbeddingProvider;
  /**
   * Reranker opcional (`config.search.rerank`). Se comparte con la UI para
   * que el contrato MCP y el dashboard rankeen igual.
   */
  reranker?: RerankerProvider | null;
  /**
   * Data dir del hub. Si está, `run_curator` dispara la ingesta de
   * transcripts antes de destilar y la retención después (config.ingest):
   * el mismo comportamiento que el scheduler.
   */
  dataDir?: string;
}

/** Contexto de una tool call: deps + service con la identidad de la conexión. */
interface ToolContext {
  deps: McpToolDeps;
  service: MemoryService;
}

/** Nombres de las capas de búsqueda (contrato `search.capa`). */
export const SEARCH_CAPAS = ["records", "raw", "all"] as const;
/** Tipos de captura (contrato `capture.source`). */
const CAPTURE_SOURCES = ["capture", "session", "manual"] as const;
/** Resoluciones de revisión (contrato `resolve_review.resolucion`, D13). */
const REVIEW_RESOLUTIONS = ["accepted", "dismissed"] as const;
/** Destino de `read` (contrato). */
export const READ_DESTINOS = ["profile", "track"] as const;

/**
 * `z.enum` sobre nuestras constantes de dominio. Las constantes están
 * anotadas como `readonly T[]` (para documentar el tipo), así que se copian
 * a un array mutable: zod v4 infiere la unión de literales del elemento.
 */
function en<const T extends string>(values: readonly T[]) {
  return z.enum([...values]);
}

/** Descripción de una tool: schema tipado (JSON Schema + validación) + handler. */
interface ToolSpec {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handle: (input: never, ctx: ToolContext) => Promise<unknown>;
}

/**
 * Helper que preserva la inferencia de tipos del schema en el handler: el
 * `handle` recibe exactamente `z.infer<typeof schema>`.
 */
function tool<S extends z.ZodObject<z.ZodRawShape>>(spec: {
  name: string;
  description: string;
  schema: S;
  handle: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}): ToolSpec {
  return spec as unknown as ToolSpec;
}

// --- Tabla de herramientas ---------------------------------------------
// El orden es el del contrato (escritura → lectura → ops).

const TOOLS: readonly ToolSpec[] = [
  tool({
    name: "remember",
    description:
      "Crea un record curado directamente (estado inicial learning). Dedupe lite: reporta duplicados posibles (similitud ≥ umbral y keywords solapadas) pero el record se crea igual.",
    schema: z.object({
      texto: z.string(),
      // Obligatorio en el contrato Y en el servicio: el schema no puede
      // declararlo opcional (review post-fix P2).
      tipo: en(RECORD_TYPES),
      keywords: z.array(z.string()).optional(),
      fuente: z.string().optional(),
    }),
    handle: (a, { service }) =>
      service.remember({
        texto: a.texto,
        // El servicio recibe `tipo: string` y revalida el enum
        // semánticamente (defensa en profundidad).
        tipo: a.tipo,
        keywords: a.keywords,
        fuente: a.fuente,
      }),
  }),

  tool({
    name: "capture",
    description:
      "Vuelcado barato a la capa raw; lo destila el curador (D6/D10). No promueve nada.",
    schema: z.object({
      texto: z.string(),
      fuente: z.string().optional(),
      source: en(CAPTURE_SOURCES).optional(),
      session_id: z.string().optional(),
    }),
    handle: (a, { service }) =>
      service.capture({
        texto: a.texto,
        fuente: a.fuente,
        source: a.source,
        session_id: a.session_id,
      }),
  }),

  tool({
    name: "update_record",
    description:
      "Edita contenido/metadata de un record. No cambia el estado (eso es set_state). Re-vectoriza solo si cambió el texto.",
    schema: z.object({
      id: z.string(),
      texto: z.string().optional(),
      tipo: en(RECORD_TYPES).optional(),
      keywords: z.array(z.string()).optional(),
    }),
    handle: async (a, { service }) =>
      presentUpdateRecord(
        await service.updateRecord({
          id: a.id,
          texto: a.texto,
          tipo: a.tipo as RecordType | undefined,
          keywords: a.keywords,
        }),
      ),
  }),

  tool({
    name: "set_state",
    description:
      "Cambia el estado epistémico con justificación obligatoria (auditada). Reactivar desde debunked/superseded exige justificación.",
    schema: z.object({
      id: z.string(),
      estado: en(RECORD_STATES),
      justificacion: z.string(),
    }),
    handle: async (a, { service }) =>
      presentSetState(
        await service.setState({
          id: a.id,
          estado: a.estado as RecordState,
          justificacion: a.justificacion,
        }),
      ),
  }),

  tool({
    name: "feedback",
    description:
      "Reporta uso real de un record (bucle de confianza, D10). contradicts con contradice_id marca la otra cara y transiciona a disputed.",
    schema: z.object({
      id: z.string(),
      veredicto: en(FEEDBACK_VERDICTS),
      nota: z.string().optional(),
      contradice_id: z.string().optional(),
    }),
    handle: async (a, { service }) =>
      presentFeedback(
        await service.feedback({
          id: a.id,
          veredicto: a.veredicto as FeedbackVerdict,
          nota: a.nota,
          contradice_id: a.contradice_id,
        }),
      ),
  }),

  // --- Lectura ---------------------------------------------------------

  tool({
    name: "search",
    description:
      "Búsqueda híbrida (pgvector + FTS, RRF k=60). Capa records|raw|all (grafo primero). debunked/superseded excluidos salvo filtro explícito.",
    schema: z.object({
      query: z.string(),
      capa: en(SEARCH_CAPAS).optional(),
      tipos: z.array(en(RECORD_TYPES)).optional(),
      estados: z.array(en(RECORD_STATES)).optional(),
      limite: z.number().int().min(1).max(SEARCH_MAX_LIMITE).optional(),
      // Gap 2.3 fase 2: consulta temporal (ISO 8601).
      as_of: z.string().optional(),
    }),
    handle: (a, { service }) =>
      service.search({
        query: a.query,
        capa: a.capa,
        tipos: a.tipos as RecordType[] | undefined,
        estados: a.estados as RecordState[] | undefined,
        limite: a.limite,
        asOf: a.as_of,
      }),
  }),

  tool({
    name: "get",
    description: "Record completo + provenance descendente (NapMem exact-fetch).",
    schema: z.object({ id: z.string() }),
    handle: async (a, { service }) => presentRecord(await service.get(a.id)),
  }),

  tool({
    name: "read",
    description:
      "Capa narrativa alta: un topic track (destino=track, id) o el profile (destino=profile).",
    schema: z.object({
      destino: en(READ_DESTINOS),
      id: z.string().optional(),
    }),
    handle: async (a, { service }) => {
      const r = await service.read({ destino: a.destino, id: a.id });
      return r.destino === "profile" ? presentProfile(r) : presentTrack(r);
    },
  }),

  tool({
    name: "list_tracks",
    description: "Lista los topic tracks de la capa narrativa.",
    schema: z.object({}),
    handle: async (_a, { service }) =>
      presentTrackSummaries((await service.listTracks()).tracks),
  }),

  tool({
    name: "review_queue",
    description:
      "Lista items pendientes de revisión humana (promociones, contradicciones, duplicados, baja confianza). D13.",
    schema: z.object({
      estado: en(REVIEW_STATUSES).optional(),
      limite: z.number().int().min(1).max(REVIEW_QUEUE_MAX_LIMITE).optional(),
    }),
    handle: async (a, { service }) =>
      presentReviewQueue(
        await service.reviewQueue({
          estado: a.estado as ReviewStatus | undefined,
          limite: a.limite,
        }),
      ),
  }),

  tool({
    name: "resolve_review",
    description:
      "Cierra un item de revisión. accepted ejecuta la acción sugerida en la misma tx (promotion/link/merge/retype); si falla, se revierte.",
    schema: z.object({
      id: z.string(),
      resolucion: en(REVIEW_RESOLUTIONS),
      nota: z.string().optional(),
    }),
    handle: async (a, { service }) =>
      presentResolveReview(
        await service.resolveReview({
          id: a.id,
          resolucion: a.resolucion,
          nota: a.nota,
        }),
      ),
  }),

  // --- Ops -------------------------------------------------------------

  tool({
    name: "run_curator",
    description:
      "Dispara una corrida del curador manualmente (el schedule ya corre solo). Corridas concurrentes se serializan (lock in-process).",
    schema: z.object({
      tareas: z.array(en(CURATOR_TASKS)).optional(),
      batch_size: z
        .number()
        .int()
        .min(1)
        .max(CURATOR_MAX_BATCH_SIZE)
        .optional(),
      // Timeout de ESTA corrida (ms; 0 = sin timeout). Si se omite, vale
      // config.curator.timeout_ms. El timeout aborta la corrida de verdad
      // (abort cooperativo): job failed, watermark solo en tx commiteadas.
      timeout_ms: z
        .number()
        .int()
        .min(0)
        .max(CURATOR_MAX_TIMEOUT_MS)
        .optional(),
    }),
    // Los tipos ya se validaron (schema) antes de tocar el curador: un tipo
    // incorrecto vuelve `validation`, nunca `curator_unavailable` ni un
    // efecto secundario parcial.
    handle: async (a, { deps }) => {
      const curatorDeps = await buildCuratorDeps(deps.pg, deps.provider, {
        tareas: a.tareas as CuratorTask[] | undefined,
        ...(deps.dataDir === undefined ? {} : { dataDir: deps.dataDir }),
      });
      return runCuratorTool(curatorDeps, {
        tareas: a.tareas as CuratorTask[] | undefined,
        batchSize: a.batch_size,
        timeoutMs: a.timeout_ms,
      });
    },
  }),
];

// --- Serialización del resultado --------------------------------------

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

/** Fallo de zod → mensaje del contrato con la ruta del campo y el motivo. */
function validationMessage(err: z.ZodError): string {
  return err.issues
    .map((i) =>
      i.path.length > 0
        ? `${i.path.join(".")}: ${i.message}`
        : i.message,
    )
    .join("; ");
}

// --- JSON Schema para `tools/list` ------------------------------------
// `io: "input"` = lo que el cliente debe ENVIAR (sin defaults de salida).
// `draft-7` = el subconjunto que entienden todos los clientes MCP; el SDK
// borra `$schema` en su propio camino, así que lo borramos nosotros.

const JSON_SCHEMA_OPTS = { io: "input", target: "draft-7" } as const;

const TOOL_DEFINITIONS = TOOLS.map((t) => {
  const raw = z.toJSONSchema(t.schema, JSON_SCHEMA_OPTS) as Record<string, unknown>;
  delete raw.$schema;
  return {
    name: t.name,
    description: t.description,
    inputSchema: raw,
  };
});

/**
 * Registra `tools/list` y `tools/call` en un Server de bajo nivel.
 * La identidad por conexión (D10) se resuelve por llamada: el cliente se
 * identifica en `initialize`, previo a todo tool call.
 */
export function registerTools(server: Server, deps: McpToolDeps): void {
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const spec = TOOLS.find((t) => t.name === req.params.name);
    if (spec === undefined) {
      return fail(new ToolError("validation", `tool desconocida: ${req.params.name}`));
    }
    const parsed = spec.schema.safeParse(req.params.arguments ?? {});
    if (!parsed.success) {
      return fail(new ToolError("validation", validationMessage(parsed.error)));
    }
    // MemoryService es un wrapper liviano (repo+provider compartidos), así que
    // construirlo por llamada es barato.
    const clientName = server.getClientVersion()?.name?.trim();
    const service = new MemoryService(
      deps.repo,
      deps.provider,
      clientName && clientName.length > 0 ? clientName : "anonymous",
      deps.reranker ?? null,
    );
    try {
      return ok(await spec.handle(parsed.data as never, { deps, service }));
    } catch (e) {
      return fail(e);
    }
  });
}

/** Definiciones de `tools/list` (exportado para tests/doctor). */
export function listToolDefinitions(): typeof TOOL_DEFINITIONS {
  return TOOL_DEFINITIONS;
}
