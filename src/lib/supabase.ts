// ============================================================
// Supabase client factory — Multi-tenant isolation (Option B)
// ============================================================
// ARCHITECTURE DECISION: Option B — Explicit tenant filtering
//
// In production, tenant isolation would be driven by JWT custom claims:
//   1. User authenticates → JWT includes app_metadata.tenant_id
//   2. Supabase sets app.current_tenant_id GUC from the JWT
//   3. RLS policies (see 001_schema.sql) enforce isolation automatically
//
// For this demo, we use the service role client (which bypasses RLS)
// and enforce isolation at the application layer by adding explicit
// .eq('tenant_id', tenantId) filters to every query. This approach:
//   - Works without a full auth flow (no JWTs needed for demo)
//   - Demonstrates the isolation pattern clearly in application code
//   - The RLS policies in 001_schema.sql are still correct and would
//     activate in production with proper JWT configuration
// ============================================================

import { createClient, SupabaseClient } from '@supabase/supabase-js';

function getEnvVar(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/**
 * Creates an anonymous Supabase client that respects RLS policies.
 * Used for public-facing reads where no elevated access is needed.
 */
export function createAnonClient(): SupabaseClient {
  return createClient(
    getEnvVar('NEXT_PUBLIC_SUPABASE_URL'),
    getEnvVar('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  );
}

/**
 * Creates a service role client that bypasses RLS entirely.
 * Used for operations where no user context exists (e.g., webhook processing,
 * tenant resolution). Every query using this client MUST include explicit
 * tenant filtering via .eq('tenant_id', tenantId).
 */
export function createServiceClient(): SupabaseClient {
  return createClient(
    getEnvVar('NEXT_PUBLIC_SUPABASE_URL'),
    getEnvVar('SUPABASE_SERVICE_ROLE_KEY')
  );
}

/**
 * Tenant-scoped context wrapper.
 * Returns the service client paired with a tenantId for explicit filtering.
 *
 * Usage pattern:
 *   const ctx = createTenantContext('tenant-uuid');
 *   const { data } = await ctx.client
 *     .from('transactions')
 *     .select('*')
 *     .eq('tenant_id', ctx.tenantId);  // ← REQUIRED on every query
 */
export interface TenantSupabaseContext {
  client: SupabaseClient;
  tenantId: string;
}

export function createTenantContext(tenantId: string): TenantSupabaseContext {
  return {
    client: createServiceClient(),
    tenantId,
  };
}
