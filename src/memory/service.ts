import type { EmbeddingProvider } from "../embeddings/provider.js";
import type { RerankerProvider } from "../embeddings/reranker.js";
import { DEFAULT_RERANK } from "../embeddings/reranker.js";
import { ToolError } from "./errors.js";
import { reportFeedback, type FeedbackInput, type FeedbackResult } from "./feedback.js";
import { guard } from "./guard.js";
import {
  buildFtsTsquery,
  type MemoryRepository,
} from "./repository.js";
import {
  reviewQueue,
  resolveReview,
  type ReviewQueueInput,
  type ReviewQueueResult,
  type ResolveReviewInput,
  type ResolveReviewResult,
} from "./reviews.js";
import {
  setState,
  type SetStateInput,
  type SetStateResult,
} from "./states.js";
import {
  RECORD_STATES,
  SEARCH_MAX_LIMITE,
  RECORD_TYPES,
  type FeedbackNote,
  type MemoryStats,
  type ProfileView,
  type RawEntryRow,
  type RecordDetail,
  type RecordRow,
  type RecordState,
  type RecordType,
  type ReviewAction,
  type SearchHit,
  type TrackDetail,
  type TrackSummary,
} from "./types.js";
import { DEFAULT_SEARCH } from "../config.js";
import { isUuid } from "./uuid.js";
import { findArchivedText } from "./archive.js";
import {
  resolveContradiction,
  type ResolveContradictionInput,
} from "./review-actions.js";

/**
 * Servicio de memoria (P2): reglas de negocio, identidad, validaciones
 * y fronteras transaccionales. Depende del puerto MemoryRepository y
 * del puerto EmbeddingProvider; no conoce PGlite.
 *
 * Mapeo de errores de DB a `internal` del contrato (P2): cualquier
 * excepción no-ToolError que escape de un método se re-envuelve.
 */

export type CaptureSource = "capture" | "session" | "manual";

export interface CaptureInput {
  texto: string;
  fuente?: string;
  session_id?: string;
  source?: CaptureSource;
}

export interface RememberInput {
  texto: string;
  tipo: string;
  keywords?: string[];
  fuente?: string;
}

export interface DuplicateHit {
  id: string;
  similitud: number;
  texto_corto: string;
}

export interface RememberResult {
  id: string;
  tipo: RecordType;
  estado: "learning";
  duplicados_posibles: DuplicateHit[];
}

export interface UpdateRecordInput {
  id: string;
  texto?: string;
  tipo?: string;
  keywords?: string[];
}

export interface UpdateRecordResult {
  id: string;
  updated_at: Date;
  changed: boolean;
}

/** Input de `search` (docs/mcp-contract.md). */
export interface SearchInput {
  query: string;
  capa?: "records" | "raw" | "all";
  tipos?: string[];
  estados?: string[];
  limite?: number;
  /**
   * Gap 2.3 fase 2: consulta temporal (event-time, ISO 8601). Devuelve lo
   * que era válido en ese instante (incluye `superseded` de entonces).
   */
  asOf?: string;
}

export interface SearchResult {
  hits: SearchHit[];
}

/** Input de `read`. */
export interface ReadInput {
  destino: "profile" | "track";
  id?: string;
}

export type ReadResult =
  | ({ destino: "profile" } & ProfileView)
  | ({ destino: "track" } & TrackDetail);

/** Identidad por defecto del contrato MCP. */
const ANONYMOUS = "anonymous";

export class MemoryService {
  constructor(
    private readonly repo: MemoryRepository,
    private readonly provider: EmbeddingProvider,
    /** Actor de la conexión (agent_id del cliente MCP); default anonymous. */
    private readonly actor: string = ANONYMOUS,
    /**
     * Reranker opcional (cross-encoder). Sin él, `search` devuelve el orden de
     * RRF. Ver `docs/bench.md`: medido, ataca las preguntas donde el matching
     * léxico falla.
     */
    private readonly reranker: RerankerProvider | null = null,
  ) {}

