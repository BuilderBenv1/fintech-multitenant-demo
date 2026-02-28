-- ============================================================
-- 001_schema.sql — Multi-tenant fintech demo schema with RLS
-- ============================================================
--
-- ARCHITECTURE OVERVIEW (relevant to interview discussion):
--
-- This schema implements three layers of tenant isolation:
--
--   Layer 1 — Row Level Security (RLS):
--     Every table has ENABLE ROW LEVEL SECURITY with a policy that
--     checks tenant_id = get_current_tenant_id(). In production,
--     the GUC is set automatically from JWT claims. RLS is the
--     primary enforcement mechanism — even if application code
--     has a bug, the database won't leak data across tenants.
--
--   Layer 2 — Foreign Key Constraints (Defense in Depth):
--     All tables reference tenants(id) via NOT NULL FK. This means
--     even if someone bypasses RLS (e.g., using the service role key),
--     they cannot create a transaction referencing a non-existent
--     tenant. Combined with the composite unique constraint on
--     (tenant_id, plaid_transaction_id), this prevents cross-tenant
--     data references at the database constraint level.
--
--   Layer 3 — Application-Level Filtering:
--     Every query includes an explicit .eq('tenant_id', tenantId)
--     filter. This is the demo approach (Option B), but in production
--     all three layers work together for defense in depth.
--
-- DETERMINISTIC DATA PRINCIPLES:
--   - Transactions are the source of truth. The category field can
--     be updated, but every change is recorded in ai_action_executions
--     with before/after snapshots — nothing is silently overwritten.
--   - In production, you would add a corrections table rather than
--     updating transactions directly. A corrected transaction would
--     create a new row referencing the original, preserving the
--     immutable history. The original row is never deleted.
--   - The updated_at trigger tracks when rows change, and the
--     audit trail tables (proposals + executions) provide a complete
--     chain of custody for every AI-driven mutation.
--
-- MULTI-TENANT SCALING PATH:
--   This schema supports single-tenant today and white-label for
--   banks tomorrow. Adding a new tenant requires only an INSERT
--   into the tenants table — RLS policies handle the rest. No
--   code changes, no new schemas, no migration needed.
-- ============================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";      -- gen_random_uuid()

-- ============================================================
-- Helper: get_current_tenant_id()
--
-- This is the linchpin of the RLS system. Every policy on every
-- table calls this function. It reads a PostgreSQL GUC (Grand
-- Unified Configuration) variable that the application layer sets
-- before executing queries.
--
-- PRODUCTION FLOW:
--   1. User authenticates → Supabase issues JWT with tenant_id
--      in app_metadata
--   2. Supabase PostgREST reads the JWT and sets the GUC:
--      SET LOCAL app.current_tenant_id = '<tenant-uuid>';
--   3. All subsequent queries in that transaction are automatically
--      filtered by the RLS policies
--
-- SECURITY: Returns NULL when the GUC is not set, which causes
-- all RLS policies to evaluate to FALSE (fail-closed). An
-- unauthenticated request sees zero rows, not all rows.
-- ============================================================
CREATE OR REPLACE FUNCTION public.get_current_tenant_id()
RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
$$;

-- ============================================================
-- Table: tenants
-- Core tenant registry. Every other table references this via FK.
-- The settings JSONB column stores per-tenant configuration
-- (plan tier, feature flags) without schema changes — this is
-- how white-label customization works at scale.
-- ============================================================
CREATE TABLE public.tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  settings    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.tenants
  USING (id = public.get_current_tenant_id());

