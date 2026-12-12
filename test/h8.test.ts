// H8: transporte MCP Streamable HTTP + las 12 herramientas del contrato.
//
// Aceptación (docs/plan.md §H8):
// - Un cliente MCP real (SDK oficial) se conecta por HTTP y lista las 12.
// - Flujo end-to-end capture → remember → search → get → feedback.
// - Auth bearer: con token, sin auth → 401; sin token → libre + loopback.
//
// Usa el transporte Web-Standard del servidor (mismo que produce cli.ts) y
// el cliente `StreamableHTTPClientTransport` del SDK, sobre un puerto
// efímero real (no `app.fetch`), para validar el transporte de extremo a
// extremo tal como lo consumiría un agente en otro proceso.
import { describe, it, expect, afterEach } from "vitest";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { createUiApp } from "../src/ui/index.js";
import { createMcpHandler, type McpHttpHandler } from "../src/mcp/index.js";
import { agentRulesBlock } from "../src/mcp/agent-rules.js";
import { ensureDefaults, setConfig, resolveUiBind } from "../src/config.js";
import {
  CURATOR_MAX_TIMEOUT_MS,
  CURATOR_MAX_BATCH_SIZE,
} from "../src/curator/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

const TOKEN = "***";
const EXPECTED_TOOLS = [
  "remember",
  "capture",
  "update_record",
  "set_state",
  "feedback",
  "search",
  "get",
  "read",
  "list_tracks",
  "review_queue",
  "resolve_review",
  "run_curator",
];

interface Ctx {
  port: number;
  store: Store;
  close: () => Promise<void>;
}

let ctx: Ctx | null = null;
const clients: Client[] = [];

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

