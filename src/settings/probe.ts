// H9: probes de conectividad de los providers (botón "Probar conexión").
//
// Verifican la config GUARDADA haciendo una request mínima real al
// endpoint. No persisten nada. Un fallo de red/HTTP se devuelve como
// `ProbeResult.ok=false` (no lanza) para mostrarlo en la UI; la falta de
// config sí es un error de validación (lo decide `SettingsService`).
//
// Costo: el probe del LLM consume pocos tokens (max_tokens=16) y el del
// decision provider una pregunta trivial. Son acciones manuales.

import {
  chatCompletionsUrl,
  createDecisionProvider,
} from "../curator/providers.js";

export interface ProbeResult {
  target: "curator" | "decision";
  ok: boolean;
  latency_ms: number;
  /** Texto para el flash de la UI (sin secretos). */
  detail: string;
}

const PROBE_TIMEOUT_MS = 15_000;
const DETAIL_MAX = 300;

function truncate(text: string, max = DETAIL_MAX): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

interface CallResult {
  latency_ms: number;
  status: number;
  text: string;
}

async function postJson(
  url: string,
  body: unknown,
  apiKey?: string,
): Promise<CallResult> {
  const started = Date.now();
  const key = apiKey?.trim();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    return { latency_ms: Date.now() - started, status: res.status, text };
  } catch (err) {
    return {
      latency_ms: Date.now() - started,
      status: 0,
      text: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface CuratorProbeConfig {
  url: string;
  model: string;
  apiKey?: string;
}

/**
 * Probe del LLM OpenAI-compatible: un chat mínimo y se exige
 * `choices[0].message.content` (mismo contrato que usa el curador).
 */
export async function probeCurator(
  cfg: CuratorProbeConfig,
): Promise<ProbeResult> {
  const r = await postJson(
    // Acepta base (`http://localhost:4000`) o endpoint completo.
    chatCompletionsUrl(cfg.url),
    {
      model: cfg.model,
      messages: [
        { role: "system", content: "Sos un healthcheck. Respondé solo: OK" },
        { role: "user", content: "ping" },
      ],
      temperature: 0,
      // 16: suficiente para modelos con reasoning; el probe solo exige
      // que la respuesta tenga el shape de chat completion.
      max_tokens: 16,
    },
    cfg.apiKey,
  );
  if (r.status === 0) {
    return {
      target: "curator",
      ok: false,
      latency_ms: r.latency_ms,
      detail: `LLM inalcanzable: ${truncate(r.text)}`,
    };
  }
  if (r.status < 200 || r.status >= 300) {
    return {
      target: "curator",
      ok: false,
      latency_ms: r.latency_ms,
      detail: `LLM respondió HTTP ${r.status}: ${truncate(r.text)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.text);
  } catch {
    return {
      target: "curator",
      ok: false,
      latency_ms: r.latency_ms,
      detail: `LLM: respuesta no-JSON: ${truncate(r.text)}`,
    };
  }
  // Algunos modelos (p. ej. con reasoning) devuelven `content` vacío y
  // todo en `reasoning_content` si max_tokens es chico. Para verificar
  // endpoint/modelo/auth alcanza con un `message` válido.
  const message = (
    parsed as {
      choices?: {
        message?: { content?: unknown; reasoning_content?: unknown };
      }[];
    }
  ).choices?.[0]?.message;
  if (!message || typeof message !== "object") {
    return {
      target: "curator",
      ok: false,
      latency_ms: r.latency_ms,
      detail:
        "LLM: JSON sin choices[0].message (¿modelo o endpoint equivocado?)",
    };
  }
  const shown =
    typeof message.content === "string" && message.content.trim()
      ? message.content
      : typeof message.reasoning_content === "string" &&
          message.reasoning_content.trim()
        ? "(solo reasoning)"
        : "(vacío)";
  return {
    target: "curator",
    ok: true,
    latency_ms: r.latency_ms,
    detail: `LLM OK en ${r.latency_ms} ms (${cfg.model}): ${truncate(shown, 60)}`,
  };
}

export interface DecisionProbeConfig {
  url: string;
  provider: string;
  model?: string;
  apiKey?: string;
}

/**
 * Probe del decision provider: usa el MISMO adaptador que la curaduría
 * (`createDecisionProvider`: TypeSafe para `jev`/`typesafe`, legacy para
 * otros ids) con una pregunta trivial. Así verifica contrato real,
 * modelo y auth.
 */
export async function probeDecision(
  cfg: DecisionProbeConfig,
): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const d = await createDecisionProvider({
      provider: cfg.provider,
      url: cfg.url,
      model: cfg.model,
      apiKey: cfg.apiKey,
    }).decide({
      kind: "duplicate",
      a: "El cielo es azul.",
      b: "El cielo es azul.",
    });
    return {
      target: "decision",
      ok: true,
      latency_ms: Date.now() - started,
      detail:
        `Decision provider OK en ${Date.now() - started} ms (${cfg.provider}` +
        `${cfg.model ? `/${cfg.model}` : ""}): ` +
        `yes=${d.yes} confidence=${d.confidence.toFixed(2)}` +
        `${d.action ? ` action=${d.action}` : ""}`,
    };
  } catch (err) {
    return {
      target: "decision",
      ok: false,
      latency_ms: Date.now() - started,
      detail: `Decision provider: ${truncate(err instanceof Error ? err.message : String(err))}`,
    };
  }
}


/** URL de listado de modelos derivada de la URL de chat. */
export function modelsUrl(raw: string): string {
  const chat = chatCompletionsUrl(raw);
  try {
    const u = new URL(chat);
    if (/\/chat\/completions$/.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/chat\/completions$/, "/models");
      return u.toString();
    }
  } catch {
    // cae al fallback
  }
  try {
    const u = new URL(raw);
    u.pathname = "/v1/models";
    return u.toString();
  } catch {
    return raw;
  }
}

export interface ModelsResult {
  ok: boolean;
  models: string[];
  latency_ms: number;
  detail: string;
}

/**
 * Lista los modelos del endpoint (OpenAI `GET /v1/models`). Soporta el
 * shape OpenAI (`{data:[{id}]}`) y variantes (`{models:[{name}|"id"]}`).
 * No persiste nada.
 */
export async function listModels(cfg: {
  url: string;
  apiKey?: string;
}): Promise<ModelsResult> {
  const url = modelsUrl(cfg.url);
  const started = Date.now();
  const key = cfg.apiKey?.trim();
  let res: Response;
  try {
    res = await fetch(url, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `No se pudo consultar ${url}: ${truncate(err instanceof Error ? err.message : String(err))}`,
    };
  }
  const text = await res.text();
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `HTTP ${res.status} al listar modelos (${url}): ${truncate(text)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `Respuesta no-JSON al listar modelos: ${truncate(text)}`,
    };
  }
  const raw = parsed as {
    data?: { id?: unknown }[];
    models?: (string | { name?: unknown; id?: unknown })[];
  };
  const ids = new Set<string>();
  for (const m of raw.data ?? []) {
    if (typeof m?.id === "string" && m.id.trim()) ids.add(m.id.trim());
  }
  for (const m of raw.models ?? []) {
    if (typeof m === "string") {
      if (m.trim()) ids.add(m.trim());
      continue;
    }
    if (m && typeof m.name === "string" && m.name.trim()) ids.add(m.name.trim());
    else if (m && typeof m.id === "string" && m.id.trim()) ids.add(m.id.trim());
  }
  const models = [...ids].sort((a, b) => a.localeCompare(b));
  if (models.length === 0) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `El endpoint no devolvió modelos en ${url}`,
    };
  }
  return {
    ok: true,
    models,
    latency_ms: Date.now() - started,
    detail: `${models.length} modelo(s) en ${Date.now() - started} ms`,
  };
}
