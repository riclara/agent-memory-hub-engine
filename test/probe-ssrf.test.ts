// P1-2: guard SSRF de los probes de configuración (H9).
//
// `assertProbeUrl` valida el destino antes de cualquier fetch: bloquea
// metadata/link-local/CGNAT siempre, exige allowlist para privados y
// no sigue redirects. `readCapped` limita la lectura del body.
// Sin red: solo IPs literales, loopback y fetch stubbeado.
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  assertProbeUrl,
  readCapped,
  probeCurator,
  probeDecision,
} from "../src/settings/probe.js";
import { isBlockedProbeHost } from "../src/net/probe-guard.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("assertProbeUrl (P1-2)", () => {
  it("rechaza 169.254.169.254 (metadata)", async () => {
    await expect(
      assertProbeUrl("http://169.254.169.254/latest/meta-data"),
    ).rejects.toThrow();
  });

  it("rechaza IPv4-mapeada ::ffff:169.254.169.254", async () => {
    await expect(
      assertProbeUrl("http://[::ffff:169.254.169.254]/"),
    ).rejects.toThrow();
  });

  it("rechaza 100.100.100.200 (metadata Alibaba)", async () => {
    await expect(assertProbeUrl("http://100.100.100.200/")).rejects.toThrow();
  });

  it("rechaza fe80::/10 (link-local IPv6)", async () => {
    await expect(assertProbeUrl("http://[fe80::1]/")).rejects.toThrow();
  });

  it("acepta localhost y 127.0.0.1 (loopback)", async () => {
    await expect(assertProbeUrl("http://localhost:4000")).resolves.toBeUndefined();
    await expect(assertProbeUrl("http://127.0.0.1:4000")).resolves.toBeUndefined();
  });

  it("10.x solo si está en probe_allowed_hosts", async () => {
    await expect(assertProbeUrl("http://10.0.0.5")).rejects.toThrow();
    await expect(
      assertProbeUrl("http://10.0.0.5", ["10.0.0.5"]),
    ).resolves.toBeUndefined();
    // El allowlist también cubre 172.16/12 y 192.168/16.
    await expect(
      assertProbeUrl("http://192.168.1.10", ["192.168.1.10"]),
    ).resolves.toBeUndefined();
    await expect(assertProbeUrl("http://192.168.1.10")).rejects.toThrow();
  });

  it("B1: los rangos bloqueados ganan a la allowlist", async () => {
    await expect(
      assertProbeUrl("http://169.254.169.254", ["169.254.169.254"]),
    ).rejects.toThrow();
    await expect(
      assertProbeUrl("http://100.100.100.200", ["100.100.100.200"]),
    ).rejects.toThrow();
    await expect(
      assertProbeUrl("http://[fe80::1]", ["fe80::1"]),
    ).rejects.toThrow();
    // La allowlist SÍ habilita privados (no metadata).
    await expect(
      assertProbeUrl("http://10.0.0.5", ["10.0.0.5"]),
    ).resolves.toBeUndefined();
  });

  it("rechaza protocolos que no sean http/https", async () => {
    await expect(assertProbeUrl("ftp://x")).rejects.toThrow();
    await expect(assertProbeUrl("file:///etc/passwd")).rejects.toThrow();
  });

  it("R4: la allowlist matchea IPv4 mapeada (dotted y hex normalizado)", async () => {
    // El parser de URLs normaliza ::ffff:10.0.0.5 → ::ffff:a00:5.
    await expect(assertProbeUrl("http://[::ffff:10.0.0.5]")).rejects.toThrow(
      /privado/,
    );
    // Allowlist con la v4 dotted → debe aceptar.
    await expect(
      assertProbeUrl("http://[::ffff:10.0.0.5]", ["10.0.0.5"]),
    ).resolves.toBeUndefined();
    // Allowlist con la forma hex normalizada → debe aceptar.
    await expect(
      assertProbeUrl("http://[::ffff:10.0.0.5]", ["::ffff:a00:5"]),
    ).resolves.toBeUndefined();
    // Metadata mapeada sigue bloqueada CON o sin allowlist.
    await expect(
      assertProbeUrl("http://[::ffff:169.254.169.254]", ["169.254.169.254"]),
    ).rejects.toThrow();
  });

  it("IPv6 ULA fc00::/7 y site-local fec0::/10 cuentan como privados (residual review)", async () => {
    // Sin allowlist → rechazados (como los privados IPv4).
    await expect(assertProbeUrl("http://[fc00::1]")).rejects.toThrow(/privado/);
    await expect(assertProbeUrl("http://[fec0::1]")).rejects.toThrow(/privado/);
    // Con allowlist → aceptados.
    await expect(
      assertProbeUrl("http://[fc00::1]", ["fc00::1"]),
    ).resolves.toBeUndefined();
    await expect(
      assertProbeUrl("http://[fec0::1]", ["fec0::1"]),
    ).resolves.toBeUndefined();
    // fd00:ec2::254 (metadata AWS vía ULA) sigue bloqueado, con o sin allowlist.
    await expect(
      assertProbeUrl("http://[fd00:ec2::254]", ["fd00:ec2::254"]),
    ).rejects.toThrow();
  });

  it("rechaza URLs inválidas", async () => {
    await expect(assertProbeUrl("no-es-url")).rejects.toThrow();
  });
});

