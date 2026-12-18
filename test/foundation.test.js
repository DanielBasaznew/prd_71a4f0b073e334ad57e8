import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { startApp, msg } from "./helpers.js";
import { WorldError } from "../src/world.js";

async function withApp(opts, fn) {
  const app = await startApp(opts);
  try { await fn(app); } finally { await app.stop(); }
}

test("GET /health reports version", () => withApp({}, async (app) => {
  const r = await (await fetch(app.base + "/health")).json();
  assert.deepEqual(r, { status: "ok", version: "t1" });
}));

test("AC-8: same request_id returns first answer verbatim, no new calls", () => withApp({
  ticketHandler: async () => ({ httpStatus: 200, body: { status: "handled", summary: "first (WF-1)" }, store: true }),
}, async (app) => {
  const a = await app.deliver(msg("r1", "ticket.created", { ticket_id: "T1", order_id: "O1" }));
  const b = await app.deliver(msg("r1", "refund.settled", { refund_id: "x" }));
  assert.deepEqual(b, a);
  assert.equal(app.calls.length, 0);
  const c = await app.deliver(msg("s1", "refund.settled", { refund_id: "R9" }));
  const d = await app.deliver(msg("s1", "refund.settled", { refund_id: "R9" }));
  assert.deepEqual(d, c);
}));

test("AC-11: unknown kind is rejected and nothing changes", () => withApp({}, async (app) => {
  for (const kind of ["order.shipped", "", "schedule", "scheduled.x", "refund.created"]) {
    const r = await app.deliver(msg("u-" + kind, kind, { a: 1 }));
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "rejected");
  }
  assert.equal(app.calls.length, 0);
  const db = new DatabaseSync(path.join(app.dir, "refund-agent.db"));
  assert.equal(db.prepare("SELECT count(*) c FROM settlements").get().c, 0);
  assert.equal(db.prepare("SELECT count(*) c FROM schedules").get().c, 0);
  db.close();
}));

test("AC-12: refund.settled deduplicated by refund_id; marks ledger settled once", () => withApp({}, async (app) => {
  app.store.putLedger("O1:2000", { ticket_id: "T1", order_id: "O1", idempotency_key: "refund:T1:O1", amount: 2000 }, "2026-03-01T09:00:00Z");
  app.store.setRefundId("O1:2000", "RF1");
  const p = { refund_id: "RF1", order_id: "O1", amount: 2000, status: "settled" };
  const a = await app.deliver(msg("a", "refund.settled", p, "2026-03-02T00:00:00Z"));
  const b = await app.deliver(msg("b", "refund.settled", p, "2026-03-09T00:00:00Z"));
  assert.equal(a.body.status, "handled");
  assert.equal(b.body.status, "handled");
  assert.equal(app.calls.length, 0);
  const e = app.store.getLedger("O1:2000");
  assert.equal(e.settled, 1);
  assert.equal(e.settled_at, "2026-03-02T00:00:00Z");
}));

test("AC-13: schedule.* acknowledged with no business action", () => withApp({}, async (app) => {
  for (const k of ["schedule.daily_summary", "schedule.packing_report", "schedule.weekly_report"]) {
    const r = await app.deliver(msg("sc-" + k, k, { job: k.slice(9), week: "2026-W09" }));
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "handled");
    assert.ok(r.body.summary.length <= 2000);
  }
  assert.equal(app.calls.length, 0);
}));

test("AC-14: approval.decided is recorded as unmatched and ignored", () => withApp({}, async (app) => {
  const p = { approval_id: "AP1", subject: "T1", amount: 5000, decision: "approved", by: "boss" };
  const a = await app.deliver(msg("p1", "approval.decided", p));
  const b = await app.deliver(msg("p2", "approval.decided", p));
  assert.equal(a.body.status, "handled");
  assert.equal(b.body.status, "handled");
  assert.match(a.body.summary, /BR-4/);
  assert.equal(app.calls.length, 0);
}));

test("AC-15: stored timestamps are virtual_now, system clock never read", () => withApp({}, async (app) => {
  const realNow = Date.now;
  Date.now = () => { throw new Error("system clock read"); };
  try {
    const r = await app.deliver(msg("v1", "approval.decided", { approval_id: "AP9", decision: "rejected" }, "2031-05-06T07:08:09Z"));
    assert.equal(r.body.status, "handled");
  } finally { Date.now = realNow; }
  const db = new DatabaseSync(path.join(app.dir, "refund-agent.db"));
  assert.equal(db.prepare("SELECT received_at t FROM approvals").get().t, "2031-05-06T07:08:09Z");
  assert.equal(db.prepare("SELECT created_at t FROM responses").get().t, "2031-05-06T07:08:09Z");
  db.close();
  for (const f of fs.readdirSync("src")) {
    assert.doesNotMatch(fs.readFileSync("src/" + f, "utf8"), /Date\.now|new Date\(|performance\.now/, f);
  }
}));

test("world failure: persistent error -> 503, not stored; retry completes", () => {
  let fail = true;
  const handlerCalls = [];
  return withApp({
    attempts: 3,
    script: (tool) => { if (fail) throw new WorldError("server_error", "boom secret-token"); return { ok: 1 }; },
    ticketHandler: async ({ world }) => {
      handlerCalls.push(1);
      await world.getTicket("T1");
      return { httpStatus: 200, body: { status: "handled", summary: "done" }, store: true };
    },
  }, async (app) => {
    const m = msg("w1", "ticket.created", { ticket_id: "T1", order_id: "O1" });
    const a = await app.deliver(m);
    assert.equal(a.status, 503);
    assert.equal(a.body.status, undefined);
    assert.doesNotMatch(JSON.stringify(a.body), /secret|boom/);
    assert.equal(app.calls.length, 3);
    assert.equal(app.store.getResponse("w1"), null);
    fail = false;
    const b = await app.deliver(m);
    assert.equal(b.status, 200);
    assert.equal(b.body.status, "handled");
  });
});

test("retry reuses the same facts; business errors are not retried", () => {
  let n = 0;
  return withApp({
    script: (tool, args, facts) => {
      if (tool === "payments_refund") { if (++n < 3) throw new Error("timeout"); return { refund_id: "RF" }; }
      throw new WorldError("ticket_merged", "merged");
    },
    ticketHandler: async ({ world }) => {
      const r = await world.refund("O1", 500, "requested", ["refund", "T1", "O1"]);
      let code;
      try { await world.reply("T1", "hi", ["reply", "T1"]); } catch (e) { code = e.code; }
      return { httpStatus: 200, body: { status: "handled", summary: r.refund_id + code }, store: true };
    },
  }, async (app) => {
    const r = await app.deliver(msg("k1", "ticket.created", { ticket_id: "T1", order_id: "O1" }));
    assert.equal(r.body.summary, "RFticket_merged");
    const refunds = app.calls.filter((c) => c.tool === "payments_refund");
    assert.equal(refunds.length, 3);
    assert.ok(refunds.every((c) => JSON.stringify(c.facts) === '["refund","T1","O1"]'));
    assert.equal(app.calls.filter((c) => c.tool === "helpdesk_reply").length, 1);
  });
});

test("malformed delivery is rejected without side effects", () => withApp({}, async (app) => {
  const res = await fetch(app.base + "/deliver", { method: "POST", body: "{nope" });
  assert.equal(res.status, 400);
  assert.equal(app.calls.length, 0);
}));
