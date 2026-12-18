// Durable store (SQLite). Timestamps always come from virtual_now passed in by callers.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "refund-agent.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS responses (request_id TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS tickets (ticket_id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS ledger (
      request_key TEXT PRIMARY KEY, ticket_id TEXT, order_id TEXT, idempotency_key TEXT,
      amount INTEGER, refund_id TEXT, settled INTEGER NOT NULL DEFAULT 0, settled_at TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS settlements (refund_id TEXT PRIMARY KEY, order_id TEXT, amount INTEGER, received_at TEXT);
    CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY, decision TEXT, matched INTEGER NOT NULL DEFAULT 0, received_at TEXT);
    CREATE TABLE IF NOT EXISTS schedules (job_key TEXT PRIMARY KEY, received_at TEXT);
  `);
  const q = (sql) => db.prepare(sql);
  const s = {
    getResponse: q("SELECT status, body FROM responses WHERE request_id = ?"),
    putResponse: q("INSERT OR IGNORE INTO responses (request_id, status, body, created_at) VALUES (?,?,?,?)"),
    getTicket: q("SELECT state FROM tickets WHERE ticket_id = ?"),
    putTicket: q("INSERT INTO tickets (ticket_id, state, updated_at) VALUES (?,?,?) ON CONFLICT(ticket_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at"),
    getLedger: q("SELECT * FROM ledger WHERE request_key = ?"),
    putLedger: q("INSERT OR IGNORE INTO ledger (request_key, ticket_id, order_id, idempotency_key, amount, created_at) VALUES (?,?,?,?,?,?)"),
    setRefundId: q("UPDATE ledger SET refund_id = ? WHERE request_key = ?"),
    settleLedger: q("UPDATE ledger SET settled = 1, settled_at = ? WHERE settled = 0 AND refund_id = ?"),
    getSettlement: q("SELECT 1 AS x FROM settlements WHERE refund_id = ?"),
    putSettlement: q("INSERT INTO settlements (refund_id, order_id, amount, received_at) VALUES (?,?,?,?)"),
    getApproval: q("SELECT 1 AS x FROM approvals WHERE approval_id = ?"),
    putApproval: q("INSERT INTO approvals (approval_id, decision, matched, received_at) VALUES (?,?,0,?)"),
    putSchedule: q("INSERT OR IGNORE INTO schedules (job_key, received_at) VALUES (?,?)"),
  };
  return {
    close: () => db.close(),
    getResponse(id) {
      const r = s.getResponse.get(id);
      return r ? { status: r.status, body: JSON.parse(r.body) } : null;
    },
    putResponse(id, status, body, now) { s.putResponse.run(id, status, JSON.stringify(body), now); },
    getTicket(id) { const r = s.getTicket.get(id); return r ? JSON.parse(r.state) : null; },
    putTicket(id, state, now) { s.putTicket.run(id, JSON.stringify(state), now); },
    getLedger(key) { return s.getLedger.get(key) ?? null; },
    putLedger(key, e, now) { s.putLedger.run(key, e.ticket_id, e.order_id, e.idempotency_key, e.amount, now); },
    setRefundId(key, refundId) { s.setRefundId.run(refundId, key); },
    setLedgerAmount(key, amount) { db.prepare("UPDATE ledger SET amount = ? WHERE request_key = ?").run(amount, key); },
    /** Returns true the first time a refund_id is seen. */
    recordSettlement(e, now) {
      if (s.getSettlement.get(e.refund_id)) return false;
      s.putSettlement.run(e.refund_id, e.order_id ?? null, Number.isInteger(e.amount) ? e.amount : null, now);
      s.settleLedger.run(now, e.refund_id);
      return true;
    },
    /** Returns true the first time an approval_id is seen (recorded as unmatched, ignored). */
    recordApproval(e, now) {
      if (s.getApproval.get(e.approval_id)) return false;
      s.putApproval.run(e.approval_id, String(e.decision ?? ""), now);
      return true;
    },
    recordSchedule(key, now) { s.putSchedule.run(key, now); },
  };
}
