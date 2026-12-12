// Gap 2.5 desbloqueado — comparación NEUTRAL en granularidad.
// Misma muestra del bench 2.4; mismo gold de proposiciones finas para ambos
// sets de records:
//   A = records del prompt AGRUPADO (guardados en bench-extraccion-2026-12)
//   B = records del prompt ATÓMICO (destilado acá, experimental, sin tocar src)
// Se mide con cobertura PARCIAL (0..1) por proposición.
import { readFile, writeFile } from "node:fs/promises";
import { openStore } from "../src/db/store.js";
import { getConfig } from "../src/config.js";
import { OpenAICompatibleLLM } from "../src/curator/providers.js";
import {
  extraerProposicionesFinas,
  juzgarCoberturaParcial,
} from "../src/curator/eval.js";
import type { ProviderCallOptions } from "../src/curator/types.js";

const SYS_ATOMICO =
  `Sos un destilador de memoria. Tu ÚNICA salida debe ser un objeto JSON válido, ` +
  `nada más. NO escribas razonamiento ni explicaciones. Razoná SOLO sobre el ` +
  `contenido (¿qué hecho es memorable?, ¿qué tipo?). Devolvé EXACTAMENTE:\n` +
  `{"records":[{"texto":"...","tipo":"fact|event|instruction|preference|decision|link",` +
  `"keywords":["..."],"raw_ids":["uuid"]}]}\n` +
  `Reglas: prohibido inventar — todo record cita raw_ids reales del lote; si ` +
  `nada es memorable, {"records":[]}; texto en el idioma original. ` +
  `ATOMICIDAD: cada record es UNA proposición atómica y auto-contenida, sin ` +
  `pronombres sin resolver. Conservá identificadores, handles, IDs, versiones ` +
  `y valores numéricos EXACTOS. GRANULARIDAD: separá hechos distintos; NO los ` +
  `fusiones en un resumen. LÍMITE: a lo sumo 12 records por lote.`;

const bench = JSON.parse(
  await readFile(new URL("../docs/qa/bench-extraccion-2026-12.json", import.meta.url), "utf8"),
) as { muestras: { id: string; len: number; records: string[] }[] };

const dir = process.env.PROBE_DIR!;
const store = await openStore(dir, { migrate: false });
let raws: { id: string; text: string }[];
let curator: { url: string; model: string; api_key: string; http_timeout_ms?: number };
try {
  raws = (
    await store.pg.query<{ id: string; text: string }>(
      "SELECT id, text FROM raw_entries WHERE id = ANY($1)",
      [bench.muestras.map((m) => m.id)],
    )
  ).rows;
  curator = (await getConfig(store.pg, "curator")) as typeof curator;
} finally {
  await store.close();
}
const llm = new OpenAICompatibleLLM(curator.url, curator.model, curator.api_key, curator.http_timeout_ms);
raws.sort((a, b) => bench.muestras.findIndex((m) => m.id === a.id) - bench.muestras.findIndex((m) => m.id === b.id));

async function destilarAtomico(raw: { id: string; text: string }, opts: ProviderCallOptions): Promise<string[]> {
  const out = (await llm.askJson(
    SYS_ATOMICO,
    JSON.stringify({ raw_entries: [raw] }),
    "destilar-atomicidad-experimental",
    opts,
  )) as { records?: { texto?: string }[] };
  return (out.records ?? []).map((r) => String(r.texto ?? "")).filter((t) => t.trim().length > 0);
}

const filas: {
  id: string;
  len: number;
  agrupado: { integrity: number; accuracy: number; records: number };
  atomico: { integrity: number; accuracy: number; records: number };
}[] = [];

for (const raw of raws) {
  const b = bench.muestras.find((m) => m.id === raw.id)!;
  try {
    const props = await extraerProposicionesFinas(llm, raw.text);
    const atom = await destilarAtomico(raw, {});
    const jA = await juzgarCoberturaParcial(llm, raw.text, props, b.records);
    const jB = await juzgarCoberturaParcial(llm, raw.text, props, atom);
    const prom = (xs: number[]) => (xs.length ? xs.reduce((a, c) => a + c, 0) / xs.length : 1);
    const porc = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : 1);
    const fila = {
      id: raw.id,
      len: b.len,
      agrupado: { integrity: prom(jA.cobertura), accuracy: porc(jA.fieles), records: b.records.length },
      atomico: { integrity: prom(jB.cobertura), accuracy: porc(jB.fieles), records: atom.length },
    };
    filas.push(fila);
    console.log(
      `[${filas.length}] ${b.len} chars | integrity ${fila.agrupado.integrity.toFixed(2)} vs ${fila.atomico.integrity.toFixed(2)} | accuracy ${fila.agrupado.accuracy.toFixed(2)} vs ${fila.atomico.accuracy.toFixed(2)} | records ${fila.agrupado.records}→${fila.atomico.records} | proposiciones ${props.length}`,
    );
  } catch (e) {
    console.log(`[skip] ${b.len} chars ERROR: ${(e as Error).message.slice(0, 160)}`);
  }
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const resumen = {
  muestras: filas.length,
  agrupado: {
    integrity: avg(filas.map((f) => f.agrupado.integrity)),
    accuracy: avg(filas.map((f) => f.agrupado.accuracy)),
    records: filas.reduce((a, f) => a + f.agrupado.records, 0),
  },
  atomico: {
    integrity: avg(filas.map((f) => f.atomico.integrity)),
    accuracy: avg(filas.map((f) => f.atomico.accuracy)),
    records: filas.reduce((a, f) => a + f.atomico.records, 0),
  },
};
console.log("\n=== GRANULARIDAD (arnés neutral) ===");
console.log(JSON.stringify(resumen, null, 2));
const outPath = new URL("../docs/qa/bench-granularidad-2026-12.json", import.meta.url);
await writeFile(outPath, JSON.stringify({ resumen, filas }, null, 2));
console.log("→", outPath.pathname);
