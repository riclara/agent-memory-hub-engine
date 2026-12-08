// Bench de escala del curador (docs/bench.md §"Escala del curador").
//
// Mide, con las migraciones REALES del proyecto sobre un PGlite in-memory
// con datos sintéticos, las queries que corren en cada corrida del
// curador — antes y después de los índices de la migración 007 — más las
// rutas de lectura de los agentes (`search`) como control.
//
//   npm run bench:scale            # 10k filas (rápido, ~20 s)
//   npm run bench:scale -- 50000   # 50k filas (~3 min, números del doc)
//
// No toca el data dir real ni la red: todo es efímero.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PgMemoryRepository } from "../src/memory/repository.js";
import { CuratorStore } from "../src/curator/store.js";

const MIGRATIONS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "db",
  "migrations",
);

const N = Number(process.argv[2] ?? 10_000);
if (!Number.isInteger(N) || N < 100) {
  throw new Error(`filas inválidas: ${process.argv[2]}`);
}

const pg = await PGlite.create({ extensions: { vector, unaccent } });
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
  await pg.exec(readFileSync(path.join(MIGRATIONS, f), "utf8"));
}

const t0 = Date.now();
await pg.exec(`
  INSERT INTO raw_entries (id, text, embedding, created_at)
  SELECT gen_random_uuid(), 'raw ' || i,
         ('[' || (i % 7) * 0.01 || ',' || repeat('0.01,', 382) || '0.5]')::vector,
         now() - make_interval(secs => ${N} - i)
  FROM generate_series(1, ${N}) i;

  INSERT INTO records (id, type, text, keywords, embedding, created_at, updated_at)
  SELECT gen_random_uuid(), 'fact',
         'record numero ' || i || ' sobre memoria y agentes',
         ARRAY['memoria','agente','record' || (i % 100)],
         ('[' || (i % 7) * 0.01 || ',' || repeat('0.01,', 382) || '0.5]')::vector,
         now() - make_interval(secs => ${N} - i),
         now() - make_interval(secs => ${N} - i)
  FROM generate_series(1, ${N}) i;

  -- 100 records corroborados por 3 agentes distintos (promotables)
  INSERT INTO feedback (id, record_id, verdict, agent_id)
  SELECT gen_random_uuid(), r.id, 'useful', 'agent' || k
  FROM (SELECT id FROM records LIMIT 100) r, generate_series(1, 3) k;

  ANALYZE records; ANALYZE raw_entries; ANALYZE feedback;
`);
const insertMs = Date.now() - t0;

const repo = new PgMemoryRepository(pg as never);
const vec = new Float32Array(384).fill(0.01);
vec[0] = 0.5;

// Cursor cerca del final: el caso real de un backlog grande.
const wm = await pg.query<{ at: Date; id: string }>(
  `SELECT created_at AS at, id FROM raw_entries ORDER BY created_at, id LIMIT 1 OFFSET ${Math.max(0, N - 500)}`,
);
const at = (wm.rows[0].at as Date).toISOString();
const id = wm.rows[0].id;

const SQL_LIST_RAW = `SELECT id FROM raw_entries
  WHERE (created_at, id) > ($1::timestamptz, $2::uuid)
  ORDER BY created_at, id LIMIT 20`;
const SQL_LIST_RECORDS = `SELECT id FROM records
  WHERE state IN ('learning','backed','verified')
  ORDER BY updated_at DESC LIMIT 100`;
const SQL_COUNT_SINCE = `SELECT count(*) FROM records
  WHERE created_at > $1::timestamptz OR updated_at > $1::timestamptz`;
// Forma VIEJA de listPromotableRecords (subplan correlacionado por fila).
const SQL_PROMOTABLE_OLD = `SELECT r.id FROM records r
  WHERE r.state = 'learning' AND (
    SELECT count(DISTINCT f.agent_id) FROM feedback f
    WHERE f.record_id = r.id AND f.verdict = 'useful') >= 2`;

const time = async (
  label: string,
  fn: () => Promise<unknown>,
  reps = 20,
): Promise<{ label: string; perCallMs: number }> => {
  await fn();
  const s = Date.now();
  for (let i = 0; i < reps; i++) await fn();
  return { label, perCallMs: +((Date.now() - s) / reps).toFixed(2) };
};

const planOf = async (sql: string, params: unknown[] = []): Promise<string> => {
  const r = await pg.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE) ${sql}`,
    params,
  );
  return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
};

const scanOf = (plan: string): string =>
  plan
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("->") && l.includes("Scan")) ?? "?";

const out: Record<string, unknown> = { rows: N, insertMs };

out.plan_promotableOld = scanOf(await planOf(SQL_PROMOTABLE_OLD));

// --- Con los índices de 007 (la migración ya los creó) -------------------
out.conIndices007 = {
  plans: {
    listRawAfter: scanOf(await planOf(SQL_LIST_RAW, [at, id])),
    listRecordsForCurator: scanOf(await planOf(SQL_LIST_RECORDS)),
    countRecordsSince: scanOf(await planOf(SQL_COUNT_SINCE, [at])),
  },
  timings: [
    await time("listRawAfter", () => pg.query(SQL_LIST_RAW, [at, id])),
    await time("listRecordsForCurator", () => pg.query(SQL_LIST_RECORDS)),
    await time("countRecordsSince", () => pg.query(SQL_COUNT_SINCE, [at])),
  ],
};

// --- Sin los índices de 007 (se dropean y se repite) ---------------------
await pg.exec(`
  DROP INDEX IF EXISTS raw_created_id_idx;
  DROP INDEX IF EXISTS rec_updated_idx;
  ANALYZE raw_entries; ANALYZE records;
`);
out.sinIndices007 = {
  plans: {
    listRawAfter: scanOf(await planOf(SQL_LIST_RAW, [at, id])),
    listRecordsForCurator: scanOf(await planOf(SQL_LIST_RECORDS)),
    countRecordsSince: scanOf(await planOf(SQL_COUNT_SINCE, [at])),
  },
  timings: [
    await time("listRawAfter", () => pg.query(SQL_LIST_RAW, [at, id])),
    await time("listRecordsForCurator", () => pg.query(SQL_LIST_RECORDS)),
    await time("countRecordsSince", () => pg.query(SQL_COUNT_SINCE, [at])),
  ],
};

// --- listPromotableRecords: forma vieja (subplan/fila) vs actual ---------
out.listPromotable = [
  await time("forma vieja (subplan por fila)", () => pg.query(SQL_PROMOTABLE_OLD)),
  await time("actual (GROUP BY + JOIN)", () =>
    new CuratorStore(pg as never).listPromotableRecords(2),
  ),
];

// --- Rutas de lectura de los agentes (control: deben escalar bien) -------
out.recall = [
  await time("searchRecords", () =>
    repo.searchRecords({ query: "memoria agentes", embedding: vec, limite: 10 }),
  ),
  await time("findSimilarRecords", () => repo.findSimilarRecords(vec, 0.7, 5)),
];

console.log(JSON.stringify(out, null, 2));
