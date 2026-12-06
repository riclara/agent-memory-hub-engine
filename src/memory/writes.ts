import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "./errors.js";
import {
  assertEmbeddingConfig,
  getRecord,
  RECORD_TYPES,
  stampIndexMeta,
  vecToSql,
  type RecordType,
} from "./records.js";

export type CaptureSource = "capture" | "session" | "manual";

export interface CaptureInput {
  texto: string;
  /** Origen libre (url, sesión, archivo...) — columna origin (A3). */
  fuente?: string;
  session_id?: string;
  /** Tipo de captura; default 'capture' (A3). */
  source?: CaptureSource;
  agent_id?: string;
}

export interface RememberInput {
  texto: string;
  tipo: string;
  keywords?: string[];
  /** Origen libre; se persiste en records.source (A2). */
  fuente?: string;
  agent_id?: string;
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

/** Identidad por defecto del contrato MCP (M5). */
const ANONYMOUS = "anonymous";

/** `capture`: vuelcado barato a la capa raw (D10). No promueve nada. */
export async function capture(
  pg: PGlite,
  provider: EmbeddingProvider,
  input: CaptureInput,
): Promise<{ id: string; capa: "raw" }> {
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
  await assertEmbeddingConfig(pg, provider);
  const [vec] = await provider.embed([input.texto]);
  const id = crypto.randomUUID();
  await pg.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO raw_entries (id, agent_id, session_id, source, origin, text, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
      [
        id,
        input.agent_id ?? ANONYMOUS,
        input.session_id ?? null,
        source,
        input.fuente ?? null,
        input.texto,
        vecToSql(vec),
      ],
    );
    await stampIndexMetaTx(tx, provider);
  });
  return { id, capa: "raw" };
}

/**
 * `remember`: record curado directo, estado `learning` (D10).
 *
 * Dedupe lite (M1/M2 corregidos): se reportan duplicados solo cuando
 * hay similitud ≥ umbral Y al menos una keyword en común. Sin keywords
 * del lado nuevo no hay solapamiento posible → no se reporta. El
 * filtrado de solapamiento ocurre en SQL (`keywords && $2`), no AFTER
 * del LIMIT. El record se crea siempre; el agente decide si hace
 * update_record.
 */
export async function remember(
  pg: PGlite,
  provider: EmbeddingProvider,
  input: RememberInput,
): Promise<RememberResult> {
  if (!input.texto || !input.texto.trim()) {
    throw new ToolError("validation", "texto vacío");
  }
  if (!RECORD_TYPES.includes(input.tipo as RecordType)) {
    throw new ToolError(
      "validation",
      `tipo inválido: ${input.tipo}. Válidos: ${RECORD_TYPES.join(", ")}`,
    );
  }
  await assertEmbeddingConfig(pg, provider);

  const cfg = await pg.query<{ value: { remember_threshold: number } }>(
    "SELECT value FROM config WHERE key = 'dedupe'",
  );
  const threshold = cfg.rows[0]?.value?.remember_threshold ?? 0.92;
  const keywords = input.keywords ?? [];

  const [vec] = await provider.embed([input.texto]);
  const vecSql = vecToSql(vec);

  let duplicados: DuplicateHit[] = [];
  if (keywords.length > 0) {
    // Candidatos con solapamiento de keywords en SQL (M2) y distancia
    // <= 1 - umbral (similitud >= umbral).
    const candidatos = await pg.query<{
      id: string;
      sim: number;
      text: string;
      keywords: string[];
    }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS sim, text, keywords
       FROM records
       WHERE state <> 'debunked'
         AND embedding <=> $1::vector <= $2
         AND keywords && $3::text[]
       ORDER BY embedding <=> $1::vector
       LIMIT 10`,
      [vecSql, 1 - threshold, keywords],
    );
    for (const c of candidatos.rows) {
      const solapa = c.keywords.some((k) => keywords.includes(k));
      if (solapa) {
        duplicados.push({
          id: c.id,
          similitud: Number(c.sim.toFixed(4)),
          texto_corto: c.text.slice(0, 120),
        });
      }
    }
  }

  const id = crypto.randomUUID();
  const actor = input.agent_id ?? ANONYMOUS;
  // A4: record + auditoría + sello del índice en una sola transacción.
  await pg.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO records (id, type, text, keywords, embedding, source, created_by)
       VALUES ($1, $2, $3, $4, $5::vector, $6, $7)`,
      [id, input.tipo, input.texto, keywords, vecSql, input.fuente ?? null, actor],
    );
    await tx.query(
      `INSERT INTO record_state_changes (id, record_id, from_state, to_state, actor, justification)
       VALUES ($1, $2, NULL, 'learning', $3, 'alta')`,
      [crypto.randomUUID(), id, actor],
    );
    await stampIndexMetaTx(tx, provider);
  });

  return {
    id,
    tipo: input.tipo as RecordType,
    estado: "learning",
    duplicados_posibles: duplicados,
  };
}

