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
  systemOneUrl,
} from "../curator/providers.js";
import { readCapped } from "../http/read-capped.js";
import { lookup } from "node:dns/promises";

// Re-export para consumidores existentes (tests): el helper vive en un
// módulo neutro para que `curator/providers.ts` lo use sin ciclo.
export { readCapped };

export interface ProbeResult {
  target: "curator" | "decision";
  ok: boolean;
  latency_ms: number;
  /** Texto para el flash de la UI (sin secretos). */
  detail: string;
}

const PROBE_TIMEOUT_MS = 15_000;
const DETAIL_MAX = 300;

// ---------------------------------------------------------------------------
// Guard SSRF (P1-2): los probes hacen fetch a una URL que escribe el usuario.
// Sin esto, una URL arbitraria permitía exfiltrar la key guardada (Bearer)
// y escancar rangos internos (metadata 169.254.169.254, CGNAT, link-local).
// ---------------------------------------------------------------------------

function isIPv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function ipv4Bytes(host: string): number[] | null {
  const parts = host.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return parts;
}

/** `cidr` en notación "a.b.c.d/prefijo"; compara los primeros `prefijo` bits. */
function inCidr(bytes: number[], cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const net = ipv4Bytes(base);
  if (!net) return false;
  for (let i = 0; i < 4; i++) {
    const nBits = Math.min(8, Math.max(0, bits - i * 8));
    if (nBits === 0) break;
    const mask = (0xff << (8 - nBits)) & 0xff;
    if ((bytes[i]! & mask) !== (net[i]! & mask)) return false;
  }
  return true;
}

/** Rangos SIEMPRE bloqueados (metadata / link-local / CGNAT). */
function isBlockedIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  if (!bytes) return false;
  return (
    inCidr(bytes, "169.254.0.0/16") || // AWS/GCP/Azure metadata
    host === "100.100.100.200" || // metadata Alibaba
    inCidr(bytes, "100.64.0.0/10") // CGNAT (RFC 6598)
  );
}

function isLoopbackIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  return bytes ? inCidr(bytes, "127.0.0.0/8") : false;
}

function isPrivateIPv4(host: string): boolean {
  const bytes = ipv4Bytes(host);
  if (!bytes) return false;
  return (
    inCidr(bytes, "10.0.0.0/8") ||
    inCidr(bytes, "172.16.0.0/12") ||
    inCidr(bytes, "192.168.0.0/16")
  );
}

/**
 * IPv6 IPv4-mapeada → la v4 subyacente en forma dotted, o null si no lo es.
 * Acepta las dos formas que produce el parser (`::ffff:169.254.169.254`
 * y la normalizada `::ffff:a9fe:a9fe`). R4: la allowlist debe poder
 * matchear la v4 subyacente (el operador escribe "10.0.0.5", no
 * "::ffff:a00:5").
 */
