// Arnés del benchmark de recuperación (tools/bench-recall.mts).
//
// Por qué se testea: un benchmark sin tests propios es una caja negra donde
// cualquier bug del arnés se lee como "el sistema recupera mal". Estos tests
// fijan lo mínimo:
// - la métrica cuenta sólo preguntas con evidencia (las que no la tienen no
//   son evaluables: contarlas como fallo inflaría el denominador);
// - un acierto se cuenta cuando la evidencia aparece en el top-k;
// - el control negativo da 0 (si todo diera 100%, el arnés no mide nada).
//
// Se corre con `--embed fake` (embeddings deterministas): acá se testea el
// arnés, no la calidad semántica. La corrida real (LoCoMo, modelo ONNX) es
// manual y está documentada en docs/bench.md.
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const exec = promisify(execFile);
const raiz = process.cwd();

interface ResultadoBench {
  metricas: {
    preguntas: number;
    r5: number;
    r1: number;
    mrr: number;
    consultas_sin_resultados: number;
  };
  porCategoria: { categoria: string; preguntas: number; r5: number }[];
  unidades: number;
  config: { capa: string; limite: number; embed?: string };
}

async function bench(fixture: string, extra: string[] = []): Promise<ResultadoBench> {
  const out = path.join(tmpdir(), `amh-bench-${crypto.randomUUID()}.json`);
  try {
    await exec(
      "npx",
      [
        "tsx",
        "tools/bench-recall.mts",
        "--dataset",
        path.join(raiz, "test", "fixtures", fixture),
        "--embed",
        "fake",
        "--out",
        out,
        ...extra,
      ],
      { cwd: raiz, maxBuffer: 10 * 1024 * 1024, timeout: 180_000 },
    );
    return JSON.parse(await readFile(out, "utf8")) as ResultadoBench;
  } finally {
    await rm(out, { force: true });
  }
}

describe("bench-recall: el arnés mide lo que dice medir", () => {
  it("cuenta sólo preguntas con evidencia y acierta el top-5", async () => {
    const r = await bench("locomo-mini.json");
    // El fixture tiene 6 preguntas y 1 sin evidencia → 5 evaluables.
    expect(r.metricas.preguntas).toBe(5);
    expect(r.unidades).toBe(10);
    expect(r.metricas.r5).toBe(1);
    expect(r.metricas.r1).toBeGreaterThan(0);
    expect(r.metricas.mrr).toBeGreaterThan(0.5);
    expect(r.metricas.consultas_sin_resultados).toBe(0);
    // Desglose por categoría coherente con lo evaluado.
    const total = r.porCategoria.reduce((a, c) => a + c.preguntas, 0);
    expect(total).toBe(5);
    expect(r.porCategoria.map((c) => c.categoria).sort()).toEqual([
      "multi-hop",
      "single-hop",
      "temporal",
    ]);
  }, 180_000);

  it("control negativo: evidencia inexistente → R@5 0", async () => {
    const r = await bench("locomo-mini-miss.json");
    expect(r.metricas.preguntas).toBe(1);
    expect(r.metricas.r5).toBe(0);
    expect(r.metricas.r1).toBe(0);
    expect(r.metricas.mrr).toBe(0);
  }, 180_000);

  it("--capa raw mide la otra tabla con el mismo criterio", async () => {
    const r = await bench("locomo-mini.json", ["--capa", "raw"]);
    expect(r.config.capa).toBe("raw");
    expect(r.metricas.preguntas).toBe(5);
    expect(r.metricas.r5).toBe(1);
  }, 180_000);
});
