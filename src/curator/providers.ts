// H6: implementaciones reales de los providers del curador (D12).
//
// Ambos son HTTP/OpenAI-compatible y viven detrás de las interfaces de
// `types.ts` (regla anti-dependencia: si Jev no convence, se
// reemplaza sin tocar el resto). Los tests usan mocks (sin red).
import { ToolError } from "../memory/errors.js";
import { readCapped } from "../http/read-capped.js";
import type {
  CuratorLLMProvider,
  CuratorRecordInput,
  Decision,
  DecisionProvider,
  DecisionQuestion,
  DistillContextRecord,
  DistilledRecord,
  FidelityVerdict,
  GroundDecision,
  ProviderCallOptions,
  TrackContextRecord,
  TrackDictamen,
} from "./types.js";
import type { RecordType } from "../memory/types.js";

/**
 * Timeout HTTP por request a un provider. 60 s era poco: un `distill` de 20
 * raws reales (~19 KB de prompt) midió 120 s con un modelo con razonamiento, y
 * el lote SIEMPRE fallaba. Default 180 s y configurable por
 * `config.curator.http_timeout_ms`.
 */
const FETCH_TIMEOUT_MS = 180_000;

/**
 * Headers de autenticación opcional para endpoints OpenAI-compatible.
 * `config.curator.api_key` / `config.decision.api_key` (si están seteados)
 * viajan como `Authorization: Bearer <key>`. Sin key no se envía el
 * header (compatible con endpoints locales sin auth).
 */
function authHeaders(apiKey?: string): Record<string, string> {
  const key = apiKey?.trim();
  return key ? { authorization: `Bearer ${key}` } : {};
}

// Reintentos para errores transitorios (dic 2026): LiteLLM cierra de forma
// intermitente las conexiones keep-alive (UND_ERR_SOCKET "other side
// closed") y un solo corte tumaba la corrida completa. Es seguro reintentar:
// el lote no escribe hasta el commit y el watermark solo avanza en tx
// commiteadas (reintentar un distill/ground fallido no duplica nada). Solo
// se reintentan cortes de red transitorios y 502/503/504 (gateway/upstream);
// el resto (4xx, 500, timeout HTTP, abort de la corrida) falla inmediato.
//
// El JSON *inválido del contenido* que devuelve el LLM se reintenta aparte
// (ver `chatJson`), con este mismo tope: el modelo es no-determinista y un
// segundo intento con el mismo prompt suele resolverlo. Sin eso, un JSON
// sucio puntual tumaba la corrida entera (DIC 2026, corrida de destilar).
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_NET_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
]);
const RETRYABLE_STATUS = new Set([502, 503, 504]);

/**
 * ¿Error de red transitorio? undici envuelve el motivo real en `err.cause`
 * ("fetch failed: other side closed" → code UND_ERR_SOCKET): se recorre la
 * cadena de causas buscando un código conocido.
 */
function esErrorTransitorio(err: unknown): boolean {
  let cur: unknown = err;
  while (cur instanceof Error) {
    const code = (cur as NodeJS.ErrnoException).code;
    if (typeof code === "string" && RETRYABLE_NET_CODES.has(code)) return true;
    const next = (cur as { cause?: unknown }).cause;
    if (next === undefined || next === cur) break;
    cur = next;
  }
  return false;
}