describe("readCapped (P1-2)", () => {
  it("un body de 1 MB no se lee entero (cap 8 KB)", async () => {
    let canceled = false;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const res = new Response(stream);
    const text = await readCapped(res);
    expect(text.length).toBeLessThanOrEqual(8192);
    expect(canceled).toBe(true);
  });

  it("el cap es por BYTES, no por caracteres (nit review P1-2)", async () => {
    // "é" = 2 bytes en UTF-8. Con un cap de 8192 bytes, la lectura se
    // detiene tras 4 chunks de 1024 caracteres → 4096 caracteres.
    // (Contar caracteres habría devuelto 8192 caracteres = 16 KB.)
    const chunk = new TextEncoder().encode("é".repeat(1024)); // 2048 bytes
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const text = await readCapped(new Response(stream));
    expect(text.length).toBe(4096);
  });
});

describe("probeCurator no sigue redirects (P1-2)", () => {
  it("un 302 con Location a metadata → ok:false y un solo fetch", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("", {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeCurator({
      url: "http://127.0.0.1:9/v1/chat/completions",
      model: "m",
    });
    expect(r.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("un destino metadata no llega a fetch", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeCurator({
      url: "http://169.254.169.254/v1/chat/completions",
      model: "m",
    });
    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    // Nit del review: un rechazo del guard se distingue de "inalcanzable".
    expect(r.detail.startsWith("Destino rechazado:")).toBe(true);
  });
});

describe("probeDecision pasa por el guard (B2)", () => {
  it("metadata → ok:false y fetch no llamado", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeDecision({
      url: "http://169.254.169.254/v1/systemone",
      provider: "jev",
      apiKey: "K",
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("destino");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("privado sin allowlist → ok:false y fetch no llamado", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeDecision({
      url: "http://10.0.0.5/v1/systemone",
      provider: "jev",
      apiKey: "K",
    });
    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("privado con allowlist → fetch sí llamado", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          answers: { duplicate: { type: "noul", noul: 0.9 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeDecision({
      url: "http://10.0.0.5/v1/systemone",
      provider: "jev",
      apiKey: "K",
      allowedHosts: ["10.0.0.5"],
    });
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("302 a metadata → ok:false y un solo fetch", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("", {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await probeDecision({
      url: "http://127.0.0.1:9/v1/systemone",
      provider: "jev",
      apiKey: "K",
    });
    expect(r.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


describe("isBlockedProbeHost (R7/N1)", () => {
  it("detecta rangos bloqueados en forma literal", () => {
    expect(isBlockedProbeHost("169.254.169.254")).toBe(true);
    expect(isBlockedProbeHost("100.100.100.200")).toBe(true);
    expect(isBlockedProbeHost("100.64.0.5")).toBe(true);
    expect(isBlockedProbeHost("fe80::1")).toBe(true);
    expect(isBlockedProbeHost("fd00:ec2::254")).toBe(true);
    expect(isBlockedProbeHost("::ffff:169.254.169.254")).toBe(true);
  });

  it("NO marca privados legítimos ni hostnames", () => {
    expect(isBlockedProbeHost("10.0.0.5")).toBe(false);
    expect(isBlockedProbeHost("192.168.1.10")).toBe(false);
    expect(isBlockedProbeHost("fc00::1")).toBe(false);
    expect(isBlockedProbeHost("mi-llm.local")).toBe(false);
  });

  it("N1: normaliza IPv6 expandida/mayúscula antes de comparar", () => {
    // El guard de runtime sí bloquea estas formas (normaliza la URL);
    // la validación de config debe matchear el mismo criterio.
    expect(isBlockedProbeHost("fd00:0ec2:0:0:0:0:0:254")).toBe(true);
    expect(isBlockedProbeHost("FD00:EC2::254")).toBe(true);
    expect(isBlockedProbeHost("FE80:0:0:0:0:0:0:1")).toBe(true);
    // N1-1: IPv4-mapeada en forma expandida también se detecta.
    expect(isBlockedProbeHost("0:0:0:0:0:ffff:169.254.169.254")).toBe(true);
    expect(
      isBlockedProbeHost("0000:0000:0000:0000:0000:ffff:a9fe:a9fe"),
    ).toBe(true);
    // Y una ULA expandida legítima sigue sin marcarse.
    expect(isBlockedProbeHost("fd00:0:0:0:0:0:0:1")).toBe(false);
  });
});
