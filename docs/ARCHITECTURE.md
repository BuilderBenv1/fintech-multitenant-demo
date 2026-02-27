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

## Multi-Tenant Isolation

### Production Architecture (RLS-driven)
```
JWT → Supabase Auth → app.current_tenant_id GUC → RLS policies
```
Each table has `USING (tenant_id = get_current_tenant_id())` policies that automatically filter rows based on the authenticated user's tenant claim.

### Demo Architecture (Option B — Explicit Filtering)
```
x-tenant-id header → Application layer → .eq('tenant_id', tenantId)
```
Uses the service role client (bypasses RLS) with explicit tenant filters on every query. This works without a full auth flow while demonstrating the same isolation guarantees.

## Database Schema

| Table | Purpose |
|-------|---------|
| `tenants` | Tenant registry with settings |
| `plaid_items` | Plaid Link connections (item_id → tenant resolution) |
| `transactions` | Financial transactions with categories |
| `webhook_events` | Idempotent webhook event log |
| `ai_action_proposals` | AI-generated change proposals (15-min TTL) |
| `ai_action_executions` | Immutable audit trail of executed changes |

## API Endpoints

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/api/health` | None | System health check |
| POST | `/api/webhook/plaid` | Webhook secret | Idempotent Plaid webhook handler |
| POST | `/api/ai/recategorize` | x-tenant-id | Create AI recategorization proposal |
| POST | `/api/ai/confirm` | x-tenant-id | Confirm and execute proposal |

## Idempotency Pattern

Webhook idempotency is handled atomically at the database level:

1. `process_webhook_event()` — Postgres function with `ON CONFLICT DO NOTHING`
2. Two concurrent requests with the same key: first wins, second gets `duplicate`
3. No application-level locks needed — the unique constraint is the single source of truth

## AI Guardrails (3-Layer)

| Layer | Mechanism | Prevents |
|-------|-----------|----------|
| 1. System Prompt | Explicit behavioral constraints | Hallucinated categories, fabricated IDs |
| 2. Forced Tool Use | `tool_choice` parameter | Freeform text, prompt injection |
| 3. Post-Validation | TypeScript validation after parsing | Invalid IDs, unknown categories |

## Propose-Then-Confirm Pattern

```
recategorize → [Proposal: pending, 15-min TTL]
     ↓
  confirm → [Proposal: confirmed] + [Execution: audit record]
     ↓
  transactions updated with new categories
```

Changes are never applied directly — the AI creates a proposal, and confirmation is a separate explicit action. This enables:
- Human review before AI-driven mutations
- Full audit trail with before/after snapshots
- Automatic expiry of stale proposals
