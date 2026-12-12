// Reintentos de errores transitorios en las llamadas al LLM/provider (dic
// 2026): LiteLLM cierra de forma intermitente las conexiones keep-alive
// (UND_ERR_SOCKET "other side closed") y un solo corte tumaba la corrida
// completa. postJson reintenta con backoff acotado (3 intentos, 500/1000 ms)
// los errores de red transitorios y los 502/503/504; el resto falla
// inmediato. Reintentar es seguro: el lote no escribe hasta el commit y el
// watermark solo avanza en tx commiteadas.
import { describe, it, expect, afterEach, vi } from "vitest";
import { OpenAICompatibleLLM } from "../src/curator/providers.js";
import { ToolError } from "../src/memory/errors.js";

function okLlm(content = '{"records":[]}'): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Fallo de fetch con code estilo undici en la cadena de causas. */
function falloRed(code: string, message = "other side closed"): TypeError {
  const cause = new Error(message);
  (cause as NodeJS.ErrnoException).code = code;
  return new TypeError("fetch failed", { cause });
}

function llm(): OpenAICompatibleLLM {
  return new OpenAICompatibleLLM("http://llm.local/v1", "m");
}

const lote = [{ id: "r1", text: "material de prueba" }];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reintentos de errores transitorios (postJson)", () => {
  it("UND_ERR_SOCKET intermitente: reintenta y la llamada termina bien", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(falloRed("UND_ERR_SOCKET"))
      .mockRejectedValueOnce(falloRed("UND_ERR_SOCKET"))
      .mockResolvedValueOnce(okLlm());
    vi.stubGlobal("fetch", fetchMock);

    const out = await llm().distill(lote);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(out).toEqual([]); // {"records":[]} parseado
  });

  it("HTTP 503: reintenta y la llamada termina bien", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("upstream caído", { status: 503 }))
      .mockResolvedValueOnce(okLlm());
    vi.stubGlobal("fetch", fetchMock);

    const out = await llm().distill(lote);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out).toEqual([]);
  });

  it("agota los intentos: falla con el error transitorio del último", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.reject(falloRed("UND_ERR_SOCKET")));
    vi.stubGlobal("fetch", fetchMock);

    await expect(llm().distill(lote)).rejects.toThrow(/UND_ERR_SOCKET/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // no más de lo pactado
  });

  it("error NO transitorio (HTTP 400): no reintenta", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("bad request", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(llm().distill(lote)).rejects.toThrow(/HTTP 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("provider caído (ECONNREFUSED): no reintenta (falla inmediato)", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.reject(falloRed("ECONNREFUSED", "connect ECONNREFUSED")),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(llm().distill(lote)).rejects.toThrow(/ECONNREFUSED/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancelación de la corrida durante el backoff: propaga el reason sin nuevos intentos", async () => {
    const ac = new AbortController();
    const motivo = new ToolError(
      "curator_cancelled",
      "cancelada por el usuario",
    );
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.reject(falloRed("UND_ERR_SOCKET")));
    vi.stubGlobal("fetch", fetchMock);

    const promesa = llm().distill(lote, { signal: ac.signal });
    // El primer intento falla al instante; se cancela durante el backoff de
    // 500 ms: no debe lanzarse un intento nuevo sobre la corrida abortada.
    setTimeout(() => ac.abort(motivo), 100);

    const err = await promesa.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("curator_cancelled");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("reintentos de JSON inválido del LLM (chatJson)", () => {
  // Dic 2026: «destilar: el LLM no devolvió JSON válido» tumaba la corrida
  // entera. El modelo es no-determinista: un segundo intento con el mismo
  // prompt suele devolver JSON válido. chatJson reintenta SOLO el fallo de
  // parseo (red/5xx los gestiona postJson), con el mismo tope + backoff.
  it("JSON inválido intermitente: reintenta y la llamada termina bien", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okLlm("esto no es json {sucio"))
      .mockResolvedValueOnce(okLlm('{"records":[]}'));
    vi.stubGlobal("fetch", fetchMock);

    const out = await llm().distill(lote);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out).toEqual([]); // {"records":[]} parseado en el 2º intento
  });

  it("JSON inválido persistente: agota los intentos y falla", async () => {
    // mockImplementation (no mockResolvedValue): cada intento necesita un
    // Response FRESCO — el body de un Response ya se consumió una vez.
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(okLlm("basura que nunca parsea")),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(llm().distill(lote)).rejects.toThrow(/no devolvió JSON válido/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // RETRY_ATTEMPTS, no más
  });

  it("ground (4b) también reintenta el JSON inválido", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okLlm("no es json"))
      .mockResolvedValueOnce(okLlm('{"decisiones":[]}'));
    vi.stubGlobal("fetch", fetchMock);

    const out = await llm().ground(
      [{ texto: "hecho", tipo: "fact", keywords: [] }],
      [],
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out).toEqual([]);
  });

  it("cancelación durante el backoff de JSON: propaga el reason sin nuevos intentos", async () => {
    const ac = new AbortController();
    const motivo = new ToolError(
      "curator_cancelled",
      "cancelada por el usuario",
    );
    const fetchMock = vi.fn().mockResolvedValue(okLlm("no es json")); // siempre inválido
    vi.stubGlobal("fetch", fetchMock);

    const promesa = llm().distill(lote, { signal: ac.signal });
    // Falla el parseo del 1er intento; se cancela durante el backoff de
    // 500 ms: no debe lanzarse un intento nuevo sobre la corrida abortada.
    setTimeout(() => ac.abort(motivo), 100);

    const err = await promesa.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("curator_cancelled");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
