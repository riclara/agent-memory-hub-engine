// Arnés de evaluación de la EXTRACCIÓN (etapa 4a `distill`) — gap 2.4.
//
// Marco: HaluMem (arXiv:2511.03506) separa dos fallas de una memoria:
//   - **Memory Integrity** (recall): ¿qué fracción de los hechos memorables
//     del material llegó a los records?  → mide PÉRDIDA.
//   - **Memory Accuracy** (precisión anti-fabricación): ¿qué fracción de los
//     records se sigue del material, sin inventar?  → mide ALUCINACIÓN.
//
// Tomamos el `raw` como gold: un extractor propone los hechos memorables
// (atómicos y auto-contenidos) y un juez, con el raw a la vista, decide
// cobertura (por hecho) y fidelidad (por record). Es LLM-as-judge: FActScore
// (arXiv:2305.14251) advierte que el juez sobreestima, así que la métrica es
// una GUARDA DE REGRESIÓN comparativa (antes/después de un cambio de
// prompt/granularidad), no una verdad absoluta.
//
// El arnés es hermético: recibe un `JsonAsker` (lo implementa
// `OpenAICompatibleLLM.askJson` en producción y un mock en los tests).
import { ToolError } from "../memory/errors.js";
import type { ProviderCallOptions } from "./types.js";

/** Lo mínimo que el arnés necesita del LLM: una consulta JSON. */
export interface JsonAsker {
  askJson(
    system: string,
    user: string,
    what: string,
    opts?: ProviderCallOptions,
  ): Promise<unknown>;
}

export interface ExtractionSample {
  /** Material fuente (gold). */
  raw: string;
  /** Textos de los records destilados que se evalúan. */
  records: string[];
  /** Hechos memorables que el extractor encontró en el raw (gold). */
  hechos: string[];
  /** Por hecho gold: ¿algún record lo cubre? */
  cubiertos: boolean[];
  /** Por record: ¿se sigue del raw (sin inventar)? */
  fieles: boolean[];
  /** Recall = cubiertos / hechos (1 si no hay hechos). */
  integrity: number;
  /** Precisión = fieles / records (1 si no hay records). */
  accuracy: number;
  /** Hechos que ningún record cubrió (pérdida silenciosa). */
  faltantes: string[];
  /** Records que el juez no pudo respaldar con el raw (fabricación). */
  infieles: string[];
}

const SYS_HECHOS =
  `Sos un extractor de hechos de memoria. Dado un material, devolvé los hechos ` +
  `MEMORABLES que contiene, como proposiciones ATÓMICAS y AUTO-CONTENIDAS ` +
  `(una sola idea cada una, sin pronombres sin resolver, con nombres y fechas ` +
  `explícitos). No inventes: si el material no afirma algo, no lo incluyas. ` +
  `Devolvé EXACTAMENTE este JSON, sin cercas ni texto alrededor:\n` +
  `{"hechos":["..."]}\n` +
  `Si no hay ningún hecho memorable, devolvé {"hechos":[]}.`;

const SYS_JUEZ =
  `Sos un evaluador estricto de una memoria. Te doy el MATERIAL fuente (raw), ` +
  `una lista de HECHOS extraídos de él y una lista de RECORDS destilados. ` +
  `Devolvé dos arreglos booleanos, EN ORDEN:\n` +
  `- "cobertura": un booleano por HECHO → true si ALGÚN record afirma ese hecho ` +
  `(aunque esté reformulado); false si ningún record lo conserva.\n` +
  `- "fidelidad": un booleano por RECORD → true si TODO lo que afirma el record ` +
  `se sigue del MATERIAL (sin datos nuevos ni exageraciones); false si agrega, ` +
  `inventa o distorsiona algo.\n` +
  `Devolvé EXACTAMENTE este JSON, sin cercas ni texto alrededor:\n` +
  `{"cobertura":[true,false],"fidelidad":[true,true]}\n` +
  `Los largos deben coincidir con los de HECHOS y RECORDS respectivamente.`;

