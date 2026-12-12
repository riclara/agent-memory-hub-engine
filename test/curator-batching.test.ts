// Lotes del curador por PRESUPUESTO DE CARACTERES.
//
// Medido en un E2E real: la latencia del LLM crece superlineal con el prompt
// (2 raws/1 KB → 12 s; 20 raws/19 KB → 120 s), y con el timeout HTTP de 60 s
// el lote de 20 SIEMPRE fallaba. El lote se corta por tamaño.
//
// Dic 2026 (2ª incidencia): `refreshProfile` era el único paso del curador
// sin acotar — su payload creció con la memoria (profile + todos los tracks
// + 50 records ≈ 40–50 KB) y el timeout HTTP de 180 s cayó exacto
// (`curador LLM: timeout HTTP`, job c6dd962c). La evidencia del profile se
// recorta con el mismo principio (`recortarPorPresupuesto`).
import { describe, it, expect } from "vitest";
import { splitByChars, recortarPorPresupuesto } from "../src/curator/pipeline.js";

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

describe("recortarPorPresupuesto — evidencia del profile (etapa 8)", () => {
  it("acumula desde el frente y corta en el primer ítem que no entra", () => {
    const items = ["a".repeat(100), "b".repeat(100), "c".repeat(100)];
    const r = recortarPorPresupuesto(items, (s) => s.length, 250);
    expect(r.kept).toEqual(["a".repeat(100), "b".repeat(100)]);
    expect(r.usados).toBe(200);
    expect(r.descartados).toBe(1);
  });

  it("no salta ítems grandes para meter chicos (el orden es semántico)", () => {
    const items = ["x".repeat(200), "y".repeat(50), "z".repeat(50)];
    const r = recortarPorPresupuesto(items, (s) => s.length, 150);
    // "y" cabría, pero cortar en el primero que NO entra mantiene la
    // noción de ventana (lo descartado es lo más viejo, no un hueco).
    expect(r.kept).toEqual([]);
    expect(r.descartados).toBe(3);
  });

  it("presupuesto agotado por la lista anterior = 0 descartados de la siguiente", () => {
    const r = recortarPorPresupuesto(["abc"], () => 3, 0);
    expect(r.kept).toEqual([]);
  });

  it("lista que entra completa: nada descartado", () => {
    const r = recortarPorPresupuesto(["a", "b"], (s) => s.length, 10);
    expect(r.kept).toEqual(["a", "b"]);
    expect(r.descartados).toBe(0);
  });
});