  /** Aviso de fail-open una sola vez (no inundar el log por request). */
  private rerankWarned = false;

  /** `capture`: vuelcado barato a la capa raw. No promueve nada. */
  async capture(input: CaptureInput): Promise<{ id: string; capa: "raw" }> {
    return this.guard(async () => {
      if (!input.texto || !input.texto.trim()) {
        throw new ToolError("validation", "texto vacío");
      }
      const source = input.source ?? "capture";
      if (!["capture", "session", "manual"].includes(source)) {
        throw new ToolError(
          "validation",
          `source inválido: ${source}. Válidos: capture, session, manual`,
        );
      }
      await this.assertEmbedding();
      const [vec] = await this.provider.embed([input.texto]);
      const id = crypto.randomUUID();
      await this.repo.transaction(async (tx) => {
        await tx.insertRawEntry({
          id,
          agentId: this.actor,
          sessionId: input.session_id ?? null,
          source,
          origin: input.fuente ?? null,
          text: input.texto,
          embedding: vec,
        });
        await tx.setIndexMeta(this.provider.modelId, this.provider.dim);
      });
      return { id, capa: "raw" as const };
    });
  }

  /**
   * `remember`: record curado directo, estado `learning`.
   * Dedupe lite: reportar duplicados por SIMILITUD PURA (≥ umbral), sin
   * exigir keywords solapadas. Motivo (dogfood dic 2026): el doble
   * filtro (similitud ≥ 0.92 Y keyword exacta en común) nunca disparaba
   * con paráfrasis reales — el modelo da ~0.6 a frases equivalentes y
   * las keywords son metadata frágil ("conciso" vs "concisas"). El
   * record se crea siempre; el aviso es orientativo. Misma decisión que
   * P0-4 en el curador (findSimilarRecords, sin filtro de keywords).
   */
  async remember(input: RememberInput): Promise<RememberResult> {
    return this.guard(async () => {
      if (!input.texto || !input.texto.trim()) {
        throw new ToolError("validation", "texto vacío");
      }
      if (!RECORD_TYPES.includes(input.tipo as RecordType)) {
        throw new ToolError(
          "validation",
          `tipo inválido: ${input.tipo}. Válidos: ${RECORD_TYPES.join(", ")}`,
        );
      }
      await this.assertEmbedding();

      const dedupe = await this.repo.getConfigValue<{
        remember_threshold: number;
      }>("dedupe");
      const threshold = dedupe?.remember_threshold ?? 0.5;

      const [vec] = await this.provider.embed([input.texto]);

      const candidatos = await this.repo.findSimilarRecords(
        vec,
        threshold,
        10,
      );
      const duplicados: DuplicateHit[] = candidatos.map((c) => ({
        id: c.id,
        similitud: c.similitud,
        texto_corto: c.text.slice(0, 120),
      }));

      const id = crypto.randomUUID();
      await this.repo.transaction(async (tx) => {
        await tx.insertRecord({
          id,
          type: input.tipo as RecordType,
          text: input.texto,
          keywords: input.keywords ?? [],
          embedding: vec,
          source: input.fuente ?? null,
          createdBy: this.actor,
        });
        await tx.insertStateChange({
          id: crypto.randomUUID(),
          recordId: id,
          fromState: null,
          toState: "learning",
          actor: this.actor,
          justification: "alta",
        });
        await tx.setIndexMeta(this.provider.modelId, this.provider.dim);
      });

      return {
        id,
        tipo: input.tipo as RecordType,
        estado: "learning",
        duplicados_posibles: duplicados,
      };
    });
  }

