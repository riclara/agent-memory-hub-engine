// H6: implementaciones reales de los providers del curador (D12).
//
// Ambos son HTTP/OpenAI-compatible y viven detrás de las interfaces de
// `types.ts` (regla anti-dependencia: si Jev no convence, se
// reemplaza sin tocar el resto). Los tests usan mocks (sin red).
import { ToolError } from "../memory/errors.js";
import type {
  CuratorLLMProvider,
  Decision,
  DecisionProvider,
  DecisionQuestion,
  DistilledRecord,
  TrackProposal,
} from "./types.js";
import type { RecordType } from "../memory/types.js";

const FETCH_TIMEOUT_MS = 60_000;

async function postJson(
  url: string,
  body: unknown,
  what: string,
): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new ToolError(
        "curator_unavailable",
        `${what}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`,
      );
    }
    return await res.json();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      "curator_unavailable",
      `${what}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function chatContent(response: unknown): string {
  const r = response as {
    choices?: { message?: { content?: string } }[];
  };
  const content = r.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new ToolError(
      "curator_unavailable",
      "respuesta del LLM sin choices[0].message.content",
    );
  }
  return content;
}

function parseJsonBlock(text: string, what: string): unknown {
  // El prompt exige JSON puro; toleramos cercas de código.
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new ToolError(
      "curator_unavailable",
      `${what}: el LLM no devolvió JSON válido`,
    );
  }
}

const RECORD_TYPES_LIST =
  "fact|event|instruction|preference|decision|link";

/**
 * CuratorLLMProvider sobre cualquier endpoint OpenAI-compatible
 * (`/chat/completions`): config.curator.url + config.curator.model.
 */
export class OpenAICompatibleLLM implements CuratorLLMProvider {
  readonly id: string;

  constructor(
    private readonly url: string,
    private readonly model: string,
  ) {
    this.id = `openai-compatible:${model}`;
  }

  private async chat(system: string, user: string): Promise<string> {
    const res = await postJson(
      this.url,
      {
        model: this.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.2,
      },
      "curador LLM",
    );
    return chatContent(res);
  }

  async distill(batch: { id: string; text: string }[]): Promise<DistilledRecord[]> {
    const system =
      `Destilas material bruto en records de memoria tipados. Responde SOLO JSON. ` +
      `Formato: {"records":[{"texto":"...","tipo":"${RECORD_TYPES_LIST}",` +
      `"keywords":["..."],"raw_ids":["uuid"],"accion":"store|update|merge","target_id":null}]} ` +
      `Reglas: prohibido inventar — todo record debe citar raw_ids reales del lote; ` +
      `preferir menos records mejores (lista vacía si nada es memorable); ` +
      `texto en el idioma original del material.`;
    const user = JSON.stringify({ raw_entries: batch });
    const out = parseJsonBlock(await this.chat(system, user), "destilar");
    const records = (out as { records?: unknown[] }).records ?? [];
    return records.map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        texto: String(rec.texto ?? ""),
        tipo: String(rec.tipo ?? "") as RecordType,
        keywords: Array.isArray(rec.keywords)
          ? rec.keywords.map(String)
          : [],
        raw_ids: Array.isArray(rec.raw_ids) ? rec.raw_ids.map(String) : [],
        accion: (rec.accion === "update" || rec.accion === "merge"
          ? rec.accion
          : "store") as DistilledRecord["accion"],
        target_id:
          typeof rec.target_id === "string" ? rec.target_id : null,
      };
    });
  }

  async consolidateTracks(
    records: { id: string; text: string; type: RecordType }[],
    existing: { id: string; titulo: string; resumen: string }[],
  ): Promise<TrackProposal[]> {
    const system =
      `Consolidás records en topic tracks (máximo 20 en total). Responde SOLO JSON. ` +
      `Formato: {"tracks":[{"id":null,"titulo":"...","resumen":"...","narrativa":"...","record_ids":["uuid"]}]} ` +
      `id=null crea uno nuevo; reutilizá el id de un track existente para actualizarlo. ` +
      `record_ids debe referir solo records del listado.`;
    const user = JSON.stringify({ records, existing_tracks: existing });
    const out = parseJsonBlock(
      await this.chat(system, user),
      "consolidar tracks",
    );
    const tracks = (out as { tracks?: unknown[] }).tracks ?? [];
    return tracks.map((t) => {
      const tr = t as Record<string, unknown>;
      return {
        id: typeof tr.id === "string" ? tr.id : null,
        titulo: String(tr.titulo ?? ""),
        resumen: String(tr.resumen ?? ""),
        narrativa: String(tr.narrativa ?? ""),
        record_ids: Array.isArray(tr.record_ids)
          ? tr.record_ids.map(String)
          : [],
      };
    });
  }

  async refreshProfile(
    current: string | null,
    records: { id: string; text: string; type: RecordType }[],
  ): Promise<string> {
    const system =
      `Refrescás el profile de usuario del hub. Responde SOLO el nuevo texto ` +
      `del profile (markdown, máx 8000 caracteres), sin cercas ni JSON.`;
    const user = JSON.stringify({ profile_actual: current, records });
    return (await this.chat(system, user)).trim();
  }
}

/**
 * DecisionProvider sobre un endpoint HTTP que acepta
 * `POST {question}` y responde un `Decision` (Jev u otro System
 * One). Contrato mínimo documentado en docs/curator.md.
 */
export class HttpDecisionProvider implements DecisionProvider {
  readonly id: string;

  constructor(
    private readonly url: string,
    providerId = "jev",
  ) {
    this.id = `${providerId}:${url}`;
  }

  async decide(question: DecisionQuestion): Promise<Decision> {
    const res = await postJson(this.url, { question }, "decisión (Jev)");
    const d = res as Record<string, unknown>;
    const confidence = Number(d.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new ToolError(
        "curator_unavailable",
        `decisión con confianza inválida: ${String(d.confidence)}`,
      );
    }
    // P2: `yes` debe ser un booleano real. Boolean("false") daría true;
    // un string/no-boolean es una respuesta inválida del provider.
    if (typeof d.yes !== "boolean") {
      throw new ToolError(
        "curator_unavailable",
        `decisión sin "yes" booleano: ${String(d.yes)}`,
      );
    }
    return {
      yes: d.yes,
      action:
        d.action === "skip" ||
        d.action === "update" ||
        d.action === "merge" ||
        d.action === "store"
          ? d.action
          : undefined,
      confidence,
      type: typeof d.type === "string" ? (d.type as RecordType) : undefined,
      reason: typeof d.reason === "string" ? d.reason : undefined,
    };
  }
}