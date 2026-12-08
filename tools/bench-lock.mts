// Test de bloqueo del mutex de PGlite (docs/bench.md).
// ¿Un transaction() abierto bloquea las queries de otros "clientes"?
import { PGlite } from "@electric-sql/pglite";

const pg = await PGlite.create();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let txDone = 0;
const txPromise = pg.transaction(async (tx) => {
  await tx.query("CREATE TABLE t (a int)");
  await tx.query("INSERT INTO t VALUES (1)");
  // Simula el I/O de red del LLM dentro de la tx del curador
  await sleep(1000);
  txDone = Date.now();
});

await sleep(100);
const t0 = Date.now();
await pg.query("SELECT 1 AS ping");
const waited = Date.now() - t0;

await txPromise;
console.log(JSON.stringify({ queryWaitedMs: waited, txFinishedBeforeQuery: txDone < t0 }));
