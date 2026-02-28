# Architecture — Multi-Tenant Fintech Demo

## Overview

API-only backend demonstrating multi-tenant fintech patterns: tenant isolation via Row Level Security, idempotent webhook processing, and AI-powered transaction recategorization with human-in-the-loop confirmation.

**Stack:** Next.js 14 App Router · Supabase (Postgres + RLS) · Claude Sonnet 4.6 (Anthropic) · Vercel

## System Diagram

```
┌──────────────┐     ┌──────────────────────────────┐     ┌───────────┐
│  Plaid        │────▶│  POST /api/webhook/plaid      │────▶│ Supabase  │
│  Webhooks     │     │  (idempotent, no tenant hdr)  │     │ Postgres  │
└──────────────┘     └──────────────────────────────┘     │           │
                                                           │  RLS +    │
┌──────────────┐     ┌──────────────────────────────┐     │  tenant   │
│  Client App   │────▶│  POST /api/ai/recategorize    │────▶│  isolation│
│  (curl/SDK)   │     │  (propose — no mutations)     │     │           │
│               │     ├──────────────────────────────┤     │           │
│               │────▶│  POST /api/ai/confirm          │────▶│           │
│               │     │  (execute + audit trail)       │     │           │
└──────────────┘     └──────────┬───────────────────┘     └───────────┘
                                │
                                ▼
                     ┌──────────────────────────┐
                     │  Claude Sonnet 4.6        │
                     │  (Anthropic tool use)     │
                     │  temperature: 0           │
                     └──────────────────────────┘
```

---

## Multi-Tenant Isolation — 3 Layers of Defense

Multi-tenancy is the hardest architectural concern in a SaaS fintech app. A single leaked row between tenants is a compliance violation. This demo implements three independent layers so that any single failure is still contained:

### Layer 1: Row Level Security (Database)
```sql
-- Every table has this policy:
CREATE POLICY "tenant_isolation" ON transactions
  USING (tenant_id = get_current_tenant_id());

-- get_current_tenant_id() reads a GUC variable set from JWT claims.
-- If no tenant is set, it returns NULL — which matches NO rows (fail-closed).
```
RLS is the **last line of defense**. Even if application code has a bug, the database itself refuses to return rows belonging to other tenants. This is why RLS exists — defense in depth at the storage layer.

### Layer 2: Foreign Key Constraints (Database)
```sql
-- Every tenant-scoped table references tenants(id):
REFERENCES tenants(id) ON DELETE CASCADE
```
You cannot insert a row with a `tenant_id` that doesn't exist. Combined with RLS, this means: even if an attacker discovers a valid UUID, they can't create phantom data in another tenant's space.

### Layer 3: Application-Level Filtering (Code)
```typescript
// Every query includes an explicit tenant filter:
.eq('tenant_id', ctx.tenantId)
```
This is the **Option B** approach used in the demo. In production, you'd set the GUC from the JWT and let RLS handle it. But even in production, explicit application filters are good practice as a redundant check.

### Production vs Demo
| Concern | Production | This Demo |
|---------|-----------|-----------|
| Tenant identity | JWT claim → `app.current_tenant_id` GUC | `x-tenant-id` header |
| Query filtering | RLS policies (automatic) | `.eq('tenant_id')` (explicit) |
| Auth mechanism | Supabase Auth + JWT | Header-based (no auth flow) |
| Data isolation guarantee | Database-enforced | Application-enforced |

**Why Option B is the right choice for a demo:** It demonstrates the same isolation logic without requiring a full auth flow. The RLS policies are deployed and correct — swapping from Option B to production requires changing ~10 lines in `lib/supabase.ts` to set the GUC from a JWT claim.

---

## Database Schema

| Table | Purpose | Key Design Decision |
|-------|---------|-------------------|
| `tenants` | Tenant registry with settings | Root entity — everything references this |
| `plaid_items` | Plaid Link connections | Maps external `item_id` → internal `tenant_id` for webhook routing |
| `transactions` | Financial transactions | **Deterministic data** — source of truth, only mutated via confirmed proposals |
| `webhook_events` | Idempotent webhook event log | Unique constraint on `idempotency_key` for exactly-once processing |
| `ai_action_proposals` | AI-generated change proposals | **Non-deterministic** — AI output stored separately from financial data |
| `ai_action_executions` | Immutable audit trail | **Append-only** — complete before/after snapshots, never updated or deleted |

