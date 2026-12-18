# #1 Service foundation: POST /deliver contract, idempotent request handling, world clients, event acknowledgements, and tests

- State: closed (by the commit with the trailer "Issue: #1" that changes this line)
- Order: check-order-1
- Run: 01a28905-8e70-7451-908b-cbd3d9bcf66d
- Remote: https://github.com/DanielBasaznew/prd_71a4f0b073e334ad57e8/issues/1
- Requirements: S-2, S-3, X-1, X-2, FR-8, FR-5, NFR-1, NFR-2, NFR-3, BR-4, WF-2, C-2, C-3, SEC-2, SEC-3
- Acceptance criteria: AC-8, AC-11, AC-12, AC-13, AC-14, AC-15
- Opened: 2026-12-18T12:05:29.352Z

Set up the HTTP server (POST /deliver, vdh.product/1) with a durable store and typed clients for the world tools (helpdesk_get_ticket, helpdesk_search, helpdesk_reply, helpdesk_set_status, payments_get, payments_refund) with a short-retry helper that reuses the same idempotency key.

Delivers:
- The request_id response store: the same request_id returns the first answer (status and body) verbatim with no new calls.
- Dispatch by delivery kind. Unknown kinds answer rejected and change nothing.
- refund.settled: accepted, deduplicated by refund_id, marks the ledger entry settled once, no refund and no customer message.
- approval.decided: accepted and recorded by approval_id, ignored as unmatched because the app never requests approvals. No money moves.
- schedule.<job>: accepted with no business action and no team chat post.
- virtual_now is the only clock for stored timestamps. Never read the system clock.
- No credentials or internal details in replies or logs.
- Never call payments_issue_credit, teamchat_* or helpdesk_merge.
- A world-failure helper that maps persistent failure or unknown outcome to HTTP 503 with no final answer.
- A test harness with fake world services, plus tests for AC-8, AC-11, AC-12, AC-13, AC-14, AC-15.
