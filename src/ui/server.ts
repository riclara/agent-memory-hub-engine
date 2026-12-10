// Servidor de la UI MD (solo lectura, D11). App Hono con las 9 rutas
// bajo /ui (ui-spec.md). Auth bearer/cookie/query si `server.token`
// (D2: comparte proceso y config `server` con el MCP server, H8).
//
// Todas las lecturas pasan por MemoryService (única vía de acceso →
// validaciones y mapeo de errores por `guard`). Errores ToolError se
// renderizan como página amigable con el status del contrato.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context, type Next } from "hono";
import { ToolError } from "../memory/errors.js";
import type { MemoryService } from "../memory/service.js";
import type { SettingsService } from "../settings/service.js";
import type { IngestPlan } from "../ingest/index.js";
import type { McpStats } from "../mcp/server.js";
import { archiveDir as resolveArchiveDir } from "../memory/archive.js";
// Estado del mutex de corrida: la UI no encola una segunda corrida.
import { curatorEnCurso, cancelCuratorRun } from "../curator/pipeline.js";
import { REVIEW_STATUSES, type ReviewActionType } from "../memory/types.js";
import { errorPage, loginPage, parseCookie } from "./render.js";
import {
  estadoView,
  homeView,
  profileView,
  rawDetailView,
  recordDetailView,
  recordsListView,
  reviewView,
  searchView,
  settingsView,
  ultimaCorridaBlock,
  CONFIG_TABS,
  type ConfigTab,
  trackDetailView,
  tracksListView,
  type RecordsFilters,
  type SearchFilters,
  type SettingsFormValues,
} from "./views.js";

export interface UiAppOptions {
  /** `server.token`: si está presente, /ui lo exige (bearer/cookie/?token=). */
  token: string | null;
  /**
   * Allowlists de Host/Origin contra DNS rebinding (P1 review H8). Opt-in:
   * solo se chequean si se Proveen. El CLI las deriva del bind resuelto
   * (`bindAllowlists`). Vacías/ausentes = sin chequeo (tests de H7).
   */
  allowedHosts?: string[];
  allowedOrigins?: string[];
  /**
   * Configuración editable (H9). Si se provee, se registra `/ui/config`
   * (modelos del curador + schedule). Sin él, la UI queda como v1
   * (solo lectura) y `/ui/config` responde 404.
   */
  settings?: SettingsService;
  /**
   * Datos del dashboard `/ui/estado` (puesta en marcha). Opcional: sin esto
   * la ruta no existe y la UI queda como antes (los tests de H9 no cambian).
   */
  estado?: EstadoDeps;
  /**
   * Lanzador de corrida del curador (`/ui/config` → Horario). Corre en
   * SEGUNDO PLANO: una corrida tarda minutos y no puede colgar el request.
   * Sin esto, el botón no existe.
   */
  /**
   * `start()` prepara la corrida (lee config, arma deps) y devuelve la promesa
   * que la ejecuta. Separar preparación de ejecución permite responder un
   * error REAL (p. ej. curador sin URL) en vez de decir "lanzada" y fallar en
   * silencio en background.
   */
  curator?: { start: () => Promise<{ done: Promise<unknown> }> };
  /**
   * `GET /health`: chequeo barato para `ExecStartPost` y monitores externos
   * (docs/produccion.md §4). Sin esto la ruta no existe.
   */
  health?: HealthDeps;
  /** Data dir y (opcional) override del archivo de raws: habilita «Recuperar». */
  dataDir?: string;
  archiveDir?: string | null;
}

/**
 * Lo que el dashboard necesita para el onboarding. `plan` es una función
 * porque medir transcripts cuesta segundos: se ejecuta solo si el usuario
 * lo pide (`?scan=1`), nunca al abrir la página.
 */
export interface HealthDeps {
  version: string;
  /** `Date.now()` del arranque del proceso (uptime). */
  startedAt: number;
  /** `SELECT 1` contra la base. Debe ser barato: lo llama un monitor. */
  ping: () => Promise<boolean>;
  /** Sesiones MCP activas / si alguna vez se conectó un cliente. */
  mcpStats?: () => McpStats;
}

export interface EstadoDeps {
  dataDir: string;
  version: string;
  bind: { host: string; port: number; hasToken: boolean };
  model: { id: string; cached: boolean };
  migrationsApplied: number;
  mcpStats: () => McpStats;
  plan: () => Promise<IngestPlan>;
  /** Estado real de la ingesta (raws ingeridos, última pasada). */
  ingestStats?: () => Promise<{ turns: number; lastAt: Date | null }>;
  /** Ejecuta la ingesta (escribe). Sin esto, el paso 5 queda informativo. */
  ingest?: (opts: { dryRun: boolean }) => Promise<{
    files: number;
    turns: number;
    ingested: number;
    duplicates: number;
    redacted: number;
    errors: number;
    dryRun: boolean;
  }>;
}

const TOKEN_COOKIE = "amh_token";
const RECORD_TYPES = ["fact", "event", "instruction", "preference", "decision", "link"];
const RECORD_STATES = ["learning", "backed", "verified", "disputed", "debunked"];

/**
 * Encabezados de endurecimiento (P2 review H7). La app no emite JS
 * (default-src 'none'); el CSS va embebido (style-src 'unsafe-inline');
 * las imágenes solo same-origin/data → el contenido MD no puede generar
 * requests remotos (offline estricto). Anti-sniffing y anti-frame.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  // P2-4: HTML server-rendered con token CSRF embebido; nada debe ser
  // cacheable (token viejo / CSRF cacheado).
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
};

function statusForCode(code: string): 400 | 404 | 409 | 500 {
  if (code === "not_found") return 404;
  if (code === "validation") return 400;
  // Otra corrida en vuelo: conflicto, no error del servidor.
  if (code === "curator_busy") return 409;
  return 500;
}

/** ¿El Origin apunta a loopback? (cualquier puerto; http o https) */
function isLoopbackOrigin(url: URL): boolean {
  const h = url.hostname.toLowerCase();
  // `*.localhost` está reservado y resuelve a loopback por especificación.
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "[::1]") return true;
  return /^127(\.\d{1,3}){3}$/.test(h);
}

/** Renderiza el HTML de fn, o una página de error amigable. */
async function renderPage(
  c: Context,
  fn: () => Promise<string>,
): Promise<Response> {
  try {
    return c.html(await fn());
  } catch (err) {
    if (err instanceof ToolError) {
      return c.html(errorPage(err.code, err.message), statusForCode(err.code));
    }
    const msg = err instanceof Error ? err.message : String(err);
    return c.html(errorPage("internal", msg), 500);
  }
}

/**
 * ¿La petición viene de htmx? (D15 fase 2). Con este header el servidor
 * responde SOLO el fragmento actualizable (#review-main, #records-main,
 * #search-main) en vez de la página completa. Sin él, todo funciona
 * igual que antes (degradación elegante sin JS).
 */
