// ============================================================
// POST /api/webhook/plaid — Idempotent Plaid webhook handler
// ============================================================
//
// WEBHOOK RELIABILITY & IDEMPOTENCY STRATEGY:
//
// Plaid (and most financial webhook providers) can send the same
// webhook multiple times — on retries, network hiccups, or their
// own deduplication failures. If we process the same webhook twice,
// users see duplicate transactions. This endpoint guarantees
// exactly-once processing through a multi-layer strategy:
//
//   1. IDEMPOTENCY KEY: Each webhook gets a unique key derived from
//      its payload (webhook_type + webhook_code + item_id), or an
//      explicit key if provided. This key is the dedup identifier.
//
//   2. DATABASE-LEVEL ATOMICITY: The process_webhook_event() RPC
//      (see 003_functions.sql) uses INSERT...ON CONFLICT DO NOTHING
//      on the unique idempotency_key. Two concurrent requests with
//      the same key: first one wins, second gets 'duplicate'. This
//      is race-condition safe — no application-level locking needed.
//
//   3. APPLICATION FALLBACK: If the RPC fails with error code 23505
//      (unique_violation), we treat it as an idempotent success.
//      Belt and suspenders.
//
// TENANT RESOLUTION WITHOUT JWT:
//   Webhooks arrive from Plaid, not from an authenticated user.
//   Plaid doesn't know about our tenant model. So we resolve the
//   tenant by looking up the item_id in our plaid_items table:
//     item_id → plaid_items.tenant_id → route to correct tenant
//   This lookup uses the service role client (no RLS) because no
//   tenant context exists yet at this point in the pipeline.
//
// SECURITY:
//   - Webhook secret is validated BEFORE any processing
//   - If WEBHOOK_SECRET is not configured, ALL webhooks are rejected
//   - Unknown item_ids return 404 (not processed, logged for debugging)
//   - The full webhook payload is stored in webhook_events for replay
// ============================================================

import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase';
import { resolveTenantFromItemId } from '@/lib/tenant';
import { ApiResponse, PlaidWebhookBody } from '@/types';

interface WebhookResult {
  event_id: string;
  status: 'processed' | 'duplicate';
}

export async function POST(
  request: Request
): Promise<NextResponse<ApiResponse<WebhookResult>>> {
  const requestId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const meta = { requestId, timestamp };

  try {
    // Validate webhook secret — rejects ALL requests if WEBHOOK_SECRET is not configured.
    // This is a fail-closed security pattern: misconfiguration = deny all, not allow all.
    const expectedSecret = process.env.WEBHOOK_SECRET;
    if (!expectedSecret) {
      console.error(`[${requestId}] WEBHOOK_SECRET environment variable is not set`);
      return NextResponse.json(
        {
          success: false,
          error: { code: 'INTERNAL_ERROR', message: 'Webhook verification is not configured' },
          meta,
        },
        { status: 500 }
      );
    }

    const webhookSecret = request.headers.get('x-webhook-secret');
    if (webhookSecret !== expectedSecret) {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid webhook secret' },
          meta,
        },
        { status: 401 }
      );
    }

    // Parse request body
    let body: PlaidWebhookBody;
    try {
      body = (await request.json()) as PlaidWebhookBody;
    } catch {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON' },
          meta,
        },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!body.webhook_type || !body.webhook_code || !body.item_id) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'MISSING_FIELDS',
            message: 'webhook_type, webhook_code, and item_id are required',
          },
          meta,
        },
        { status: 400 }
      );
    }

    // Resolve tenant from item_id — this is the critical mapping between
    // Plaid's external identifier and our internal tenant model.
    // See lib/tenant.ts for the security analysis of this lookup.
    const tenantId = await resolveTenantFromItemId(body.item_id);
    if (!tenantId) {
      console.error(`[${requestId}] Unknown item_id: ${body.item_id}`);
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'ITEM_NOT_FOUND',
            message: `No Plaid item found for item_id: ${body.item_id}`,
          },
          meta,
        },
        { status: 404 }
      );
    }

    // Compute idempotency key from webhook payload.
    // If the caller provides an explicit key, use it; otherwise derive
    // from payload fields. In production with real Plaid, you'd use
    // Plaid's own webhook_id or a hash of the payload as the key.
    const idempotencyKey =
      body.idempotency_key ??
      `${body.webhook_type}:${body.webhook_code}:${body.item_id}`;

    // Atomic idempotent insert via database RPC.
    // This calls process_webhook_event() which uses INSERT...ON CONFLICT
    // to guarantee exactly-once processing even under concurrent delivery.
    const serviceClient = createServiceClient();
    const { data: rpcResult, error: rpcError } = await serviceClient.rpc(
      'process_webhook_event',
      {
        p_idempotency_key: idempotencyKey,
        p_tenant_id: tenantId,
        p_webhook_type: body.webhook_type,
        p_webhook_code: body.webhook_code,
        p_item_id: body.item_id,
        p_payload: body,
      }
    );

    if (rpcError) {
      // Handle unique constraint violation as idempotent success (belt and suspenders)
      if (rpcError.code === '23505') {
        return NextResponse.json({
          success: true,
          data: { event_id: 'unknown', status: 'duplicate' as const },
          meta,
        });
      }
      throw rpcError;
    }

    // Validate the RPC response shape before using it
    const result = rpcResult as Record<string, unknown> | null;
    if (!result || typeof result.status !== 'string' || typeof result.event_id !== 'string') {
      throw new Error('Unexpected response from process_webhook_event RPC');
    }
    const eventId = result.event_id as string;
    const isDuplicate = result.status === 'duplicate';

    // If this is a new event, mark it as completed.
    // PRODUCTION: This is where you'd trigger actual transaction sync:
    //   1. Call Plaid's /transactions/sync endpoint with the access_token
    //   2. Reconcile new/modified/removed transactions
    //   3. Apply duplicate suppression via (tenant_id, plaid_transaction_id) unique constraint
    //   4. Handle pending → posted transitions without losing the original record
    if (!isDuplicate) {
      await serviceClient.rpc('complete_webhook_event', {
        p_event_id: eventId,
        p_status: 'completed',
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        event_id: eventId,
        status: isDuplicate ? 'duplicate' : 'processed',
      },
      meta,
    });
  } catch (error: unknown) {
    console.error(`[${requestId}] Webhook processing error:`, error);
    return NextResponse.json(
      {
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
        meta,
      },
      { status: 500 }
    );
  }
}