  /**
   * `update_record`: edita contenido/metadata; no cambia el estado.
   * No-op real si nada cambia; re-vectoriza solo si cambió el texto
   * (y solo entonces se exige el provider).
   */
  async updateRecord(input: UpdateRecordInput): Promise<UpdateRecordResult> {
    return this.guard(async () => {
      if (!isUuid(input.id)) {
        throw new ToolError("validation", `id no es un uuid válido: ${input.id}`);
      }
      const actual = await this.repo.getRecord(input.id);
      if (!actual) {
        throw new ToolError("not_found", `record ${input.id} inexistente`);
      }
      if (
        input.tipo !== undefined &&
        !RECORD_TYPES.includes(input.tipo as RecordType)
      ) {
        throw new ToolError(
          "validation",
          `tipo inválido: ${input.tipo}. Válidos: ${RECORD_TYPES.join(", ")}`,
        );
      }
      if (input.texto !== undefined && !input.texto.trim()) {
        throw new ToolError("validation", "texto vacío");
      }

      const textoCambia =
        input.texto !== undefined && input.texto !== actual.text;
      const tipoCambia =
        input.tipo !== undefined && input.tipo !== actual.type;
      const keywordsCambian =
        input.keywords !== undefined &&
        !sameArray(input.keywords, actual.keywords);

      if (!textoCambia && !tipoCambia && !keywordsCambian) {
        return { id: input.id, updated_at: actual.updatedAt, changed: false };
      }

      let embedding: Float32Array | undefined;
      if (textoCambia) {
        await this.assertEmbedding();
        [embedding] = await this.provider.embed([input.texto as string]);
      }

      await this.repo.transaction(async (tx) => {
        await tx.updateRecordFields(input.id, {
          text: textoCambia ? input.texto : undefined,
          type: tipoCambia ? (input.tipo as RecordType) : undefined,
          keywords: keywordsCambian ? input.keywords : undefined,
          embedding,
        });
        if (embedding) {
          await tx.setIndexMeta(this.provider.modelId, this.provider.dim);
        }
      });

      const updated = await this.repo.getRecord(input.id);
      return {
        id: input.id,
        updated_at: updated!.updatedAt,
        changed: true,
      };
    });
  }

  // --- H4: lecturas (docs/mcp-contract.md §Lectura) ---