const isHx = (c: Context): boolean => c.req.header("HX-Request") === "true";

/**
 * Auth (ui-spec.md §Auth): sin token → libre (bind 127.0.0.1, D2). Con
 * token → header `Authorization: Bearer`, cookie HttpOnly, o `?token=`
 * (que se recuerda en cookie al entrar).
 */
function makeAuth(token: string | null) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    if (!token) return next();
    // El esquema del header es case-insensitive (RFC 9110); el valor del
    // token se compara exacto (P2 review H7: aceptar `bearer` también).
    const auth = c.req.header("Authorization");
    const m = auth ? /^bearer\s+(.+)$/i.exec(auth) : null;
    if (m && m[1] === token) return next();
    const cookie = parseCookie(c.req.header("Cookie"));
    if (cookie[TOKEN_COOKIE] === token) return next();
    const qtoken = c.req.query("token");
    if (qtoken === token) {
      // Nota: la cookie no lleva `Secure` porque la UI corre sobre HTTP
      // local (bind loopback sin token, o LAN con token). Bajo HTTPS
      // convendría agregar `Secure; SameSite=Strict` (deuda documentada).
      c.header(
        "Set-Cookie",
        `${TOKEN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict`,
      );
      return next();
    }
    return c.html(loginPage(), 401);
  };
}

function clampInt(
  raw: string | undefined,
  def: number,
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return def;
  return n;
}

/** Parámetro de ruta obligatorio (el patrón `:id` lo garantiza). */
function reqParam(c: Context, name: string): string {
  const v = c.req.param(name);
  if (!v) {
    throw new ToolError("validation", `falta el parámetro de ruta: ${name}`);
  }
  return v;
}

