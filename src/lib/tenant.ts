// ============================================================
// Tenant resolution helpers
// ============================================================
// Provides two resolution strategies:
// 1. Header-based: For authenticated API routes (x-tenant-id header)
// 2. Item-based: For webhook routes where tenant is derived from
//    the Plaid item_id in the payload (no user context available)
// ============================================================

import { createServiceClient } from './supabase';

/**
 * Resolves tenant ID from the x-tenant-id request header.
 * Used by /api/ai/* routes where the caller identifies their tenant.
 */
export function resolveTenantFromHeader(request: Request): string | null {
  return request.headers.get('x-tenant-id');
}

/**
 * Resolves tenant ID from a Plaid item_id by looking up the plaid_items table.
 * Used by /api/webhook/plaid where no tenant header exists — Plaid doesn't
 * know about our tenant model, so we resolve it from the item_id.
 *
 * Uses the service client since no tenant context exists yet.
 */
export async function resolveTenantFromItemId(itemId: string): Promise<string | null> {
  const client = createServiceClient();

  const { data, error } = await client
    .from('plaid_items')
    .select('tenant_id')
    .eq('item_id', itemId)
    .single();

  if (error || !data) {
    return null;
  }

  return data.tenant_id;
}

/**
 * Validates that a tenant ID exists in the tenants table.
 * Returns false for non-existent or malformed tenant IDs.
 */
export async function validateTenant(tenantId: string): Promise<boolean> {
  const client = createServiceClient();

  const { data, error } = await client
    .from('tenants')
    .select('id')
    .eq('id', tenantId)
    .single();

  return !error && data !== null;
}
