// Servidor falso de embeddings (simula pico/LiteLLM) para validar el camino real.
import { createServer } from "node:http";
createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const inputs: string[] = body.input ?? [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: inputs.map((t, i) => ({
        index: i,
        embedding: Array.from({ length: 1024 }, (_, d) => Math.sin((t.length + d + i) / 7)),
      })),
    }));
  });
}).listen(4123, "127.0.0.1", () => console.log("fake embeddings en :4123"));