  /**
   * `search`: híbrido pgvector + FTS con fusión RRF (k=60, D5).
   * `debunked` y `superseded` excluidos salvo filtro explícito; hit
   * `disputed` trae la otra cara en `relaciones` (D9).
   */
  async search(input: SearchInput): Promise<SearchResult> {
    return this.guard(async () => {
      if (!input.query || !input.query.trim()) {
        throw new ToolError("validation", "query vacía");
      }
      const capa = input.capa ?? "records";
      if (!["records", "raw", "all"].includes(capa)) {
        throw new ToolError(
          "validation",
          `capa inválida: ${capa}. Válidas: records, raw, all`,
        );
      }
      const tipos = input.tipos ?? [];
      for (const t of tipos) {
        if (!RECORD_TYPES.includes(t as RecordType)) {
          throw new ToolError(
            "validation",
            `tipo inválido: ${t}. Válidos: ${RECORD_TYPES.join(", ")}`,
          );
        }
      }
      const estados = input.estados ?? [];
      for (const e of estados) {
        if (!RECORD_STATES.includes(e as RecordState)) {
          throw new ToolError(
            "validation",
            `estado inválido: ${e}. Válidos: ${RECORD_STATES.join(", ")}`,
          );
        }
      }
      const limite = input.limite ?? 10;
      if (
        !Number.isInteger(limite) ||
        limite < 1 ||
        limite > SEARCH_MAX_LIMITE
      ) {
        throw new ToolError(
          "validation",
          `limite inválido: ${limite}. Debe ser entero entre 1 y ${SEARCH_MAX_LIMITE}`,
        );
      }

      await this.assertEmbedding();
      // P2-9: consulta sin tokens de contenido (solo stopwords, p. ej.
      // "que") → resultado vacío. Sin esto, la rama vectorial sola
      // devuelve "basura" (textos semánticamente cercanos a una query
      // que no dice nada) con score plausible.
      if (buildFtsTsquery(input.query) === "") {
        return { hits: [] };
      }
      // 5d (C3/C5): config de búsqueda leída una vez por request
      // (DBs viejas sin la clave caen al default; ensureDefaults la
      // siembra al arrancar). Se re-valida acá a la defensiva: un
      // valor corrupto en la DB no debe romper el search.
      const searchCfg = await this.repo.getConfigValue<{
        min_similarity?: unknown;
        max_vector_only?: unknown;
        rerank?: unknown;
        recency_weight?: unknown;
      }>("search");
      const minSimilarity =
        searchCfg &&
        typeof searchCfg.min_similarity === "number" &&
        Number.isFinite(searchCfg.min_similarity) &&
        searchCfg.min_similarity > 0 &&
        searchCfg.min_similarity <= 1
          ? searchCfg.min_similarity
          : DEFAULT_SEARCH.min_similarity;
      const maxVectorOnly =
        searchCfg &&
        typeof searchCfg.max_vector_only === "number" &&
        Number.isInteger(searchCfg.max_vector_only) &&
        searchCfg.max_vector_only >= 0
          ? searchCfg.max_vector_only
          : undefined;
      // Gap 2.7: decaimiento suave configurable (0..1; ausente = off).
      const recencyWeight =
        searchCfg &&
        typeof searchCfg.recency_weight === "number" &&
        Number.isFinite(searchCfg.recency_weight) &&
        searchCfg.recency_weight >= 0 &&
        searchCfg.recency_weight <= 1
          ? searchCfg.recency_weight
          : DEFAULT_SEARCH.recency_weight;
      // Rerank: si está activo hay que traer MÁS candidatos del repo que el
      // límite final; reordenar los mismos 5 que ya venían no cambia nada
      // (medido: R@5 48,9% → 48,7% antes de este arreglo).
      const rerankCfg = this.rerankConfig(searchCfg);
      const limiteFetch =
        rerankCfg === null
          ? limite
          : Math.min(SEARCH_MAX_LIMITE, Math.max(limite, rerankCfg.candidates));
      let asOf: Date | undefined;
      if (input.asOf !== undefined) {
        const d = new Date(input.asOf);
        if (Number.isNaN(d.getTime())) {
          throw new ToolError(
            "validation",
            `asOf inválido: ${input.asOf} (se espera ISO 8601)`,
          );
        }
        asOf = d;
      }
      const [vec] = await this.provider.embed([input.query]);
      const params = {
        query: input.query,
        embedding: vec,
        tipos: tipos.length > 0 ? (tipos as RecordType[]) : undefined,
        // Default: todos menos debunked/superseded (el repo lo aplica).
        estados: estados.length > 0 ? (estados as RecordState[]) : undefined,
        limite: limiteFetch,
        minSimilarity,
        maxVectorOnly,
        asOf,
        recencyWeight,
      };

      const hits: SearchHit[] = [];
      if (capa !== "raw") {
        const rows = await this.repo.searchRecords(params);
        // Gap 2.7: refuerzo al recordar. Best-effort: un fallo de la
        // escritura de acceso no debe romper la búsqueda.
        if (rows.length > 0) {
          await this.repo
            .touchRecords(rows.map((r) => r.id))
            .catch(() => undefined);
        }
        // M4: provenance en batch (una query para todos los hits).
        const provenance = await this.repo.getProvenanceBatch(
          rows.map((r) => r.id),
        );
        for (const r of rows) {
          const hit: SearchHit = {
            id: r.id,
            capa: "records",
            tipo: r.type,
            estado: r.state,
            score: r.score,
            origen: r.origen,
            texto: r.text,
            keywords: r.keywords,
            provenance: provenance.get(r.id) ?? [],
            relaciones: [],
          };
          // D9: un hit disputed muestra el gap, no se elige un bando.
          if (r.state === "disputed") {
            hit.relaciones = await this.repo.getRelations(r.id);
          }
          hits.push(hit);
        }
      }
      if (capa === "raw") {
        const rows = await this.repo.searchRaw(params);
        for (const r of rows) {
          hits.push({
            id: r.id,
            capa: "raw",
            tipo: null,
            estado: null,
            score: r.score,
            origen: r.origen,
            texto: r.text,
            keywords: [],
            provenance: [],
            relaciones: [],
          });
        }
        hits.sort((a, b) => b.score - a.score);
        return { hits: await this.rerank(input.query, hits, limite, rerankCfg) };
      }
      if (capa === "all") {
        // M1/D10: el grafo primero. Raw NO compite por score (las ramas
        // RRF de cada capa no están calibradas entre sí); solo rellena
        // los slots que records no llenó.
        const faltan = limite - hits.length;
        if (faltan > 0) {
          const rows = await this.repo.searchRaw({ ...params, limite: faltan });
          for (const r of rows) {
            hits.push({
              id: r.id,
              capa: "raw",
              tipo: null,
              estado: null,
              score: r.score,
              origen: r.origen,
              texto: r.text,
              keywords: [],
              provenance: [],
              relaciones: [],
            });
          }
        }
      }
      return { hits: await this.rerank(input.query, hits, limite, rerankCfg) };
    });
  }

