import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "./errors.js";
import type { MemoryRepository } from "./repository.js";
import {
  RECORD_TYPES,
  type RecordType,
} from "./types.js";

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

/** Identidad por defecto del contrato MCP. */
const ANONYMOUS = "anonymous";

export class MemoryService {
  constructor(
    private readonly repo: MemoryRepository,
    private readonly provider: EmbeddingProvider,
    /** Actor de la conexión (agent_id del cliente MCP); default anonymous. */
    private readonly actor: string = ANONYMOUS,
  ) {}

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
   * Dedupe lite: reportar duplicados solo con similitud ≥ umbral Y
   * keywords solapadas (en SQL). El record se crea siempre.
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
      const threshold = dedupe?.remember_threshold ?? 0.92;
      const keywords = input.keywords ?? [];

      const [vec] = await this.provider.embed([input.texto]);

      const duplicados: DuplicateHit[] = [];
      if (keywords.length > 0) {
        const candidatos = await this.repo.findDuplicateCandidates(
          vec,
          threshold,
          keywords,
          10,
        );
        for (const c of candidatos) {
          const solapa = c.keywords.some((k) => keywords.includes(k));
          if (solapa) {
            duplicados.push({
              id: c.id,
              similitud: c.similitud,
              texto_corto: c.text.slice(0, 120),
            });
          }
        }
      }

      const id = crypto.randomUUID();
      await this.repo.transaction(async (tx) => {
        await tx.insertRecord({
          id,
          type: input.tipo as RecordType,
          text: input.texto,
          keywords,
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

  /**
   * D4/A1: config + provider + índice deben matchear. Fail loud antes
   * de vectorizar.
   */
  private async assertEmbedding(): Promise<void> {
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
}

function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}