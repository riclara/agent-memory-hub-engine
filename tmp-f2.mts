import { createServer } from "node:http";
createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "chat-x" }, { id: "bge-m3" }, { id: "nomic-embed" }] }));
      return;
    }
    const b = JSON.parse(raw || "{}");
    const dim: Record<string, number> = { "bge-m3": 1024, "nomic-embed": 768 };
    const d = dim[b.model];
    if (d) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: (b.input ?? []).map((_: unknown, i: number) => ({ index: i, embedding: Array.from({ length: d }, () => 0.03) })) }));
    } else { res.writeHead(400).end("{}"); }
  });
}).listen(4400, "127.0.0.1", () => console.log("f2 :4400"));
