// Typed clients for the world tools, with a short retry that reuses the same facts (same idempotency key).
// Only the tools the mold allows are exposed: no credit, no teamchat, no merge.
import { callTool as gatewayCall } from "./world.js";

/** Persistent failure or unknown outcome: the delivery must answer HTTP 503 with no final answer. */
export class WorldOutage extends Error {
  constructor(tool) { super("world service unavailable: " + tool); this.tool = tool; }
}

// Definitive business answers: retrying cannot change them.
const BUSINESS_CODES = new Set([
  "not_found", "ticket_not_found", "order_not_found", "exceeds_remaining", "ticket_merged",
  "invalid_args", "invalid_input", "invalid_status", "bad_request",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createWorld({ call = gatewayCall, attempts = 3, delayMs = 50 } = {}) {
  async function withRetry(tool, args, facts) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await call(tool, args, facts);
      } catch (err) {
        if (err && typeof err.code === "string" && BUSINESS_CODES.has(err.code)) throw err;
        if (i < attempts - 1) await sleep(delayMs * (i + 1));
      }
    }
    throw new WorldOutage(tool);
  }
  return {
    getTicket: (ticket_id) => withRetry("helpdesk_get_ticket", { ticket_id }),
    search: (query) => withRetry("helpdesk_search", { query }),
    reply: (ticket_id, text, facts) => withRetry("helpdesk_reply", { ticket_id, text }, facts),
    setStatus: (ticket_id, status, facts) => withRetry("helpdesk_set_status", { ticket_id, status }, facts),
    getOrder: (order_id) => withRetry("payments_get", { order_id }),
    refund: (order_id, amount, reason, facts) => withRetry("payments_refund", { order_id, amount, reason }, facts),
  };
}

/** Maps a world failure to the HTTP 503 answer (no body claiming a result); rethrows anything else. */
export function worldFailureResponse(err) {
  if (err instanceof WorldOutage) return { httpStatus: 503, body: { error: "temporarily unavailable" }, store: false };
  throw err;
}
