// Seguridad de la UI y del MCP (feat: clave del operador + sesiones,
// tokens MCP múltiples, bind LAN/Tailscale con auth).
//
// Cobertura:
// - hash/verificación de clave (scrypt) y AuthService (alta, cambio,
//   sesiones con TTL deslizante y expiración, invalicación al cambiar clave).
// - resolveUiBind/bindAllowlists: bind no-loopback permitido CON auth,
//   forzado a loopback SIN auth; allowlists implícitas se saltan con auth.
// - Flujo HTTP completo de la UI: alta en /ui/setup, login, logout,
//   re-login al vencer la sesión, CSRF en los POST.
// - SettingsService: tokens MCP (alta/baja), TTL de sesión, bind.
// - createMcpHandler: acepta el token maestro O cualquiera de
//   `server.mcp_tokens`; sin credenciales válidas → 401.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { createMcpHandler } from "../src/mcp/index.js";
import {
  ensureDefaults,
  getConfig,
  setConfig,
  resolveUiBind,
  bindAllowlists,
  validateAuthValue,
  validateServerValue,
  listMcpTokens,
  generateMcpToken,
} from "../src/config.js";
import { AuthService, hashPassword, verifyPassword } from "../src/auth/index.js";
import { SettingsService } from "../src/settings/index.js";
import { ToolError } from "../src/memory/errors.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;
let provider: FakeEmbeddingProvider;

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-sec-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  provider = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    provider,
    "sec",
  );
});

