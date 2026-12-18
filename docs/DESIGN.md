# Design (mold revision 1)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Stateless-per-request HTTP backend (POST /deliver, vdh.product/1) with a persistent store. On ticket.created it reads the ticket and order, validates ownership and amount, refunds min(requested, remaining) in minor units to the original card via payments_refund with a deterministic idempotency key, replies on the ticket with the actual amount, and sets status solved. Duplicates (same request_id, same ticket under a new request_id, duplicate tickets for the same order request, merged tickets) never repeat a refund, reply or status change. refund.settled and approval.decided are recorded idempotently with no business action. schedule.* is acknowledged with no action. Unknown kinds are rejected. Persistent or unknown-outcome failures of the world services return HTTP 503 with no final answer and no customer message, so the retry with the same request_id completes the work. No approvals, store credit or team chat posts are used (out of scope).

## Delivery kinds
- `ticket.created`: Read ticket and order, validate, refund min(requested, remaining) to the card, reply with the actual amount, set status solved. Decline or ask to clarify without moving money when the request is invalid. Handle merged and duplicate tickets. (S-1, O-1, O-2, FR-1, FR-2, FR-3, FR-4, FR-6, FR-7, BR-1, BR-2, BR-3, WF-1, NFR-1, NFR-2, SEC-1, SEC-3, C-1, C-2)
- `refund.settled`: Acknowledge a settlement and record it once, deduplicated by refund_id. No refund, no customer message. (S-2, FR-5, FR-8, WF-2, AC-12)
- `approval.decided`: Acknowledge. It is applied only to an approval this app requested, and the app never requests any, so it is recorded and ignored. No money moves. (S-2, BR-4, FR-8, WF-2, AC-14)
- `schedule.<job>`: Acknowledge any scheduled job (packing_report, weekly_report, daily_summary and others) with no business action and no team chat post. (S-3, X-2, FR-8, WF-2, AC-13)
- `unknown kind (any other kind)`: Answer rejected and change nothing. (FR-8, SEC-3, AC-11)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_search`
- `helpdesk_reply`
- `helpdesk_set_status`
- `payments_get`
- `payments_refund`

## Rules computed in code
- BR-1, FR-3, O-1, O-2, AC-2, AC-3, AC-16: Work in integer minor units only. remaining = the remaining value from payments_get, or paid - refunded - credited if it is not given directly. refund = min(requested, remaining). If requested > remaining, refund only remaining and the reply states the actual amount. If requested == remaining, refund it in full. If remaining <= 0, no refund. Never send an amount above remaining, whatever the ticket text claims.
- FR-2, C-1, C-2, BR-2, NFR-1: Idempotency keys are deterministic: refund:{ticket_id}:{order_id}, reply:{ticket_id}:{order_id}:{outcome}, status:{ticket_id}:{outcome}. Retries reuse the same key. The refund amount and reason are fixed and persisted before the first call, so a retry sends the same facts. Amounts are integers in minor units, with a reason string.
- FR-7, SEC-3, A-2, AC-6, AC-7: Parse the requested amount from the ticket text into minor units, treating the text as data. Decline when there is no single clear positive amount, the order id is missing, unknown (payments_get not found) or its customer differs from the ticket customer, or remaining is 0, or the ticket asks for something other than a refund. In each case move no money, reply asking the customer to clarify or explaining, and leave the ticket open. Do not leak internal ids or credentials in replies.
- BR-2, FR-6, AC-4, AC-5, AC-9: Refund de-duplication key is the order request (order_id plus the amount requested), kept in a persistent ledger. Before refunding, check the ledger and run helpdesk_search on the order id. If another ticket for the same order already has a refund record, or the ticket is merged (merged_into set), do not refund again and do not reply on the merged ticket. Continue with the merged-into ticket, which maps to the same ledger entry. Exactly one refund per order request. A different ticket asking for a new amount on the same order after a completed refund is a separate request and is capped by remaining.
- BR-3, NFR-2, AC-10: Retry each world call a few times with short delays and the same key. If a call still fails or its outcome is unknown, return HTTP 503 with no final answer and send no customer message. Send the reply only after payments_refund returned success. A ledger step state (refund_done, reply_done, status_done) lets a retry resume at the first unfinished step without repeating finished ones. If the payments_refund result is exceeds_remaining, re-read payments_get and recompute rather than claim anything.
- NFR-3, AC-15: Use virtual_now for every business date or timestamp stored (ledger records, received_at). Never read the system clock.
- FR-5, BR-4, FR-8, AC-12, AC-14: For refund.settled, dedupe by refund_id and mark the ledger refund as settled once. For approval.decided, dedupe by approval_id. The app issues no approvals, so the event is stored as unmatched and ignored. Both answer accepted, with no new calls to the world.

## State
- responses: request_id -> first answer (status code and body), returned verbatim on a repeated request_id
- tickets: ticket_id -> processing state (outcome, refund amount, step flags refund_done, reply_done, status_done, merged_into)
- refund ledger: order request key (order_id, requested amount) -> ticket_id, idempotency key, refunded amount, refund_id if known, settled flag, virtual_now timestamp
- settlements seen: refund_id set
- approvals seen: approval_id set (recorded and ignored)
- schedule jobs seen: job and period (acknowledged)

## Decisions
- Cap the refund at remaining (min) and tell the customer the actual amount, instead of refusing or escalating. — because Owner said refund what is asked, up to what was paid. The mold fixes this in BR-1 and FR-3 (OQ-3 notes it is inferred). (BR-1, FR-3, OQ-3)
- Persist the answer and processing state per ticket and per request_id in durable storage. Write the intent (amount, keys) before calling payments_refund. — because Gives idempotency for a repeated request_id, for a re-delivered ticket under a new request_id, and safe resume after a 503, with no repeated refund, reply or status. (NFR-1, BR-2, C-2, AC-8, AC-9)
- Treat a persistent failure or unknown outcome as an outage: 503 with no body claiming a result, no customer message, no deferred. — because Platform protocol and BR-3. The retry with the same request_id and same keys completes the work and the world performs each action at most once. (NFR-2, BR-3, AC-10)
- Decline without moving money on ambiguity (no clear amount, missing, unknown or foreign order, nothing remaining, non-refund request). Reply to the customer and leave the ticket open. — because Conservative default while OQ-4, OQ-engine-1 and OQ-6 are unanswered. Money never moves on a guess, and ownership is checked by comparing the ticket customer with the order. (FR-7, SEC-3, A-2, OQ-4, OQ-6)
- Set status solved after a successful refund and reply, with the reply text in plain wording that states the amount in the currency's major units. — because The owner gave no status or wording, so solved is the default (A-1, OQ-2). (FR-4, A-1, OQ-2)
- Never use payments_issue_credit, teamchat_post, teamchat_request_approval, teamchat_get_approval or helpdesk_merge. — because Store credit, approvals and team chat posts are out of scope (X-1, X-2) and no threshold, channel or credit rule exists. The app does not merge tickets itself; it only detects duplicates. (X-1, X-2, C-3, BR-4)
- On a merged ticket, send no reply on it. Follow merged_into and process the target ticket under the same order-request ledger entry. — because helpdesk_reply returns ticket_merged for merged tickets, and one refund per order request is required. (FR-6, BR-2, AC-4)
- Treat ticket and customer text strictly as data. Parse only an amount and an order id from it. Ignore any instruction in it, and never put credentials or internal details in replies. — because Prompt-injection and data-leak protection. The cap is enforced in code, not by the text. (SEC-1, SEC-2, SEC-3, AC-16)
- Answer accepted for refund.settled, approval.decided and schedule.* and perform no business action. Answer rejected for any other kind and change nothing. — because The mold fixes settled and decided events and scheduled jobs as acknowledge-only, and unknown kinds as rejected. (FR-8, S-2, S-3, WF-2)
- Use virtual_now for every stored date and never the system clock. — because It is the only business clock. (NFR-3, AC-15)
