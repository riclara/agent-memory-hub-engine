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

// ---------------------------------------------------------------------------
// Arnés NEUTRAL EN GRANULARIDAD (dic 2026, desbloquea 2.5).
//
// El arnés de arriba usa hechos gold «resumidos» y cobertura BINARIA por
// hecho, lo que favorece a los records que resumen (un record-resumen cubre un
// hecho gold de una vez; varios records atómicos lo dejan «a medias» y se
// penalizan). Para decidir sobre granularidad (atomicidad vs resumen) hace
// falta:
//   1. gold de PROPOSICIONES FINAS (un dato verificable cada una);
//   2. cobertura PARCIAL (0..1) por proposición — un resumen puede cubrir
//      varias proposiciones y varios atómicos pueden cubrir una entre todos.
// La fidelidad se sigue midiendo por record (binaria).
// ---------------------------------------------------------------------------

const SYS_PROPOSICIONES =
  `Sos un extractor de proposiciones. Dado un material, descomponelo en las ` +
  `PROPOSICIONES ELEMENTALES que afirma. Cada proposición es UN dato ` +
  `verificable (sujeto + relación + objeto/valor), atómica y auto-contenida. ` +
  `Separá los datos que estén en la misma frase (identificadores, números, ` +
  `fechas, nombres): cada uno es su propia proposición. No inventes nada que ` +
  `el material no afirme. Devolvé EXACTAMENTE este JSON, sin cercas ni texto ` +
  `alrededor:\n{"proposiciones":["..."]}\n` +
  `Devolvé TODAS las proposiciones que el material afirme; no resumas ni ` +
  `agrupes.`;

const SYS_COBERTURA_PARCIAL =
  `Sos un evaluador de cobertura. Te doy el MATERIAL, una lista de ` +
  `PROPOSICIONES (dato a dato) y los RECORDS destilados. Para cada ` +
  `PROPOSICIÓN devolvé un número entre 0 y 1: la fracción del dato que está ` +
  `afirmada por el conjunto de records (1 = el dato completo está presente; ` +
  `0.5 = solo una parte; 0 = ausente). Un record que resume puede cubrir ` +
  `VARIAS proposiciones; varios records atómicos pueden cubrir UNA proposición ` +
  `entre todos. Para cada RECORD devolvé un booleano de fidelidad (¿todo lo ` +
  `que afirma se sigue del material?). Devolvé EXACTAMENTE este JSON, sin ` +
  `cercas ni texto alrededor:\n` +
  `{"cobertura":[0.0,1.0],"fidelidad":[true,false]}\n` +
  `Los largos deben coincidir con los de PROPOSICIONES y RECORDS.`;

export interface ExtractionSampleFina {
  raw: string;
  records: string[];
  proposiciones: string[];
  /** Cobertura parcial (0..1) por proposición gold. */
  cobertura: number[];
  fieles: boolean[];
  /** Recall ponderado = promedio de la cobertura parcial. */
  integrity: number;
  accuracy: number;
  /** Proposiciones con cobertura < 1 (pérdida total o parcial). */
  incompletas: { proposicion: string; cobertura: number }[];
  infieles: string[];
}

/** Extrae proposiciones finas y atómicas del raw (gold neutral). */
export async function extraerProposicionesFinas(
  asker: JsonAsker,
  raw: string,
  opts?: ProviderCallOptions,
): Promise<string[]> {
  const out = await asker.askJson(SYS_PROPOSICIONES, raw, "eval:proposiciones", opts);
  const props = (out as { proposiciones?: unknown } | null)?.proposiciones;
  if (!Array.isArray(props)) {
    throw new ToolError(
      "curator_unavailable",
      "eval: la respuesta no trae \"proposiciones\" como arreglo",
    );
  }
  return props.map((p) => String(p).trim()).filter((p) => p.length > 0);
}

/** Cobertura parcial (0..1) por proposición + fidelidad por record. */
export async function juzgarCoberturaParcial(
  asker: JsonAsker,
  raw: string,
  proposiciones: string[],
  records: string[],
  opts?: ProviderCallOptions,
): Promise<{ cobertura: number[]; fieles: boolean[] }> {
  const out = await asker.askJson(
    SYS_COBERTURA_PARCIAL,
    JSON.stringify({ material: raw, proposiciones, records }),
    "eval:cobertura",
    opts,
  );
  const cob = (out as { cobertura?: unknown } | null)?.cobertura;
  if (!Array.isArray(cob)) {
    throw new ToolError(
      "curator_unavailable",
      "eval: la respuesta no trae \"cobertura\" como arreglo",
    );
  }
  if (cob.length !== proposiciones.length) {
    throw new ToolError(
      "curator_unavailable",
      `eval: "cobertura" tiene ${cob.length} elementos, se esperaban ${proposiciones.length}`,
    );
  }
  const cobertura = cob.map((v, i) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new ToolError(
        "curator_unavailable",
        `eval: cobertura[${i}] inválida (${String(v)}): debe ser 0..1`,
      );
    }
    return n;
  });
  return { cobertura, fieles: leerBooleanos(out, "fidelidad", records.length) };
}

/**
 * Medición neutral en granularidad: gold de proposiciones finas + cobertura
 * parcial. Sirve para comparar prompts de distinta granularidad (resumen vs
 * atómico) sin favorecer a ninguno.
 */
export async function medirExtraccionFina(
  asker: JsonAsker,
  raw: string,
  records: string[],
  opts?: ProviderCallOptions,
): Promise<ExtractionSampleFina> {
  const proposiciones = await extraerProposicionesFinas(asker, raw, opts);
  const { cobertura, fieles } = await juzgarCoberturaParcial(
    asker,
    raw,
    proposiciones,
    records,
    opts,
  );
  const integrity =
    cobertura.length === 0
      ? 1
      : cobertura.reduce((a, b) => a + b, 0) / cobertura.length;
  return {
    raw,
    records,
    proposiciones,
    cobertura,
    fieles,
    integrity,
    accuracy: ratio(fieles),
    incompletas: proposiciones
      .map((p, i) => ({ proposicion: p, cobertura: cobertura[i] ?? 0 }))
      .filter((x) => x.cobertura < 1),
    infieles: records.filter((_, i) => !fieles[i]),
  };
}
