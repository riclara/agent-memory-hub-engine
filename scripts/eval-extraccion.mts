// Gap 2.4 — línea de base de la EXTRACCIÓN (destilación) sobre producción.
// Muestra estratificada por longitud del raw; mide integrity (recall) y
// accuracy (anti-fabricación) con el raw como gold, usando el modelo real.
import { writeFile } from "node:fs/promises";
import { openStore } from "../src/db/store.js";
import { getConfig } from "../src/config.js";
import { OpenAICompatibleLLM } from "../src/curator/providers.js";
import { medirExtraccion, agregarMetricas } from "../src/curator/eval.js";

const dir = process.env.PROBE_DIR!;
const store = await openStore(dir, { migrate: false });
type Row = { id: string; text: string; len: number };
let muestra: Row[];
let curator: {
  url: string;
  model: string;
  api_key: string;
  http_timeout_ms?: number;
};
try {
  const q = async (sql: string) =>
    (await store.pg.query<Row>(sql)).rows;
  // Estratificado: 3 cortos, 3 medios, 3 largos (evita sesgo de longitud).
  muestra = [
    ...(await q("SELECT id, text, length(text)::int len FROM raw_entries WHERE length(text) BETWEEN 200 AND 900 ORDER BY random() LIMIT 3")),
    ...(await q("SELECT id, text, length(text)::int len FROM raw_entries WHERE length(text) BETWEEN 900 AND 2500 ORDER BY random() LIMIT 3")),
    ...(await q("SELECT id, text, length(text)::int len FROM raw_entries WHERE length(text) > 2500 ORDER BY random() LIMIT 3")),
  ];
  curator = (await getConfig(store.pg, "curator")) as typeof curator;
} finally {
  await store.close();
}

const llm = new OpenAICompatibleLLM(
  curator.url,
  curator.model,
  curator.api_key,
  curator.http_timeout_ms,
);

console.log(`muestra: ${muestra.length} raws (${muestra.map((r) => r.len).join(", ")} chars)`);
const samples = [];
for (const [i, r] of muestra.entries()) {
  const t0 = Date.now();
  try {
    const dist = await llm.distill([{ id: r.id, text: r.text }]);
    const records = dist.map((d) => d.texto).filter((t) => t.trim().length > 0);
    const s = await medirExtraccion(llm, r.text, records);
    const dur = ((Date.now() - t0) / 1000).toFixed(0);
    samples.push({ id: r.id, len: r.len, ...s });
    console.log(
      `\n[${i + 1}/${muestra.length}] ${r.len} chars, ${dur}s → integrity ${s.integrity.toFixed(2)} (${s.cubiertos.filter(Boolean).length}/${s.hechos.length}) · accuracy ${s.accuracy.toFixed(2)} (${s.fieles.filter(Boolean).length}/${s.records.length})`,
    );
    if (s.faltantes.length) {
      for (const f of s.faltantes) console.log(`   ✗ PERDIDO: ${f.slice(0, 100)}`);
    }
    if (s.infieles.length) {
      for (const f of s.infieles) console.log(`   ✗ INFIEL: ${f.slice(0, 100)}`);
    }
  } catch (e) {
    console.log(`\n[${i + 1}/${muestra.length}] ERROR: ${(e as Error).message.slice(0, 180)}`);
  }
}

const agg = agregarMetricas(samples);
console.log("\n=== AGREGADO ===");
console.log(JSON.stringify(agg, null, 2));
await writeFile(
  new URL("../docs/qa/bench-extraccion-2026-12.json", import.meta.url),
  JSON.stringify({ agregado: agg, muestras: samples }, null, 2),
);
console.log("resultados → docs/qa/bench-extraccion-2026-12.json");