  /**
   * Re-puntúa el top de candidatos con un cross-encoder y devuelve el top
   * `limite`. Sin reranker (o si falla) devuelve lo que vino de RRF: nunca
   * rompe una búsqueda por un modelo caído (fail-open).
   */
  /** Config válida del rerank, o `null` si está apagado/ausente. */
  private rerankConfig(
    searchCfg: { rerank?: unknown } | null,
  ): { candidates: number } | null {
    if (this.reranker === null) return null;
    const raw = searchCfg?.rerank as
      | { enabled?: unknown; candidates?: unknown }
      | undefined;
    if (raw === undefined || raw === null || raw.enabled !== true) return null;
    const candidates =
      typeof raw.candidates === "number" &&
      Number.isInteger(raw.candidates) &&
      raw.candidates >= 1 &&
      raw.candidates <= 100
        ? raw.candidates
        : DEFAULT_RERANK.candidates;
    return { candidates };
  }

  private async rerank(
    query: string,
    hits: SearchHit[],
    limite: number,
    cfg: { candidates: number } | null,
  ): Promise<SearchHit[]> {
    const reranker = this.reranker;
    if (cfg === null || reranker === null || hits.length <= 1) {
      return hits.slice(0, limite);
    }
    const top = hits.slice(0, Math.max(cfg.candidates, limite));
    try {
      const scores = await reranker.score(
        query,
        top.map((h) => h.texto),
      );
      const ranked = top
        .map((h, i) => ({
          hit: { ...h, rerank_score: scores[i] ?? 0 },
          // Desempate estable: orden de RRF original.
          i,
        }))
        .sort((a, b) =>
          b.hit.rerank_score !== a.hit.rerank_score
            ? b.hit.rerank_score - a.hit.rerank_score
            : a.i - b.i,
        )
        .map((x) => x.hit);
      return ranked.slice(0, limite);
    } catch (err) {
      // Un modelo que no carga (sin red, disco lleno) no debe tumbar
      // `search`: el agente recibe el orden de RRF. Se avisa UNA vez: el
      // silencio total hacía imposible distinguir "el rerank no sirve" de
      // "el rerank está fallando" (pasó al validarlo de punta a punta).
      if (!this.rerankWarned) {
        this.rerankWarned = true;
        console.warn(
          `[amh] rerank deshabilitado en esta sesión (${err instanceof Error ? err.message : String(err)}). ` +
            "La búsqueda sigue con el orden híbrido; revisá /ui/config → Búsqueda.",
        );
      }
      return hits.slice(0, limite);
    }
  }

  /** `get`: record completo con provenance descendente (NapMem).
   * M5: todo en una transacción → snapshot consistente (el record y
   * su historial no pueden divergir por una escritura entremedio). */
  async get(id: string): Promise<RecordDetail> {
    return this.guard(async () => {
      if (!isUuid(id)) {
        throw new ToolError("validation", `id no es un uuid válido: ${id}`);
      }
      return this.repo.transaction(async (tx) => {
        const record = await tx.getRecord(id);
        if (!record) {
          throw new ToolError("not_found", `record ${id} inexistente`);
        }
        const evidencia = await tx.getEvidence(id);
        const relaciones = await tx.getRelations(id);
        const historialEstados = await tx.getStateHistory(id);
        const feedbackResumen = await tx.getFeedbackSummary(id);
        return {
          id: record.id,
          tipo: record.type,
          estado: record.state,
          texto: record.text,
          keywords: record.keywords,
          creadoPor: record.createdBy,
          creadoEn: record.createdAt,
          actualizadoEn: record.updatedAt,
          evidencia,
          relaciones,
          historialEstados,
          feedbackResumen,
        };
      });
    });
  }