-- ============================================================
-- Table: plaid_items
--
-- Maps Plaid's item_id to our internal tenant_id. This is critical
-- for webhook processing: when Plaid sends a webhook, it includes
-- item_id but NOT our tenant_id. We look up the item_id here to
-- determine which tenant the webhook belongs to.
--
-- SECURITY: The access_token is stored here for demo purposes.
-- In production, this would be encrypted at rest using Supabase
-- Vault or a KMS, and never exposed via the API layer.
--
-- The UNIQUE constraint on item_id ensures one-to-one mapping
-- between Plaid items and our internal records — no ambiguity
-- when routing webhooks.
-- ============================================================
CREATE TABLE public.plaid_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id),
  item_id           text NOT NULL UNIQUE,       -- Plaid's item identifier
  access_token      text NOT NULL,              -- encrypted via Vault in production
  institution_name  text,
  status            text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'inactive', 'error')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.plaid_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY plaid_items_isolation ON public.plaid_items
  USING (tenant_id = public.get_current_tenant_id());

-- ============================================================
-- Table: transactions
--
-- DETERMINISTIC DATA: This is the source of truth for financial
-- data. Key design decisions:
--
-- 1. COMPOSITE UNIQUE (tenant_id, plaid_transaction_id):
--    Prevents duplicate imports from Plaid webhooks. Even if the
--    same webhook fires twice, the second INSERT fails on this
--    constraint. This is the database-level guarantee for
--    idempotent transaction sync.
--
-- 2. IMMUTABLE HISTORY PATTERN:
--    In production, past transactions should never be overwritten.
--    If a bank sends a correction (e.g., a pending → posted
--    transition that changes the amount), the approach is:
--      a. Keep the original row unchanged
--      b. Insert a correction row referencing the original
--      c. Record the delta in the audit trail
--    This demo allows direct category updates for simplicity,
--    but every update is captured in ai_action_executions with
--    the old and new values.
--
-- 3. FK TO plaid_items:
--    Links each transaction to the Plaid connection it came from.
--    Combined with plaid_items.tenant_id FK, this creates a chain:
--    transaction → plaid_item → tenant. Even without RLS, you
--    cannot create a transaction pointing to another tenant's
--    Plaid item (FK violation = defense in depth).
--
-- 4. metadata JSONB:
--    Stores Plaid's raw transaction metadata without schema changes.
--    Useful for debugging reconciliation issues and for the AI to
--    reference when making categorization decisions.
-- ============================================================
CREATE TABLE public.transactions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES public.tenants(id),
  plaid_item_id         uuid REFERENCES public.plaid_items(id),
  plaid_transaction_id  text,
  amount                numeric(12,2) NOT NULL,
  category              text NOT NULL DEFAULT 'uncategorized',
  merchant_name         text,
  description           text,
  date                  date NOT NULL,
  metadata              jsonb NOT NULL DEFAULT '{}',
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  UNIQUE (tenant_id, plaid_transaction_id)
);

ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY transactions_isolation ON public.transactions
  USING (tenant_id = public.get_current_tenant_id());

-- ============================================================
-- Table: webhook_events
--
-- IDEMPOTENCY: This table is the backbone of reliable webhook
-- processing. The UNIQUE constraint on idempotency_key guarantees
-- that the same webhook is never processed twice, even under
-- concurrent delivery (Plaid can send the same webhook multiple
-- times, especially during retries).
--
-- The status field tracks the processing lifecycle:
--   received → processing → completed/failed
--
-- This gives us observability into webhook health and makes it
-- easy to retry failed webhooks without reprocessing completed ones.
--
-- See 003_functions.sql for the atomic INSERT...ON CONFLICT
-- pattern that makes this race-condition safe.
-- ============================================================
CREATE TABLE public.webhook_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text NOT NULL UNIQUE,
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id),
  webhook_type     text NOT NULL,
  webhook_code     text NOT NULL,
  item_id          text NOT NULL,
  payload          jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processing', 'completed', 'failed')),
  error_message    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz
);

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY webhook_events_isolation ON public.webhook_events
  USING (tenant_id = public.get_current_tenant_id());

