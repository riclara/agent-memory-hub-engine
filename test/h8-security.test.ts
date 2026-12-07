// Regresiones de la review externa de H8 (P1-1 DNS rebinding, P1-2 contrato
// de errores, P2 sesiones/packaging/doctor). Cada test reproduce el hallazgo
// que el fix cierra, siguiendo la regla del proyecto: todo fix lleva su test.
//
// Estrategia:
// - `bindAllowlists` y `recoverInterruptedJobs` se prueban directo (puros/DB).
// - Las superficies HTTP (/mcp y /ui) se levantan en un puerto efímero real y
//   se golpean con `node:http` crudo para poder controlar los headers `Host`
//   y `Origin` (fetch/undici no permite fijar `Host`).
// - El contrato de errores (P1-2) se verifica con un cliente MCP real del SDK.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openStore, type Store } from "../src/db/store.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import type { SqlExecutor } from "../src/memory/repository.js";
import { createUiApp } from "../src/ui/index.js";
import { createMcpHandler } from "../src/mcp/index.js";
import { CuratorStore } from "../src/curator/index.js";
import { ensureDefaults, setConfig, bindAllowlists } from "../src/config.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Store/service compartidos por todos los tests (abrir PGlite es caro).
let store!: Store;
let repo!: PgMemoryRepository;
let provider!: FakeEmbeddingProvider;
let service!: MemoryService;

beforeAll(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "amh-h8sec-"));
  store = await openStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  provider = new FakeEmbeddingProvider("fake-model", 384);
  repo = PgMemoryRepository.fromStore(store.pg);
  service = new MemoryService(repo, provider, "h8sec");
});

afterAll(async () => {
  await store.close();
});

// --- helpers HTTP -------------------------------------------------------

interface RawRes {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** Request cruda con control total de headers (permite fijar `Host`). */
function rawRequest(
  port: number,
  method: string,
  pathname: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawRes> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, headers },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: data }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function listen(server: Server): Promise<number> {
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  }
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

const MCP_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function initBody(id = 1): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "sec-test", version: "1.0.0" },
    },
  });
}

interface ServerCfg {
  token?: string | null;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxSessions?: number;
  ui?: boolean;
}

const serverCloses: Array<() => Promise<void>> = [];
const clients: Client[] = [];

/** Levanta /mcp (y opcionalmente /ui) con la config dada; devuelve el puerto. */
async function makeServer(cfg: ServerCfg): Promise<number> {
  const token = cfg.token ?? null;
  const mcp = createMcpHandler({
    pg: store.pg,
    repo,
    provider,
    token,
    allowedHosts: cfg.allowedHosts,
    allowedOrigins: cfg.allowedOrigins,
    maxSessions: cfg.maxSessions,
  });
  const uiApp = cfg.ui
    ? createUiApp(service, {
        token,
        allowedHosts: cfg.allowedHosts,
        allowedOrigins: cfg.allowedOrigins,
      })
    : undefined;
  const server = serve({
    fetch: async (req: Request): Promise<Response> => {
      const { pathname } = new URL(req.url);
      if (pathname === "/mcp") return mcp.handle(req);
      if (uiApp) return uiApp.fetch(req);
      return new Response("not found", { status: 404 });
    },
    port: 0,
    hostname: "127.0.0.1",
  });
  const port = await listen(server);
  serverCloses.push(async () => {
    server.close();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await mcp.close();
  });
  return port;
}

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const close of serverCloses.splice(0)) await close();
});

// --- P1-1: derivación de allowlists -------------------------------------

describe("P1-1: bindAllowlists deriva Host/Origin desde el bind", () => {
  it("incluye el host configurado + variantes loopback, con corchetes solo en Origin", () => {
    const { allowedHosts, allowedOrigins } = bindAllowlists("192.168.1.5", 8080);
    // Host header: IPv6 sin corchetes (así lo arma node http).
    expect(allowedHosts).toContain("192.168.1.5:8080");
    expect(allowedHosts).toContain("127.0.0.1:8080");
    expect(allowedHosts).toContain("localhost:8080");
    expect(allowedHosts).toContain("::1:8080");
    // Origin header: notación URL (IPv6 entre corchetes).
    expect(allowedOrigins).toContain("http://192.168.1.5:8080");
    expect(allowedOrigins).toContain("http://[::1]:8080");
    expect(allowedOrigins).not.toContain("http://::1:8080");
  });

  it("loopback: 127.0.0.1 se deriva sin duplicar ruido", () => {
    const { allowedHosts, allowedOrigins } = bindAllowlists("127.0.0.1", 8787);
    expect(allowedHosts).toContain("127.0.0.1:8787");
    expect(allowedOrigins).toContain("http://127.0.0.1:8787");
  });
});

