// WF-1: ticket.created -> read, validate, refund min(requested, remaining), reply, set status.
import { findOrderId, findAmount, classifyIntent } from "./parse.js";
import { WorldOutage } from "./world-clients.js";

const REASON = "Customer refund request received on a helpdesk ticket";
const NOT_FOUND = new Set(["not_found", "ticket_not_found", "order_not_found"]);

const DECLINES = {
  clarify_amount: ["no single clear amount (FR-7)", "We could not tell exactly how much you would like refunded. Please reply with one amount and your order number, and we will take it from there."],
  clarify_order: ["order id missing (FR-7)", "We could not find an order number in your request. Please reply with your order number and the amount you would like refunded."],
  unknown_order: ["order unknown (FR-7, SEC-3)", "We could not find that order. Please check the order number and reply with the correct one and the amount you would like refunded."],
  not_owner: ["order belongs to another customer (FR-7, SEC-3, A-2)", "We could not match that order to your account, so we cannot refund it. Please reply with the order number from your own purchase."],
  nothing_left: ["nothing left to refund (FR-7, BR-1)", "This order has already been refunded in full, so there is nothing left that we can refund."],
  not_refund: ["not a refund request (FR-7)", "Thank you for getting in touch. This request is not a refund, so we have not refunded anything. Please tell us if you would like a refund, with your order number and the amount."],
  conflict: ["incompatible requests (FR-7)", "Your message asks for more than one remedy at once. We have not refunded anything yet. Please tell us which one you would like, with your order number and the amount."],
};

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; return undefined; };
const idOf = (v) => (v && typeof v === "object" ? pick(v, "id", "customer_id") : v);

export const remainingOf = (order) => {
  const r = pick(order, "remaining", "remaining_amount");
  if (Number.isInteger(r)) return r;
  const n = (k) => (Number.isInteger(order?.[k]) ? order[k] : 0);
  return n("paid") - n("refunded") - n("credited");
};

function ids(found) {
  const list = Array.isArray(found) ? found : pick(found, "tickets", "ticket_ids", "ids", "results") ?? [];
  return list.map((x) => (typeof x === "string" ? x : x?.ticket_id ?? x?.id)).filter(Boolean);
}

export function createTicketHandler() {
  return async function ticketHandler({ store, world, msg }) {
    const ctx = { store, world, now: msg.virtual_now, payload: msg.payload ?? {} };
    const ticketId = ctx.payload.ticket_id;
    if (typeof ticketId !== "string" || !ticketId) {
      return { httpStatus: 200, store: true, body: { status: "rejected", summary: "ticket.created needs a ticket_id (S-1)." } };
    }
    const r = await processTicket(ctx, ticketId, 0);
    return { httpStatus: 200, store: true, body: { status: r.status ?? "handled", summary: r.summary.slice(0, 2000) } };
  };
}

async function processTicket(ctx, ticketId, depth) {
  const { store, world } = ctx;
  const prior = store.getTicket(ticketId);
  if (prior?.done) return { summary: prior.summary };
  let ticket;
  try { ticket = await world.getTicket(ticketId); } catch (e) {
    if (NOT_FOUND.has(e?.code)) return { status: "rejected", summary: "Ticket not found; nothing changed (FR-1)." };
    throw e;
  }
  const target = pick(ticket, "merged_into", "merged_into_ticket_id", "mergedInto");
  if (target) {
    if (depth >= 5 || target === ticketId) return { summary: "Merged ticket chain could not be followed; no reply, no refund, left for staff (FR-6)." };
    store.putTicket(ticketId, { ticket_id: ticketId, merged_into: String(target) }, ctx.now);
    const r = await processTicket(ctx, String(target), depth + 1);
    return { status: r.status, summary: ("Ticket was merged: no reply sent on it; handled under the merged-into ticket (FR-6, BR-2). " + r.summary) };
  }
  const state = prior ?? { ticket_id: ticketId };
  if (!state.outcome) {
    const out = await analyse(ctx, ticket, state);
    if (out) return out;
  }
  return execute(ctx, ticket, state);
}

function save(ctx, state) { ctx.store.putTicket(state.ticket_id, state, ctx.now); }

function decline(ctx, state, outcome, orderId) {
  const [why, text] = DECLINES[outcome];
  Object.assign(state, { outcome, order_id: orderId ?? null, reply_text: text, why });
  save(ctx, state);
}