  /** `read`: capa narrativa alta (track o profile). */
  async read(input: ReadInput): Promise<ReadResult> {
    return this.guard(async () => {
      if (input.destino === "profile") {
        const profile = await this.repo.getProfile();
        if (!profile) {
          throw new ToolError(
            "not_found",
            "profile aún no existe (se crea con la primera corrida del curador)",
          );
        }
        return { destino: "profile" as const, ...profile };
      }
      if (input.destino === "track") {
        if (!input.id) {
          throw new ToolError(
            "validation",
            "read destino=track requiere id del track",
          );
        }
        if (!isUuid(input.id)) {
          throw new ToolError(
            "validation",
            `id de track no es un uuid válido: ${input.id}`,
          );
        }
        const track = await this.repo.getTrack(input.id);
        if (!track) {
          throw new ToolError("not_found", `track ${input.id} inexistente`);
        }
        return { destino: "track" as const, ...track };
      }
      throw new ToolError(
        "validation",
        `destino inválido: ${String(input.destino)}. Válidos: profile, track`,
      );
    });
  }

  /**
   * Resuelve una CONTRADICCIÓN con una decisión humana (D13): elegir la cara
   * correcta, retirar una, o dejar ambas en disputa. Todo en una transacción
   * con el cierre del item; si algo falla, el item sigue pendiente.
   */
  async resolveContradiction(
    input: ResolveContradictionInput,
  ): Promise<{ resumen: string; resolucion: "accepted" }> {
    return this.guard(async () => {
      const actor = `review:${this.actor}`;
      return this.repo.transaction(async (tx) => {
        // 1. Aplica la decisión (estados + relación + auditoría). Valida que
        //    el item siga pendiente y que los records sean del item.
        const { resumen } = await resolveContradiction(tx, actor, input);
        // 2. Cierra el item con UPDATE condicional (mismo patrón que
        //    resolve_review: dos resoluciones concurrentes no ganan ambas).
        //    Si no encuentra fila pendiente, revienta y revierte TODO.
        const updated = await tx.resolveReviewItemIfPending({
          id: input.itemId,
          status: "accepted",
          resolvedBy: actor,
          note: input.nota?.trim() ? input.nota : resumen,
        });
        if (!updated) {
          throw new ToolError(
            "validation",
            `review item ${input.itemId} ya está resuelto`,
          );
        }
        return { resumen, resolucion: "accepted" as const };
      });
    });
  }

  /**
   * Repone el texto de un raw archivado (retención como tiering). El
   * archivo se verifica por sha256: si no está o está corrupto, falla en
   * vez de devolver texto dudoso.
   */
  async restoreArchivedRaw(
    id: string,
    archiveDirPath: string,
  ): Promise<{ id: string; text: string }> {
    return this.guard(async () => {
      const info = await this.repo.getRawArchiveInfo(id);
      if (info === null) {
        throw new ToolError("not_found", `raw no encontrado: ${id}`);
      }
      if (info.text !== "") return { id, text: info.text };
      const found = await findArchivedText(
        archiveDirPath,
        id,
        info.textSha256,
        info.archiveRef,
      );
      if (found === null) {
        throw new ToolError(
          "not_found",
          "el texto no está en el archivo (movido, corrupto o la fila no está archivada)",
        );
      }
      await this.assertEmbedding();
      const [vec] = await this.provider.embed([found.text]);
      await this.repo.setRawText(id, found.text, vec);
      return { id, text: found.text };
    });
  }

