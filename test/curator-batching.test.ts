// Lotes del curador por PRESUPUESTO DE CARACTERES.
//
// Medido en un E2E real: la latencia del LLM crece superlineal con el prompt
// (2 raws/1 KB → 12 s; 20 raws/19 KB → 120 s), y con el timeout HTTP de 60 s
// el lote de 20 SIEMPRE fallaba. El lote se corta por tamaño.
import { describe, it, expect } from "vitest";
import { splitByChars } from "../src/curator/pipeline.js";

const r = (text: string, id = text) => ({ id, text, createdAt: new Date() });

describe("splitByChars", () => {
  it("corta cuando el grupo supera el presupuesto", () => {
    const raws = [r("a".repeat(1000)), r("b".repeat(1000)), r("c".repeat(1000))];
    const g = splitByChars(raws, 2500);
    expect(g).toHaveLength(2);
    expect(g[0]).toHaveLength(2);
    expect(g[1]).toHaveLength(1);
  });

  it("mantiene el orden (el watermark depende de eso)", () => {
    const raws = [r("1"), r("2"), r("3")].map((x) => ({ ...x, text: "x".repeat(10) }));
    expect(splitByChars(raws, 15).flat().map((x) => x.text.length)).toEqual([10, 10, 10]);
    expect(splitByChars(raws, 15).map((g) => g.length)).toEqual([1, 1, 1]);
  });

  it("un raw más grande que el presupuesto va solo (no se puede partir)", () => {
    const g = splitByChars([r("a".repeat(50_000)), r("b")], 1000);
    expect(g).toHaveLength(2);
    expect(g[0]).toHaveLength(1);
    expect(g[0][0].text.length).toBe(50_000);
  });

  it("presupuesto <= 0 = un solo grupo (comportamiento viejo)", () => {
    const raws = [r("a".repeat(10)), r("b".repeat(10))];
    expect(splitByChars(raws, 0)).toHaveLength(1);
  });

  it("no pierde ni duplica raws", () => {
    const raws = Array.from({ length: 20 }, (_, i) => r("z".repeat(300 + i)));
    const flat = splitByChars(raws, 1000).flat();
    expect(flat).toHaveLength(20);
    expect(new Set(flat.map((x) => x.id)).size).toBe(20);
  });
});

describe("reserva de tiempo para las etapas narrativas", () => {
  it("batchReserveMs: 20% con tope de 2 min, y 0 con timeouts cortos", async () => {
    const { batchReserveMs } = await import("../src/curator/pipeline.js");
    expect(batchReserveMs(0)).toBe(0);
    expect(batchReserveMs(30_000)).toBe(0); // timeout corto: no reserva
    expect(batchReserveMs(300_000)).toBe(60_000); // 20%
    expect(batchReserveMs(1_800_000)).toBe(120_000); // tope
  });
});
