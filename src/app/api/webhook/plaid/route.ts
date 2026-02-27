// ============================================================
// POST /api/webhook/plaid — Idempotent Plaid webhook handler
// ============================================================
// Processes incoming webhooks from Plaid's transaction sync service.
//
// KEY DESIGN DECISIONS:
// 1. No tenant header required — webhooks arrive from Plaid without
//    user context. Tenant is resolved from the item_id via DB lookup.
// 2. Idempotency is guaranteed at the database level using the
//    process_webhook_event() RPC function (see 003_functions.sql).
//    Two concurrent requests with the same key will never both succeed.
// 3. The webhook secret is validated before any processing to prevent
//    unauthorized webhook deliveries.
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
    // Validate webhook secret — rejects all requests if WEBHOOK_SECRET is not configured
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

    // Resolve tenant from item_id (no tenant header on webhooks)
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

    // Compute idempotency key from webhook payload
    // If the caller provides an explicit key, use it; otherwise derive from payload fields
    const idempotencyKey =
      body.idempotency_key ??
      `${body.webhook_type}:${body.webhook_code}:${body.item_id}`;

    // Atomic idempotent insert via database RPC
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
      // Handle unique constraint violation as idempotent success
      if (rpcError.code === '23505') {
        return NextResponse.json({
          success: true,
          data: { event_id: 'unknown', status: 'duplicate' as const },
          meta,
        });
      }
      throw rpcError;
    }

    const result = rpcResult as Record<string, unknown> | null;
    if (!result || typeof result.status !== 'string' || typeof result.event_id !== 'string') {
      throw new Error('Unexpected response from process_webhook_event RPC');
    }
    const eventId = result.event_id as string;
    const isDuplicate = result.status === 'duplicate';

    // If this is a new event, mark it as completed
    // In production, this would trigger actual transaction sync with Plaid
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
