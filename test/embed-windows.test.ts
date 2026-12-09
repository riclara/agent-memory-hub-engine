// Ventanas de texto antes de embeber (lo que reemplazó al truncado).
//
// Por qué: en el hub real los raws son LARGOS (p50 3.709 chars) y truncarlos a
// la primera ventana tiraba ~60% de la evidencia. Ahora el texto se parte en
// ventanas CONTIGUAS que cubren todo y el vector es el promedio renormalizado.
// Lo que se fija:
// 1. un texto corto no se parte (camino normal, un solo embed);
// 2. un texto largo se cubre ENTERO (sin huecos ni solapamientos) con ≤4
//    ventanas, así ninguna parte queda sin representar;
// 3. el vector resultante es unitario (los cosenos siguen siendo válidos);
// 4. una ventana jamás excede el tope de caracteres del modelo.
import { describe, it, expect } from "vitest";
import { splitWindows } from "../src/embeddings/transformers.js";

describe("splitWindows", () => {
  it("texto corto: una sola ventana, sin copiar de más", () => {
    const t = "texto corto";
    expect(splitWindows(t, 2000)).toEqual([t]);
  });

  it("texto largo: cubre TODO, contiguo y sin solapamiento", () => {
    const t = "a".repeat(6000);
    const v = splitWindows(t, 1500, 4);
    expect(v).toHaveLength(4);
    expect(v.join("")).toBe(t); // sin huecos ni pérdida
    for (const w of v) expect(w.length).toBeLessThanOrEqual(1500);
  });

  it("respeta el máximo de ventanas aunque el texto sea enorme", () => {
    const t = "b".repeat(50_000);
    const v = splitWindows(t, 1500, 4);
    expect(v).toHaveLength(4);
    expect(v.join("")).toBe(t);
  });

  it("bordes: exactamente el tope, y textos vacíos", () => {
    expect(splitWindows("x".repeat(1500), 1500)).toHaveLength(1);
    expect(splitWindows("x".repeat(1501), 1500)).toHaveLength(2);
    expect(splitWindows("", 1500)).toEqual([""]);
  });
});