afterAll(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Limpia config.auth/server entre tests (comparten la misma base). */
async function resetAuthAndServer(): Promise<void> {
  await setConfig(store.pg, "auth", {
    password_hash: null,
    session_ttl_ms: 86_400_000,
  });
  await setConfig(store.pg, "server", {
    host: "127.0.0.1",
    port: 8787,
    token: null,
  });
}

/** Extrae el token CSRF embebido en una página. */
function csrfOf(html: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("no hay token CSRF en la página");
  return m[1];
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

// --- Hash de clave -------------------------------------------------------

describe("hashPassword / verifyPassword", () => {
  it("roundtrip: la clave correcta verifica, la incorrecta no", () => {
    const h = hashPassword("clave-segura-123");
    expect(h).toMatch(/^scrypt\$\d+,\d+,\d+\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(verifyPassword("clave-segura-123", h)).toBe(true);
    expect(verifyPassword("otra-clave", h)).toBe(false);
  });

  it("hashes distintos para la misma clave (salt aleatorio)", () => {
    expect(hashPassword("igual")).not.toBe(hashPassword("igual"));
  });

  it("stored malformado → false (no lanza)", () => {
    expect(verifyPassword("x", "basura")).toBe(false);
    expect(verifyPassword("x", "")).toBe(false);
  });
});

// --- AuthService ---------------------------------------------------------

describe("AuthService", () => {
  it("sin clave configurada al inicio; alta con validaciones", async () => {
    await resetAuthAndServer();
    const auth = new AuthService(store.pg);
    expect(await auth.isConfigured()).toBe(false);
    // Corta: rechazada.
    await expect(
      auth.setPassword("corta", "corta"),
    ).rejects.toThrow(/al menos/);
    // No coinciden: rechazada.
    await expect(
      auth.setPassword("una-clave-larga", "otra-clave-larga"),
    ).rejects.toThrow(/no coinciden/);
    await auth.setPassword("mi-clave-larga", "mi-clave-larga");
    expect(await auth.isConfigured()).toBe(true);
    expect(await auth.checkPassword("mi-clave-larga")).toBe(true);
    expect(await auth.checkPassword("mala")).toBe(false);
  });

  it("cambio de clave exige la actual correcta y cierra sesiones", async () => {
    await resetAuthAndServer();
    const auth = new AuthService(store.pg);
    await auth.setPassword("clave-vieja-1", "clave-vieja-1");
    const sid = await auth.createSession();
    expect(await auth.validateSession(sid)).toBe(true);
    // Current incorrecta → error.
    await expect(
      auth.setPassword("clave-nueva-1", "clave-nueva-1", "mal"),
    ).rejects.toThrow(/actual es incorrecta/);
    // Cambio correcto → la sesión anterior muere.
    await auth.setPassword("clave-nueva-1", "clave-nueva-1", "clave-vieja-1");
    expect(await auth.validateSession(sid)).toBe(false);
    expect(await auth.checkPassword("clave-nueva-1")).toBe(true);
  });

  it("sesiones con TTL deslizante y expiración (reloj inyectado)", async () => {
    await resetAuthAndServer();
    let now = 1_000_000;
    const auth = new AuthService(store.pg, { now: () => now });
    const TTL = 300_000; // 5 min (el mínimo permitido)
    await setConfig(store.pg, "auth", {
      password_hash: hashPassword("clave-para-test"),
      session_ttl_ms: TTL,
    });
    const sid = await auth.createSession();
    expect(await auth.validateSession(sid)).toBe(true);
    // A los 4 min sigue viva y DESLIZA: renace con 5 min más.
    now += 240_000;
    expect(await auth.validateSession(sid)).toBe(true);
    // A los 5 min + 1 s del último uso venció.
    now += TTL + 1000;
    expect(await auth.validateSession(sid)).toBe(false);
    // Id inexistente → false, sin reventar.
    expect(await auth.validateSession("no-existe")).toBe(false);
  });

  it("destroySession cierra la sesión", async () => {
    await resetAuthAndServer();
    const auth = new AuthService(store.pg);
    await auth.setPassword("clave-para-test", "clave-para-test");
    const sid = await auth.createSession();
    await auth.destroySession(sid);
    expect(await auth.validateSession(sid)).toBe(false);
  });
});

// --- Bind LAN/Tailscale --------------------------------------------------

describe("resolveUiBind / bindAllowlists con auth", () => {
  it("sin auth, host no-loopback se fuerza a loopback (D2)", () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 8787, token: null },
      { host: "127.0.0.1", port: 8787 },
    );
    expect(bind.host).toBe("127.0.0.1");
  });

  it("CON clave (hasAuth), 0.0.0.0 y IPs LAN/Tailscale se respetan", () => {
    const fb = { host: "127.0.0.1", port: 8787 };
    expect(
      resolveUiBind(
        { host: "0.0.0.0", port: 9000, token: null },
        fb,
        { hasAuth: true },
      ).host,
    ).toBe("0.0.0.0");
    expect(
      resolveUiBind(
        { host: "192.168.1.5", port: 8787, token: null },
        fb,
        { hasAuth: true },
      ).host,
    ).toBe("192.168.1.5");
    expect(
      resolveUiBind(
        { host: "100.101.102.103", port: 8787, token: null },
        fb,
        { hasAuth: true },
      ).host,
    ).toBe("100.101.102.103");
  });

  it("bind no-loopback CON auth → sin chequeo implícito de Host/Origin", () => {
    // Mismo criterio que el wildcard: enumerar los Hosts de los clientes
    // LAN/Tailscale es frágil; la auth protege la exposición.
    const wildcard = bindAllowlists("0.0.0.0", 8787, undefined, {
      authEnabled: true,
    });
    expect(wildcard.allowedHosts).toEqual([]);
    const lan = bindAllowlists("192.168.1.5", 8787, undefined, {
      authEnabled: true,
    });
    expect(lan.allowedHosts).toEqual([]);
    expect(lan.allowedOrigins).toEqual([]);
  });

  it("bind no-loopback SIN auth conserva las allowlists implícitas", () => {
    const allow = bindAllowlists("192.168.1.5", 8787);
    expect(allow.allowedHosts).toContain("192.168.1.5:8787");
    expect(allow.allowedOrigins).toContain("http://192.168.1.5:8787");
  });
});