function leerBooleanos(out: unknown, campo: string, esperado: number): boolean[] {
  const valor = (out as Record<string, unknown> | null)?.[campo];
  if (!Array.isArray(valor)) {
    throw new ToolError(
      "curator_unavailable",
      `eval: la respuesta no trae "${campo}" como arreglo`,
    );
  }
  if (valor.length !== esperado) {
    throw new ToolError(
      "curator_unavailable",
      `eval: "${campo}" tiene ${valor.length} elementos, se esperaban ${esperado}`,
    );
  }
  return valor.map((v) => v === true);
}

function ratio(xs: boolean[]): number {
  if (xs.length === 0) return 1; // nada que cubrir / ningún record → no hay falla
  return xs.filter(Boolean).length / xs.length;
}

/** Extrae los hechos memorables del raw (gold de recall). */
export async function extraerHechos(
  asker: JsonAsker,
  raw: string,
  opts?: ProviderCallOptions,
): Promise<string[]> {
  const out = await asker.askJson(SYS_HECHOS, raw, "eval:hechos", opts);
  const hechos = (out as { hechos?: unknown } | null)?.hechos;
  if (!Array.isArray(hechos)) {
    throw new ToolError(
      "curator_unavailable",
      "eval: la respuesta no trae \"hechos\" como arreglo",
    );
  }
  return hechos.map((h) => String(h).trim()).filter((h) => h.length > 0);
}

/**
 * Un solo juicio: cobertura (por hecho gold) y fidelidad (por record). Una
 * llamada en vez de dos abarata la medición y evita divergencia entre ambas.
 */
export async function juzgarExtraccion(
  asker: JsonAsker,
  raw: string,
  hechos: string[],
  records: string[],
  opts?: ProviderCallOptions,
): Promise<{ cubiertos: boolean[]; fieles: boolean[] }> {
  const out = await asker.askJson(
    SYS_JUEZ,
    JSON.stringify({ material: raw, hechos, records }),
    "eval:juicio",
    opts,
  );
  return {
    cubiertos: leerBooleanos(out, "cobertura", hechos.length),
    fieles: leerBooleanos(out, "fidelidad", records.length),
  };
}

/**
 * Mide una muestra: extrae los hechos gold del raw, los juzga contra los
 * records destilados y devuelve las métricas + los casos de falla concretos
 * (qué hecho se perdió, qué record se fabricó).
 */
export async function medirExtraccion(
  asker: JsonAsker,
  raw: string,
  records: string[],
  opts?: ProviderCallOptions,
): Promise<ExtractionSample> {
  const hechos = await extraerHechos(asker, raw, opts);
  const { cubiertos, fieles } = await juzgarExtraccion(
    asker,
    raw,
    hechos,
    records,
    opts,
  );
  return {
    raw,
    records,
    hechos,
    cubiertos,
    fieles,
    integrity: ratio(cubiertos),
    accuracy: ratio(fieles),
    faltantes: hechos.filter((_, i) => !cubiertos[i]),
    infieles: records.filter((_, i) => !fieles[i]),
  };
}

/** Agrega varias muestras (promedio simple por muestra). */
export function agregarMetricas(samples: ExtractionSample[]): {
  integrity: number;
  accuracy: number;
  muestras: number;
  hechos: number;
  records: number;
} {
  const n = samples.length;
  const suma = (f: (s: ExtractionSample) => number) =>
    samples.reduce((acc, s) => acc + f(s), 0);
  return {
    muestras: n,
    hechos: samples.reduce((acc, s) => acc + s.hechos.length, 0),
    records: samples.reduce((acc, s) => acc + s.records.length, 0),
    integrity: n === 0 ? 1 : suma((s) => s.integrity) / n,
    accuracy: n === 0 ? 1 : suma((s) => s.accuracy) / n,
  };
}