function esperar(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST JSON con DOS timeouts combinados:
 * - el timeout HTTP propio (POR INTENTO: cada reintento tiene su ventana
 *   completa) → `curator_unavailable`;
 * - el signal externo (timeout de la corrida de `run_curator`) →
 *   `curator_timeout`, distinguido del fallo HTTP.
 * Si el signal externo se abortó, su `reason` (si es ToolError) se
 * propaga tal cual para no perder el mensaje del pipeline.
 *
 * Reintentos acotados para errores transitorios (ver RETRY_ATTEMPTS): el
 * timeout HTTP se reinicia en cada intento y el abort externo corta el
 * backoff (no se lanza un intento nuevo con la corrida ya abortada).
 */
async function postJson(
  url: string,
  body: unknown,
  what: string,
  opts?: ProviderCallOptions,
  apiKey?: string,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<unknown> {
  const outerSignal = opts?.signal;
  const propagarAbort = (): never => {
    const reason = outerSignal?.reason;
    if (reason instanceof ToolError) throw reason;
    throw new ToolError("curator_timeout", `${what}: timeout de run_curator`);
  };
  for (let intento = 1; ; intento++) {
    // Abort externo previo (p.ej. durante el backoff): no se lanza un
    // intento nuevo sobre una corrida ya abortada/cancelada.
    if (outerSignal?.aborted) propagarAbort();
    // Timeout HTTP POR INTENTO: un reintento tiene su ventana completa.
    const httpTimeout = AbortSignal.timeout(timeoutMs);
    const signal = outerSignal
      ? AbortSignal.any([outerSignal, httpTimeout])
      : httpTimeout;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders(apiKey),
        },
        body: JSON.stringify(body),
        signal,
        redirect: opts?.redirect ?? "follow",
      });
      // Solo probes (P1-2/B2): un 3xx con `redirect: "manual"` es un intento
      // de exfiltración vía redirect (p. ej. 302 → metadata). No se sigue.
      if (
        opts?.redirect === "manual" &&
        res.status >= 300 &&
        res.status < 400
      ) {
        throw new ToolError(
          "curator_unavailable",
          `${what}: HTTP ${res.status} no seguido (redirect rechazado)`,
        );
      }
      if (!res.ok) {
        const texto = (await res.text()).slice(0, 200);
        if (RETRYABLE_STATUS.has(res.status) && intento < RETRY_ATTEMPTS) {
          await esperar(RETRY_BASE_DELAY_MS * 2 ** (intento - 1));
          continue;
        }
        throw new ToolError(
          "curator_unavailable",
          `${what}: HTTP ${res.status} ${texto}`,
        );
      }
      if (opts?.maxBytes !== undefined) {
        return JSON.parse(await readCapped(res, opts.maxBytes));
      }
      return await res.json();
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Orden importante: si el signal externo se abortó, el abort del
      // fetch viene de AHÍ → el origen es el timeout de la corrida, no el
      // timeout HTTP ni el provider caído.
      if (outerSignal?.aborted) propagarAbort();
      if (httpTimeout.aborted) {
        throw new ToolError("curator_unavailable", `${what}: timeout HTTP`);
      }
      if (esErrorTransitorio(err) && intento < RETRY_ATTEMPTS) {
        await esperar(RETRY_BASE_DELAY_MS * 2 ** (intento - 1));
        continue;
      }
      throw new ToolError(
        "curator_unavailable",
        `${what}: ${describeError(err)}`,
      );
    }
  }
}

/**
 * Descripción de un error de red con su cadena de causas. El fetch de
 * undici falla con `fetch failed` pelado y el motivo real (ENOTFOUND,
 * ECONNREFUSED, certificado, proxy) vive en `err.cause`: sin desplegarlo,
 * el operador no puede diagnosticar nada (p. ej. "¿el hub tiene salida a
 * internet? ¿hace falta proxy?").
 */
function describeError(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  // Cadena acotada: message + code de cada nivel (máx. 3 errores encadenados).
  while (cur instanceof Error && parts.length < 6) {
    const msg = cur.message || String(cur);
    if (msg && !parts.includes(msg)) parts.push(msg);
    const code = (cur as NodeJS.ErrnoException).code;
    if (typeof code === "string" && !parts.includes(code)) parts.push(code);
    cur = (cur as { cause?: unknown }).cause;
  }
  if (parts.length === 0) return String(err);
  return parts.join(": ");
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

export const RECORD_TYPES: RecordType[] = [
  "fact",
  "event",
  "instruction",
  "preference",
  "decision",
  "link",
];

/**
 * Normaliza la URL del LLM. Acepta:
 *   - base (`http://localhost:4000`) → `/v1/chat/completions`
 *   - versión (`https://openrouter.ai/api/v1`) → `/chat/completions`
 *   - endpoint completo (se respeta tal cual)
 * Otras rutas custom se dejan intactas (no adivinamos).
 */
export function chatCompletionsUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, "");
    if (path === "") u.pathname = "/v1/chat/completions";
    else if (/\/chat\/completions$/.test(path)) u.pathname = path;
    else if (/\/v\d+(?:\.\d+)?$/.test(path)) {
      u.pathname = `${path}/chat/completions`;
    }
    return u.toString();
  } catch {
    return raw;
  }
}

/** Idem para TypeSafe System One: base → `/v1/systemone`. */
export function systemOneUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, "");
    if (path === "") u.pathname = "/v1/systemone";
    else if (/\/systemone$/.test(path)) u.pathname = path;
    else if (/\/v\d+(?:\.\d+)?$/.test(path)) u.pathname = `${path}/systemone`;
    return u.toString();
  } catch {
    return raw;
  }
}

/**
 * CuratorLLMProvider sobre cualquier endpoint OpenAI-compatible
 * (`/chat/completions`): config.curator.url + config.curator.model.
 */
export class OpenAICompatibleLLM implements CuratorLLMProvider {
  readonly id: string;
  private readonly url: string;

  constructor(
    url: string,
    private readonly model: string,
    /** API key opcional (config.curator.api_key) → Authorization: Bearer. */
    private readonly apiKey?: string,
    /**
     * Timeout HTTP por request (`config.curator.http_timeout_ms`). Un
     * `distill` de 20 raws reales mide ~120 s: con 60 s fallaba siempre.
     */
    private readonly httpTimeoutMs: number = FETCH_TIMEOUT_MS,
  ) {
    this.url = chatCompletionsUrl(url);
    this.id = `openai-compatible:${model}`;
  }