### Deterministic vs Non-Deterministic Data Separation

This is a critical architectural principle for AI-integrated financial systems:

```
DETERMINISTIC (source of truth)     NON-DETERMINISTIC (AI layer)
─────────────────────────────       ────────────────────────────
transactions                        ai_action_proposals
webhook_events                      ai_action_executions
tenants, plaid_items
                                    The AI layer can READ deterministic
                                    data but NEVER writes to it directly.
                                    All writes go through /api/ai/confirm
                                    with explicit user approval.
```

---

## API Endpoints

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/api/health` | None | System health check — pings Supabase |
| POST | `/api/webhook/plaid` | `x-webhook-secret` | Idempotent Plaid webhook handler |
| POST | `/api/ai/recategorize` | `x-tenant-id` | Create AI recategorization proposal (read-only) |
| POST | `/api/ai/confirm` | `x-tenant-id` | Confirm and execute proposal (writes + audit) |

### Error Code Reference

Every endpoint returns `ApiResponse<T>` with typed error codes:

| Code | HTTP | Meaning |
|------|------|---------|
| `MISSING_TENANT` | 401 | No `x-tenant-id` header provided |
| `TENANT_NOT_FOUND` | 403 | Tenant UUID doesn't exist |
| `CROSS_TENANT_ACCESS` | 403 | Transaction IDs don't belong to requesting tenant |
| `INVALID_JSON` | 400 | Request body isn't valid JSON |
| `INVALID_BODY` | 400 | Missing or invalid required fields |
| `PROPOSAL_NOT_FOUND` | 404 | Proposal UUID doesn't exist for this tenant |
| `ALREADY_CONFIRMED` | 409 | Proposal was already confirmed (idempotent rejection) |
| `PROPOSAL_EXPIRED` | 410 | Proposal TTL exceeded or was rejected |
| `AI_TIMEOUT` | 504 | Claude didn't respond within 30 seconds |
| `AI_PROVIDER_ERROR` | 502 | Claude returned an error or unexpected response |
| `INTERNAL_ERROR` | 500 | Catch-all for unexpected failures |

---

## Idempotency Pattern (Webhooks)

Plaid (and most financial webhook providers) can send the same webhook multiple times. Duplicate processing = duplicate transactions = incorrect balances. This is unacceptable in fintech.

### How We Solve It

```
Webhook arrives → Compute idempotency key → INSERT...ON CONFLICT DO NOTHING
                                                     ↓
                                              First time? → process + mark completed
                                              Duplicate?  → return 'duplicate' (no work done)
```

**Why database-level, not application-level?**
- Application-level: `SELECT` to check, then `INSERT` → race condition between the two queries
- Database-level: `INSERT...ON CONFLICT` is atomic — two concurrent requests are serialized by Postgres
- No distributed locks, no Redis, no application-level mutex — just a unique constraint

### Tenant Resolution for Webhooks

Webhooks arrive from Plaid, not from an authenticated user. Plaid doesn't know about our tenant model. So we resolve the tenant by looking up the `item_id`:

```
item_id → plaid_items table → tenant_id → route to correct tenant
```

This lookup uses the service role client (bypasses RLS) because no tenant context exists yet.

---

## AI Guardrails — 3-Layer Hallucination Prevention

The core requirement: **the AI must NEVER invent financial data**. Every transaction ID, category, and amount must trace to real database records.

| Layer | Type | Mechanism | What It Catches |
|-------|------|-----------|-----------------|
| 1 | Behavioral | System prompt with explicit constraints | Hallucinated categories, fabricated IDs |
| 2 | Structural | Forced `tool_choice` with JSON schema + enum | Freeform text, prompt injection, invalid shapes |
| 3 | Deterministic | TypeScript validation after AI response | Invalid IDs not in input set, unknown categories |

### Why All Three?

- **Layer 1 alone**: Model could hallucinate under adversarial input (malicious transaction descriptions)
- **Layer 2 alone**: Structured output validates shape but not content (schema can't check against DB)
- **Layer 3 alone**: Would catch everything but wastes API calls when AI output is mostly garbage
- **Together**: AI almost always returns valid output (layers 1+2), with a deterministic safety net for edge cases (layer 3)

### Provider Agnostic

This demo uses Claude (Anthropic), but the architecture works identically with OpenAI's function calling. The tool definition, system prompt, and post-validation logic are the same — only the SDK calls differ. Swapping providers requires changing ~10 lines in `lib/openai.ts`.

---

## Propose-Then-Confirm Pattern

This is the human-in-the-loop control for AI-driven mutations:

```
Step 1: /api/ai/recategorize
         ↓
         AI reads transactions (READ-ONLY)
         AI proposes changes via tool use
         Proposal stored with status: 'pending', TTL: 15 minutes
         ↓