async function analyse(ctx, ticket, state) {
  const { store, world } = ctx;
  const text = [pick(ticket, "subject"), pick(ticket, "text", "body", "message", "description")].filter(Boolean).join("\n");
  const orderId = findOrderId(ticket, ctx.payload, text);
  const intent = classifyIntent(text);
  if (intent !== "refund") return void decline(ctx, state, intent === "conflict" ? "conflict" : "not_refund", orderId);
  const amt = findAmount(text, orderId);
  if (amt.status !== "ok") return void decline(ctx, state, "clarify_amount", orderId);
  if (!orderId) return void decline(ctx, state, "clarify_order", null);
  let order;
  try { order = await world.getOrder(orderId); } catch (e) {
    if (e?.code && !(e.constructor?.name === "WorldOutage")) return void decline(ctx, state, "unknown_order", orderId);
    throw e;
  }
  const tc = idOf(pick(ticket, "customer_id", "customer")), oc = idOf(pick(order, "customer_id", "customer"));
  if (tc !== undefined && oc !== undefined && String(tc) !== String(oc)) return void decline(ctx, state, "not_owner", orderId);
  const requested = amt.amount;
  const key = `${orderId}:${requested}`;
  const entry = store.getLedger(key);
  let dup = entry && entry.ticket_id !== state.ticket_id;
  if (!entry) {
    for (const other of ids(await world.search(orderId))) {
      const o = other !== state.ticket_id && store.getTicket(other);
      if (o?.intent && o.order_id === orderId && o.requested === requested) dup = true;
    }
  }
  if (dup) {
    state.done = true; state.outcome = "duplicate";
    state.summary = "Duplicate request for the same order and amount: already handled, so no refund, reply or status change repeated (BR-2, FR-6, NFR-1).";
    save(ctx, state);
    return { summary: state.summary };
  }
  const remaining = remainingOf(order);
  if (remaining <= 0) return void decline(ctx, state, "nothing_left", orderId);
  Object.assign(state, { outcome: "refunded", order_id: orderId, requested, amount: Math.min(requested, remaining), intent: true, ledger_key: key });
  store.putLedger(key, { ticket_id: state.ticket_id, order_id: orderId, idempotency_key: `refund:${state.ticket_id}:${orderId}`, amount: state.amount }, ctx.now);
  save(ctx, state);
  return null;
}

async function doRefund(ctx, state) {
  const { world, store } = ctx;
  for (let i = 0; i < 3 && !state.refund_done; i++) {
    try {
      const res = await world.refund(state.order_id, state.amount, REASON, ["refund", state.ticket_id, state.order_id]);
      state.refund_done = true;
      const rid = pick(res, "refund_id", "id");
      if (rid) store.setRefundId(state.ledger_key, String(rid));
      save(ctx, state);
    } catch (e) {
      if (e?.code !== "exceeds_remaining") throw e;
      const remaining = remainingOf(await world.getOrder(state.order_id));
      if (remaining <= 0) { delete state.intent; decline(ctx, state, "nothing_left", state.order_id); return false; }
      state.amount = Math.min(state.requested, remaining);
      store.setLedgerAmount(state.ledger_key, state.amount);
      save(ctx, state);
    }
  }
  return state.refund_done === true;
}

async function execute(ctx, ticket, state) {
  const { world } = ctx;
  const t = state.ticket_id, o = state.order_id ?? "none";
  if (state.outcome === "refunded" && !state.refund_done) {
    const ok = await doRefund(ctx, state);
    if (!ok && state.outcome === "refunded") throw new WorldOutage("payments_refund");
  }
  if (state.outcome === "refunded") {
    state.reply_text = state.amount < state.requested
      ? `We have refunded ${state.amount} to your original card. You asked for ${state.requested}, but only ${state.amount} was left to refund on this order, so that is the amount we refunded.`
      : `We have refunded ${state.amount} to your original card. Thank you for your patience.`;
  }
  if (!state.reply_done) {
    try { await world.reply(t, state.reply_text, ["reply", t, o, state.outcome]); } catch (e) {
      if (e?.code !== "ticket_merged") throw e;
      state.status_done = true;
    }
    state.reply_done = true;
    save(ctx, state);
  }
  if (state.outcome === "refunded" && !state.status_done) {
    if (pick(ticket, "status") !== "solved") await world.setStatus(t, "solved", ["status", t, state.outcome]);
    state.status_done = true;
    save(ctx, state);
  }
  state.done = true;
  state.summary = state.outcome === "refunded"
    ? `Refunded ${state.amount} (requested ${state.requested}) to the original card, replied and set status solved (WF-1, BR-1, FR-3, FR-4, BR-3).`
    : `Declined without moving money: ${state.why}; customer asked/informed by reply, ticket left open (WF-1, FR-7).`;
  save(ctx, state);
  return { summary: state.summary };
}