  private async chat(
    system: string,
    user: string,
    opts?: ProviderCallOptions,
  ): Promise<string> {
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
      opts,
      this.apiKey,
      this.httpTimeoutMs,
    );
    return chatContent(res);
  }

  /**
   * Llama al LLM + parsea la respuesta como JSON, reintentando ante JSON
   * inválido (dic 2026). El modelo es no-determinista y a veces devuelve
   * prosa alrededor del JSON, cercas sucias o un truncateo puntual: un
   * reintento con el mismo prompt suele resolverlo. Solo se reintenta el
   * FALLO DE PARSEO — los cortes de red / 5xx los gestiona `postJson` con
   * sus propios reintentos. Mismo tope (RETRY_ATTEMPTS) + backoff + abort de
   * la corrida. Reintentar es seguro: el lote no escribe hasta el commit.
   */
  private async chatJson(
    system: string,
    user: string,
    what: string,
    opts?: ProviderCallOptions,
  ): Promise<unknown> {
    let ultimoError: unknown;
    for (let intento = 1; intento <= RETRY_ATTEMPTS; intento++) {
      // Abort externo previo (p.ej. durante el backoff): no se lanza un
      // intento nuevo sobre una corrida ya abortada/cancelada.
      const signal = opts?.signal;
      if (signal?.aborted) {
        const reason = signal.reason;
        throw reason instanceof ToolError
          ? reason
          : new ToolError("curator_timeout", `${what}: timeout de run_curator`);
      }
      const texto = await this.chat(system, user, opts);
      try {
        return parseJsonBlock(texto, what);
      } catch (err) {
        ultimoError = err;
        // Loguea un fragmento para poder diagnosticar (¿truncateo? ¿prosa?
        // ¿cercas?): sin esto «JSON inválido» no dice nada del porqué.
        const fragmento = texto.replace(/\s+/g, " ").trim().slice(0, 120);
        console.warn(
          `[amh] ${what}: el LLM devolvió JSON inválido ` +
            `(intento ${intento}/${RETRY_ATTEMPTS}): «${fragmento}»`,
        );
        if (intento < RETRY_ATTEMPTS) {
          await esperar(RETRY_BASE_DELAY_MS * 2 ** (intento - 1));
        }
      }
    }
    throw ultimoError;
  }

  /**
   * Consulta JSON con el mismo contrato que usan las etapas internas
   * (público para el arnés de evaluación de extracción, gap 2.4: medir
   * recall/integridad y precisión/fidelidad con el `raw` como gold).
   */
  askJson(
    system: string,
    user: string,
    what: string,
    opts?: ProviderCallOptions,
  ): Promise<unknown> {
    return this.chatJson(system, user, what, opts);
  }

  async distill(
    batch: { id: string; text: string }[],
    opts?: ProviderCallOptions,
  ): Promise<DistilledRecord[]> {
    // Destilación progresiva (dic 2026): la extracción (4a) va SIN contexto
    // de memoria — el matching contra lo ya curado lo hace `ground` (4b)
    // con contexto dirigido por candidato (acotado por N, no por el tamaño
    // de la memoria).
    //
    // Prompt endurecido (dic 2026, post-0.4.1): con pico-agent el modelo
    // ocasionalmente se desbordaba — destilaba CADA fragmento del lote en vez
    // de quedar con lo memorable (salidas de 8–10k tokens / 70–86 s) y el
    // budget lo cortaba a mitad del JSON → "JSON inválido". Las guardas
    // (razonar sobre el contenido, no sobre el formato; POCOS records
    // agrupados) bajaron el desborde a ~1k tokens sin truncar el JSON.
    // `max_tokens` NO sirve de acotador: cuenta reasoning+content juntos y
    // trunca el JSON (medido: 8/8 `finish=length` con 2000).
    const system =
      `Sos un destilador de memoria. Tu ÚNICA salida debe ser un objeto JSON válido, ` +
      `nada más. NO escribas razonamiento, comentarios, explicaciones ni notas sobre ` +
      `cómo should responder: ese análisis va interno, nunca en la respuesta. ` +
      `Razoná SOLO sobre el contenido del material (¿qué hecho es memorable?, ` +
      `¿qué tipo?); jamás sobre el formato de tu respuesta. ` +
      `Devolvé EXACTAMENTE este shape, sin cercas de código ni texto alrededor:\n` +
      `{"records":[{"texto":"...","tipo":"${RECORD_TYPES_LIST}",` +
      `"keywords":["..."],"raw_ids":["uuid"]}]}\n` +
      `Reglas: prohibido inventar — todo record debe citar raw_ids reales del lote; ` +
      `si nada es memorable, devolvé {"records":[]}; texto en el idioma original. ` +
      `IMPORTANTE: preferir POCOS records (3 a 8 como máximo) con lo más memorable; ` +
      `NO destiles cada fragmento del material por separado — agrupá y resumí.`;
    const user = JSON.stringify({ raw_entries: batch });
    const out = await this.chatJson(system, user, "destilar", opts);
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
        // La acción la decide `ground` (4b); la extracción no ve la memoria
        // y no puede proponer skip/merge/update.
        accion: "store" as const,
        target_id: null,
      };
    });
  }

  async ground(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      keywords: string[];
    }[],
    context: DistillContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<GroundDecision[]> {
    // Grounding progresivo (etapa 4b): cada candidato se juzga contra SU
    // vecindario dirigido (records relacionados, texto completo) — contexto
    // acotado e independiente del tamaño de la memoria.
    // Mismas guardas anti-desborde que `distill` (dic 2026): la salida es
    // una lista de decisiones, no prosa — el modelo no debe comentarla ni
    // justificarse en el content.
    const system =
      `Grounding de memoria: recibís candidatos extraídos de un transcript y records YA curados ` +
      `relacionados a esos candidatos. Para CADA candidato decidí qué hacer con él. ` +
      `Tu ÚNICA salida debe ser el objeto JSON pedido, nada más: sin razonamiento, ` +
      `comentarios ni justificaciones alrededor (el análisis va interno; decidí SOLO ` +
      `sobre el contenido, jamás sobre el formato de tu respuesta). ` +
      `Formato: {"decisiones":[{"indice":0,"accion":"store|skip|merge|update","target_id":null}]} ` +
      `Reglas: una decisión por candidato (índice 0-based, en orden); ` +
      `hecho NUEVO (no se parece a ninguno del contexto) → accion "store", target_id null; ` +
      `hecho totalmente CUBIERTO por un record del contexto → accion "skip" con el id de ese record; ` +
      `hecho que EXTIENDE o CORRIGE a uno del contexto → accion "merge" (o "update" si lo reempliza) con su id. ` +
      `Si un candidato dice lo MISMO que un record del contexto (aunque cambie las palabras o sume un detalle menor) NO lo guardes de nuevo: usá "skip" o "merge". ` +
      `En cambio, hechos relacionados pero DISTINTOS (otro dispositivo, versión o decisión) sí son nuevos → "store". ` +
      `target_id siempre debe ser un id que figura en el contexto (nunca lo inventes).`;
    const user = JSON.stringify({ candidatos: candidates, contexto: context });
    const out = await this.chatJson(system, user, "grounding", opts);
    const decisiones = (out as { decisiones?: unknown[] }).decisiones ?? [];
    const ACCIONES = new Set<string>(["store", "skip", "merge", "update"]);
    return decisiones.map((d, i) => {
      const dec = d as Record<string, unknown>;
      const accion = ACCIONES.has(String(dec.accion))
        ? (String(dec.accion) as GroundDecision["accion"])
        : "store";
      const indice = Number.isInteger(dec.indice)
        ? (dec.indice as number)
        : i;
      return {
        indice,
        accion,
        // "store" no lleva target; el resto exige id del contexto (el
        // pipeline lo re-valida y degrada a "store" si no figura).
        target_id:
          accion === "store" || typeof dec.target_id !== "string"
            ? null
            : dec.target_id,
      };
    });
  }

  /**
   * Gap 2.2 (dic 2026): verificación de fidelidad record↔raw, UNA llamada por
   * lote. La guarda de provenance solo valida que los `raw_ids` existan; esto
   * valida que el CONTENIDO del record se siga del material citado. Tolerante:
   * los índices no devueltos se consideran fieles (no se bloquea un lote por
   * un veredicto faltante).
   */
  async verificarFidelidad(
    material: { id: string; text: string }[],
    records: { texto: string; raw_ids: string[] }[],
    opts?: ProviderCallOptions,
  ): Promise<FidelityVerdict[]> {
    const system =
      `Sos un verificador ESTRICTO de fidelidad de memoria. Te doy el ` +
      `MATERIAL (fragmentos de raw del lote) y una lista de RECORDS ` +
      `destilados. Para CADA record, decidí si todo lo que afirma se sigue ` +
      `del material, sin agregar datos nuevos ni distorsionar el estado de lo ` +
      `afirmado. Una reformulación, sinónimo o resumen FIEL no es infidelidad. ` +
      `SÍ es infidelidad: un dato que el material no dice, o un cambio de ` +
      `estado epistémico (propuesta→acuerdo, posible→confirmado, planeado→hecho). ` +
      `Devolvé EXACTAMENTE este JSON, sin cercas ni texto alrededor:\n` +
      `{"veredictos":[{"indice":0,"fiel":true,"confianza":0.9,"motivo":"..."}]}\n` +
      `Un veredicto por record, con su índice y confianza 0..1.`;
    const user = JSON.stringify({
      material,
      records: records.map((r, i) => ({
        indice: i,
        texto: r.texto,
        raw_ids: r.raw_ids,
      })),
    });
    const out = await this.chatJson(system, user, "verificar fidelidad", opts);
    const veredictos = (out as { veredictos?: unknown }).veredictos;
    if (!Array.isArray(veredictos)) {
      throw new ToolError(
        "curator_unavailable",
        "verificar fidelidad: la respuesta no trae 'veredictos' como arreglo",
      );
    }
    const validos: FidelityVerdict[] = [];
    for (const v of veredictos) {
      const ver = v as Record<string, unknown>;
      const indice = Number(ver.indice);
      if (!Number.isInteger(indice) || indice < 0 || indice >= records.length) {
        continue;
      }
      const confidence = Number(ver.confianza);
      validos.push({
        indice,
        fiel: ver.fiel === true,
        confidence:
          Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
            ? confidence
            : 0.5,
        ...(typeof ver.motivo === "string" && ver.motivo.trim()
          ? { motivo: ver.motivo.trim() }
          : {}),
      });
    }
    return validos;
  }

  /**
   * Etapa 7 v2 (dic 2026): consolidación INCREMENTAL de tracks. Reemplaza
   * a `consolidateTracks` (monolítico: 100 records + los 20 tracks en una
   * sola llamada; payloads de 50–85 KB que con pico-agent superaban el
   * timeout HTTP de 180 s). Mismo patrón que `ground` (4b): cada record
   * nuevo se juzga contra SU vecindario dirigido de tracks (top-K por
   * embedding, texto completo) y el dictamen es una edición localizada
   * (update/create/skip), no una reescritura global.
   */
  async groundTracks(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      state: string;
    }[],
    context: TrackContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<TrackDictamen[]> {
    // Mismas guardas anti-desborde que `distill`/`ground` (dic 2026).
    const system =
      `Grounding de memoria (capa narrativa): recibís records NUEVOS extraídos de un transcript ` +
      `y topic tracks YA curados relacionados con esos records. Para CADA record decidí qué hacer ` +
      `con él en la capa narrativa. Tu ÚNICA salida debe ser el objeto JSON pedido, nada más: sin ` +
      `razonamiento, comentarios ni justificaciones alrededor (el análisis va interno; decidí SOLO ` +
      `sobre el contenido, jamás sobre el formato de tu respuesta). ` +
      `Formato: {"dictamenes":[{"indice":0,"accion":"update|create|skip","track_id":null,"titulo":"...","resumen":"...","narrativa":"..."}]} ` +
      `Reglas: un dictamen por record (índice 0-based, en orden); ` +
      `"update": el record AMPLÍA o MODIFICA un track existente → track_id debe ser uno de los ` +
      `tracks del contexto y devolvés el track COMPLETO revisado (titulo, resumen, narrativa); ` +
      `"create": el record abre un tema NUEVO que ningún track cubre → completá titulo/resumen/narrativa (track_id null); ` +
      `"skip": el record ya está reflejado en un track o no alcanza relevancia narrativa → dejá el resto en null. ` +
      `Creá POCOS tracks por lote (máximo 2-3): los records del MISMO tema van a UN solo track ` +
      `(un track por tema, no uno por record); ante la duda entre crear y actualizar, actualizá. ` +
      `Concisión: resumen como máx ~300 caracteres; narrativa como máx ~1500 caracteres. ` +
      `Si el contexto de un record viene vacío, solo podés "create" o "skip". ` +
      // P2-11: gate narrativo — no afirmar datos no verificados.
      `Un record con state "learning" es TENTATIVO (no lo presentes como hecho verificado; ` +
      `si lo mencionás, marcá la incertidumbre); "backed"/"verified" son confirmados. ` +
      `Si dos records se contradicen, reflejá la duda y no elijas un bando. No inventes estados.`;
    const user = JSON.stringify({ records: candidates, tracks: context });
    const out = await this.chatJson(system, user, "grounding de tracks", opts);
    const dictamenes = (out as { dictamenes?: unknown[] }).dictamenes ?? [];
    const ACCIONES = new Set<string>(["update", "create", "skip"]);
    return dictamenes.map((d, i) => {
      const dec = d as Record<string, unknown>;
      const accion = ACCIONES.has(String(dec.accion))
        ? (String(dec.accion) as TrackDictamen["accion"])
        : "skip";
      const indice = Number.isInteger(dec.indice)
        ? (dec.indice as number)
        : i;
      return {
        indice,
        accion,
        track_id: typeof dec.track_id === "string" ? dec.track_id : null,
        titulo: String(dec.titulo ?? ""),
        resumen: String(dec.resumen ?? ""),
        narrativa: String(dec.narrativa ?? ""),
      };
    });
  }

  /**
   * Etapa 8 v2 (dic 2026): el profile se REVISA a partir de la capa media
   * (tracks) + records frescos, bajo presupuesto de largo — no se regenera
   * desde los records crudos (NapMem: "each refresh revises the existing
   * profile under a length budget"; Letta: block_summarize al acercarse al
   * tope). La salida es texto plano (no JSON), por eso va por `chat`.
   */
  async refreshProfile(
    current: string | null,
    tracks: { titulo: string; resumen: string }[],
    records: CuratorRecordInput[],
    opts?: ProviderCallOptions,
    maxChars = 8000,
  ): Promise<string> {
    const system =
      `Mantenés el profile de usuario del hub: un retrato estable (preferencias ` +
      `de largo plazo, patrones de interacción, contexto de alto nivel). ` +
      `Recibís: el profile ACTUAL (si existe), los topic tracks (titulo+resumen) ` +
      `y records frescos aún no agregados. REVISÁ el profile existente a la luz ` +
      `de la evidencia nueva: conservá lo que sigue vigente, integrá lo nuevo y ` +
      `descartá lo desactualizado o contradicho. NO lo regeneres desde cero. ` +
      `Respondé SOLO el texto del profile revisado (markdown), sin cercas ni JSON ` +
      `ni comentarios sobre el proceso. ` +
      // Límite duro medido (dic 2026): el modelo escribió 8889/8000 chars y
      // la validación descartó la versión Entera. Planificar el largo.
      `LIMITE DURO: ${maxChars} caracteres — si te pasás, la versión se ` +
      `DESCARTA ENTERA y se conserva la anterior. Escribí como máx ` +
      `${Math.floor(maxChars * 0.875)} caracteres: planificá el largo ANTES ` +
      `de escribir y sé selectivo (lo esencial del retrato, no exhaustivo). ` +
      // P2-11: gate narrativo — no afirmar datos no verificados.
      `Un record o track con state "learning" es TENTATIVO (no lo presentes ` +
      `como hecho verificado; si lo mencionás, marcá la incertidumbre); ` +
      `"backed"/"verified" son confirmados. Si dos fuentes se contradicen, ` +
      `reflejá la duda y no elijas un bando. No inventes estados.`;
    const user = JSON.stringify({
      profile_actual: current,
      tracks,
      records_frescos: records,
    });
    return (await this.chat(system, user, opts)).trim();
  }
}