/** Cuerpo de formulario (solo campos de texto; los File se ignoran). */
async function readForm(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * Valores del formulario de embeddings para re-renderizar sin guardar.
 * El form pide el intervalo en MINUTOS y la config lo guarda en ms: el draft
 * conserva lo que el usuario tipeó para no devolverle un número distinto.
 */
function embeddingDraft(
  b: Record<string, string | undefined>,
  provider: "local" | "http",
): {
  provider: string;
  url: string;
  timeout_ms: string;
  model_id: string;
  vectorize_batch: string;
  vectorize_interval_ms: string;
  fallback_local: boolean;
} {
  return {
    provider,
    url: b.url ?? "",
    timeout_ms: b.timeout_ms ?? "",
    model_id: b.model_id ?? "",
    vectorize_batch: b.vectorize_batch ?? "",
    vectorize_interval_ms: b.vectorize_interval_ms ?? "",
    fallback_local: b.fallback_local === "1",
  };
}

const SAVED_MESSAGES: Record<string, string> = {
  curator: "Modelos del curador guardados.",
  decision: "Decision provider guardado.",
  schedule: "Horario del curador guardado. Aplica en el próximo tick (≤30 s).",
  ingest: "Ingesta y retención guardadas.",
  curate: "Corrida lanzada: corre en segundo plano. El estado aparece en «Última corrida».",
  curate_cancelled:
    "Corrida detenida: el job queda «cancelled». Los lotes ya commiteados conservan su watermark (reintentable).",
  curate_no_running: "No había ninguna corrida en curso que detener.",
  embedding:
    "Embeddings guardados. Cambiar dónde se calculan no requiere reindexar; para cambiar de modelo usá `amh reindex` con el hub parado.",
  search:
    "Búsqueda guardada. El rerank aplica en la próxima búsqueda (el modelo se descarga la primera vez).",
};

/**
 * Construye la app Hono con las 9 rutas de /ui. `service` provee todas
 * las lecturas; `opts.token` activa la auth si está definido.
 */
export function createUiApp(
  service: MemoryService,
  opts: UiAppOptions,
): Hono {
  const app = new Hono();
  // Defensa en profundidad (residual #1): la API pública normaliza el
  // token igual que resolveUiBind (""/espacios → null = sin auth), no solo
  // el CLI. El bind loopback sin token lo garante resolveUiBind (D2).
  const auth = makeAuth(opts.token?.trim() || null);
  // Token CSRF de esta instancia (H9-fix): se embebe como hidden en los
  // formularios de /ui/config y se compara en los POST. Es la única
  // protección de escritura cuando el navegador manda `Origin: null`
  // (iframe sandbox/webview) o cuando un proxy reescribe el Origin.
  const csrfToken = randomBytes(32).toString("base64url");
  const validCsrf = (value: string | undefined): boolean => {
    if (!value) return false;
    const got = Buffer.from(value);
    const want = Buffer.from(csrfToken);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  // Encabezados de seguridad en todas las respuestas (incl. errores).
  app.use("*", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
  });

  // htmx vendorizado (D15 fase 2): mismo origen, sin CDN (offline-safe).
  // Whitelist fija: solo se sirven los archivos que el layout referencia.
  const STATIC_FILES: Record<string, { file: string; type: string }> = {
    "/ui/static/htmx.js": { file: "htmx.js", type: "application/javascript; charset=utf-8" },
    "/ui/static/logo.svg": { file: "logo.svg", type: "image/svg+xml" },
  };
  const staticCaches = new Map<string, string>();
  for (const [route, spec] of Object.entries(STATIC_FILES)) {
    app.get(route, (c) => {
      let body = staticCaches.get(route);
      if (body === undefined) {
        const file = path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          "static",
          spec.file,
        );
        body = readFileSync(file, "utf8");
        staticCaches.set(route, body);
      }
      return c.body(body, 200, {
        "Content-Type": spec.type,
        "Cache-Control": "public, max-age=86400",
      });
    });
  }

  // Protección contra DNS rebinding (P1 review H8): valida Host/Origin
  // contra las allowlists del bind resuelto. Opt-in — si no se proveen
  // allowlists no se chequea (los tests de H7 llaman createUiApp sin ellas).
  // Las requests sin Origin (clientes no-browser) pasan; el rebinding se
  // detecta por el Host.
  //
  // H9-fix: un `Origin` cuyo authority coincide con el `Host` ya validado
  // es same-origin y se acepta (cubre `https` de un proxy local). Para
  // proxies que reescriben el `Host`, el operador declara
  // `server.allowed_origins` (se suma a la allowlist al arrancar).
  if (opts.allowedHosts !== undefined || opts.allowedOrigins !== undefined) {
    const allowedHosts = opts.allowedHosts ?? [];
    const allowedOrigins = new Set(
      (opts.allowedOrigins ?? []).map((o) => o.trim().replace(/\/$/, "")),
    );
    const originAllowed = (
      origin: string,
      host: string | undefined,
    ): boolean => {
      if (allowedOrigins.has(origin.trim().replace(/\/$/, ""))) return true;
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        return false;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      // Same-origin: el Host ya pasó la allowlist (arriba).
      if (allowedHosts.length > 0 && host !== undefined) {
        if (parsed.host === host) return true;
        if (allowedHosts.includes(parsed.host)) return true;
      }
      // H9-fix: loopback con cualquier puerto/esquema. Un hub local puede
      // servirse a través de un túnel o proxy local (SSH -L, port-forward
      // del IDE, Orca, etc.) y el Origin legítimo sigue siendo loopback.
      // El vector de DNS rebinding usa un DOMINIO atacante, no loopback.
      return isLoopbackOrigin(parsed);
    };

    app.use("*", async (c, next) => {
      const host = c.req.header("Host");
      if (
        allowedHosts.length > 0 &&
        (host === undefined || !allowedHosts.includes(host))
      ) {
        console.warn(
          `[amh] UI: Host no permitido (${host ?? "(ausente)"}); permitidos: ${allowedHosts.join(", ")}`,
        );
        return c.text(
          `Forbidden: Host no permitido (${host ?? "ausente"}). ` +
            `Permitidos: ${allowedHosts.join(", ")}`,
          403,
        );
      }
      const origin = c.req.header("Origin");
      // `Origin: null` es un ORIGEN OPACO (iframe sandbox, webview, `file://`,
      // algunas extensiones): no se puede validar contra la allowlist, así que
      // se trata igual que "sin Origin" —caso que ya se permite para clientes
      // no-browser—. Por qué es seguro:
      //   1. el Host ya se validó arriba: la protección contra DNS rebinding
      //      (lo que este middleware existe para frenar) sigue en pie;
      //   2. leer el HTML de otro origen está bloqueado por SOP;
      //   3. TODAS las escrituras de la UI exigen el token CSRF embebido en
      //      ese HTML, que un sitio ajeno no puede leer.
      // Ojo: un Origin REAL distinto del permitido sigue rechazándose; los
      // navegadores mandan un Origin concreto en requests cross-origin
      // normales (solo los contextos opacos mandan `null`).
      const opaqueOrigin = origin === "null";
      if (
        !opaqueOrigin &&
        allowedOrigins.size > 0 &&
        origin !== undefined &&
        !originAllowed(origin, host)
      ) {
        console.warn(
          `[amh] UI: Origin no permitido (${origin}); ` +
            `Host: ${host ?? "(ausente)"}. Si entrás por un proxy/hostname, ` +
            `agregá el Origin a config.server.allowed_origins.`,
        );
        return c.text(
          `Forbidden: Origin no permitido (${origin}). Host recibido: ${host ?? "ausente"}. ` +
            `Si entrás por un proxy, hostname o TLS propio, agregá ese Origin a ` +
            `config.server.allowed_origins y reiniciá el hub.`,
          403,
        );
      }
      await next();
    });
  }

  // 0. Health (docs/produccion.md §4): sin token a propósito — un monitor
  // externo y `ExecStartPost` no tienen cómo autenticarse — pero SÍ pasa por
  // el middleware de Host/Origin de arriba (rebinding) y responde solo
  // booleanos + versión: nada del contenido de la memoria.
  if (opts.health) {
    const health = opts.health;
    app.get("/health", async (c) => {
      const dbOk = await Promise.resolve(health.ping()).catch(() => false);
      const mcp = health.mcpStats?.();
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          ok: dbOk,
          status: dbOk ? "ok" : "degraded",
          version: health.version,
          uptime_s: Math.round((Date.now() - health.startedAt) / 1000),
          db: dbOk ? "ok" : "error",
          mcp: {
            ever_connected: mcp?.everConnected ?? false,
            active_sessions: mcp?.activeSessions ?? 0,
          },
        },
        dbOk ? 200 : 503,
      );
    });
  }

  // 1. Inicio (D13: badge de revisión + profile + tracks + recientes).
  app.get("/ui", auth, (c) =>
    renderPage(c, async () => {
      const queue = await service.reviewQueue({ estado: "pending", limite: 5 });
      let profile: {
        version: number;
        contenido: string;
        actualizadoEn: Date;
      } | null = null;
      try {
        const r = await service.read({ destino: "profile" });
        if (r.destino === "profile") {
          profile = {
            version: r.version,
            contenido: r.contenido,
            actualizadoEn: r.actualizadoEn,
          };
        }
      } catch (err) {
        // Profile aún no existe: la portada lo indica, no es error.
        if (!(err instanceof ToolError) || err.code !== "not_found") throw err;
      }
      const { tracks } = await service.listTracks();
      const recent = await service.listRecords({ limite: 10 });
      return homeView({
        pendientesTotal: queue.pendientes_total,
        reviewItems: queue.items,
        profile,
        tracks,
        recent,
        // Solo si el dashboard de estado existe: si no, el banner del home
        // apuntaría a un 404.
        stats: opts.estado ? await service.stats() : undefined,
      });
    }),
  );

  // 2. Lista de records (filtros por querystring, sin JS).
  app.get("/ui/records", auth, (c) =>
    renderPage(c, async () => {
      const tipo = c.req.query("tipo") ?? "";
      const f: RecordsFilters = {
        tipo: RECORD_TYPES.includes(tipo) ? tipo : "",
        // Valores de estado inválidos se ignoran (UX tolerante) en vez de
        // propagar un 400 del servicio (P2 review H7).
        estado: (c.req.queries("estado") ?? []).filter((e) =>
          RECORD_STATES.includes(e),
        ),
        q: c.req.query("q") ?? "",
        orden: c.req.query("orden") === "creado" ? "creado" : "actualizado",
        limite: clampInt(c.req.query("limite"), 50, 1, 200),
      };
      const records = await service.listRecords({
        tipos: f.tipo ? [f.tipo] : undefined,
        estados: f.estado.length > 0 ? f.estado : undefined,
        q: f.q || undefined,
        orden: f.orden,
        limite: f.limite,
      });
      // htmx (D15 fase 2): solo el fragmento #records-main.
      return isHx(c)
        ? recordsListView(records, f, { fragment: true })
        : recordsListView(records, f);
    }),
  );

  // 3. Record completo (MD + provenance + relaciones + historial).
  /** Render del detalle (lo comparten GET y los POST de acciones). */
  const renderRecord = async (
    id: string,
    flash?: { ok?: string; errors?: string[] },
    status: 200 | 400 | 404 | 409 = 200,
  ): Promise<{ html: string; status: 200 | 400 | 404 | 409 }> => {
    const detail = await service.get(id);
    const tracks = await service.getTracksForRecord(id);
    const feedback = await service.getRecentFeedback(id, 5);
    return {
      status,
      html: recordDetailView(detail, tracks, feedback, {
        csrf: csrfToken,
        ...(flash === undefined ? {} : { flash }),
      }),
    };
  };

  app.get("/ui/records/:id", auth, (c) =>
    renderPage(c, async () => {
      const { html } = await renderRecord(reqParam(c, "id"));
      return html;
    }),
  );

  /** Error de escritura → status del contrato + flash en la misma página. */
  const recordWriteError = async (
    id: string,
    err: unknown,
  ): Promise<Response> => {
    const message = err instanceof ToolError ? err.message : String(err);
    const code = err instanceof ToolError ? err.code : "internal";
    const status =
      code === "not_found" ? 404 : code === "validation" ? 400 : 409;
    const out = await renderRecord(
      id,
      { errors: [message] },
      status as 400 | 404 | 409,
    );
    return new Response(out.html, {
      status: out.status,
      headers: { "content-type": "text/html; charset=UTF-8" },
    });
  };

  // Editar contenido/metadatos (`update_record`). Re-vectoriza si cambia el
  // texto: la búsqueda semántica queda al día.
  app.post("/ui/records/:id/edit", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text("Forbidden: token CSRF inválido o ausente.", 403);
    }
    const id = reqParam(c, "id");
    const keywords =
      typeof body.keywords === "string"
        ? body.keywords
            .split(",")
            .map((k) => k.trim())
            .filter((k) => k.length > 0)
        : undefined;
    try {
      await service.updateRecord({
        id,
        texto: typeof body.texto === "string" ? body.texto : undefined,
        tipo: typeof body.tipo === "string" ? body.tipo : undefined,
        keywords,
      });
      const out = await renderRecord(id, { ok: "Record actualizado." });
      return c.html(out.html, out.status);
    } catch (err) {
      return recordWriteError(id, err);
    }
  });

  // Cambiar el estado con justificación (matriz D9). Cubre la REACTIVACIÓN
  // de un `debunked`, que el contrato exige justificar.
  app.post("/ui/records/:id/state", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text("Forbidden: token CSRF inválido o ausente.", 403);
    }
    const id = reqParam(c, "id");
    try {
      const r = await service.setState({
        id,
        estado: String(body.estado ?? ""),
        justificacion: String(body.justificacion ?? ""),
      });
      const out = await renderRecord(id, {
        ok: `Estado actualizado a ${r.estado} (transición auditada).`,
      });
      return c.html(out.html, out.status);
    } catch (err) {
      return recordWriteError(id, err);
    }
  });

  // 4. Raw entry (evidencia cruda + records que la citan).
  const archDir =
    opts.dataDir !== undefined
      ? resolveArchiveDir(opts.dataDir, opts.archiveDir ?? null)
      : null;

  app.get("/ui/raw/:id", auth, (c) =>
    renderPage(c, async () => {
      const { raw, citando } = await service.getRaw(reqParam(c, "id"));
      return rawDetailView(raw, citando, {
        csrf: csrfToken,
        canRestore: archDir !== null,
      });
    }),
  );

  // Repone el texto de un raw archivado. Corre DENTRO del hub (que es dueño
  // del data dir), así que no hace falta pararlo.
  app.post("/ui/raw/:id/restore", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text("CSRF inválido", 403);
    }
    if (archDir === null) return c.text("Archivo no configurado", 400);
    const id = reqParam(c, "id");
    await service.restoreArchivedRaw(id, archDir);
    const { raw, citando } = await service.getRaw(id);
    return c.html(
      rawDetailView(raw, citando, { csrf: csrfToken, canRestore: true }),
    );
  });

  // 5. Lista de topic tracks.
  app.get("/ui/tracks", auth, (c) =>
    renderPage(c, async () => {
      const { tracks } = await service.listTracks();
      return tracksListView(tracks);
    }),
  );

  // 6. Track: narrativa MD + evidencia.
  app.get("/ui/tracks/:id", auth, (c) =>
    renderPage(c, async () => {
      const r = await service.read({ destino: "track", id: c.req.param("id") });
      if (r.destino !== "track") {
        throw new ToolError("internal", "destino inesperado: se esperaba track");
      }
      return trackDetailView(r);
    }),
  );

  // 7. Profile renderizado.
  app.get("/ui/profile", auth, (c) =>
    renderPage(c, async () => {
      const r = await service.read({ destino: "profile" });
      if (r.destino !== "profile") {
        throw new ToolError("internal", "destino inesperado: se esperaba profile");
      }
      return profileView({
        version: r.version,
        contenido: r.contenido,
        actualizadoEn: r.actualizadoEn,
      });
    }),
  );

  // 8. Search híbrido (mismos resultados que la tool MCP `search`, D5).
  app.get("/ui/search", auth, (c) =>
    renderPage(c, async () => {
      const q = c.req.query("q") ?? "";
      const capaRaw = c.req.query("capa") ?? "records";
      const f: SearchFilters = {
        capa: (["records", "raw", "all"].includes(capaRaw)
          ? capaRaw
          : "records") as SearchFilters["capa"],
        tipos: (c.req.queries("tipo") ?? []).filter((t) => RECORD_TYPES.includes(t)),
        // Validar contra el enum antes de llamar al servicio: un
        // `?estado=basura` se ignora en vez de devolver 400 (P2 review H7).
        estados: (c.req.queries("estado") ?? []).filter((e) =>
          RECORD_STATES.includes(e),
        ),
        limite: clampInt(c.req.query("limite"), 10, 1, 50),
      };
      if (!q.trim()) {
        return isHx(c) ? searchView("", [], f, { fragment: true }) : searchView("", [], f);
      }
      const { hits } = await service.search({
        query: q,
        capa: f.capa,
        tipos: f.tipos.length > 0 ? f.tipos : undefined,
        estados: f.estados.length > 0 ? f.estados : undefined,
        limite: f.limite,
      });
      // htmx (D15 fase 2): solo el fragmento #search-main.
      return isHx(c)
        ? searchView(q, hits, f, { fragment: true })
        : searchView(q, hits, f);
    }),
  );

  // 9. Cola de revisión (D13). Solo lectura en v1.
  /** Render de la cola de revisión (lo comparten GET y POST). */
  const renderReview = async (
    estado: string,
    flash?: { ok?: string; errors?: string[] },
    status: 200 | 400 | 409 | 500 = 200,
    fragment = false,
  ): Promise<{ html: string; status: number }> => {
    const queue = await service.reviewQueue({ estado, limite: 100 });
    return {
      status,
      html: reviewView(queue.items, queue.pendientes_total, estado, {
        csrf: csrfToken,
        ...(flash === undefined ? {} : { flash }),
        ...(fragment ? { fragment: true } : {}),
      }),
    };
  };

  const estadoDeQuery = (raw: string | undefined): string =>
    // Un estado inválido se ignora (vuelve a `pending`) en vez de 400,
    // por consistencia con /ui/records y /ui/search (residual #3).
    REVIEW_STATUSES.includes((raw ?? "") as never) ? (raw as string) : "pending";

  app.get("/ui/review", auth, (c) =>
    renderPage(c, async () => {
      const estado = estadoDeQuery(c.req.query("estado"));
      const { html } = await renderReview(estado, undefined, 200, isHx(c));
      return html;
    }),
  );

  // Resolver un item desde el dashboard: es la superficie del humano (D13).
  // `accepted` ejecuta la acción sugerida en la MISMA transacción del
  // servicio (si falla, la resolución se revierte).
  app.post("/ui/review/:id/resolve", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text(
        "Forbidden: token CSRF inválido o ausente. Recargá /ui/review.",
        403,
      );
    }
    const id = reqParam(c, "id");
    const resolucion = String(body.resolucion ?? "");
    const nota = typeof body.nota === "string" ? body.nota : undefined;
    // htmx (D15 fase 2): fragmento + 200 siempre (el error viaja como
    // nota dentro del fragmento). Sin HX-Request: status del contrato.
    const frag = isHx(c);
    try {
      await service.resolveReview({ id, resolucion, nota });
      const { html } = await renderReview(
        "pending",
        {
          ok:
            resolucion === "accepted"
              ? "Aceptado: se aplicó la acción sugerida (queda auditado)."
              : "Descartado: el item queda en el histórico.",
        },
        200,
        frag,
      );
      return c.html(html);
    } catch (err) {
      const message =
        err instanceof ToolError ? err.message : String(err);
      const code = err instanceof ToolError ? err.code : "internal";
      const status = code === "not_found" ? 404 : code === "validation" ? 400 : 500;
      const { html } = await renderReview(
        "pending",
        { errors: [`No se pudo resolver: ${message}`] },
        status as 400 | 500,
        frag,
      );
      return c.html(html, frag ? 200 : (status as 400 | 500));
    }
  });

  // Aplicar una acción ELEGIDA por el humano en vez de la sugerida (p.ej.
  // "quedarme con el texto nuevo" en un duplicado). Cierra el item como
  // accepted; si la acción falla, la transacción revierte y sigue pendiente.
  app.post("/ui/review/:id/action", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text(
        "Forbidden: token CSRF inválido o ausente. Recargá /ui/review.",
        403,
      );
    }
    const id = reqParam(c, "id");
    const tipo = String(body.accion ?? "");
    const frag = isHx(c);
    try {
      const { resumen } = await service.applyReviewAction({
        itemId: id,
        accion: {
          tipo: tipo as ReviewActionType,
          ...(typeof body.record_id === "string" && body.record_id !== ""
            ? { record_id: body.record_id }
            : {}),
        },
        nota: typeof body.nota === "string" ? body.nota : undefined,
      });
      const { html } = await renderReview("pending", { ok: resumen }, 200, frag);
      return c.html(html);
    } catch (err) {
      const message = err instanceof ToolError ? err.message : String(err);
      const code = err instanceof ToolError ? err.code : "internal";
      const status = code === "not_found" ? 404 : code === "validation" ? 400 : 409;
      const { html } = await renderReview(
        "pending",
        { errors: [`No se pudo aplicar la acción: ${message}`] },
        status as 400 | 500,
        frag,
      );
      return c.html(html, frag ? 200 : (status as 400 | 409 | 500));
    }
  });

  // Resolver una CONTRADICCIÓN con una decisión de fondo (D13): el curador
  // no elige bando, lo hace el humano. Todo en una transacción con el cierre
  // del item; si falla (p.ej. matriz D9), revierte completo.
  app.post("/ui/review/:id/contradiction", auth, async (c) => {
    const body = await c.req.parseBody();
    if (!validCsrf(typeof body.csrf === "string" ? body.csrf : undefined)) {
      return c.text(
        "Forbidden: token CSRF inválido o ausente. Recargá /ui/review.",
        403,
      );
    }
    const id = reqParam(c, "id");
    const accion = String(body.accion ?? "");
    if (accion !== "keep" && accion !== "retire" && accion !== "both") {
      return c.text(`acción inválida: ${accion}`, 400);
    }
    const frag = isHx(c);
    try {
      const { resumen } = await service.resolveContradiction({
        itemId: id,
        accion,
        recordId: typeof body.record_id === "string" ? body.record_id : undefined,
        nota: typeof body.nota === "string" ? body.nota : undefined,
      });
      const { html } = await renderReview("pending", { ok: resumen }, 200, frag);
      return c.html(html);
    } catch (err) {
      const message = err instanceof ToolError ? err.message : String(err);
      const code = err instanceof ToolError ? err.code : "internal";
      const status =
        code === "not_found" ? 404 : code === "validation" ? 400 : 409;
      const { html } = await renderReview(
        "pending",
        { errors: [`No se pudo resolver la contradicción: ${message}`] },
        status as 400 | 500,
        frag,
      );
      return c.html(html, frag ? 200 : (status as 400 | 409 | 500));
    }
  });

  // 10. Configuración (H9): única superficie de escritura de la UI.
  // Modelos del curador + horario del schedule. Los POST validan con los
  // mismos validadores que `validateConfig` (por clave) y persisten en
  // `config`; el scheduler los re-lee solo.
  if (opts.settings) {
    const settings = opts.settings;

    // Drafts server-side para "Probar" / "Ver modelos" con una API key
    // recién tipeada: el formulario nunca re-renderiza la key, así que se
    // guarda en memoria (TTL 10 min) y viaja como id opaco (hidden). Al
    // guardar, el handler recupera la key del draft. Nunca se serializa.
    const drafts = new Map<string, { url: string; apiKey: string; createdAt: number }>();
    const DRAFT_TTL_MS = 10 * 60_000;

    const newDraft = (url: string, apiKey: string): string => {
      if (drafts.size >= 50) {
        const oldest = [...drafts.entries()].sort(
          (a, b) => a[1].createdAt - b[1].createdAt,
        )[0];
        if (oldest) drafts.delete(oldest[0]);
      }
      const id = randomBytes(16).toString("base64url");
      drafts.set(id, { url, apiKey, createdAt: Date.now() });
      return id;
    };

    const sameUrl = (a: string, b: string): boolean =>
      a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");

    const draftApiKey = (
      id: string | undefined,
      url?: string, // si viene, exige que el draft sea de esa URL
    ): string | undefined => {
      if (!id) return undefined;
      const d = drafts.get(id);
      if (!d) return undefined;
      if (Date.now() - d.createdAt > DRAFT_TTL_MS) {
        drafts.delete(id);
        return undefined;
      }
      if (url !== undefined && !sameUrl(d.url, url)) return undefined;
      d.createdAt = Date.now();
      return d.apiKey;
    };

    /**
     * Id de draft para el form: si hay key tipeada, SIEMPRE se crea un
     * draft nuevo (la key tipeada pisa a la del draft anterior, P1-1);
     * si no, se reusa la enviada.
     */
    const draftForForm = (b: Record<string, string>): string | undefined => {
      const typed = (b.api_key ?? "").trim();
      if (typed) return newDraft((b.url ?? "").trim(), typed);
      if (b.draft) {
        // N3: si la URL del form no coincide con la del draft, `draftApiKey`
        // NO refresca el TTL ni valida el bind, pero devolvemos `b.draft`
        // a propósito: el hidden field debe seguir presente para que un
        // save posterior (con la URL correcta) conserve la key
        // ("vacío = conservar"). El bindUrl real se aplica en los caminos
        // HTTP-bound vía `apiKeyForForm`.
        draftApiKey(b.draft, (b.url ?? "").trim());
        return b.draft;
      }
      return undefined;
    };

    /** Key efectiva: la tipeada en el form o la del draft (o undefined). */
    const apiKeyForForm = (
      b: Record<string, string>,
      opts?: { bindUrl?: boolean },
    ): string | undefined => {
      const typed = (b.api_key ?? "").trim();
      if (typed) return typed;
      // bindUrl: en requests que salen por HTTP la key del draft solo vale
      // si el draft es de la misma URL (defensa en profundidad de P1-2).
      return draftApiKey(b.draft, opts?.bindUrl ? (b.url ?? "") : undefined);
    };

    /** Settings con un aviso simple (para "ya hay una corrida", no es un 400). */
    const settingsErrorPage = async (
      c: Context,
      message: string,
    ): Promise<Response> => {
      const snapshot = await settings.snapshot();
      return c.html(
        settingsView(snapshot, {
          flash: { errors: [message] },
          tab: "horario",
          csrf: csrfToken,
        }),
        409,
      );
    };

    const renderWithError = async (
      c: Context,
      err: unknown,
      values: SettingsFormValues,
      // N2: el draft se calcula con thunk para que `draftForForm` no se
      // evalúe si el error no es de validación (se tira antes).
      opts?: { draft?: () => string | undefined; tab?: ConfigTab },
    ): Promise<Response> => {
      if (!(err instanceof ToolError) || err.code !== "validation") throw err;
      const snapshot = await settings.snapshot();
      return c.html(
        settingsView(snapshot, {
          flash: { errors: err.message.split("; ") },
          values,
          draft: opts?.draft?.(),
          // Sin esto, un error te devolvía a la primera pestaña y perdías el
          // contexto de qué estabas editando.
          tab: opts?.tab,
          csrf: csrfToken,
        }),
        400,
      );
    };

    // El dashboard de puesta en marcha se registra solo si el CLI pasó sus
    // datos (`estado`) y hay SettingsService (de donde salen providers y
    // última corrida del curador).
    if (opts.estado) {
      const estado = opts.estado;

      // Providers + último job: lo comparten la GET y el POST de ingesta.
      const providersOf = async () => {
        const snap = await settings.snapshot();
        return {
          providers: {
            curator: {
              configured: Boolean((snap.curator.url ?? "").trim()),
              url: snap.curator.url ?? "",
              model: snap.curator.model ?? "",
            },
            decision: {
              configured: Boolean((snap.decision.url ?? "").trim()),
              url: snap.decision.url ?? "",
              provider: snap.decision.provider ?? "",
            },
            schedule: {
              enabled: Boolean(snap.schedule.enabled),
              cron: snap.schedule.cron ?? "",
            },
          },
          lastJob: snap.lastJob,
        };
      };

      const renderEstado = async (
        plan: IngestPlan | null,
        flash?: { ok?: string; errors?: string[] },
        status: 200 | 400 | 500 = 200,
      ) => {
        const { providers, lastJob } = await providersOf();
        const ingestStats =
          estado.ingestStats === undefined
            ? null
            : await estado.ingestStats().catch(() => null);
        return {
          status,
          html: estadoView({
            version: estado.version,
            dataDir: estado.dataDir,
            model: estado.model,
            migrationsApplied: estado.migrationsApplied,
            providers,
            stats: await service.stats(),
            lastJob,
            bind: estado.bind,
            mcp: estado.mcpStats(),
            plan,
            ingestWritable: plan?.writable ?? false,
            ingestAvailable: estado.ingest !== undefined,
            ingestTurns: ingestStats?.turns ?? 0,
            ingestLastAt: ingestStats?.lastAt ?? null,
            csrf: csrfToken,
            ...(flash === undefined ? {} : { flash }),
          }),
        };
      };

      app.get("/ui/estado", auth, (c) =>
        renderPage(c, async () => {
          // La medición de transcripts es explícita (?scan=1): recorre
          // cientos de MB y no puede estar en el camino de una carga.
          const plan = c.req.query("scan") === "1" ? await estado.plan() : null;
          return (await renderEstado(plan)).html;
        }),
      );

      // Ingesta desde el dashboard: escribe, así que exige CSRF (misma
      // política que /ui/config). Es síncrona a propósito: el usuario ve el
      // resultado y el plan re-medido en la misma respuesta.
      app.post("/ui/estado/ingest", auth, async (c) => {
        const body = await c.req.parseBody();
        const csrf = typeof body.csrf === "string" ? body.csrf : undefined;
        if (!validCsrf(csrf)) return c.text("CSRF inválido", 403);
        if (estado.ingest === undefined) {
          return c.text("La ingesta no está habilitada en este hub", 400);
        }
        const dryRun = body.dry_run === "1";
        try {
          const r = await estado.ingest({ dryRun });
          const plan = await estado.plan();
          const out = await renderEstado(plan, {
            ok:
              `${dryRun ? "Conteo" : "Ingesta"}: ${r.ingested} raws ` +
              `(${r.duplicates} ya estaban, ${r.redacted} secretos redactados)` +
              (r.errors > 0 ? ` · ${r.errors} archivos con error` : ""),
          });
          return c.html(out.html, out.status);
        } catch (err) {
          const out = await renderEstado(null, {
            errors: [`No se pudo ingestar: ${String(err)}`],
          }, 500);
          return c.html(out.html, out.status);
        }
      });
    }

    app.get("/ui/config", auth, (c) =>
      renderPage(c, async () => {
        const snapshot = await settings.snapshot();
        const saved = c.req.query("saved") ?? "";
        const ok = SAVED_MESSAGES[saved];
        // Pestaña activa: una sección por página, con su único Guardar.
        const tabParam = c.req.query("tab") ?? "";
        const tab = CONFIG_TABS.some((t) => t.id === tabParam)
          ? (tabParam as ConfigTab)
          : undefined;
        // `?emb=http|local`: borrador de "dónde se calculan". Navegar con un
        // link (sin JS) muestra los campos de servidor; se persiste al guardar.
        const emb = c.req.query("emb");
        const draftEmb =
          emb === "http" || emb === "local"
            ? {
                embedding: {
                  provider: emb,
                  url: snapshot.embedding.url,
                  timeout_ms:
                    snapshot.embedding.timeout_ms === null
                      ? ""
                      : String(snapshot.embedding.timeout_ms),
                  model_id: snapshot.embedding.model_id,
                  vectorize_batch: String(snapshot.vectors.batch),
                  vectorize_interval_ms: String(snapshot.vectors.interval_ms),
                  fallback_local: snapshot.embedding.fallbackLocal,
                },
              }
            : undefined;
        return settingsView(snapshot, {
          flash: ok ? { ok } : undefined,
          values: draftEmb,
          puedeCurar: opts.curator !== undefined,
                  tab:
            tab ??
            (emb === "http" || emb === "local" ? "embeddings" : undefined),
          csrf: csrfToken,
        });
      }),
    );

    app.post("/ui/config/curator", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        await settings.updateCurator({
          url: b.url,
          model: b.model,
          timeoutMs: b.timeout_ms,
          apiKey: apiKeyForForm(b),
          clearApiKey: b.clear_api_key,
        });
        if (b.draft) drafts.delete(b.draft);
        return c.redirect("/ui/config?saved=curator&tab=curador", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            curator: {
              url: b.url ?? "",
              model: b.model ?? "",
              timeout_ms: b.timeout_ms ?? "",
            },
          },
          { draft: () => draftForForm(b), tab: "curador" },
        );
      }
    });

    app.post("/ui/config/decision", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        await settings.updateDecision({
          provider: b.provider,
          url: b.url,
          model: b.model,
          high: b.high,
          low: b.low,
          apiKey: apiKeyForForm(b),
          clearApiKey: b.clear_api_key,
        });
        if (b.draft) drafts.delete(b.draft);
        return c.redirect("/ui/config?saved=decision&tab=decisiones", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            decision: {
              provider: b.provider ?? "",
              url: b.url ?? "",
              model: b.model ?? "",
              high: b.high ?? "",
              low: b.low ?? "",
            },
          },
          { draft: () => draftForForm(b), tab: "decisiones" },
        );
      }
    });

    // Probe / listado de modelos (H9): usan los valores del formulario
    // (sin necesidad de guardar) y no persisten nada. El resultado va al
    // flash; los valores tipeados se conservan para poder guardarlos.
    const renderProbe = async (
      c: Context,
      probe: () => Promise<{ ok: boolean; detail: string }>,
      values: SettingsFormValues,
      draft?: string,
    ): Promise<Response> => {
      try {
        const result = await probe();
        const snapshot = await settings.snapshot();
        return c.html(
          settingsView(snapshot, {
            flash: result.ok
              ? { ok: result.detail }
              : { errors: [result.detail] },
            values,
            draft,
            csrf: csrfToken,
          }),
        );
      } catch (err) {
        if (!(err instanceof ToolError) || err.code !== "validation") throw err;
        const snapshot = await settings.snapshot();
        return c.html(
          settingsView(snapshot, {
            flash: { errors: err.message.split("; ") },
            values,
            draft,
            csrf: csrfToken,
          }),
          400,
        );
      }
    };

    const curatorValues = (b: Record<string, string>): SettingsFormValues => ({
      curator: {
        url: (b.url ?? "").trim(),
        model: (b.model ?? "").trim(),
        timeout_ms: b.timeout_ms ?? "0",
      },
    });

    const decisionValues = (b: Record<string, string>): SettingsFormValues => ({
      decision: {
        provider: (b.provider ?? "").trim(),
        url: (b.url ?? "").trim(),
        model: (b.model ?? "").trim(),
        high: b.high ?? "",
        low: b.low ?? "",
      },
    });

    app.post("/ui/config/curator/test", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      return renderProbe(
        c,
        () =>
          settings.probeCurator({
            url: b.url,
            model: b.model,
            apiKey: apiKeyForForm(b, { bindUrl: true }),
            clearApiKey: b.clear_api_key,
          }),
        curatorValues(b),
        draftForForm(b),
      );
    });

    app.post("/ui/config/curator/models", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        const lookup = await settings.lookupCuratorModels({
          url: b.url,
          apiKey: apiKeyForForm(b, { bindUrl: true }),
          clearApiKey: b.clear_api_key,
        });
        const snapshot = await settings.snapshot();
        if (!lookup.result.ok) {
          return c.html(
            settingsView(snapshot, {
              flash: { errors: [lookup.result.detail] },
              values: curatorValues(b),
              draft: draftForForm(b),
              csrf: csrfToken,
            }),
            400,
          );
        }
        const chosen =
          (b.model ?? "").trim() &&
          lookup.result.models.includes((b.model ?? "").trim())
            ? b.model.trim()
            : (lookup.result.models[0] ?? "");
        const draft = newDraft(
          lookup.connection.url,
          lookup.connection.apiKey,
        );
        return c.html(
          settingsView(snapshot, {
            flash: {
              ok: `${lookup.result.detail}. Elegí el modelo y guardá.`,
            },
            values: {
              curator: {
                url: lookup.connection.url,
                model: chosen,
                timeout_ms: b.timeout_ms ?? "0",
              },
            },
            models: lookup.result.models,
            draft,
            csrf: csrfToken,
          }),
        );
      } catch (err) {
        if (!(err instanceof ToolError) || err.code !== "validation") throw err;
        const snapshot = await settings.snapshot();
        return c.html(
          settingsView(snapshot, {
            flash: { errors: err.message.split("; ") },
            values: curatorValues(b),
            draft: draftForForm(b),
            csrf: csrfToken,
          }),
          400,
        );
      }
    });

    app.post("/ui/config/decision/test", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      return renderProbe(
        c,
        () =>
          settings.probeDecision({
            provider: b.provider,
            url: b.url,
            model: b.model,
            apiKey: apiKeyForForm(b, { bindUrl: true }),
            clearApiKey: b.clear_api_key,
          }),
        decisionValues(b),
        draftForForm(b),
      );
    });

    app.post("/ui/config/embedding", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        // "Detectar modelos" es un submit del MISMO formulario (HTML no permite
        // forms anidados): si llega esa acción, no se guarda nada, se consulta
        // el servidor y se re-renderiza con el dropdown de modelos.
        if (b.accion === "detectar") {
          try {
            const found = await settings.lookupEmbeddingModels({
              url: b.url,
              apiKey: b.api_key,
            });
            const snapshot = await settings.snapshot();
            return c.html(
              settingsView(snapshot, {
                flash: { ok: `${found.detail}. Elegí el modelo y guardá.` },
                values: { embedding: embeddingDraft(b, "http") },
                embeddingModels: found.models,
                tab: "embeddings",
                csrf: csrfToken,
              }),
            );
          } catch (err) {
            const snapshot = await settings.snapshot();
            return c.html(
              settingsView(snapshot, {
                flash: {
                  errors: [err instanceof Error ? err.message : String(err)],
                },
                values: { embedding: embeddingDraft(b, "http") },
                tab: "embeddings",
                csrf: csrfToken,
              }),
              400,
            );
          }
        }
        // "Probar el modelo elegido": embed real contra el servidor, sin
        // guardar. Sirve para confirmar dimensión y latencia antes de dejar el
        // cambio pendiente (una dim equivocada indexaría basura).
        if (b.accion === "probar") {
          try {
            const prueba = await settings.testEmbeddingModel({
              url: b.url,
              apiKey: b.api_key,
              modelId: b.model_id,
              dim: b.model_dim ? Number(b.model_dim) : undefined,
            });
            const snapshot = await settings.snapshot();
            return c.html(
              settingsView(snapshot, {
                flash: {
                  // `detail` ya termina en punto.
                  ok: `${prueba.detail} Si es el correcto, guardá para dejarlo pendiente.`,
                },
                values: { embedding: embeddingDraft(b, "http") },
                embeddingModels: prueba.models,
                tab: "embeddings",
                csrf: csrfToken,
              }),
            );
          } catch (err) {
            const snapshot = await settings.snapshot();
            return c.html(
              settingsView(snapshot, {
                flash: {
                  errors: [err instanceof Error ? err.message : String(err)],
                },
                values: { embedding: embeddingDraft(b, "http") },
                tab: "embeddings",
                csrf: csrfToken,
              }),
              400,
            );
          }
        }
        await settings.updateEmbedding({
          provider: b.provider,
          url: b.url,
          apiKey: b.api_key,
          timeoutMs: b.timeout_ms,
          modelId: b.model_id,
          // Dimensión descubierta del servidor: el catálogo local no aplica a
          // modelos remotos con nombre propio.
          modelDim:
            b.embedding_detected === "1" && b.model_dim
              ? Number(b.model_dim)
              : undefined,
          // Checkbox: ausente = desmarcado (misma semántica que el resto).
          fallbackLocal: b.fallback_local === "1",
          vectorizeBatch: b.vectorize_batch,
          // El formulario pide MINUTOS; la config guarda ms.
          vectorizeIntervalMs:
            b.vectorize_interval_ms === undefined ||
            b.vectorize_interval_ms === ""
              ? undefined
              : Number(b.vectorize_interval_ms) * 60_000,
        });
        return c.redirect("/ui/config?saved=embedding&tab=embeddings", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            embedding: embeddingDraft(
              b,
              b.provider === "http" ? "http" : "local",
            ),
          },
          { tab: "embeddings" },
        );
      }
    });

    app.post("/ui/config/search", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        await settings.updateSearch({
          minSimilarity: b.min_similarity,
          rerankEnabled: b.rerank_enabled,
          rerankCandidates: b.rerank_candidates,
          rerankModel: b.rerank_model,
        });
        return c.redirect("/ui/config?saved=search&tab=busqueda", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            search: {
              min_similarity: b.min_similarity ?? "",
              rerank_enabled: b.rerank_enabled === "1",
              rerank_candidates: b.rerank_candidates ?? "",
              rerank_model: b.rerank_model ?? "ms-marco-MiniLM-L-6-v2",
            },
          },
          { tab: "busqueda" },
        );
      }
    });

    app.post("/ui/config/ingest", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        await settings.updateIngest({
          enabled: b.enabled,
          windowDays: b.window_days,
          retentionDays: b.retention_days,
          capChars: b.cap_chars,
          archiveDir: b.archive_dir,
          dirs: b.dirs,
        });
        return c.redirect("/ui/config?saved=ingest&tab=ingesta", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            ingest: {
              enabled: b.enabled === "1",
              window_days: b.window_days ?? "",
              retention_days: b.retention_days ?? "",
              cap_chars: b.cap_chars ?? "",
              archive_dir: b.archive_dir ?? "",
              dirs: b.dirs ?? "",
            },
          },
          { tab: "ingesta" },
        );
      }
    });

    // Lanzar una corrida del curador desde la UI. Responde ya: la corrida
    // sigue en background (el request no puede esperar minutos).
    app.post("/ui/config/curate", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      if (opts.curator === undefined) {
        return settingsErrorPage(
          c,
          "El lanzador no está disponible: el hub no corre con curador en este proceso (arrancalo con `amh start`).",
        );
      }
      // Si ya hay una en vuelo, no se encola otra: se avisa (mismo criterio
      // que `run_curator`, que responde `curator_busy`).
      if (curatorEnCurso() !== null) {
        return settingsErrorPage(
          c,
          `Ya hay una corrida en curso (desde ${curatorEnCurso()?.toISOString()}).`,
        );
      }
      // Preparar primero: si falta config (curador sin URL, índice sin sellar)
      // el usuario se entera ahora, no en un log de background.
      let done: Promise<unknown>;
      try {
        ({ done } = await opts.curator.start());
      } catch (err) {
        return settingsErrorPage(
          c,
          `No se pudo lanzar la corrida: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      void done.catch((err) => {
        // El pipeline ya marca el job como failed; acá solo se loguea.
        console.warn(`[amh] corrida lanzada desde la UI: ${String(err)}`);
      });
      return c.redirect("/ui/config?saved=curate&tab=horario", 303);
    });

    // Detener la corrida en curso (cancelación cooperativa vía cancelCuratorRun).
    // No lanza nada: aborta la corrida registrada en este proceso. Si no hay,
    // avisa con un flash distinto.
    app.post("/ui/config/curate/cancel", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      const detenido = cancelCuratorRun();
      return c.redirect(
        `/ui/config?saved=${detenido ? "curate_cancelled" : "curate_no_running"}&tab=horario`,
        303,
      );
    });

    // Partial para el polling de «Última corrida» (ultimaCorridaBlock):
    // devuelve el bloque re-renderizado. Mientras la corrida esté `running`,
    // el bloque trae el hx-trigger de polling (se sigue refrescando); al
    // terminar viene sin él y el polling se corta solo. GET de solo lectura.
    app.get("/ui/config/last-job", auth, async (c) => {
      const snap = await settings.snapshot();
      return c.html(ultimaCorridaBlock(snap.lastJob));
    });

    app.post("/ui/config/schedule", auth, async (c) => {
      const b = await readForm(c);
      if (!validCsrf(b.csrf)) {
        return c.text(
          "Forbidden: token CSRF inválido o ausente. Recargá /ui/config.",
          403,
        );
      }
      try {
        await settings.updateSchedule({ cron: b.cron, enabled: b.enabled });
        return c.redirect("/ui/config?saved=schedule&tab=horario", 303);
      } catch (err) {
        return renderWithError(
          c,
          err,
          {
            schedule: {
              cron: b.cron ?? "",
              enabled: b.enabled === "1",
            },
          },
          { tab: "horario" },
        );
      }
    });
  }

  return app;
}