  /**
   * Contadores de la pirámide, en UNA lectura. Los usa `/ui/estado` (el
   * onboarding necesita saber si el hub está vacío y desde cuándo hay
   * actividad, sin listar tablas enteras).
   */
  async stats(): Promise<MemoryStats> {
    return this.guard(async () => this.repo.getStats());
  }

  /** `list_tracks`: navegación de la capa 3. */
  async listTracks(): Promise<{ tracks: TrackSummary[] }> {
    return this.guard(async () => ({ tracks: await this.repo.listTracks() }));
  }

  // --- H7: lecturas de la UI MD (solo lectura, sin vectorizar) ---

  /**
   * Listado filtrado de records (`/ui/records`). A diferencia de
   * `search`, no vectoriza: navega por tipo/estado/q. Valida los
   * filtros contra los enums del dominio.
   */
  async listRecords(input: {
    tipos?: string[];
    estados?: string[];
    q?: string;
    orden?: "actualizado" | "creado";
    limite?: number;
  }): Promise<RecordRow[]> {
    return this.guard(async () => {
      const tipos: RecordType[] = [];
      for (const t of input.tipos ?? []) {
        if (!RECORD_TYPES.includes(t as RecordType)) {
          throw new ToolError(
            "validation",
            `tipo inválido: ${t}. Válidos: ${RECORD_TYPES.join(", ")}`,
          );
        }
        tipos.push(t as RecordType);
      }
      const estados: RecordState[] = [];
      for (const e of input.estados ?? []) {
        if (!RECORD_STATES.includes(e as RecordState)) {
          throw new ToolError(
            "validation",
            `estado inválido: ${e}. Válidos: ${RECORD_STATES.join(", ")}`,
          );
        }
        estados.push(e as RecordState);
      }
      const limite = input.limite ?? 50;
      if (!Number.isInteger(limite) || limite < 1 || limite > 200) {
        throw new ToolError(
          "validation",
          `limite inválido: ${limite}. Debe ser entero entre 1 y 200`,
        );
      }
      return this.repo.listRecords({
        tipos: tipos.length > 0 ? tipos : undefined,
        estados: estados.length > 0 ? estados : undefined,
        q: input.q && input.q.trim() ? input.q.trim() : undefined,
        orden: input.orden === "creado" ? "creado" : "actualizado",
        limite,
      });
    });
  }

  /** Raw entry + records que la citan como evidencia (`/ui/raw/:id`). */
  async getRaw(
    id: string,
  ): Promise<{ raw: RawEntryRow; citando: RecordRow[] }> {
    return this.guard(async () => {
      if (!isUuid(id)) {
        throw new ToolError("validation", `id no es un uuid válido: ${id}`);
      }
      return this.repo.transaction(async (tx) => {
        const raw = await tx.getRawEntry(id);
        if (!raw) {
          throw new ToolError("not_found", `raw entry ${id} inexistente`);
        }
        const citando = await tx.getRecordsCitingRaw(id);
        return { raw, citando };
      });
    });
  }

  /** Tracks que citan un record como evidencia (`/ui/records/:id`). */
  async getTracksForRecord(recordId: string): Promise<TrackSummary[]> {
    return this.guard(async () => {
      if (!isUuid(recordId)) {
        throw new ToolError(
          "validation",
          `id no es un uuid válido: ${recordId}`,
        );
      }
      return this.repo.getTracksForRecord(recordId);
    });
  }

  /**
   * Notas de feedback más recientes de un record (ui-spec: “últimas
   * notas”). `limite` acotado (1–20) para no descargar el detalle.
   */
  async getRecentFeedback(
    recordId: string,
    limite = 5,
  ): Promise<FeedbackNote[]> {
    return this.guard(async () => {
      if (!isUuid(recordId)) {
        throw new ToolError(
          "validation",
          `id no es un uuid válido: ${recordId}`,
        );
      }
      const lim = Number.isInteger(limite) ? Math.min(Math.max(limite, 1), 20) : 5;
      return this.repo.getRecentFeedback(recordId, lim);
    });
  }