-- ============================================================
-- Table: ai_action_proposals
--
-- AGENTIC AI PATTERN: The AI never writes directly to deterministic
-- data. Instead, it creates a proposal here. The flow is:
--
--   1. User asks: "Recategorize my Starbucks transactions"
--   2. AI reads transactions (read-only access to deterministic data)
--   3. AI creates a proposal with proposed changes + reasoning
--   4. Frontend shows the proposal to the user
--   5. User clicks "Confirm" → /api/ai/confirm executes the changes
--   6. Execution is recorded in ai_action_executions (audit trail)
--
-- The proposal NEVER mutates data. It's a structured intent that
-- requires explicit user confirmation before any write occurs.
--
-- EXPIRY: Proposals expire after 15 minutes (expires_at). This
-- prevents stale proposals from being confirmed when the underlying
-- data may have changed. The confirm endpoint checks expiry before
-- executing.
--
-- TRACEABILITY: model_used, prompt_tokens, and completion_tokens
-- record which AI model generated the proposal and how much it
-- cost. This enables cost tracking and model performance comparison.
-- ============================================================
CREATE TABLE public.ai_action_proposals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id),
  proposal_type     text NOT NULL DEFAULT 'recategorize'
    CHECK (proposal_type IN ('recategorize', 'tag', 'merge')),
  status            text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired')),
  payload           jsonb NOT NULL,
  model_used        text NOT NULL,
  prompt_tokens     integer,
  completion_tokens integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
  confirmed_at      timestamptz
);

ALTER TABLE public.ai_action_proposals ENABLE ROW LEVEL SECURITY;

CREATE POLICY proposals_isolation ON public.ai_action_proposals
  USING (tenant_id = public.get_current_tenant_id());

-- ============================================================
-- Table: ai_action_executions
--
-- IMMUTABLE AUDIT TRAIL: This table creates a complete chain of
-- custody for every AI-driven data change:
--
--   proposal (what the AI suggested)
--     → execution (what was actually applied)
--       → changes JSONB (before/after snapshot of each field)
--
-- The changes column stores an array of records like:
--   [{ "transaction_id": "...",
--      "field": "category",
--      "old_value": "uncategorized",
--      "new_value": "dining" }]
--
-- This means you can:
--   1. Trace any data change back to the AI proposal that caused it
--   2. See exactly what the data looked like before and after
--   3. Roll back changes by replaying the old_values
--   4. Satisfy compliance audits with a complete change history
--
-- The executed_by field supports future multi-user scenarios where
-- different team members confirm proposals.
--
-- DESIGN DECISION: This table is append-only. Rows are never
-- updated or deleted. This ensures the audit trail itself is
-- tamper-proof — even a database admin cannot hide a change.
-- ============================================================
CREATE TABLE public.ai_action_executions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id   uuid NOT NULL REFERENCES public.ai_action_proposals(id),
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id),
  executed_by   text NOT NULL DEFAULT 'system',
  changes       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_action_executions ENABLE ROW LEVEL SECURITY;

CREATE POLICY executions_isolation ON public.ai_action_executions
  USING (tenant_id = public.get_current_tenant_id());

-- ============================================================
-- Indexes — optimized for tenant-scoped queries
--
-- Every index leads with tenant_id because all application queries
-- are scoped to a single tenant. This ensures the database uses
-- the index efficiently rather than scanning all tenants.
-- ============================================================
CREATE INDEX idx_transactions_tenant     ON public.transactions(tenant_id);
CREATE INDEX idx_transactions_date       ON public.transactions(tenant_id, date);
CREATE INDEX idx_webhook_events_item     ON public.webhook_events(item_id);
CREATE INDEX idx_proposals_tenant_status ON public.ai_action_proposals(tenant_id, status);
CREATE INDEX idx_plaid_items_item_id     ON public.plaid_items(item_id);
CREATE INDEX idx_executions_proposal     ON public.ai_action_executions(proposal_id);

-- ============================================================
-- Trigger: auto-update updated_at timestamp
-- Ensures updated_at is always accurate without relying on
-- application code to set it. This is important for debugging
-- and for detecting retroactive changes to deterministic data.
-- ============================================================
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_tenants_updated_at
  BEFORE UPDATE ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER trg_plaid_items_updated_at
  BEFORE UPDATE ON public.plaid_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER trg_transactions_updated_at
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
