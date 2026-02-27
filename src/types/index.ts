// ============================================================
// Shared TypeScript types for the multi-tenant fintech demo
// ============================================================

// ============================================================
// ApiResponse<T> — Standardized envelope for all API responses
// Every endpoint returns this shape, making client-side parsing
// predictable and enabling consistent error handling.
// ============================================================
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
  };
  meta: {
    requestId: string;
    timestamp: string;
  };
}

// ============================================================
// Database row types (mirrors Supabase schema in 001_schema.sql)
// ============================================================

export interface Tenant {
  id: string;
  name: string;
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface PlaidItem {
  id: string;
  tenant_id: string;
  item_id: string;
  access_token: string;
  institution_name: string | null;
  status: 'active' | 'inactive' | 'error';
  created_at: string;
  updated_at: string;
}

export interface Transaction {
  id: string;
  tenant_id: string;
  plaid_item_id: string | null;
  plaid_transaction_id: string | null;
  amount: number;
  category: string;
  merchant_name: string | null;
  description: string | null;
  date: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface WebhookEvent {
  id: string;
  idempotency_key: string;
  tenant_id: string;
  webhook_type: string;
  webhook_code: string;
  item_id: string;
  payload: Record<string, unknown>;
  status: 'received' | 'processing' | 'completed' | 'failed';
  error_message: string | null;
  created_at: string;
  processed_at: string | null;
}

export interface AiActionProposal {
  id: string;
  tenant_id: string;
  proposal_type: 'recategorize' | 'tag' | 'merge';
  status: 'pending' | 'confirmed' | 'rejected' | 'expired';
  payload: RecategorizationPayload;
  model_used: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  created_at: string;
  expires_at: string;
  confirmed_at: string | null;
}

export interface AiActionExecution {
  id: string;
  proposal_id: string;
  tenant_id: string;
  executed_by: string;
  changes: ChangeRecord[];
  created_at: string;
}

// ============================================================
// AI-specific types
// ============================================================

/** Allowed transaction categories for the demo */
export const ALLOWED_CATEGORIES = [
  'food_and_drink',
  'shopping',
  'entertainment',
  'transfer',
  'payroll',
  'office_supplies',
  'travel',
  'utilities',
  'healthcare',
  'dining',
  'uncategorized',
] as const;

export type AllowedCategory = (typeof ALLOWED_CATEGORIES)[number];

export interface RecategorizationRequest {
  transaction_ids: string[];
}

export interface RecategorizationPayload {
  changes: RecategorizationChange[];
}

export interface RecategorizationChange {
  transaction_id: string;
  current_category: string;
  proposed_category: string;
  confidence: number;
  reasoning: string;
}

export interface ChangeRecord {
  transaction_id: string;
  field: string;
  old_value: string;
  new_value: string;
}

export interface ConfirmRequest {
  proposal_id: string;
}

// ============================================================
// Webhook types
// ============================================================

export interface PlaidWebhookBody {
  webhook_type: string;
  webhook_code: string;
  item_id: string;
  idempotency_key?: string;
  error?: Record<string, unknown>;
}

// ============================================================
// Supabase tenant context wrapper
// Used with Option B (explicit tenant filtering) — see lib/supabase.ts
// ============================================================

export interface TenantContext {
  tenantId: string;
}