  // --- H5: delegación a los módulos aislados (states/feedback/reviews) ---

  /** `set_state`: transición epistémica con matriz + auditoría (D9). */
  async setState(input: SetStateInput): Promise<SetStateResult> {
    return setState(this.repo, this.actor, input);
  }

  /** `feedback`: bucle de confianza (D10) con contradice_id opcional. */
  async feedback(input: FeedbackInput): Promise<FeedbackResult> {
    return reportFeedback(this.repo, this.actor, input);
  }

  /** `review_queue`: cola de revisión humana (D13). */
  async reviewQueue(input: ReviewQueueInput): Promise<ReviewQueueResult> {
    return reviewQueue(this.repo, input);
  }

  /** `resolve_review`: cierra un item (alcance H5: solo marca). */
  async resolveReview(
    input: ResolveReviewInput,
  ): Promise<ResolveReviewResult> {
    // `embed` habilita la acción `update` (re-vectoriza el texto que aplica).
    return resolveReview(this.repo, this.actor, input, {
      embed: (texts) => this.provider.embed(texts),
    });
  }

  /**
   * Aplica una acción ELEGIDA por el humano (p.ej. "quedarme con el texto
   * nuevo" en un duplicado) en vez de la sugerida por el curador, y cierra
   * el item como `accepted`. Misma transacción: si la acción falla, el item
   * sigue pendiente.
   */
  async applyReviewAction(input: {
    itemId: string;
    accion: ReviewAction;
    nota?: string;
  }): Promise<{ resumen: string }> {
    return this.guard(async () => {
      const r = await resolveReview(
        this.repo,
        this.actor,
        { id: input.itemId, resolucion: "accepted", nota: input.nota },
        {
          embed: (texts) => this.provider.embed(texts),
          accion: input.accion,
        },
      );
      void r;
      return {
        resumen: `Acción ${input.accion.tipo} aplicada y el item quedó resuelto.`,
      };
    });
  }

  /**
   * D4/A1: config + provider + índice deben matchear. Fail loud antes
   * de vectorizar.
   */
  private async assertEmbedding(): Promise<void> {
    // Provider dinámico: el snapshot puede estar viejo tras un cambio en
    // /ui/config; sincronizar ANTES de comparar (si no, un cambio legítimo
    // se reporta como mismatch).
    await this.provider.refresh?.();
    const cfg = await this.repo.getConfigValue<{
      model_id: string;
      dim: number;
    }>("embedding");
    if (!cfg) {
      throw new ToolError("embedding_mismatch", "config.embedding falta");
    }
    if (cfg.model_id !== this.provider.modelId || cfg.dim !== this.provider.dim) {
      throw new ToolError(
        "embedding_mismatch",
        `El provider (${this.provider.modelId}, ${this.provider.dim}d) no ` +
          `matchea la config (${cfg.model_id}, ${cfg.dim}d). ` +
          `Reindexación explícita requerida (D4).`,
      );
    }
    const meta = await this.repo.getIndexMeta();
    if (!meta) {
      // Residual A1: hay datos vectorizados sin sello de índice; sellar
      // ahora mezclaría vectores de modelos distintos.
      const n = await this.repo.countIndexedRows();
      if (n > 0) {
        throw new ToolError(
          "embedding_mismatch",
          `Hay ${n} filas vectorizadas sin sello de índice (index_meta ` +
            "vacío). Reindexación explícita requerida antes de escribir (D4/A1).",
        );
      }
      return; // DB vacía: la primera escritura sellará el índice.
    }
    if (
      meta.modelId !== this.provider.modelId ||
      meta.dim !== this.provider.dim
    ) {
      throw new ToolError(
        "embedding_mismatch",
        `El índice fue construido con (${meta.modelId}, ${meta.dim}d) pero ` +
          `el provider es (${this.provider.modelId}, ${this.provider.dim}d). ` +
          `Reindexación explícita requerida (D4).`,
      );
    }
  }

  /** Mapea errores de DB (no-ToolError) a `internal` del contrato. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    return guard(fn);
  }
}

function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}