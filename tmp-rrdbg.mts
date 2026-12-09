import { TransformersReranker } from "./src/embeddings/reranker.js";
const r = new TransformersReranker("ms-marco-MiniLM-L-6-v2", "/tmp/restored-amh");
try {
  await r.warmup();
  console.log("warmup OK");
  console.log("scores:", await r.score("por qué PGlite y no Postgres", ["usamos PGlite porque es embebido", "el clima está lindo"]));
} catch (e) {
  console.log("ERROR:", e instanceof Error ? e.message : String(e));
}