const TYPE_CRITERIA: Record<RecordType, string> = {
  fact: "Hecho estable y verificable",
  event: "Suceso con contexto temporal",
  instruction: "Instrucción o procedimiento a seguir",
  preference: "Preferencia estable del usuario",
  decision: "Decisión tomada",
  link: "Referencia o enlace a otro recurso",
};

/**
 * Instrucciones de los dictámenes (compartidas entre `buildRequest` y
 * `decideTriplet` para que no diverjan).
 *
 * La de contradicción incluye la regla de EVOLUCIÓN TEMPORAL (dogfood dic
 * 2026): el curador compara el destilado contra su vecino más similar SIN
 * contexto de tiempo, y en corpus que evolucionan («estado tras el
 * rollback» vs «versión nueva adoptada») las progresiones temporales se
 * dictaminaban como contradicción y llenaban la cola de revisión humana.
 * Con la regla + las fechas en el state, esos casos responden no y caen a
 * corroboración / sin señal (el record se guarda como `learning`).
 */
const DUPLICATE_INSTRUCTIONS =
  "Las dos afirmaciones expresan el mismo hecho, conocimiento o información (son duplicados)?";
const CONTRADICTION_INSTRUCTIONS =
  "¿Las dos afirmaciones se contradicen, es decir, no pueden ser verdaderas al mismo tiempo? " +
  "Respondé yes SOLO si son incompatibles en el mismo contexto y momento. Si cada afirmación " +
  "describe el estado de las cosas en un momento DISTINTO (una versión reemplaza a otra, hubo " +
  "un rollback y después una nueva adopción, una decisión fue revisada o corregida más tarde), " +
  "eso es una EVOLUCIÓN temporal, NO una contradicción: respondé no. Usá las fechas de cada " +
  "afirmación (campos *_fecha del state) y las fechas que aparezcan en los propios textos.";