Step 2: Frontend shows proposal to user
         User reviews changes, confidence scores, reasoning
         ↓
Step 3: /api/ai/confirm
         Validates: tenant match, not expired, not already confirmed
         Applies changes to transactions table
         Creates immutable audit record with before/after snapshots
         Marks proposal as 'confirmed'
```

### Safety Checks Before Execution

| Check | HTTP Code | Purpose |
|-------|-----------|---------|
| Tenant isolation | 404 | Proposal must belong to requesting tenant |
| Already confirmed | 409 | Prevents double-applying changes |
| Expired (status) | 410 | Rejected or manually expired proposals |
| Expired (time) | 410 | 15-minute TTL prevents stale mutations |
| Update failure | 500 | Fail-fast — no partial execution |

### Why 15-Minute TTL?

Financial data changes in real-time. A proposal created 30 minutes ago may reference transactions that have since been modified, deleted, or reconciled. The 15-minute window balances user review time against data staleness risk.

---

## Audit Trail — Chain of Custody

Every AI-driven change creates an immutable execution record:

```
ai_action_proposals          ai_action_executions         transactions
(what AI suggested)    →     (what was applied)     →     (current state)
├── model_used               ├── executed_by              ├── category (new)
├── payload.changes          ├── changes[]                └── updated_at
├── confidence scores        │   ├── field: "category"
└── reasoning                │   ├── old_value
                             │   └── new_value
                             └── created_at
```

**Compliance query** — "Who changed this and why?":
```sql
SELECT p.payload, e.changes, e.created_at, e.executed_by
FROM ai_action_proposals p
JOIN ai_action_executions e ON e.proposal_id = p.id
WHERE p.tenant_id = 'tenant-uuid'
ORDER BY e.created_at DESC;
```

This answers: WHO confirmed, WHAT changed (before/after), WHEN it happened, and WHY (AI reasoning + confidence score from the linked proposal).

---

## File Structure

```
src/
├── app/
│   ├── api/
│   │   ├── health/route.ts          # Health check
│   │   ├── webhook/plaid/route.ts   # Idempotent webhook handler
│   │   └── ai/
│   │       ├── recategorize/route.ts # AI proposal (read-only)
│   │       └── confirm/route.ts      # Execute + audit (write)
│   ├── page.tsx                      # Interactive demo UI
│   └── layout.tsx                    # Root layout
├── lib/
│   ├── supabase.ts                   # Client factory + tenant context
│   ├── tenant.ts                     # Tenant resolution helpers
│   ├── openai.ts                     # Claude integration + 3-layer guardrails
│   └── audit.ts                      # Execution audit trail
└── types/
    └── index.ts                      # Shared TypeScript types

supabase/migrations/
├── 001_schema.sql                    # Tables, RLS, indexes, triggers
├── 002_seed.sql                      # Test data (2 tenants, 8 transactions)
└── 003_functions.sql                 # Idempotent webhook RPC

docs/
└── ARCHITECTURE.md                   # This file
scripts/
└── test-demo.sh                      # Automated curl test suite
```
