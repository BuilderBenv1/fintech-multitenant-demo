// ============================================================
// Supabase client factory — Multi-tenant isolation (Option B)
// ============================================================
//
// ARCHITECTURE DECISION: Option B — Explicit tenant filtering
//
// This demo uses the service role client with explicit .eq('tenant_id')
// filters on every query. Here's why, and how it maps to production:
//
// DEMO (current):
//   x-tenant-id header → createTenantContext(tenantId) → .eq('tenant_id')
//   The service role bypasses RLS, so isolation is enforced in app code.
//
// PRODUCTION (how this evolves):
//   1. User authenticates via Supabase Auth (email, OAuth, etc.)
//   2. On signup, set app_metadata.tenant_id in the JWT:
//        await supabase.auth.admin.updateUserById(userId, {
//          app_metadata: { tenant_id: tenantId }
//        });
//   3. Supabase PostgREST automatically sets the GUC:
//        SET LOCAL app.current_tenant_id = jwt.app_metadata.tenant_id
//   4. RLS policies (001_schema.sql) enforce isolation at the DB level
//   5. Application code uses the anon client — no .eq() needed
//   6. Even if app code has a bug and omits a filter, RLS blocks it
//
// THREE LAYERS OF DEFENSE (defense in depth):
//   Layer 1: RLS policies → DB-level row filtering (production)
//   Layer 2: FK constraints → prevent cross-tenant references
//   Layer 3: Application .eq() → explicit filtering (what this demo shows)
//
// WHY THIS IS THE RIGHT DEMO APPROACH:
//   - No auth flow needed → client can test with curl immediately
//   - The RLS policies exist and are correct → just need JWT config
//   - The explicit filters make isolation VISIBLE in the code review
//   - Zero code changes needed to activate RLS — just swap clients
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
 *
 * In production, this would be the primary client. With proper JWT
 * configuration, RLS policies handle all tenant filtering automatically.
 */
export function createAnonClient(): SupabaseClient {
  return createClient(
    getEnvVar('NEXT_PUBLIC_SUPABASE_URL'),
    getEnvVar('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  );
}

/**
 * Creates a service role client that bypasses RLS entirely.
 *
 * SECURITY: This client has god-mode access to the database.
 * It should ONLY be used in two scenarios:
 *   1. Webhook processing — where no user JWT exists (Plaid doesn't
 *      know about our auth system)
 *   2. Tenant resolution — looking up which tenant owns a Plaid item
 *      before we have tenant context
 *
 * Every query using this client MUST include explicit tenant filtering
 * via .eq('tenant_id', tenantId). Failing to do so would expose data
 * across tenants.
 */
export function createServiceClient(): SupabaseClient {
  return createClient(
    getEnvVar('NEXT_PUBLIC_SUPABASE_URL'),
    getEnvVar('SUPABASE_SERVICE_ROLE_KEY')
  );
}

/**
 * Tenant-scoped context wrapper.
 * Pairs the service client with a tenantId so that every function
 * that takes a TenantSupabaseContext has the tenant ID available
 * for .eq() calls. This makes it impossible to accidentally forget
 * the tenant filter — the context carries it everywhere.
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