// --- P1-1: DNS rebinding en /mcp ----------------------------------------

describe("P1-1: /mcp rechaza Host/Origin ajenos (DNS rebinding)", () => {
  it("Origin no listado → 403", async () => {
    const port = await makeServer({ allowedOrigins: ["http://good.example"] });
    const res = await rawRequest(
      port,
      "POST",
      "/mcp",
      { ...MCP_HEADERS, origin: "http://evil.example" },
      initBody(),
    );
    expect(res.status).toBe(403);
  });

  it("Host no listado → 403", async () => {
    const port = await makeServer({ allowedHosts: ["127.0.0.1:9999"] });
    const res = await rawRequest(
      port,
      "POST",
      "/mcp",
      { ...MCP_HEADERS, host: "evil.example" },
      initBody(),
    );
    expect(res.status).toBe(403);
  });

  it("sin Origin (cliente no-browser) con Host permitido → pasa el chequeo", async () => {
    const port = await makeServer({ allowedHosts: ["127.0.0.1:9999"] });
    // Host que coincide con la allowlist; sin Origin → el chequeo de Origin se
    // omite. No esperamos 200 (falta handshake), sino que NO sea 403.
    const res = await rawRequest(
      port,
      "POST",
      "/mcp",
      { ...MCP_HEADERS, host: "127.0.0.1:9999" },
      initBody(),
    );
    expect(res.status).not.toBe(403);
  });
});

// --- P1-1: DNS rebinding en /ui -----------------------------------------

describe("P1-1: /ui rechaza Host/Origin ajenos (DNS rebinding)", () => {
  const CFG = {
    ui: true,
    allowedHosts: ["127.0.0.1:9999"],
    allowedOrigins: ["http://good.example"],
  };

  it("Host no listado → 403 'Host no permitido'", async () => {
    const port = await makeServer(CFG);
    const res = await rawRequest(port, "GET", "/ui", { host: "evil.example" });
    expect(res.status).toBe(403);
    expect(res.text).toContain("Host no permitido");
  });

  it("Origin no listado (Host válido) → 403 'Origin no permitido'", async () => {
    const port = await makeServer(CFG);
    const res = await rawRequest(port, "GET", "/ui", {
      host: "127.0.0.1:9999",
      origin: "http://evil.example",
    });
    expect(res.status).toBe(403);
    expect(res.text).toContain("Origin no permitido");
  });

  it("sin Origin y Host válido → no lo frena el middleware de seguridad", async () => {
    const port = await makeServer(CFG);
    const res = await rawRequest(port, "GET", "/ui", { host: "127.0.0.1:9999" });
    // Puede renderizar 200 o un error de la ruta, pero NO debe ser 403.
    expect(res.status).not.toBe(403);
  });
});

// --- P2: auth, límite de sesiones y DELETE ------------------------------