const CORROBORATION_INSTRUCTIONS =
  "La evidencia corrobora o respalda el record indicado?";
/**
 * Supersede (opción 2, dogfood dic 2026): se pregunta cuando la
 * contradicción NO disparó (el par es evolución temporal o señales
 * distintas). Con confianza alta, el record nuevo entra y el existente pasa
 * a `superseded` con relación `supersedes` (gap 2.3: viejo ≠ falso; misma
 * semántica que la resolución humana «keep» en review-actions).
 */
const SUPERSEDE_INSTRUCTIONS =
  "¿La afirmación nueva REEMPLAZA a la existente? Es decir: la nueva es un " +
  "estado POSTERIOR del mismo tema (versión más nueva, decisión tomada después, " +
  "configuración o estado actualizado) y, si la nueva pasa a ser la memoria " +
  "vigente, la existente deja de describir el estado actual. Respondé no si " +
  "son temas distintos, se complementan, o describen el mismo momento. Usá " +
  "las fechas (campos *_fecha del state) y las fechas que aparezcan en los " +
  "propios textos.";

type TypeSafeAnswer = {
  type?: string;
  noul?: unknown;
  choice?: unknown;
  confidence?: unknown;
};

/**
 * DecisionProvider real para **TypeSafe System One / Jev**
 * (`POST /v1/systemone`). Contrato:
 *   request  { model, state, questions: { name: {type, instructions, criteria?} } }
 *   response { model, answers: { name: {type, noul|choice, confidence?} }, usage }
 *
 * Mapeo a `Decision`:
 * - noul (preguntas duplicate/contradiction/corroboration): `noul` es la
 *   probabilidad de "sí" (0..1) → `yes = noul >= 0.5`, `confidence = noul`.
 * - type: pregunta `choice` con los 6 record types → `type` + `confidence`.
 * - duplicate: además pregunta `action` (choice store/update/merge/skip)
 *   para no insertar duplicados cuando el juez propone otra acción.
 */