/** Monta el mismo servidor que `amh start` (UI /ui + MCP /mcp). */
async function setup(token: string | null = null): Promise<Ctx> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "amh-h8-"));
  const store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  const provider = new FakeEmbeddingProvider("fake-model", 384);
  const repo = PgMemoryRepository.fromStore(store.pg);
  const uiApp = createUiApp(new MemoryService(repo, provider, "ui"), { token });
  const mcp: McpHttpHandler = createMcpHandler({
    pg: store.pg,
    repo,
    provider,
    token,
  });
  const server = serve({
    fetch: async (req: Request): Promise<Response> => {
      const { pathname } = new URL(req.url);
      return pathname === "/mcp" ? mcp.handle(req) : uiApp.fetch(req);
    },
    port: 0,
    hostname: "127.0.0.1",
  });
  const port = await listen(server);
  ctx = {
    port,
    store,
    close: async () => {
      for (const c of clients.splice(0)) await c.close().catch(() => {});
      server.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await mcp.close();
      await store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  return ctx;
}

/** Cliente MCP real conectado al /mcp del servidor de prueba. */
async function connectMcp(
  token: string | null = null,
  clientName = "test-agent",
): Promise<Client> {
  if (ctx === null) throw new Error("setup() no llamado");
  const client = new Client({ name: clientName, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${ctx.port}/mcp`),
    token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined,
  );
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** Ejecuta una tool y devuelve el payload deserializeado (lanza si isError). */
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content[0] as { text?: string })?.text ?? "{}";
  const payload = JSON.parse(text);
  if (res.isError === true) {
    throw new Error(`tool ${name} devolvió error: ${JSON.stringify(payload)}`);
  }
  return payload;
}

/** Ejecuta una tool esperada en error y devuelve `{ code, message }`. */
async function callErr(client: Client, name: string, args: Record<string, unknown>): Promise<{ code: string; message: string }> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).toBe(true);
  const text = (res.content[0] as { text?: string })?.text ?? "{}";
  const payload = JSON.parse(text) as { error?: { code: string; message: string } };
  expect(payload.error).toBeDefined();
  return payload.error as { code: string; message: string };
}

afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

describe("H8: cliente MCP real por Streamable HTTP", () => {
  it("se conecta y lista las 12 herramientas del contrato", async () => {
    await setup();
    const client = await connectMcp();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());
    // Cada tool trae descripción y schema de input.
    for (const t of tools) {
      expect(t.description, `description de ${t.name}`).toBeTruthy();
      expect(t.inputSchema, `inputSchema de ${t.name}`).toBeDefined();
    }
  });

  // La convención de uso de la memoria viaja por el initialize del MCP
  // (campo `instructions`), generada desde el mismo contrato que
  // `amh memory-file` y la UI. Claude Code y Codex la inyectan al modelo.
  it("el initialize expone las instructions y coinciden con el generador", async () => {
    await setup();
    const client = await connectMcp();
    const instructions = client.getInstructions();
    expect(instructions).toBe(agentRulesBlock());
    expect(instructions).toContain("Project memory");
  });

  // Regresión P1 post-fix H8: el fix de "tipos incorrectos devuelven
  // {error:{code}}" había degradado el contrato machine-readable — zod
  // `z.unknown()` emitía `properties.texto = {}`, sin tipos, enums ni
  // `required`. `tools/list` debe describir los inputs del contrato.
  it("tools/list expone inputSchema tipado: types, enums y required", async () => {
    await setup();
    const client = await connectMcp();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    interface Prop {
      type?: string;
      enum?: string[];
      items?: { type?: string; enum?: string[] };
      default?: unknown;
    }
    interface Def {
      type?: string;
      properties?: Record<string, Prop>;
      required?: string[];
    }
    const schemaOf = (name: string): Def =>
      byName.get(name)?.inputSchema as unknown as Def;
    const propsOf = (name: string): Record<string, Prop> =>
      schemaOf(name).properties ?? {};

    // `required` real en los campos obligatorios del contrato.
    // (review post-fix P2: `remember.tipo` es obligatorio en el contrato
    // Y en el servicio; el schema no puede declararlo opcional.)
    expect(schemaOf("remember").required).toEqual(["texto", "tipo"]);
    expect(schemaOf("get").required).toEqual(["id"]);
    expect(schemaOf("set_state").required).toEqual([
      "id",
      "estado",
      "justificacion",
    ]);
    expect(schemaOf("list_tracks").required ?? []).toEqual([]);

    // Tipos.
    expect(propsOf("remember").texto.type).toBe("string");
    expect(propsOf("remember").keywords.type).toBe("array");
    expect(propsOf("remember").keywords.items?.type).toBe("string");
    expect(propsOf("search").limite.type).toBe("integer");

    // Enums del contrato (valores exactos, de las constantes de dominio).
    expect(propsOf("remember").tipo.enum).toEqual([
      "fact",
      "event",
      "instruction",
      "preference",
      "decision",
      "link",
    ]);
    expect(propsOf("set_state").estado.enum).toEqual([
      "learning",
      "backed",
      "verified",
      "disputed",
      "superseded",
      "debunked",
    ]);
    expect(propsOf("feedback").veredicto.enum).toEqual(["useful", "contradicts"]);
    expect(propsOf("search").capa.enum).toEqual(["records", "raw", "all"]);
    expect(propsOf("search").estados.items?.enum).toEqual([
      "learning",
      "backed",
      "verified",
      "disputed",
      "superseded",
      "debunked",
    ]);
    expect(propsOf("read").destino.enum).toEqual(["profile", "track"]);
    expect(propsOf("review_queue").estado.enum).toEqual([
      "pending",
      "accepted",
      "dismissed",
    ]);
    expect(propsOf("resolve_review").resolucion.enum).toEqual([
      "accepted",
      "dismissed",
    ]);
    expect(propsOf("run_curator").tareas.items?.enum).toEqual([
      "destilar",
      "reconciliar",
      "tracks",
      "profile",
      "estados",
    ]);

    // Deuda H8 cerrada: `run_curator.timeout_ms` está en el schema con
    // su rango real (0 = sin timeout; máximo CURATOR_MAX_TIMEOUT_MS).
    interface NumProp extends Prop {
      minimum?: number;
      maximum?: number;
    }
    const numPropsOf = (name: string): Record<string, NumProp> =>
      propsOf(name) as unknown as Record<string, NumProp>;
    expect(numPropsOf("run_curator").timeout_ms.type).toBe("integer");
    expect(numPropsOf("run_curator").timeout_ms.minimum).toBe(0);
    expect(numPropsOf("run_curator").timeout_ms.maximum).toBe(
      CURATOR_MAX_TIMEOUT_MS,
    );
    expect(numPropsOf("run_curator").batch_size.minimum).toBe(1);
    expect(numPropsOf("run_curator").batch_size.maximum).toBe(
      CURATOR_MAX_BATCH_SIZE,
    );

    // Sin ruido: ni sentinels ni `default` (el sentinel de `.catch()` se
    // filtraba al schema en la variante descartada).
    for (const t of tools) {
      const json = JSON.stringify(t.inputSchema);
      expect(json, `schema de ${t.name}`).not.toContain("\u0000");
      for (const p of Object.values(propsOf(t.name))) {
        expect(p.default, `default en ${t.name}`).toBeUndefined();
      }
    }
  });

  it("flujo end-to-end capture → remember → search → get → feedback", async () => {
    await setup();
    const client = await connectMcp();

    const cap = (await call(client, "capture", {
      texto: "París es la capital de Francia",
      fuente: "test-h8",
    })) as { id: string; capa: string };
    expect(cap.capa).toBe("raw");
    expect(cap.id).toMatch(/^[0-9a-f-]{36}$/);

    const rem = (await call(client, "remember", {
      texto: "París es la capital de Francia",
      tipo: "fact",
      keywords: ["parís", "capital"],
      fuente: "test-h8",
    })) as { id: string; tipo: string; estado: string };
    expect(rem.tipo).toBe("fact");
    expect(rem.estado).toBe("learning");

    const search = (await call(client, "search", {
      query: "capital de Francia",
      limite: 5,
    })) as { hits: { id: string; capa: string; tipo: string; estado: string; score: number }[] };
    expect(search.hits.length).toBeGreaterThan(0);
    const hit = search.hits.find((h) => h.id === rem.id);
    expect(hit).toBeDefined();
    expect(hit?.capa).toBe("records");
    expect(typeof hit?.score).toBe("number");

    const get = (await call(client, "get", { id: rem.id })) as {
      id: string;
      tipo: string;
      estado: string;
      texto: string;
      evidencia: unknown[];
      historial_estados: { a: string; actor: string }[];
      feedback_resumen: { useful: number; contradicts: number };
    };
    expect(get.id).toBe(rem.id);
    expect(get.tipo).toBe("fact");
    // Presenter: snake_case + ISO.
    expect(get.historial_estados.length).toBeGreaterThan(0);
    expect(get.historial_estados[0]?.a).toBe("learning");
    expect(get.feedback_resumen).toEqual({ useful: 0, contradicts: 0 });

    const fb = (await call(client, "feedback", {
      id: rem.id,
      veredicto: "useful",
      nota: "verificado en test",
    })) as { id: string; registrado: boolean };
    expect(fb.registrado).toBe(true);
  });

  it("set_state audita y feedback contradicts (sin id) encoló revisión que resolve_review cierra", async () => {
    await setup();
    const client = await connectMcp();

    const a = (await call(client, "remember", { texto: "Afirmación A", tipo: "fact" })) as { id: string };

    const st = (await call(client, "set_state", {
      id: a.id,
      estado: "verified",
      justificacion: "corroborado",
    })) as { id: string; estado_anterior: string; estado: string };
    expect(st.estado).toBe("verified");
    expect(st.estado_anterior).toBe("learning");

    // contradicts SIN contradice_id → disputed + item en review_items (D13).
    await call(client, "feedback", {
      id: a.id,
      veredicto: "contradicts",
      nota: "algo lo contradice",
    });
    const gotA = (await call(client, "get", { id: a.id })) as { estado: string };
    expect(gotA.estado).toBe("disputed");

    const queue = (await call(client, "review_queue", { estado: "pending" })) as {
      items: { id: string; kind: string; resumen: string }[];
      pendientes_total: number;
    };
    expect(queue.pendientes_total).toBeGreaterThanOrEqual(1);
    const item = queue.items.find((i) => i.kind === "contradiction");
    expect(item).toBeDefined();

    // resolve_review dismissed cierra el item (nunca se borra).
    const res = (await call(client, "resolve_review", {
      id: (item as { id: string }).id,
      resolucion: "dismissed",
      nota: "falsa alarma",
    })) as { id: string; resolucion: string };
    expect(res.resolucion).toBe("dismissed");
  });

  it("feedback contradicts con contradice_id transiciona la fuente a disputed (target intacto)", async () => {
    await setup();
    const client = await connectMcp();

    const a = (await call(client, "remember", { texto: "Afirmación A", tipo: "fact" })) as { id: string };
    const b = (await call(client, "remember", { texto: "Afirmación B contradictoria", tipo: "fact" })) as { id: string };

    // La fuente (b) pasa a disputed; el target (a) NO cambia (lo reconcilia
    // el curador).
    await call(client, "feedback", {
      id: b.id,
      veredicto: "contradicts",
      contradice_id: a.id,
      nota: "choca con A",
    });
    const gotB = (await call(client, "get", { id: b.id })) as { estado: string };
    expect(gotB.estado).toBe("disputed");
    const gotA = (await call(client, "get", { id: a.id })) as { estado: string };
    expect(gotA.estado).toBe("learning");
  });

  it("update_record, list_tracks y read cubren el resto del contrato", async () => {
    await setup();
    const client = await connectMcp();

    const rem = (await call(client, "remember", { texto: "texto original", tipo: "fact" })) as { id: string };
    const upd = (await call(client, "update_record", {
      id: rem.id,
      texto: "texto editado",
    })) as { id: string; updated_at: string; changed: boolean };
    expect(upd.id).toBe(rem.id);
    expect(upd.changed).toBe(true);
    expect(typeof upd.updated_at).toBe("string");

    const tracks = (await call(client, "list_tracks", {})) as { tracks: unknown[] };
    expect(Array.isArray(tracks.tracks)).toBe(true);

    // profile aún no existe (lo crea el curador) → not_found del contrato.
    const err = await callErr(client, "read", { destino: "profile" });
    expect(err.code).toBe("not_found");
  });

  it("run_curator con tareas=estados corre end-to-end; sin config → curator_unavailable", async () => {
    await setup();
    const client = await connectMcp();

    // `estados` no necesita LLM ni Jev (P1-9): corre sin providers.
    const run = (await call(client, "run_curator", { tareas: ["estados"] })) as {
      job_id: string;
      resumen: Record<string, unknown>;
    };
    expect(run.job_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(run.resumen).toBeTypeOf("object");

    // Sin config de curador, el default (todas las tareas) exige LLM.
    const err = await callErr(client, "run_curator", {});
    expect(err.code).toBe("curator_unavailable");
  });

  it("errores del contrato: not_found y validation", async () => {
    await setup();
    const client = await connectMcp();

    const nf = await callErr(client, "get", { id: crypto.randomUUID() });
    expect(nf.code).toBe("not_found");

    const val = await callErr(client, "remember", { texto: "", tipo: "fact" });
    expect(val.code).toBe("validation");
  });
});

describe("H8: auth bearer y bind", () => {
  it("con token: sin auth → 401; con bearer → conecta", async () => {
    await setup(TOKEN);
    // Sin Authorization → el transporte recibe 401 al inicializar.
    await expect(connectMcp()).rejects.toThrow();

    // Con bearer → conecta y lista tools.
    const client = await connectMcp(TOKEN);
    const { tools } = await client.listTools();
    expect(tools.length).toBe(EXPECTED_TOOLS.length);
  });

  it("identidad por conexión: el actor es el clientInfo.name del cliente", async () => {
    await setup();
    const client = await connectMcp(null, "agente-x");
    const rem = (await call(client, "remember", { texto: "identidad", tipo: "fact" })) as { id: string };
    const get = (await call(client, "get", { id: rem.id })) as { creado_por: string };
    expect(get.creado_por).toBe("agente-x");
  });

  it("sin token: resolveUiBind fuerza loopback y /mcp es reachable en 127.0.0.1", async () => {
    const bind = resolveUiBind(
      { host: "0.0.0.0", port: 0, token: null },
      { host: "127.0.0.1", port: 8787 },
    );
    expect(bind.host).toBe("127.0.0.1");
    expect(bind.token).toBeNull();

    await setup(); // sin token
    const client = await connectMcp(); // sin auth
    const { tools } = await client.listTools();
    expect(tools.length).toBe(EXPECTED_TOOLS.length);
  });

  it("/mcp responde 404 a sesión inexistente y 401 sin token", async () => {
    await setup(TOKEN);
    // POST sin sesión ni auth → 401.
    const noAuth = await fetch(`http://127.0.0.1:${ctx?.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(noAuth.status).toBe(401);

    // Con auth pero sesión inexistente → 404.
    const badSession = await fetch(`http://127.0.0.1:${ctx?.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TOKEN}`,
        "Mcp-Session-Id": "sesion-que-no-existe",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badSession.status).toBe(404);
  });
});