// --- Validadores nuevos --------------------------------------------------

describe("validateAuthValue / validateServerValue.mcp_tokens", () => {
  it("la config default de auth es válida", async () => {
    await resetAuthAndServer();
    const auth = await getConfig(store.pg, "auth");
    expect(validateAuthValue(auth)).toEqual([]);
  });

  it("TTL fuera de rango y claves desconocidas se rechazan", () => {
    expect(
      validateAuthValue({ password_hash: null, session_ttl_ms: 100 }),
    ).not.toEqual([]);
    expect(
      validateAuthValue({ password_hash: "x", session_ttl_ms: 86_400_000 }),
    ).not.toEqual([]);
    expect(
      validateAuthValue({ password_hash: null, session_ttl_ms: 1, extra: 2 }),
    ).not.toEqual([]);
  });

  it("mcp_tokens malformado se rechaza; el válido pasa", () => {
    expect(
      validateServerValue({
        host: "127.0.0.1",
        port: 8787,
        token: null,
        mcp_tokens: [{ id: "x" }],
      }),
    ).not.toEqual([]);
    expect(
      validateServerValue({
        host: "127.0.0.1",
        port: 8787,
        token: null,
        mcp_tokens: [
          { id: "x", name: "a", token: "amh_y", created_at: Date.now() },
        ],
      }),
    ).toEqual([]);
  });

  it("generateMcpToken lleva prefijo y es único", () => {
    const a = generateMcpToken();
    const b = generateMcpToken();
    expect(a).toMatch(/^amh_/);
    expect(a).not.toBe(b);
  });
});

// --- Flujo HTTP de la UI: setup → sesión → vencimiento → login ----------