export class TypeSafeDecisionProvider implements DecisionProvider {
  readonly id: string;
  private readonly url: string;

  constructor(
    url: string,
    private readonly model: string,
    /** API key opcional (config.decision.api_key) → Authorization: Bearer. */
    private readonly apiKey?: string,
  ) {
    this.url = systemOneUrl(url);
    this.id = `typesafe:${model}`;
  }

  private buildRequest(question: DecisionQuestion): {
    model: string;
    state: unknown;
    questions: Record<string, unknown>;
  } {
    switch (question.kind) {
      case "duplicate":
        return {
          model: this.model,
          state: {
            afirmacion_a: question.a,
            afirmacion_a_fecha: question.aFecha ?? null,
            afirmacion_b: question.b,
            afirmacion_b_fecha: question.bFecha ?? null,
          },
          questions: {
            duplicate: {
              type: "noul",
              instructions: DUPLICATE_INSTRUCTIONS,
            },
            action: {
              type: "choice",
              instructions:
                "Si son duplicados, ¿qué acción corresponde sobre la memoria existente?",
              criteria: {
                skip: "La afirmación existente ya cubre el contenido; no agregar nada",
                update:
                  "La nueva afirmación mejora, corrige o reemplaza a la existente",
                merge:
                  "Ambas aportan matices; fusionarlas conservando la evidencia",
                store: "Solo se solapan parcialmente; guardar la nueva igual",
              },
            },
          },
        };
      case "contradiction":
        return {
          model: this.model,
          state: {
            afirmacion_a: question.a,
            afirmacion_a_fecha: question.aFecha ?? null,
            afirmacion_b: question.b,
            afirmacion_b_fecha: question.bFecha ?? null,
          },
          questions: {
            contradiction: {
              type: "noul",
              instructions: CONTRADICTION_INSTRUCTIONS,
            },
          },
        };
      case "supersede":
        return {
          model: this.model,
          state: {
            afirmacion_a: question.a,
            afirmacion_a_fecha: question.aFecha ?? null,
            afirmacion_b: question.b,
            afirmacion_b_fecha: question.bFecha ?? null,
          },
          questions: {
            supersede: {
              type: "noul",
              instructions: SUPERSEDE_INSTRUCTIONS,
            },
          },
        };
      case "corroboration":
        return {
          model: this.model,
          state: {
            record: question.record,
            evidencia: question.evidence,
          },
          questions: {
            corroboration: {
              type: "noul",
              instructions: CORROBORATION_INSTRUCTIONS,
            },
          },
        };
      case "type":
        return {
          model: this.model,
          state: { texto: question.text },
          questions: {
            type: {
              type: "choice",
              instructions: "¿Qué tipo de record es este texto?",
              criteria: TYPE_CRITERIA,
            },
          },
        };
    }
  }

