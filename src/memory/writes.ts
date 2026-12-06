import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "./errors.js";
import {
  assertEmbeddingConfig,
  getRecord,
  RECORD_TYPES,
  vecToSql,
  type RecordType,
} from "./records.js";

export interface CaptureInput {
  texto: string;
  fuente?: string;
  session_id?: string;
  agent_id?: string;
}

export interface RememberInput {
  texto: string;
  tipo: string;
  keywords?: string[];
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

/** `capture`: vuelcado barato a la capa raw (D10). No promueve nada. */
export async function capture(
  pg: PGlite,
  provider: EmbeddingProvider,
  input: CaptureInput,
): Promise<{ id: string; capa: "raw" }> {
  if (!input.texto || !input.texto.trim()) {
    throw new ToolError("validation", "texto vacío");
  }
  await assertEmbeddingConfig(pg, provider);
  const [vec] = await provider.embed([input.texto]);
  const id = crypto.randomUUID();
  await pg.query(
    `INSERT INTO raw_entries (id, agent_id, session_id, source, text, embedding)
     VALUES ($1, $2, $3, $4, $5, $6::vector)`,
    [
      id,
      input.agent_id ?? null,
      input.session_id ?? null,
      input.fuente ?? null,
      input.texto,
      vecToSql(vec),
    ],
  );
  return { id, capa: "raw" };
}

/**
 * `remember`: record curado directo, estado `learning` (D10).
 * Dedupe lite: si hay records con similitud ≥ umbral Y keywords
 * solapadas, se reportan en duplicados_posibles pero el record se crea
 * igual (el agente decide si hace update_record).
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

  // Candidatos: similitud coseno >= threshold. La solapación de keywords
  // se filtra en la aplicación (el solapamiento total es criterio del
  // contrato: "similitud >= umbral Y keywords solapadas").
  const candidatos = await pg.query<{ id: string; sim: number; text: string; keywords: string[] }>(
    `SELECT id, 1 - (embedding <=> $1::vector) AS sim, text, keywords
     FROM records
     WHERE state <> 'debunked'
       AND embedding <=> $1::vector <= $2
     ORDER BY embedding <=> $1::vector
     LIMIT 10`,
    [vecSql, 1 - threshold],
  );

  const duplicados: DuplicateHit[] = [];
  for (const c of candidatos.rows) {
    const solapa =
      keywords.length === 0 ||
      c.keywords.some((k) => keywords.includes(k));
    if (solapa) {
      duplicados.push({
        id: c.id,
        similitud: Number(c.sim.toFixed(4)),
        texto_corto: c.text.slice(0, 120),
      });
    }
  }

  const id = crypto.randomUUID();
  await pg.query(
    `INSERT INTO records (id, type, text, keywords, embedding, created_by)
     VALUES ($1, $2, $3, $4, $5::vector, $6)`,
    [id, input.tipo, input.texto, keywords, vecSql, input.agent_id ?? null],
  );

  // Auditoría: toda transición de estado se registra (D9); la alta es
  // la transición null → learning.
  await pg.query(
    `INSERT INTO record_state_changes (id, record_id, from_state, to_state, actor, justification)
     VALUES ($1, $2, NULL, 'learning', $3, 'alta')`,
    [crypto.randomUUID(), id, input.agent_id ?? "anonymous"],
  );

  return { id, tipo: input.tipo as RecordType, estado: "learning", duplicados_posibles: duplicados };
}

export interface UpdateRecordInput {
  id: string;
  texto?: string;
  tipo?: string;
  keywords?: string[];
}

/**
 * `update_record`: edita contenido/metadata. No cambia el estado
 * (eso es set_state, H5). Re-vectoriza si cambia el texto.
 */
export async function updateRecord(
  pg: PGlite,
  provider: EmbeddingProvider,
  input: UpdateRecordInput,
): Promise<{ id: string; updated_at: Date }> {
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
  await assertEmbeddingConfig(pg, provider);

  const nuevoTexto = input.texto ?? actual.text;
  const nuevasKeywords = input.keywords ?? actual.keywords;
  const nuevoTipo = (input.tipo ?? actual.type) as RecordType;

  // Re-vectorizar solo si cambió el texto (los keywords entran al tsv
  // generado, no al vector).
  let vecSql: string | null = null;
  if (input.texto !== undefined) {
    const [vec] = await provider.embed([nuevoTexto]);
    vecSql = vecToSql(vec);
  }

  await pg.query(
    `UPDATE records
     SET text = $2, type = $3, keywords = $4,
         embedding = COALESCE($5::vector, embedding),
         updated_at = now()
     WHERE id = $1`,
    [
      input.id,
      nuevoTexto,
      nuevoTipo,
      nuevasKeywords,
      vecSql,
    ],
  );

  const res = await pg.query<{ updated_at: Date }>(
    "SELECT updated_at FROM records WHERE id = $1",
    [input.id],
  );
  return { id: input.id, updated_at: res.rows[0].updated_at };
}