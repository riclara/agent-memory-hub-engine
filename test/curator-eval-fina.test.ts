// Arnés NEUTRAL EN GRANULARIDAD (gap 2.5): gold de proposiciones finas +
// cobertura parcial. Un record-resumen y varios atómicos deben puntuar de
// forma comparable (no se favorece al resumen).
import { describe, it, expect } from "vitest";
import {
  extraerProposicionesFinas,
  juzgarCoberturaParcial,
  medirExtraccionFina,
  type JsonAsker,
} from "../src/curator/eval.js";

class FakeAsker implements JsonAsker {
  calls: { what: string; user: string }[] = [];
  constructor(private readonly respuestas: Record<string, unknown>) {}
  async askJson(_s: string, user: string, what: string): Promise<unknown> {
    this.calls.push({ what, user });
    return this.respuestas[what];
  }
}

/** Juez heurístico: por proposición, fracción de tokens presentes en la unión
 * de records. Simula un juez "justo" (no premia resumen ni atomicidad). */
class TokenJudge implements JsonAsker {
  constructor(private readonly proposiciones: string[]) {}
  async askJson(_s: string, user: string, what: string): Promise<unknown> {
    if (what === "eval:proposiciones") {
      return { proposiciones: this.proposiciones };
    }
    const body = JSON.parse(user) as {
      proposiciones?: string[];
      records?: string[];
    };
    const records = body.records ?? [];
    const unidos = records.join(" ").toLowerCase();
    const cobertura = (body.proposiciones ?? []).map((p) => {
      const toks = p.toLowerCase().split(/\s+/).filter(Boolean);
      const present = toks.filter((t) => unidos.includes(t)).length;
      return toks.length ? present / toks.length : 1;
    });
    return { cobertura, fidelidad: records.map(() => true) };
  }
}

describe("eval fina (2.5): proposiciones y cobertura parcial", () => {
  it("parsea proposiciones y descarta vacías", async () => {
    const asker = new FakeAsker({
      "eval:proposiciones": { proposiciones: ["A = 1", " ", "B = 2 "] },
    });
    expect(await extraerProposicionesFinas(asker, "raw")).toEqual(["A = 1", "B = 2"]);
  });

  it("valida largos y rango 0..1 de cobertura", async () => {
    const asker = new FakeAsker({
      "eval:cobertura": { cobertura: [1, 0.5], fidelidad: [true] },
    });
    await expect(
      juzgarCoberturaParcial(asker, "raw", ["P1"], ["r1"]),
    ).rejects.toThrow(/cobertura/);

    const fueraDeRango = new FakeAsker({
      "eval:cobertura": { cobertura: [1.5], fidelidad: [true] },
    });
    await expect(
      juzgarCoberturaParcial(fueraDeRango, "raw", ["P1"], ["r1"]),
    ).rejects.toThrow(/cobertura\[0\]/);
  });

  it("medirExtraccionFina promedia cobertura parcial y lista incompletas", async () => {
    const asker = new FakeAsker({
      "eval:proposiciones": { proposiciones: ["P1", "P2", "P3"] },
      "eval:cobertura": { cobertura: [1, 0.5, 0], fidelidad: [true, false] },
    });
    const s = await medirExtraccionFina(asker, "raw", ["r1", "r2"]);
    expect(s.integrity).toBeCloseTo(0.5);
    expect(s.accuracy).toBeCloseTo(0.5);
    expect(s.incompletas.map((x) => x.proposicion)).toEqual(["P2", "P3"]);
    expect(s.infieles).toEqual(["r2"]);
  });

  it("NEUTRALIDAD: resumen y atómicos dan la misma cobertura", async () => {
    // Tres datos; un resumen único los menciona todos; tres atómicos, uno cada uno.
    const props = ["alpha beta gamma", "delta epsilon zeta", "eta theta iota"];
    const resumen = ["alpha beta gamma delta epsilon zeta eta theta iota"];
    const atomicos = ["alpha beta gamma", "delta epsilon zeta", "eta theta iota"];
    const judge = new TokenJudge(props);

    const sResumen = await medirExtraccionFina(judge, "raw", resumen);
    const sAtomicos = await medirExtraccionFina(judge, "raw", atomicos);

    expect(sResumen.integrity).toBeCloseTo(1);
    expect(sAtomicos.integrity).toBeCloseTo(1);
    // Ninguno se ve penalizado por su granularidad.
    expect(sAtomicos.integrity).toBeCloseTo(sResumen.integrity);
  });

  it("un resumen PARCIAL se mide como parcial (no se infla)", async () => {
    const props = ["alpha beta gamma", "delta epsilon zeta"];
    const parcial = ["alpha beta gamma"]; // solo cubre la primera
    const judge = new TokenJudge(props);
    const s = await medirExtraccionFina(judge, "raw", parcial);
    expect(s.integrity).toBeCloseTo(0.5);
    expect(s.incompletas.map((x) => x.proposicion)).toContain("delta epsilon zeta");
  });
});
