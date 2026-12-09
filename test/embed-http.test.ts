// Embeddings por HTTP (servidor OpenAI-compatible del operador).
//
// Caso de uso real: `bge-m3` in-process tarda 4,35 s por raw en un CPU sin
// AVX-512/VNNI; el operador ya tiene un servidor propio sirviendo embeddings
// (vLLM/TEI/Ollama detrás de LiteLLM) y el hub puede pedírselos.
//
// Lo que se fija:
// 1. protocolo correcto (`POST {url}/embeddings` con `{model, input}`);
// 2. un vector por input, EN ORDEN (el protocolo permite `index` desordenado);
// 3. dimensión distinta a la configurada → error claro, no basura indexada;
// 4. respuesta malformada → error, nunca vectores inventados;
// 5. prefijos por modelo y tope de caracteres, igual que el camino local;
// 6. la factory despacha por `provider` y el default sigue siendo local.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  HttpEmbeddingProvider,
  createEmbeddingProvider,
} from "../src/embeddings/index.js";
import { validateEmbeddingValue } from "../src/config.js";

let server: Server;
let baseUrl: string;
let ultimoBody: { model?: string; input?: string[] } | null = null;
let responder: (body: { model?: string; input?: string[] }) => {
  status: number;
  json: unknown;
};

beforeEach(async () => {
  ultimoBody = null;
  responder = (body) => ({
    status: 200,
    json: {
      data: (body.input ?? []).map((_, i) => ({
        index: i,
        embedding: Array.from({ length: 4 }, (_, d) => (i + 1) * (d + 1)),
      })),
    },
  });
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      ultimoBody = JSON.parse(raw || "{}");
      const r = responder(ultimoBody ?? {});
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.json));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()));
});

const provider = () =>
  new HttpEmbeddingProvider({ model_id: "bge-m3", dim: 4, url: baseUrl });

describe("embeddings HTTP", () => {
  it("manda {model, input} a /embeddings y devuelve un vector por texto", async () => {
    const vecs = await provider().embed(["uno", "dos", "tres"]);
    expect(ultimoBody).toEqual({ model: "bge-m3", input: ["uno", "dos", "tres"] });
    expect(vecs).toHaveLength(3);
    expect(Array.from(vecs[0])).toEqual([1, 2, 3, 4]);
    expect(Array.from(vecs[2])).toEqual([3, 6, 9, 12]);
  });

  it("respeta `index` cuando el servidor devuelve desordenado", async () => {
    responder = (body) => ({
      status: 200,
      json: {
        data: (body.input ?? [])
          .map((_, i) => ({ index: i, embedding: [i, i, i, i] }))
          .reverse(),
      },
    });
    const vecs = await provider().embed(["a", "b", "c"]);
    expect(vecs.map((v) => v[0])).toEqual([0, 1, 2]);
  });

  it("dimensión distinta a config → error que dice qué llegó", async () => {
    responder = () => ({
      status: 200,
      json: { data: [{ index: 0, embedding: [1, 2, 3] }] },
    });
    await expect(provider().embed(["x"])).rejects.toThrow(/dimensión 3.*se esperaba 4/);
  });

  it("respuesta malformada o cantidad distinta → error", async () => {
    responder = () => ({ status: 200, json: { data: [] } });
    await expect(provider().embed(["x"])).rejects.toThrow(/esperaba 1 vectores/);
    responder = () => ({ status: 200, json: { data: [{ index: 0 }] } });
    await expect(provider().embed(["x"])).rejects.toThrow(/no es un array/);
  });

  it("HTTP no-2xx → error con status y cuerpo", async () => {
    responder = () => ({ status: 503, json: { error: "sin modelo cargado" } });
    await expect(provider().embed(["x"])).rejects.toThrow(/HTTP 503/);
  });

  it("aplica prefijos y manda VENTANAS contiguas (no trunca)", async () => {
    const p = new HttpEmbeddingProvider({
      model_id: "multilingual-e5-small",
      dim: 4,
      url: baseUrl,
      max_chars: 12,
    });
    await p.embed(["texto de documento largo"]);
    const entradas = ultimoBody?.input ?? [];
    // prefijo "passage: " + texto, partido en ventanas de ≤12 chars que
    // cubren TODO (mismo criterio que el provider local: no se pierde texto).
    expect(entradas.length).toBeGreaterThan(1);
    expect(entradas.join("")).toBe("passage: texto de documento largo");
    for (const e of entradas) expect(e.length).toBeLessThanOrEqual(12);
  });

  it("promedia las ventanas y devuelve UN vector unitario por texto", async () => {
    responder = (body) => ({
      status: 200,
      // Cada ventana recibe el mismo vector [1,0,0,0]: el promedio debe ser
      // el mismo y quedar normalizado.
      json: {
        data: (body.input ?? []).map((_, i) => ({
          index: i,
          embedding: [2, 0, 0, 0],
        })),
      },
    });
    const p = new HttpEmbeddingProvider({
      model_id: "bge-m3",
      dim: 4,
      url: baseUrl,
      max_chars: 10,
    });
    const [vec] = await p.embed(["un texto suficientemente largo para partir"]);
    expect(Array.from(vec).map((x) => Math.round(x * 100) / 100)).toEqual([1, 0, 0, 0]);
  });

  it("la factory despacha por provider y el default es local", () => {
    // Con provider http la factory envuelve con respaldo local (ver el bloque
    // de fallback): el HTTP puro se obtiene con `fallback_local: false`.
    const http = createEmbeddingProvider(
      {
        model_id: "bge-m3",
        dim: 1024,
        provider: "http",
        url: baseUrl,
        fallback_local: false,
      },
      "/tmp",
    );
    expect(http).toBeInstanceOf(HttpEmbeddingProvider);
    const local = createEmbeddingProvider(
      { model_id: "bge-m3", dim: 1024 },
      "/tmp",
    );
    expect(local).not.toBeInstanceOf(HttpEmbeddingProvider);
    expect(local.modelId).toBe("bge-m3");
  });
});