export interface UpdateRecordInput {
  id: string;
  texto?: string;
  tipo?: string;
  keywords?: string[];
}

function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * `update_record`: edita contenido/metadata. No cambia el estado
 * (eso es set_state, H5).
 *
 * - No-op real (M3): si nada cambia, no toca updated_at ni re-vectoriza.
 * - Re-vectoriza solo si cambió el texto; el assert de embeddings
 *   (M4) solo se exige cuando hay vectorización.
 */
export async function updateRecord(
  pg: PGlite,
  provider: EmbeddingProvider,
  input: UpdateRecordInput,
): Promise<{ id: string; updated_at: Date; changed: boolean }> {
  const actual = await getRecord(pg, input.id);
  if (!actual) {
    throw new ToolError("not_found", `record ${input.id} inexistente`);
  }
  if (input.tipo !== undefined && !RECORD_TYPES.includes(input.tipo as RecordType)) {
    throw new ToolError(
      "validation",
      `tipo inválido: ${input.tipo}. Válidos: ${RECORD_TYPES.join(", ")}`,
    );
  }
  if (input.texto !== undefined && !input.texto.trim()) {
    throw new ToolError("validation", "texto vacío");
  }

  const textoCambia = input.texto !== undefined && input.texto !== actual.text;
  const tipoCambia = input.tipo !== undefined && input.tipo !== actual.type;
  const keywordsCambian =
    input.keywords !== undefined && !sameArray(input.keywords, actual.keywords);

  if (!textoCambia && !tipoCambia && !keywordsCambian) {
    // No-op (M3): no se re-vectoriza, no se toca updated_at.
    return { id: input.id, updated_at: actual.updated_at, changed: false };
  }

  // M4: el provider solo se exige cuando hay que vectorizar.
  let vecSql: string | null = null;
  if (textoCambia) {
    await assertEmbeddingConfig(pg, provider);
    const [vec] = await provider.embed([input.texto as string]);
    vecSql = vecToSql(vec);
  }

  const nuevoTexto = textoCambia ? (input.texto as string) : actual.text;
  const nuevasKeywords = keywordsCambian ? (input.keywords as string[]) : actual.keywords;
  const nuevoTipo = (tipoCambia ? input.tipo : actual.type) as RecordType;

  await pg.transaction(async (tx) => {
    await tx.query(
      `UPDATE records
       SET text = $2, type = $3, keywords = $4,
           embedding = COALESCE($5::vector, embedding),
           updated_at = now()
       WHERE id = $1`,
      [input.id, nuevoTexto, nuevoTipo, nuevasKeywords, vecSql],
    );
    if (vecSql) await stampIndexMetaTx(tx, provider);
  });

  const res = await pg.query<{ updated_at: Date }>(
    "SELECT updated_at FROM records WHERE id = $1",
    [input.id],
  );
  return { id: input.id, updated_at: res.rows[0].updated_at, changed: true };
}

/** stampIndexMeta dentro de una transacción (el helper base usa pg suelto). */
async function stampIndexMetaTx(
  tx: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  provider: EmbeddingProvider,
): Promise<void> {
  await tx.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET model_id = EXCLUDED.model_id,
           dim = EXCLUDED.dim,
           updated_at = now()`,
    [provider.modelId, provider.dim],
  );
}