describe("P2: /mcp auth bearer, límite de sesiones y DELETE", () => {
  it("401 incluye cabecera WWW-Authenticate: Bearer", async () => {
    const port = await makeServer({ token: "***" });
    const res = await rawRequest(
      port,
      "POST",
      "/mcp",
      { "content-type": "application/json" },
      initBody(),
    );
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("supera maxSessions → 503 'Too many MCP sessions'", async () => {
    const port = await makeServer({ maxSessions: 1 });
    const first = await rawRequest(port, "POST", "/mcp", MCP_HEADERS, initBody(1));
    expect(first.status).toBe(200);
    const second = await rawRequest(port, "POST", "/mcp", MCP_HEADERS, initBody(2));
    expect(second.status).toBe(503);
    expect(second.text).toContain("Too many MCP sessions");
  });

  it("DELETE cierra la sesión; reusar el id → 404", async () => {
    const port = await makeServer({});
    const init = await rawRequest(port, "POST", "/mcp", MCP_HEADERS, initBody(1));
    expect(init.status).toBe(200);
    const sid = init.headers["mcp-session-id"];
    expect(sid).toBeTruthy();

    const del = await rawRequest(port, "DELETE", "/mcp", {
      ...MCP_HEADERS,
      "mcp-session-id": String(sid),
    });
    expect([200, 202, 204]).toContain(del.status);

    const reuse = await rawRequest(
      port,
      "POST",
      "/mcp",
      { ...MCP_HEADERS, "mcp-session-id": String(sid) },
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    expect(reuse.status).toBe(404);
  });
});

// --- P1-2: contrato de errores { error: { code, message } } -------------

async function connectClient(port: number): Promise<Client> {
  const client = new Client({ name: "sec-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
  );
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function callErr(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ code: string; message: string }> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).toBe(true);
  const text = (res.content[0] as { text?: string })?.text ?? "{}";
  const payload = JSON.parse(text) as { error?: { code: string; message: string } };
  expect(payload.error).toBeDefined();
  return payload.error as { code: string; message: string };
}

describe("P1-2: los errores semánticos vuelven en el contrato (no -32602 del SDK)", () => {
  it("uuid inválido, destino/capa inválidos y texto vacío → { error.code = validation }", async () => {
    const port = await makeServer({});
    const client = await connectClient(port);

    const uuid = await callErr(client, "get", { id: "no-es-un-uuid" });
    expect(uuid.code).toBe("validation");

    const destino = await callErr(client, "read", { destino: "otro" });
    expect(destino.code).toBe("validation");

    const capa = await callErr(client, "search", { query: "algo", capa: "xyz" });
    expect(capa.code).toBe("validation");

    const vacio = await callErr(client, "remember", { tipo: "fact" });
    expect(vacio.code).toBe("validation");
  });

  it("estado inválido en set_state → validation", async () => {
    const port = await makeServer({});
    const client = await connectClient(port);

    // Creamos un record real para que la existencia del id no interfiera.
    const rem = await client.callTool({
      name: "remember",
      arguments: { texto: "record de prueba", tipo: "fact" },
    });
    const remText = (rem.content[0] as { text?: string })?.text ?? "{}";
    const id = (JSON.parse(remText) as { id?: string }).id;
    expect(id).toBeTruthy();

    const err = await callErr(client, "set_state", {
      id,
      estado: "no-existe",
      justificacion: "porque sí",
    });
    expect(err.code).toBe("validation");
  });
});

// --- P2: recuperación de jobs colgados ----------------------------------

describe("P2: recoverInterruptedJobs marca failed los jobs running", () => {
  it("recupera solo los running y deja queued/done intactos", async () => {
    const cur = new CuratorStore(store.pg as unknown as SqlExecutor);
    const running = await cur.createJob("curate");
    await cur.markJobRunning(running);
    const queued = await cur.createJob("reindex"); // queda 'queued'

    const recovered = await cur.recoverInterruptedJobs();
    expect(recovered).toBe(1);

    const r1 = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [running],
    );
    expect(r1.rows[0]?.status).toBe("failed");
    const r2 = await store.pg.query<{ status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [queued],
    );
    expect(r2.rows[0]?.status).toBe("queued");
  });
});

// --- P2: doctor sin init (embeddings config null) -----------------------

describe("P2: amh doctor no crashea con config de embeddings null", () => {
  it("data dir recién creado → diagnostica sin TypeError/None-null", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "amh-doctor-"));
    try {
      const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
      const cli = path.join(repoRoot, "src", "cli.ts");
      let out = "";
      try {
        const r = await execFileAsync(tsx, [cli, "doctor", "--data-dir", dir], {
          cwd: repoRoot,
        });
        out = `${r.stdout}${r.stderr}`;
      } catch (e) {
        const err = e as { code?: number; stdout?: string; stderr?: string };
        out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
      // El hallazgo era un crash por leer propiedades de null; no debe Occurr.
      expect(out).not.toMatch(/Cannot read properties of null|TypeError/);
      expect(out.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// --- P2: empaquetado ----------------------------------------------------

describe("P2: npm pack empaqueta lo correcto y no filtra fuente", () => {
  it("incluye README/LICENSE y no arrastra src/ ni test/", async () => {
    const r = await execFileAsync(
      "npm",
      ["pack", "--dry-run", "--json"],
      { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
    );
    const info = JSON.parse(r.stdout) as Array<Record<string, unknown>> | Record<string, unknown>;
    const item = (Array.isArray(info) ? info[0] : info) as {
      files?: Array<string | { path: string }>;
      entries?: Array<string | { path: string }>;
    };
    const files = item.files ?? item.entries ?? [];
    const paths = files.map((f) => (typeof f === "string" ? f : f.path));
    expect(paths).toContain("README.md");
    expect(paths).toContain("LICENSE");
    expect(paths.some((p) => p.startsWith("src/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("test/"))).toBe(false);
  }, 120_000);
});