describe("validación de config.embedding con provider http", () => {
  it("acepta http con url y rechaza lo incompleto", () => {
    expect(
      validateEmbeddingValue({
        model_id: "bge-m3",
        dim: 1024,
        provider: "http",
        url: "http://pico:4000/v1",
      }),
    ).toEqual([]);
    expect(
      validateEmbeddingValue({ model_id: "bge-m3", dim: 1024, provider: "http" }),
    ).toContain(
      "config.embedding.url requerida con provider=http (http(s)://host:puerto/v1)",
    );
    expect(
      validateEmbeddingValue({ model_id: "bge-m3", dim: 1024, provider: "rpc" }),
    ).toContain('config.embedding.provider inválido (rpc): "local" | "http"');
    expect(
      validateEmbeddingValue({
        model_id: "bge-m3",
        dim: 1024,
        provider: "http",
        url: "pico:4000",
      }),
    ).toContain(
      "config.embedding.url requerida con provider=http (http(s)://host:puerto/v1)",
    );
    expect(
      validateEmbeddingValue({
        model_id: "bge-m3",
        dim: 1024,
        provider: "http",
        url: "http://pico:4000/v1",
        typo: 1,
      }),
    ).toContain('config.embedding: clave desconocida "typo"');
  });
});

describe("fallback local cuando el servidor falla", () => {
  /** Provider local fake, mismo modelo y dimensión que el remoto. */
  const localFake = (llamadas: { n: number }) => ({
    modelId: "bge-m3",
    dim: 4,
    embed: async (texts: string[]) => {
      llamadas.n += 1;
      return texts.map(() => Float32Array.from([0, 1, 0, 0]));
    },
  });

  it("si el remoto falla, devuelve el vector local (mismo modelo)", async () => {
    const { FallbackEmbeddingProvider } = await import("../src/embeddings/fallback.js");
    responder = () => ({ status: 500, json: { error: "boom" } });
    const llamadas = { n: 0 };
    const avisos: unknown[] = [];
    const p = new FallbackEmbeddingProvider(
      provider(),
      localFake(llamadas),
      { onFallback: (e) => avisos.push(e) },
    );
    const vecs = await p.embed(["hola", "chau"]);
    expect(vecs).toHaveLength(2);
    expect(Array.from(vecs[0])).toEqual([0, 1, 0, 0]);
    expect(llamadas.n).toBe(1);
    expect(avisos).toHaveLength(1); // avisa una sola vez
  });

  it("con el remoto sano no toca el local", async () => {
    const { FallbackEmbeddingProvider } = await import("../src/embeddings/fallback.js");
    const llamadas = { n: 0 };
    const p = new FallbackEmbeddingProvider(provider(), localFake(llamadas));
    const vecs = await p.embed(["uno"]);
    expect(llamadas.n).toBe(0);
    expect(Array.from(vecs[0])).toEqual([1, 2, 3, 4]);
  });

  it("cortocircuita tras 2 fallos y deja de intentar el remoto", async () => {
    const { FallbackEmbeddingProvider } = await import("../src/embeddings/fallback.js");
    let intentos = 0;
    responder = () => {
      intentos += 1;
      return { status: 503, json: {} };
    };
    let t = 0;
    const p = new FallbackEmbeddingProvider(provider(), localFake({ n: 0 }), {
      now: () => t,
      cooldownMs: 1000,
    });
    await p.embed(["a"]); // falla 1
    await p.embed(["b"]); // falla 2 → cortocircuito
    const trasDos = intentos;
    await p.embed(["c"]); // dentro del cooldown: no debería llamar al remoto
    expect(intentos).toBe(trasDos);
    t = 2000; // pasa el cooldown
    await p.embed(["d"]);
    expect(intentos).toBe(trasDos + 1);
  });

  it("rechaza envolver providers con modelo o dimensión distintos", async () => {
    const { FallbackEmbeddingProvider } = await import("../src/embeddings/fallback.js");
    expect(
      () =>
        new FallbackEmbeddingProvider(provider(), {
          modelId: "otro-modelo",
          dim: 4,
          embed: async () => [],
        }),
    ).toThrow(/fallback incompatible/);
    expect(
      () =>
        new FallbackEmbeddingProvider(provider(), {
          modelId: "bge-m3",
          dim: 8,
          embed: async () => [],
        }),
    ).toThrow(/fallback incompatible/);
  });

  it("la factory envuelve el HTTP con respaldo local salvo fallback_local=false", () => {
    const conFallback = createEmbeddingProvider(
      { model_id: "bge-m3", dim: 1024, provider: "http", url: baseUrl },
      "/tmp",
    );
    expect(conFallback.constructor.name).toBe("FallbackEmbeddingProvider");
    const sinFallback = createEmbeddingProvider(
      {
        model_id: "bge-m3",
        dim: 1024,
        provider: "http",
        url: baseUrl,
        fallback_local: false,
      },
      "/tmp",
    );
    expect(sinFallback.constructor.name).toBe("HttpEmbeddingProvider");
  });
});
