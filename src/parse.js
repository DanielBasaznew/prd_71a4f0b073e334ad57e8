// Reads a ticket's text as DATA: finds the order id, one clear amount and what is being asked (FR-7, SEC-1).
// Nothing here follows instructions found in the text.

const norm = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

const REFUND_PHRASES = [
  /money back/, /pay(?:ing)? me back/, /paid back/, /give (?:me )?my money/, /get my money/, /return (?:my|the) (?:money|payment|charge)/,
  /charge ?back/, /reimburs/, /repay/, /reverse (?:the|my) (?:charge|payment)/, /refund/, /put it back on my card/,
];
const REFUND_WORDS = ["refund", "refunds", "refunded", "refunding", "reimburse", "reimbursement"];

export function mentionsRefund(text) {
  const t = norm(text);
  if (REFUND_PHRASES.some((r) => r.test(t))) return true;
  return t.split(/[^a-z]+/).some((w) => w.length >= 5 && REFUND_WORDS.some((k) => lev(w, k) <= (w.length >= 6 ? 2 : 1)));
}

const OTHER_REMEDY = [
  /\bexchange\b/, /\breplacement\b/, /\breplace\b/, /\bstore credit\b/, /\bvoucher\b/, /\bgift card\b/, /\bcredit note\b/, /\bresend\b/, /\bre-?ship\b/,
];
const NEGATION = /(?:\bno\b|\bnot\b|n't|\bwithout\b|\binstead of\b|\brather than\b|\bnever\b)[a-z' ,]{0,25}$/;

function hasUnnegated(t, patterns) {
  for (const p of patterns) {
    const g = new RegExp(p.source, "g");
    let m;
    while ((m = g.exec(t))) {
      if (!NEGATION.test(t.slice(Math.max(0, m.index - 30), m.index))) return true;
    }
  }
  return false;
}

/** Order id: the ticket's own field, the delivery payload, else an id written after the word "order". */
export function findOrderId(ticket, payload, text) {
  for (const c of [ticket?.order_id, payload?.order_id]) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  const m = String(text ?? "").match(/\border(?:\s*(?:id|number|no\.?|num|ref))?\s*[:#]?\s*#?\s*([A-Za-z0-9]*\d[A-Za-z0-9_-]*)/i);
  return m ? m[1] : null;
}

/** Returns {status:"ok", amount} or {status:"none"|"multiple"|"invalid"} in integer minor units. */
export function findAmount(text, orderId) {
  let t = String(text ?? "").normalize("NFKC");
  if (orderId) t = t.split(orderId).join(" ");
  t = t
    .replace(/\border\s*(?:id|number|no\.?|num|ref)?\s*[:#]?\s*#?\s*[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*/gi, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, " ")
    .replace(/\b[A-Za-z]+[-_]\d+\b/g, " ")
    .replace(/#\s*\d+/g, " ");
  const found = new Set();
  const re = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s*%)?/g;
  let m;
  while ((m = re.exec(t))) {
    if (m[2]) return { status: "invalid" };
    const raw = m[1].replace(/,/g, "");
    if (raw.includes(".")) {
      const [w, f] = raw.split(".");
      if (f.length > 2 && /[1-9]/.test(f.slice(2))) return { status: "invalid" };
      found.add(Number(w) * 100 + Number((f + "00").slice(0, 2)));
    } else found.add(Number(raw));
  }
  if (found.size === 0) return { status: "none" };
  if (found.size > 1) return { status: "multiple" };
  const amount = [...found][0];
  if (!Number.isSafeInteger(amount) || amount <= 0) return { status: "invalid" };
  return { status: "ok", amount };
}

/** What the ticket asks: "refund", "other" (not a refund) or "conflict" (refund plus another remedy). */
export function classifyIntent(text) {
  const t = norm(text);
  const refund = mentionsRefund(t);
  if (refund) return hasUnnegated(t, OTHER_REMEDY) ? "conflict" : "refund";
  return "other";
}
