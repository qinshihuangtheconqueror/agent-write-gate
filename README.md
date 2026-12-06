# agent-write-gate

**A zero-dependency, deterministic confirmation, parameter-drift and idempotency guard for Voice AI (Twilio ConversationRelay, Vapi, Retell) and MCP tool writes.**

MIT licensed · zero npm runtime dependencies (`node:crypto` only) · strict TypeScript · 42 automated tests.

```bash
npm install agent-write-gate
```

---

## Why this exists

Telling an LLM *"always confirm before saving to the CRM or booking"* fails in production in four predictable ways:

1. **Premature or stale consent.** The caller said "yes" two turns earlier, or barged in before the readback finished.
2. **Hedged or corrected utterances.** ASR captures "maybe", "I guess", "hold on", "let me check" or "actually make it 500", and the model still fires the write tool.
3. **Parameter drift.** The agent reads back `amount=100`, the caller says "yes", and the model calls the tool with `amount=1000`.
4. **Webhook retries and call drops.** Twilio, Vapi or Retell retries a timed-out webhook, or the caller redials, and the CRM record or payment is duplicated.

`agent-write-gate` enforces the rules **outside the LLM**, at runtime, in plain code. A write executes only if the rules pass, and every committed write returns a tamper-evident SHA-256 `WriteAuditReceipt`.

---

## The 6 deterministic rules

| # | Rule | Guarantee |
|---|---|---|
| 1 | **Proposal staging** | `stageProposal(...)` deep-clones and normalizes tool arguments, computes a canonical-JSON SHA-256 `argsHash`, builds a deterministic human readback string and records `readbackAtMs`. |
| 2 | **No proposal, no write** | Blocks execution (`NO_STAGED_PROPOSAL`) when there is no active staged proposal for `(sessionId, toolName)`. |
| 3 | **Strict post-readback ordering** | Blocks (`PREMATURE_CONFIRMATION`) if `utteranceAtMs <= proposal.readbackAtMs`, and stops one confirmation being reused for several writes (`CONFIRMATION_ALREADY_CONSUMED`). |
| 4 | **Explicit confirmation classifier (English + Vietnamese)** | Rejects questions, negations (`no`, `cancel`, `không đồng ý`, `chưa đồng ý`, `hủy`), hedges (`maybe`, `I guess`, `hold on`, `wait`, `let me check`, `có lẽ`, `khoan`, `chờ`) and any added numbers, dates or corrections (`actually make it 500`). Accepts only clear confirmations such as `yes`, `confirm`, `go ahead`, `correct`, `đồng ý`, `xác nhận`. |
| 5 | **Parameter-drift protection** | The canonical-JSON SHA-256 of `args` at execution must equal the staged `argsHash`. Any mismatch invalidates the proposal (`PARAMETER_DRIFT`) and forces a fresh readback. |
| 6 | **SHA-256 idempotency ledger** | Commits are keyed by `SHA-256(JSON.stringify([sessionId, toolName, argsHash]))`. Sequential retries, redials and concurrent in-flight races return the cached `WriteAuditReceipt` instead of writing twice. |

---

> The default idempotency ledger is in memory with a TTL (10 minutes and 10,000 entries by default, both configurable). It does not survive a restart or span processes; a persistent SQLite ledger is part of the Deploy Pack below.

## Quickstart

```ts
import { WriteGate, verifyReceiptHash } from 'agent-write-gate';

const gate = new WriteGate();

// 1. Stage the proposal and speak the deterministic readback to the caller
const proposal = gate.stageProposal({
  sessionId: 'call_CA123456',
  toolName: 'create_crm_contact',
  args: { firstName: 'Alice', lastName: 'Nguyen', amountUsd: 250 },
  readbackAtMs: 1_000,
});
// -> "Please confirm create_crm_contact: amountUsd=250; firstName=Alice; lastName=Nguyen. Say yes or confirm to proceed."

// 2. Execute only after a trusted caller transcript arrives strictly after readbackAtMs
const decision = await gate.executeWrite({
  sessionId: 'call_CA123456',
  toolName: 'create_crm_contact',
  args: { amountUsd: 250, lastName: 'Nguyen', firstName: 'Alice' }, // key order does not matter
  utterance: 'Yes, go ahead',
  utteranceAtMs: 2_500,
  execute: async (normalizedArgs) => ({ crmId: 'rec_001', saved: normalizedArgs }),
});

if (decision.code === 'EXECUTED') {
  console.log(decision.receipt.receiptId, verifyReceiptHash(decision.receipt)); // true
}
```