  async decide(
    question: DecisionQuestion,
    opts?: ProviderCallOptions,
  ): Promise<Decision> {
    const res = (await postJson(
      this.url,
      this.buildRequest(question),
      "decisión (TypeSafe/SystemOne)",
      opts,
      this.apiKey,
    )) as { answers?: Record<string, TypeSafeAnswer> };
    const answers = res.answers;
    if (!answers || typeof answers !== "object") {
      throw new ToolError(
        "curator_unavailable",
        "TypeSafe: respuesta sin answers",
      );
    }

    if (question.kind === "type") {
      const a = answers.type;
      const confidence = Number(a?.confidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        throw new ToolError(
          "curator_unavailable",
          `TypeSafe: confidence inválida para type: ${String(a?.confidence)}`,
        );
      }
      const choice = typeof a?.choice === "string" ? a.choice : "";
      const type = RECORD_TYPES.includes(choice as RecordType)
        ? (choice as RecordType)
        : undefined;
      return {
        yes: type !== undefined,
        type,
        confidence,
        reason: `typesafe:${choice}`,
      };
    }

    const a =
      answers[question.kind] ??
      answers.duplicate ??
      answers.contradiction ??
      answers.corroboration;
    const p = Number(a?.noul);
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      throw new ToolError(
        "curator_unavailable",
        `TypeSafe: noul inválido (${String(a?.noul)})`,
      );
    }
    const decision: Decision = {
      yes: p >= 0.5,
      confidence: p,
      reason: `typesafe noul=${p.toFixed(3)}`,
    };
    if (question.kind === "duplicate") {
      const action = answers.action?.choice;
      if (
        action === "skip" ||
        action === "update" ||
        action === "merge" ||
        action === "store"
      ) {
        decision.action = action;
      }
    }
    return decision;
  }

  /**
   * Los CUATRO dictámenes sobre el mismo par en UNA llamada (System One acepta
   * varias preguntas por request). Un solo `state` con las dos afirmaciones:
   * la evidencia de la corroboración es la afirmación nueva.
   *
   * Medido en E2E: 2,6 llamadas por record sin esto (la cascada se paga
   * siempre porque el corpus es homogéneo).
   */
  async decideTriplet(
    pair: {
      nueva: string;
      existente: string;
      nuevaFecha?: string;
      existenteFecha?: string;
    },
    opts?: ProviderCallOptions,
  ): Promise<{
    duplicate: Decision;
    contradiction: Decision;
    corroboration: Decision;
    supersede: Decision;
  }> {
    const res = (await postJson(
      this.url,
      {
        model: this.model,
        state: {
          afirmacion_nueva: pair.nueva,
          afirmacion_nueva_fecha: pair.nuevaFecha ?? null,
          afirmacion_existente: pair.existente,
          afirmacion_existente_fecha: pair.existenteFecha ?? null,
        },
        questions: {
          duplicate: {
            type: "noul",
            instructions: DUPLICATE_INSTRUCTIONS,
          },
          contradiction: {
            type: "noul",
            instructions: CONTRADICTION_INSTRUCTIONS,
          },
          corroboration: {
            type: "noul",
            instructions:
              "La afirmación nueva corrobora o respalda la existente?",
          },
          supersede: {
            type: "noul",
            instructions: SUPERSEDE_INSTRUCTIONS,
          },
        },
      },
      "decisión triple (TypeSafe/SystemOne)",
      opts,
      this.apiKey,
    )) as { answers?: Record<string, TypeSafeAnswer> };

    const answers = res.answers;
    if (!answers || typeof answers !== "object") {
      throw new ToolError("curator_unavailable", "TypeSafe: respuesta sin answers");
    }
    const pick = (key: string): Decision => {
      const p = Number(answers[key]?.noul);
      if (!Number.isFinite(p) || p < 0 || p > 1) {
        throw new ToolError(
          "curator_unavailable",
          `TypeSafe: noul inválido para ${key} (${String(answers[key]?.noul)})`,
        );
      }
      return { yes: p >= 0.5, confidence: p, reason: `typesafe noul=${p.toFixed(3)}` };
    };
    return {
      duplicate: pick("duplicate"),
      contradiction: pick("contradiction"),
      corroboration: pick("corroboration"),
      supersede: pick("supersede"),
    };
  }
}