function mappedIPv4Dotted(ip: string): string | null {
  const m = /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(
    ip,
  );
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16);
  const lo = parseInt(m[3]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Valida el destino de un probe ANTES del fetch. Lanza si el destino no es
 * http(s), es metadata/link-local/CGNAT (SIEMPRE bloqueado, la allowlist no
 * lo habilita), o es privado sin estar en `allowedHosts` (p. ej. un LLM
 * legítimo en 10.x que el operador agregó a `server.probe_allowed_hosts`).
 *
 * Riesgo residual documentado (review P1-2): entre esta validación y el
 * `fetch` hay una ventana TOCTOU — un DNS controlado por el atacante
 * podría resolver a una IP pública en el check y a metadata en el fetch.
 * Mitigarlo del todo requeriría pinear la IP validada (custom lookup en
 * el agente de undici); se acepta el riesgo porque el guard ya corre
 * sobre el destino final y la key guardada solo viaja a la URL guardada.
 */
export async function assertProbeUrl(
  raw: string,
  allowedHosts: string[] = [],
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`URL inválida para probe: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `protocolo no permitido para probe: ${parsed.protocol}// (solo http/https)`,
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const hostNoPort = parsed.host.replace(/:\d+$/, "").toLowerCase();
  const allowed = new Set(
    allowedHosts.map((h) => h.trim().toLowerCase().replace(/^\[|\]$/g, "")),
  );
  // La allowlist SOLO habilita rangos privados; los bloqueados (metadata,
  // link-local, CGNAT) ganan siempre, incluso si el operador los lista.
  // R4: una IPv4-mapeada también matchea por su forma dotted
  // (`[::ffff:10.0.0.5]` con allowlist ["10.0.0.5"]).
  const mappedHost = mappedIPv4Dotted(host);
  const hostAllowed =
    allowed.has(host) ||
    allowed.has(hostNoPort) ||
    (mappedHost !== null && allowed.has(mappedHost));

  const checkIp = (ip: string, puedePrivado: boolean): void => {
    if (ip.includes(":")) {
      // IPv6: IPv4-mapeada → validar la v4 subyacente.
      const v4 = mappedIPv4Dotted(ip);
      if (v4) {
        checkIp(v4, puedePrivado);
        return;
      }
      if (ip === "::1") return; // loopback
      if (/^fe[89ab]/.test(ip)) {
        // fe80::/10 link-local
        throw new Error(`destino de probe bloqueado (link-local): ${ip}`);
      }
      if (ip === "fd00:ec2::254") {
        throw new Error(`destino de probe bloqueado (metadata AWS): ${ip}`);
      }
      // fc00::/7 (ULA) y fec0::/10 (site-local, obsoleto): reservados,
      // cuentan como privados → allowlistables, nunca bloqueados por
      // metadata. fd00:ec2::254 (metadata AWS vía ULA) ya se rechazó arriba.
      const first = parseInt(ip.split(":")[0] ?? "", 16);
      if (Number.isFinite(first)) {
        const ula = (first & 0xfe00) === 0xfc00;
        const siteLocal = (first & 0xffc0) === 0xfec0;
        if ((ula || siteLocal) && !puedePrivado) {
          throw new Error(
            `destino de probe privado sin allowlist (IPv6): ${ip} ` +
              "(si es un LLM legítimo, agregar el host a server.probe_allowed_hosts)",
          );
        }
      }
      return;
    }
    if (isBlockedIPv4(ip)) {
      throw new Error(`destino de probe bloqueado (metadata/CGNAT): ${ip}`);
    }
    if (isLoopbackIPv4(ip)) return;
    if (isPrivateIPv4(ip) && !puedePrivado) {
      throw new Error(
        `destino de probe privado sin allowlist: ${ip} ` +
          "(si es un LLM legítimo, agregar el host a server.probe_allowed_hosts)",
      );
    }
  };

  if (isIPv4(host) || host.includes(":")) {
    checkIp(host, hostAllowed);
    return;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return;
  // Hostname: resolver y validar cada IP (evita DNS rebinding a metadata).
  // La allowlist por nombre habilita privados, pero nunca lo bloqueados.
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error(`no se pudo resolver el destino de probe: ${host}`);
  }
  for (const a of addresses) {
    // R4: una IP resuelta IPv4-mapeada también matchea por su forma dotted.
    const v4 = mappedIPv4Dotted(a.address);
    checkIp(a.address, hostAllowed || (v4 !== null && allowed.has(v4)));
  }
}

/**
 * R7 (defensa en profundidad): true si `host` es una IP literal (o IPv4
 * mapeada) en un rango SIEMPRE bloqueado para probes (metadata,
 * link-local, CGNAT). La allowlist nunca lo habilita; validarlo temprano
 * (config) da un error claro en vez de un rechazo en cada probe.
 * Solo literales: los hostnames que resuelven a rangos bloqueados los
 * atrapa `assertProbeUrl` en probe-time (la validación de config no
 * resuelve DNS).
 */
export function isBlockedProbeHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = mappedIPv4Dotted(h);
  if (v4) return isBlockedIPv4(v4);
  if (h.includes(":")) {
    if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link-local
    if (h === "fd00:ec2::254") return true; // metadata AWS
    return false;
  }
  return isBlockedIPv4(h);
}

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
  allowedHosts: string[] = [],
): Promise<CallResult> {
  const started = Date.now();
  const key = apiKey?.trim();
  try {
    await assertProbeUrl(url, allowedHosts);
  } catch (err) {
    return {
      latency_ms: Date.now() - started,
      status: 0,
      text: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      // No seguir redirects: un 302 a metadata es un ataque, no un destino.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        latency_ms: Date.now() - started,
        status: res.status,
        text: `HTTP ${res.status} no seguido (redirect rechazado)`,
      };
    }
    const text = await readCapped(res);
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
  allowedHosts?: string[];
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
    cfg.allowedHosts ?? [],
  );
  if (r.status === 0) {
    // Nit del review P1-2: un rechazo del guard no es "LLM inalcanzable"
    // (nunca se llegó a conectar); se distingue por el mensaje.
    const rejected = /^(destino de probe|protocolo no permitido|no se pudo resolver|URL inválida)/.test(
      r.text,
    );
    return {
      target: "curator",
      ok: false,
      latency_ms: r.latency_ms,
      detail: rejected
        ? `Destino rechazado: ${truncate(r.text)}`
        : `LLM inalcanzable: ${truncate(r.text)}`,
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
  /** Hosts permitidos para privados (P1-2/B2); metadata nunca se permite. */
  allowedHosts?: string[];
}

/**
 * Probe del decision provider: usa el MISMO adaptador que la curaduría
 * (`createDecisionProvider`: TypeSafe para `jev`/`typesafe`, legacy para
 * otros ids) con una pregunta trivial. Así verifica contrato real,
 * modelo y auth.
 *
 * P1-2/B2: el destino pasa por `assertProbeUrl` ANTES de construir el
 * provider (si no, el `postJson` de `curator/providers.ts` sería SSRF
 * pleno: URL arbitraria + key + body de respuesta a la flash). El request
 * del probe tampoco sigue redirects y captea el body.
 */
export async function probeDecision(
  cfg: DecisionProbeConfig,
): Promise<ProbeResult> {
  const started = Date.now();
  // El endpoint real que va a tocar el provider: TypeSafe normaliza con
  // `systemOneUrl`; el legacy usa la URL tal cual.
  const provider = cfg.provider.trim().toLowerCase();
  const endpoint =
    provider === "jev" || provider === "typesafe" || provider === "systemone"
      ? systemOneUrl(cfg.url)
      : cfg.url;
  try {
    await assertProbeUrl(endpoint, cfg.allowedHosts ?? []);
  } catch (err) {
    return {
      target: "decision",
      ok: false,
      latency_ms: 0,
      detail: `Destino rechazado: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const d = await createDecisionProvider({
      provider: cfg.provider,
      url: cfg.url,
      model: cfg.model,
      apiKey: cfg.apiKey,
    }).decide(
      {
        kind: "duplicate",
        a: "El cielo es azul.",
        b: "El cielo es azul.",
      },
      {
        redirect: "manual",
        maxBytes: 8192,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
    );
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
  allowedHosts?: string[];
}): Promise<ModelsResult> {
  const url = modelsUrl(cfg.url);
  const started = Date.now();
  const key = cfg.apiKey?.trim();
  try {
    await assertProbeUrl(url, cfg.allowedHosts ?? []);
  } catch (err) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `Destino rechazado: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let res: Response;
  try {
    res = await fetch(url, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch (err) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `No se pudo consultar ${url}: ${truncate(err instanceof Error ? err.message : String(err))}`,
    };
  }
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      models: [],
      latency_ms: Date.now() - started,
      detail: `HTTP ${res.status} no seguido (redirect rechazado) al listar modelos (${url})`,
    };
  }
  const text = await readCapped(res);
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
