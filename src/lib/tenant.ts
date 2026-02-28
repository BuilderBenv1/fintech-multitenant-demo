// ============================================================
// Tenant resolution helpers
// ============================================================
//
// MAPPING EXTERNAL IDS TO TENANTS:
//
// This module solves a key challenge in multi-tenant webhook systems:
// how do you route incoming data to the correct tenant when the
// external service (Plaid) doesn't know about your tenant model?
//
// Two resolution strategies:
//
// 1. HEADER-BASED (authenticated routes):
//    For /api/ai/* routes, the client sends x-tenant-id in the header.
//    In production, this would come from the JWT instead — the user's
//    authenticated session already knows their tenant.
//
// 2. ITEM-BASED (webhook routes):
//    For /api/webhook/plaid, Plaid sends item_id but no tenant context.
//    We look up item_id → tenant_id via the plaid_items table using
//    the service role client (since no user JWT exists for webhooks).
//
// SECURITY CONSIDERATION:
//    The service client is used for tenant resolution because webhooks
//    arrive without user authentication. This is the ONLY place where
//    we use the service client to read plaid_items — and we only
//    extract the tenant_id, never the access_token. The access_token
//    never leaves the database in this flow.
// ============================================================

import { createServiceClient } from './supabase';

/**
 * Resolves tenant ID from the x-tenant-id request header.
 * Used by /api/ai/* routes where the caller identifies their tenant.
 *
 * PRODUCTION NOTE: In the real app, this would read the tenant_id
 * from the authenticated user's JWT claims instead of a header:
 *   const { data: { user } } = await supabase.auth.getUser();
 *   return user?.app_metadata?.tenant_id;
 */
export function resolveTenantFromHeader(request: Request): string | null {
  return request.headers.get('x-tenant-id');
}

/**
 * Resolves tenant ID from a Plaid item_id by looking up the plaid_items table.
 *
 * This is the critical link between external webhooks and internal tenancy.
 * When Plaid sends a TRANSACTIONS webhook with item_id "plaid_item_acme_001",
 * we look it up here to find that it belongs to tenant "Acme Corp".
 *
 * WHY THIS IS SECURE:
 *   - The item_id → tenant_id mapping is established during Plaid Link
 *     (when the user connects their bank account)
 *   - Plaid signs webhooks with a verification key (validated in route.ts)
 *   - We only extract tenant_id — the access_token stays in the DB
 *   - An attacker cannot forge a webhook without the webhook secret
 *
 * Uses the service client since no tenant context exists yet at this point
 * in the webhook processing pipeline.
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
 *
 * This check prevents processing requests for tenants that don't exist,
 * which could otherwise cause confusing FK violation errors downstream.
 * It also blocks requests with fabricated tenant IDs (returns 403).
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
