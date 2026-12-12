import { describe, it, expect } from "vitest";
import {
  medirExtraccion,
  extraerHechos,
  juzgarExtraccion,
  agregarMetricas,
  type JsonAsker,
} from "../src/curator/eval.js";
import type { ProviderCallOptions } from "../src/curator/types.js";

class FakeAsker implements JsonAsker {
  calls: { system: string; user: string; what: string }[] = [];
  constructor(private readonly respuestas: Record<string, unknown>) {}
  async askJson(
    system: string,
    user: string,
    what: string,
    _opts?: ProviderCallOptions,
  ): Promise<unknown> {
    this.calls.push({ system, user, what });
    return this.respuestas[what];
  }
}

describe("eval 2.4: extraerHechos", () => {
  it("parsea y descarta hechos vacíos", async () => {
    const asker = new FakeAsker({
      "eval:hechos": { hechos: ["A", "  ", "B "] },
    });
    expect(await extraerHechos(asker, "raw")).toEqual(["A", "B"]);
    expect(asker.calls[0].what).toBe("eval:hechos");
    expect(asker.calls[0].user).toBe("raw");
  });

  it("error si la respuesta no trae 'hechos'", async () => {
    const asker = new FakeAsker({ "eval:hechos": { nope: [] } });
    await expect(extraerHechos(asker, "raw")).rejects.toThrow(/hechos/);
  });
});

describe("eval 2.4: juzgarExtraccion", () => {
  it("valida que los largos coincidan", async () => {
    const asker = new FakeAsker({
      "eval:juicio": { cobertura: [true], fidelidad: [true, false] },
    });
    await expect(
      juzgarExtraccion(asker, "raw", ["A", "B"], ["r1"]),
    ).rejects.toThrow(/cobertura.*1.*2|cobertura/);
  });

  it("error si 'fidelidad' no es arreglo", async () => {
    const asker = new FakeAsker({
      "eval:juicio": { cobertura: [true], fidelidad: "sí" },
    });
    await expect(
      juzgarExtraccion(asker, "raw", ["A"], ["r1"]),
    ).rejects.toThrow(/fidelidad/);
  });
});

describe("eval 2.4: medirExtraccion", () => {
  it("calcula integrity/accuracy y lista faltantes/infieles", async () => {
    const asker = new FakeAsker({
      "eval:hechos": { hechos: ["A", "B", "C"] },
      "eval:juicio": {
        cobertura: [true, false, true],
        fidelidad: [true, false],
      },
    });
    const s = await medirExtraccion(asker, "raw", ["r1", "r2"]);
    expect(s.integrity).toBeCloseTo(2 / 3);
    expect(s.accuracy).toBeCloseTo(1 / 2);
    expect(s.faltantes).toEqual(["B"]);
    expect(s.infieles).toEqual(["r2"]);
    expect(s.hechos).toEqual(["A", "B", "C"]);
    // dos llamadas: hechos + juicio
    expect(asker.calls.map((c) => c.what)).toEqual(["eval:hechos", "eval:juicio"]);
  });

  it("sin hechos gold → integrity 1 (nada que perder)", async () => {
    const asker = new FakeAsker({
      "eval:hechos": { hechos: [] },
      "eval:juicio": { cobertura: [], fidelidad: [true] },
    });
    const s = await medirExtraccion(asker, "raw", ["r1"]);
    expect(s.integrity).toBe(1);
    expect(s.accuracy).toBe(1);
  });

  it("sin records → accuracy 1 (no hay fabricación) e integrity 0 si había hechos", async () => {
    const asker = new FakeAsker({
      "eval:hechos": { hechos: ["A"] },
      "eval:juicio": { cobertura: [false], fidelidad: [] },
    });
    const s = await medirExtraccion(asker, "raw", []);
    expect(s.integrity).toBe(0);
    expect(s.accuracy).toBe(1);
    expect(s.faltantes).toEqual(["A"]);
  });
});

describe("eval 2.4: agregarMetricas", () => {
  it("promedia por muestra y suma conteos", async () => {
    const mk = async (h: string[], c: boolean[], r: string[], f: boolean[]) => {
      const asker = new FakeAsker({
        "eval:hechos": { hechos: h },
        "eval:juicio": { cobertura: c, fidelidad: f },
      });
      return medirExtraccion(asker, "raw", r);
    };
    const s1 = await mk(["A"], [true], ["r1"], [true]); // 1, 1
    const s2 = await mk(["A", "B"], [true, false], ["r1"], [false]); // 0.5, 0
    const agg = agregarMetricas([s1, s2]);
    expect(agg.muestras).toBe(2);
    expect(agg.hechos).toBe(3);
    expect(agg.records).toBe(2);
    expect(agg.integrity).toBeCloseTo((1 + 0.5) / 2);
    expect(agg.accuracy).toBeCloseTo((1 + 0) / 2);
  });
});