---

## Zero-dependency adapters

| Adapter | What it does |
|---|---|
| `withTwilioConversationRelay(gate, options)` | Tracks Twilio ConversationRelay `setup`, `prompt` and `interrupt` WebSocket events, invalidates pending proposals on caller barge-in, and emits `{ type: 'text', token, last: true }` frames. |
| `handleVapiToolCall(gate, payload, registry, options)` | Handles Vapi `tool-calls` webhooks and reads caller consent only from server-side `artifact.messages` (`role === 'user'`), never from LLM arguments. |
| `handleRetellCustomFunction(gate, payload, registry, options)` | Handles Retell Custom Function webhooks using `call.transcript_object` timestamps and structured JSON responses. |
| `wrapMcpToolHandler(gate, toolName, handler, options)` | Wraps any MCP `tools/call` handler with `stage` / `execute` modes and `{ isError, content, structuredContent }` responses. |

---

## Free n8n templates

Three importable workflows live in [`n8n-templates/`](./n8n-templates/). Every Code node is plain ES2022 JavaScript with no external `require()`, so they run on n8n Cloud and self-hosted n8n.

| Template | Pipeline |
|---|---|
| [`01-apify-b2b-ai-readiness-to-crm.json`](./n8n-templates/01-apify-b2b-ai-readiness-to-crm.json) | Schedule or manual trigger → Apify B2B AI-readiness actor → pricing / SOC 2 filter → CRM + Slack webhook |
| [`02-voice-webhook-write-gate-guard.json`](./n8n-templates/02-voice-webhook-write-gate-guard.json) | Voice webhook → pure-JS SHA-256 confirmation and drift check → commit to CRM with an `Idempotency-Key`, or return the readback prompt |
| [`03-jira-release-evidence-notifier.json`](./n8n-templates/03-jira-release-evidence-notifier.json) | Jira transition webhook → rollback / PR / separation-of-duties / change-freeze check with SHA-256 digest → Slack approved or blocked alert |

---

## Tests

The repository's test suite has **42 automated test cases**. It covers the six-rule `WriteGate` state machine, the Voice AI and MCP adapters, the n8n templates and package hygiene, the Deploy Pack's signed-webhook and SQLite-ledger modules, and the npm packaging contract.

---

## Production Deploy & Hardening Pack: $199 (one-time)

Need `agent-write-gate` running in a live voice or MCP stack without spending a sprint on it?

**Included:**
- Persistent Redis or SQLite SHA-256 idempotency ledger, with cross-call redial recovery wiring
- Signed-webhook verification boilerplate for Twilio ConversationRelay, Vapi and Retell
- Bilingual (English + Vietnamese, or your locale) confirmation and red-team regression test suite
- Production n8n template deployment and a 60-minute async architecture hardening review

**How to order:** email [13charlottekatakuri@gmail.com](mailto:13charlottekatakuri@gmail.com?subject=agent-write-gate%20Deploy%20Pack) with the subject `agent-write-gate Deploy Pack`, a line on your stack (Twilio, Vapi, Retell or MCP) and the write actions you want guarded. I reply with a direct PayPal Business invoice and onboarding steps.

Looking for a broader review? I also offer a fixed-price **$250 Voice/AI Reliability Audit** (same contact).

---

## License

MIT © 2026 Huy Le Hoang. See [LICENSE](./LICENSE).
