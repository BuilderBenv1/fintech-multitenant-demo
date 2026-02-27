-- ============================================================
-- 001_schema.sql — Multi-tenant fintech demo schema with RLS
-- ============================================================
-- This schema demonstrates production-grade multi-tenant isolation
-- using Postgres Row Level Security (RLS). Each table is scoped to
-- a tenant via the get_current_tenant_id() helper, which reads a
-- GUC variable (app.current_tenant_id) set by the application layer.
--
-- In production, the GUC would be set automatically from JWT custom
-- claims (e.g., auth.jwt()->'app_metadata'->>'tenant_id'). For this
-- demo, tenant context is managed at the application layer.
-- ============================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";      -- gen_random_uuid()

-- ============================================================
-- Helper: get_current_tenant_id()
-- Reads the GUC variable 'app.current_tenant_id' set by the
-- application layer before each query. Returns NULL when unset
-- so RLS policies deny all rows by default (fail-closed).
-- ============================================================
CREATE OR REPLACE FUNCTION public.get_current_tenant_id()
RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
$$;

-- ============================================================
-- Table: tenants
-- Core tenant registry. Every other table references this.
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
-- Represents a Plaid Link connection. The item_id is Plaid's
-- unique identifier, used to resolve tenant context on webhooks.
-- ============================================================
CREATE TABLE public.plaid_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id),
  item_id           text NOT NULL UNIQUE,       -- Plaid's item identifier
  access_token      text NOT NULL,              -- encrypted in production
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
-- Financial transactions synced from Plaid. The composite unique
-- constraint on (tenant_id, plaid_transaction_id) prevents duplicate
-- imports while allowing the same Plaid ID across tenants.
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
-- Idempotent webhook log. The unique constraint on idempotency_key
-- ensures that concurrent duplicate deliveries are handled atomically
-- at the database level (see 003_functions.sql).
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
-- Stores AI-generated proposals that must be explicitly confirmed
-- before any data mutation occurs. This is the "human-in-the-loop"
-- pattern — the AI suggests, the user (or system) confirms.
-- Proposals expire after 15 minutes to prevent stale mutations.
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
-- Immutable audit trail. Every confirmed proposal generates an
-- execution record capturing the before/after state of each
-- changed field. This enables full auditability and rollback.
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
-- ============================================================
CREATE INDEX idx_transactions_tenant     ON public.transactions(tenant_id);
CREATE INDEX idx_transactions_date       ON public.transactions(tenant_id, date);
CREATE INDEX idx_webhook_events_item     ON public.webhook_events(item_id);
CREATE INDEX idx_proposals_tenant_status ON public.ai_action_proposals(tenant_id, status);
CREATE INDEX idx_plaid_items_item_id     ON public.plaid_items(item_id);
CREATE INDEX idx_executions_proposal     ON public.ai_action_executions(proposal_id);

-- ============================================================
-- Trigger: auto-update updated_at timestamp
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