/**
 * Selector de provider (config.decision.provider):
 * - `jev` / `typesafe` / `systemone` → TypeSafe System One real.
 * - cualquier otro id → contrato HTTP legacy `POST {question}` (para
 *   implementaciones propias; se mantiene por compatibilidad).
 */
export function createDecisionProvider(cfg: {
  provider: string;
  url: string;
  apiKey?: string;
  model?: string;
}): DecisionProvider {
  const provider = cfg.provider.trim().toLowerCase();
  if (
    provider === "jev" ||
    provider === "typesafe" ||
    provider === "systemone"
  ) {
    return new TypeSafeDecisionProvider(
      cfg.url,
      cfg.model?.trim() || "jev-latest",
      cfg.apiKey,
    );
  }
  return new HttpDecisionProvider(cfg.url, cfg.provider, cfg.apiKey);
}

/**
 * DecisionProvider legacy sobre un endpoint HTTP que acepta
 * `POST {question}` y responde `{yes, confidence, ...}`. Se usa solo si
 * `config.decision.provider` no es TypeSafe (`jev`).
 */
export class HttpDecisionProvider implements DecisionProvider {
  readonly id: string;

  constructor(
    private readonly url: string,
    providerId = "jev",
    /** API key opcional (config.decision.api_key) → Authorization: Bearer. */
    private readonly apiKey?: string,
  ) {
    this.id = `${providerId}:${url}`;
  }

  async decide(
    question: DecisionQuestion,
    opts?: ProviderCallOptions,
  ): Promise<Decision> {
    const res = await postJson(
      this.url,
      { question },
      "decisión (Jev)",
      opts,
      this.apiKey,
    );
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