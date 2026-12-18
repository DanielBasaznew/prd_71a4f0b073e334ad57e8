import http from "node:http";
import { openStore } from "./store.js";
import { createWorld } from "./world-clients.js";
import { createHandler } from "./handler.js";
import { createTicketHandler } from "./ticket-workflow.js";

const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

function validate(m) {
  return m && typeof m === "object" && typeof m.request_id === "string" && m.request_id &&
    typeof m.kind === "string" && typeof m.virtual_now === "string" && m.virtual_now;
}

export function createServer({ store, world, version = "0.0.0", ticketHandler = createTicketHandler() }) {
  const handle = createHandler({ store, world, ticketHandler });
  return http.createServer(async (req, res) => {
    try {
      const url = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && url === "/health") return send(res, 200, { status: "ok", version });
      if (req.method === "POST" && url === "/deliver") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        let msg;
        try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { msg = null; }
        if (!validate(msg)) return send(res, 400, { status: "rejected", summary: "Malformed delivery." });
        const out = await handle(msg);
        return send(res, out.httpStatus, out.body);
      }
      send(res, 404, { error: "not found" });
    } catch {
      send(res, 500, { error: "internal error" });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = openStore(process.env.PRODUCT_STATE_DIR || "./state");
  const server = createServer({ store, world: createWorld(), version: process.env.PRODUCT_VERSION ?? "0.0.0" });
  server.listen(Number(process.env.PORT ?? 0), "127.0.0.1");
}
