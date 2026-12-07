// Servidor de la UI MD (solo lectura, D11). App Hono con las 9 rutas
// bajo /ui (ui-spec.md). Auth bearer/cookie/query si `server.token`
// (D2: comparte proceso y config `server` con el MCP server, H8).
//
// Todas las lecturas pasan por MemoryService (única vía de acceso →
// validaciones y mapeo de errores por `guard`). Errores ToolError se
// renderizan como página amigable con el status del contrato.

import { Hono, type Context, type Next } from "hono";
import { ToolError } from "../memory/errors.js";
import type { MemoryService } from "../memory/service.js";
import { REVIEW_STATUSES } from "../memory/types.js";
import { errorPage, loginPage, parseCookie } from "./render.js";
import {
  homeView,
  profileView,
  rawDetailView,
  recordDetailView,
  recordsListView,
  reviewView,
  searchView,
  trackDetailView,
  tracksListView,
  type RecordsFilters,
  type SearchFilters,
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
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
};

function statusForCode(code: string): 400 | 404 | 500 {
  if (code === "not_found") return 404;
  if (code === "validation") return 400;
  return 500;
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

  // Encabezados de seguridad en todas las respuestas (incl. errores).
  app.use("*", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
  });

  // Protección contra DNS rebinding (P1 review H8): valida Host/Origin
  // contra las allowlists del bind resuelto. Opt-in — si no se Proveen
  // allowlists no se chequea (los tests de H7 llaman createUiApp sinellas).
  // Las requests sin Origin (clientes no-browser) pasan; el rebinding se
  // detecta por el Host.
  if (opts.allowedHosts !== undefined || opts.allowedOrigins !== undefined) {
    const allowedHosts = opts.allowedHosts ?? [];
    const allowedOrigins = opts.allowedOrigins ?? [];
    app.use("*", async (c, next) => {
      const host = c.req.header("Host");
      if (
        allowedHosts.length > 0 &&
        (host === undefined || !allowedHosts.includes(host))
      ) {
        return c.text("Forbidden: Host no permitido", 403);
      }
      const origin = c.req.header("Origin");
      if (
        allowedOrigins.length > 0 &&
        origin !== undefined &&
        !allowedOrigins.includes(origin)
      ) {
        return c.text("Forbidden: Origin no permitido", 403);
      }
      await next();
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
      return recordsListView(records, f);
    }),
  );

  // 3. Record completo (MD + provenance + relaciones + historial).
  app.get("/ui/records/:id", auth, (c) =>
    renderPage(c, async () => {
      const id = reqParam(c, "id");
      const detail = await service.get(id);
      const tracks = await service.getTracksForRecord(id);
      const feedback = await service.getRecentFeedback(id, 5);
      return recordDetailView(detail, tracks, feedback);
    }),
  );

  // 4. Raw entry (evidencia cruda + records que la citan).
  app.get("/ui/raw/:id", auth, (c) =>
    renderPage(c, async () => {
      const { raw, citando } = await service.getRaw(reqParam(c, "id"));
      return rawDetailView(raw, citando);
    }),
  );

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
        return searchView("", [], f);
      }
      const { hits } = await service.search({
        query: q,
        capa: f.capa,
        tipos: f.tipos.length > 0 ? f.tipos : undefined,
        estados: f.estados.length > 0 ? f.estados : undefined,
        limite: f.limite,
      });
      return searchView(q, hits, f);
    }),
  );

  // 9. Cola de revisión (D13). Solo lectura en v1.
  app.get("/ui/review", auth, (c) =>
    renderPage(c, async () => {
      // Un estado inválido se ignora (vuelve a `pending`) en vez de 400,
      // por consistencia con /ui/records y /ui/search (residual #3).
      const estadoRaw = c.req.query("estado") ?? "pending";
      const estado = REVIEW_STATUSES.includes(estadoRaw as never)
        ? estadoRaw
        : "pending";
      const queue = await service.reviewQueue({ estado, limite: 100 });
      return reviewView(queue.items, queue.pendientes_total, estado);
    }),
  );

  return app;
}