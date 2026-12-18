// Delivery dispatch. virtual_now is the only clock; the system clock is never read.
import { worldFailureResponse } from "./world-clients.js";

const reply = (status, summary) => ({ httpStatus: 200, body: { status, summary }, store: true });

function ackSettled(store, p, now) {
  if (!p || typeof p.refund_id !== "string" || !p.refund_id) {
    return reply("rejected", "refund.settled needs a refund_id (FR-8).");
  }
  const first = store.recordSettlement(p, now);
  return reply("handled", first
    ? "Settlement recorded once; no refund and no customer message (FR-5, WF-2, S-2)."
    : "Settlement already recorded; nothing repeated (FR-5, WF-2, S-2).");
}

function ackApproval(store, p, now) {
  if (!p || typeof p.approval_id !== "string" || !p.approval_id) {
    return reply("rejected", "approval.decided needs an approval_id (FR-8).");
  }
  const first = store.recordApproval(p, now);
  return reply("handled", (first ? "Approval decision recorded" : "Approval decision already recorded") +
    " and ignored as unmatched: this app requests no approvals; no money moves (BR-4, S-2, WF-2).");
}

/** Handlers per kind; ticket.created is supplied by the ticket workflow (later issue). */
export function createHandler({ store, world, ticketHandler = null }) {
  let chain = Promise.resolve();

  async function process(msg) {
    const { request_id, kind, virtual_now: now, payload } = msg;
    const prior = store.getResponse(request_id);
    if (prior) return { httpStatus: prior.status, body: prior.body, store: false };
    let result;
    try {
      if (kind === "refund.settled") result = ackSettled(store, payload, now);
      else if (kind === "approval.decided") result = ackApproval(store, payload, now);
      else if (kind === "ticket.created" && ticketHandler) result = await ticketHandler({ store, world, msg });
      else if (kind === "ticket.created") {
        // Known kind, workflow not installed: not final, retry later.
        return { httpStatus: 503, body: { error: "temporarily unavailable" }, store: false };
      } else if (typeof kind === "string" && /^schedule\.[A-Za-z0-9_.-]+$/.test(kind)) {
        store.recordSchedule(kind + ":" + (payload?.week ?? payload?.date ?? request_id), now);
        result = reply("handled", "Scheduled job acknowledged; no business action and no team chat post (S-3, X-2, FR-8, WF-2).");
      } else result = reply("rejected", "Unknown delivery kind; nothing changed (FR-8, SEC-3).");
    } catch (err) {
      return worldFailureResponse(err);
    }
    if (result.store) store.putResponse(request_id, result.httpStatus, result.body, now);
    return result;
  }

  // Deliveries run one at a time so one request_id never races itself.
  return (msg) => {
    const run = chain.then(() => process(msg));
    chain = run.catch(() => {});
    return run;
  };
}