describe("UI con clave del operador (alta, login, logout)", () => {
  it("primera visita: /ui redirige al alta; el alta crea sesión y cookie", async () => {
    await resetAuthAndServer();
    const auth = new AuthService(store.pg);
    const app = createUiApp(service, { token: null, auth });

    // Sin clave: todo /ui redirige a /ui/setup.
    const home = await app.fetch(new Request("http://localhost/ui"));
    expect(home.status).toBe(303);
    expect(home.headers.get("location")).toBe("/ui/setup");
    const records = await app.fetch(new Request("http://localhost/ui/records"));
    expect(records.status).toBe(303);
    expect(records.headers.get("location")).toBe("/ui/setup");

    // La pantalla de alta existe y lleva CSRF.
    const setup = await app.fetch(new Request("http://localhost/ui/setup"));
    expect(setup.status).toBe(200);
    const html = await setup.text();
    expect(html).toContain("Bienvenido");
    const csrf = csrfOf(html);

    // POST sin CSRF → 403.
    const noCsrf = await app.fetch(
      new Request(
        "http://localhost/ui/setup",
        form({ password: "clave-larga-1", confirm: "clave-larga-1" }),
      ),
    );
    expect(noCsrf.status).toBe(403);

    // Confirmación que no coincide → 400 con error visible.
    const mismatch = await app.fetch(
      new Request(
        "http://localhost/ui/setup",
        form({ csrf, password: "clave-larga-1", confirm: "distinta-1234" }),
      ),
    );
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain("no coinciden");

    // Alta válida → 303 a /ui + cookie de sesión HttpOnly.
    const ok = await app.fetch(
      new Request(
        "http://localhost/ui/setup",
        form({ csrf, password: "clave-larga-1", confirm: "clave-larga-1" }),
      ),
    );
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/ui");
    const cookie = ok.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("amh_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const sid = /amh_session=([^;]+)/.exec(cookie)?.[1] ?? "";

    // Con la sesión: /ui responde 200 y trae el botón de cerrar sesión.
    const authed = await app.fetch(
      new Request("http://localhost/ui", {
        headers: { Cookie: `amh_session=${sid}` },
      }),
    );
    expect(authed.status).toBe(200);
    const page = await authed.text();
    expect(page).toContain("Cerrar sesión");
    expect(page).toContain("/ui/logout");

    // Y ya no se puede volver a dar de alta (redirige a /ui).
    const setupAgain = await app.fetch(
      new Request("http://localhost/ui/setup"),
    );
    expect(setupAgain.status).toBe(303);
    expect(setupAgain.headers.get("location")).toBe("/ui");
  });

  it("sesión vencida → 401 pidiendo la clave; login la devuelve", async () => {
    await resetAuthAndServer();
    let now = 2_000_000;
    const auth = new AuthService(store.pg, { now: () => now });
    await auth.setPassword("clave-larga-1", "clave-larga-1");
    const app = createUiApp(service, { token: null, auth });

    // Login inicial para obtener una cookie.
    const loginPage = await app.fetch(new Request("http://localhost/ui/login"));
    expect(loginPage.status).toBe(200);
    const csrf = csrfOf(await loginPage.text());
    const login = await app.fetch(
      new Request(
        "http://localhost/ui/login",
        form({ csrf, password: "clave-larga-1" }),
      ),
    );
    expect(login.status).toBe(303);
    const sid = /amh_session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? "";
    expect(sid).not.toBe("");

    // Clave incorrecta → 401 con error.
    const bad = await app.fetch(
      new Request(
        "http://localhost/ui/login",
        form({ csrf, password: "incorrecta-1" }),
      ),
    );
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain("Clave incorrecta");

    // Se vence la sesión (reloj inyectado) → /ui vuelve a pedir la clave.
    now += 25 * 60 * 60_000; // > 24 h
    const expired = await app.fetch(
      new Request("http://localhost/ui", {
        headers: { Cookie: `amh_session=${sid}` },
      }),
    );
    expect(expired.status).toBe(401);
    const loginHtml = await expired.text();
    expect(loginHtml).toContain("Acceso restringido");
    expect(loginHtml).toContain("La sesión venció o se cerró");

    // Logout: cierra la sesión del servidor y limpia la cookie.
    const login2 = await app.fetch(new Request("http://localhost/ui/login"));
    const csrf2 = csrfOf(await login2.text());
    const loginAgain = await app.fetch(
      new Request(
        "http://localhost/ui/login",
        form({ csrf: csrf2, password: "clave-larga-1" }),
      ),
    );
    const sid2 = /amh_session=([^;]+)/.exec(
      loginAgain.headers.get("set-cookie") ?? "",
    )?.[1] ?? "";
    expect(sid2).not.toBe("");
    const logout = await app.fetch(
      new Request("http://localhost/ui/logout", {
        ...form({ csrf: csrf2 }),
        headers: {
          ...(form({}).headers as Record<string, string>),
          Cookie: `amh_session=${sid2}`,
        },
      }),
    );
    expect(logout.status).toBe(303);
    expect(logout.headers.get("location")).toBe("/ui/login");
    expect(logout.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
    // La sesión quedó destruida del lado del servidor.
    expect(await auth.validateSession(sid2)).toBe(false);
  });

  it("cambiar la clave desde /ui/config cierra las sesiones abiertas", async () => {
    await resetAuthAndServer();
    const auth = new AuthService(store.pg);
    await auth.setPassword("clave-vieja-1", "clave-vieja-1");
    const sid = await auth.createSession();
    const settings = new SettingsService(store.pg);
    const app = createUiApp(service, { token: null, auth, settings });

    // Con sesión viva, el POST de cambio de clave funciona (CSRF de la página).
    const configPage = await app.fetch(
      new Request("http://localhost/ui/config?tab=acceso", {
        headers: { Cookie: `amh_session=${sid}` },
      }),
    );
    expect(configPage.status).toBe(200);
    const csrf = csrfOf(await configPage.text());

    const change = await app.fetch(
      new Request(
        "http://localhost/ui/config/password",
        form({
          csrf,
          current: "clave-vieja-1",
          password: "clave-nueva-2",
          confirm: "clave-nueva-2",
        }),
        // sin cookie: el form va con csrf; la sesión se prueba abajo
      ),
    );
    // Sin sesión → el gate redirige al login (no se puede cambiar la clave).
    expect(change.status).toBe(401);

    // Con sesión + current incorrecta → 400.
    const wrongCurrent = await app.fetch(
      new Request(
        "http://localhost/ui/config/password",
        {
          ...form({
            csrf,
            current: "mal",
            password: "clave-nueva-2",
            confirm: "clave-nueva-2",
          }),
          headers: {
            ...(form({}).headers as Record<string, string>),
            Cookie: `amh_session=${sid}`,
          },
        },
      ),
    );
    expect(wrongCurrent.status).toBe(400);

    // Con sesión + current correcta → 303 y la sesión muere.
    const ok = await app.fetch(
      new Request(
        "http://localhost/ui/config/password",
        {
          ...form({
            csrf,
            current: "clave-vieja-1",
            password: "clave-nueva-2",
            confirm: "clave-nueva-2",
          }),
          headers: {
            ...(form({}).headers as Record<string, string>),
            Cookie: `amh_session=${sid}`,
          },
        },
      ),
    );
    expect(ok.status).toBe(303);
    expect(await auth.validateSession(sid)).toBe(false);
  });
});

// --- SettingsService: tokens MCP, TTL y bind ------------------------------

describe("SettingsService (acceso)", () => {
  it("alta y baja de tokens MCP", async () => {
    await resetAuthAndServer();
    const settings = new SettingsService(store.pg);

    const snap0 = await settings.snapshot();
    expect(snap0.access.mcpTokens).toEqual([]);

    const t1 = await settings.addMcpToken("laptop");
    expect(t1.token).toMatch(/^amh_/);
    expect(t1.name).toBe("laptop");
    const snap1 = await settings.snapshot();
    expect(snap1.access.mcpTokens).toHaveLength(1);
    expect(snap1.access.mcpTokens[0].token).toBe(t1.token);
    // Persistido en config.server.mcp_tokens (lo que lee el MCP handler).
    const serverCfg = await getConfig(store.pg, "server");
    expect(listMcpTokens(serverCfg).map((t) => t.token)).toEqual([t1.token]);

    expect(await settings.removeMcpToken(t1.id)).toBe(true);
    expect(await settings.removeMcpToken(t1.id)).toBe(false);
    const snap2 = await settings.snapshot();
    expect(snap2.access.mcpTokens).toEqual([]);
  });

  it("TTL de sesión: válidos y rechazados", async () => {
    await resetAuthAndServer();
    const settings = new SettingsService(store.pg);
    await settings.updateSessionTtl(3_600_000);
    expect((await settings.snapshot()).auth.session_ttl_ms).toBe(3_600_000);
    await expect(settings.updateSessionTtl(100)).rejects.toThrow(ToolError);
    await expect(settings.updateSessionTtl("abc")).rejects.toThrow(ToolError);
  });

  it("bind: guarda host/puerto y valida", async () => {
    await resetAuthAndServer();
    const settings = new SettingsService(store.pg);
    await settings.updateAccess({ host: "0.0.0.0", port: "9000" });
    const snap = await settings.snapshot();
    expect(snap.access.host).toBe("0.0.0.0");
    expect(snap.access.port).toBe(9000);
    await expect(
      settings.updateAccess({ host: "", port: "9000" }),
    ).rejects.toThrow(ToolError);
    await expect(
      settings.updateAccess({ host: "0.0.0.0", port: "0" }),
    ).rejects.toThrow(ToolError);
    await expect(
      settings.updateAccess({ host: "0.0.0.0", port: "70000" }),
    ).rejects.toThrow(ToolError);
  });
});

// --- MCP: token maestro O cualquier token de la lista --------------------

describe("createMcpHandler con múltiples tokens", () => {
  const MCP_HEADERS: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  });

  function initReq(bearer?: string): Request {
    return new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: initBody,
    });
  }

  it("sin token maestro pero con mcp_tokens: solo esos pasan", async () => {
    await resetAuthAndServer();
    const extra = "amh_token_agente_uno";
    await setConfig(store.pg, "server", {
      host: "127.0.0.1",
      port: 8787,
      token: null,
      mcp_tokens: [
        { id: "a", name: "agente", token: extra, created_at: Date.now() },
      ],
    });
    const tokens = async () =>
      listMcpTokens(await getConfig(store.pg, "server")).map((t) => t.token);
    const mcp = createMcpHandler({
      pg: store.pg,
      repo: PgMemoryRepository.fromStore(store.pg),
      provider,
      token: null,
      tokens,
    });
    try {
      const res = await mcp.handle(initReq(extra));
      expect(res.status).toBe(200);
      expect(res.headers.get("mcp-session-id")).toBeTruthy();
      // Sin credencial → 401 (hay tokens configurados).
      const anon = await mcp.handle(initReq());
      expect(anon.status).toBe(401);
      // Token equivocado → 401.
      const wrong = await mcp.handle(initReq("amh_otro"));
      expect(wrong.status).toBe(401);
    } finally {
      await mcp.close();
    }
  });

  it("token maestro y tokens adicionales conviven", async () => {
    await resetAuthAndServer();
    const extra = generateMcpToken();
    await setConfig(store.pg, "server", {
      host: "127.0.0.1",
      port: 8787,
      token: "maestro-123",
      mcp_tokens: [
        { id: "b", name: "", token: extra, created_at: Date.now() },
      ],
    });
    const tokens = async () =>
      listMcpTokens(await getConfig(store.pg, "server")).map((t) => t.token);
    const mcp = createMcpHandler({
      pg: store.pg,
      repo: PgMemoryRepository.fromStore(store.pg),
      provider,
      token: "maestro-123",
      tokens,
    });
    try {
      expect((await mcp.handle(initReq("maestro-123"))).status).toBe(200);
      expect((await mcp.handle(initReq(extra))).status).toBe(200);
      expect((await mcp.handle(initReq("malo"))).status).toBe(401);
    } finally {
      await mcp.close();
    }
  });

  it("sin token ni adicionales: libre (bind loopback, comportamiento D2)", async () => {
    await resetAuthAndServer();
    const mcp = createMcpHandler({
      pg: store.pg,
      repo: PgMemoryRepository.fromStore(store.pg),
      provider,
      token: null,
    });
    try {
      expect((await mcp.handle(initReq())).status).toBe(200);
    } finally {
      await mcp.close();
    }
  });

  it("bind expuesto sin tokens (requireAuth): rechaza a todos", async () => {
    await resetAuthAndServer();
    const mcp = createMcpHandler({
      pg: store.pg,
      repo: PgMemoryRepository.fromStore(store.pg),
      provider,
      token: null,
      requireAuth: true,
    });
    try {
      // Sin credenciales → 401 (el bind LAN/Tailscale no queda abierto).
      expect((await mcp.handle(initReq())).status).toBe(401);
      // Y con un token en config.server.mcp_tokens vuelve a pasar.
      await setConfig(store.pg, "server", {
        host: "0.0.0.0",
        port: 8787,
        token: null,
        mcp_tokens: [
          { id: "c", name: "", token: "amh_exposto", created_at: Date.now() },
        ],
      });
      const conToken = createMcpHandler({
        pg: store.pg,
        repo: PgMemoryRepository.fromStore(store.pg),
        provider,
        token: null,
        requireAuth: true,
        tokens: async () =>
          listMcpTokens(await getConfig(store.pg, "server")).map((t) => t.token),
      });
      try {
        expect((await conToken.handle(initReq("amh_exposto"))).status).toBe(
          200,
        );
      } finally {
        await conToken.close();
      }
    } finally {
      await mcp.close();
    }
  });
});
