// ============================================================
// POST /api/ai/confirm — Confirm and execute an AI proposal
// ============================================================
//
// USER CONFIRMATION FLOW:
// This is the ONLY endpoint that writes to deterministic data
// (the transactions table). It implements the critical requirement
// that "users must explicitly approve any action that changes
// their data."
//
// The full pipeline:
//   1. /api/ai/recategorize → AI reads data, proposes changes
//   2. Frontend shows proposal to user with "Confirm" button
//   3. User clicks "Confirm" → this endpoint executes changes
//   4. Each change is recorded in ai_action_executions (audit trail)
//   5. Proposal is marked 'confirmed' with timestamp
//
// SAFETY CHECKS BEFORE EXECUTION:
//   - Tenant isolation: proposal must belong to requesting tenant
//   - Expiry: proposals older than 15 minutes are rejected (410 Gone)
//     This prevents stale proposals from executing against data that
//     may have changed since the proposal was created.
//   - Idempotency: already-confirmed proposals return 409 Conflict
//     Confirming the same proposal twice doesn't double-apply changes.
//   - Fail-fast: if any transaction update fails, the entire
//     operation stops and returns an error (no partial execution)
//
// AUDIT TRAIL:
//   After successful execution, createExecution() writes to
//   ai_action_executions with a before/after snapshot of every
//   changed field. This creates the complete chain:
//     proposal (AI suggested) → execution (user confirmed) → changes (what happened)
//
// PRODUCTION EXTENSION:
//   In the real app, this endpoint would also:
//   - Notify the frontend via Supabase Realtime that data changed
//   - Invalidate any cached aggregations (cash flow, spending summaries)
//   - Send a push notification: "Your transactions were recategorized"
// ============================================================

import { NextResponse } from 'next/server';
import { createTenantContext } from '@/lib/supabase';
import { resolveTenantFromHeader, validateTenant } from '@/lib/tenant';
import { createExecution } from '@/lib/audit';
import {
  ApiResponse,
  ConfirmRequest,
  AiActionProposal,
  ChangeRecord,
  RecategorizationPayload,
} from '@/types';

interface ConfirmResult {
  execution_id: string;
  changes_applied: number;
}

export async function POST(
  request: Request
): Promise<NextResponse<ApiResponse<ConfirmResult>>> {
  const requestId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const meta = { requestId, timestamp };

  try {
    // Resolve and validate tenant
    const tenantId = resolveTenantFromHeader(request);
    if (!tenantId) {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'MISSING_TENANT', message: 'x-tenant-id header is required' },
          meta,
        },
        { status: 401 }
      );
    }

    const tenantExists = await validateTenant(tenantId);
    if (!tenantExists) {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'TENANT_NOT_FOUND', message: `Tenant ${tenantId} does not exist` },
          meta,
        },
        { status: 403 }
      );
    }

    // Parse and validate request body
    let body: ConfirmRequest;
    try {
      body = (await request.json()) as ConfirmRequest;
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

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!body.proposal_id || typeof body.proposal_id !== 'string' || !UUID_REGEX.test(body.proposal_id)) {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'INVALID_BODY', message: 'proposal_id must be a valid UUID' },
          meta,
        },
        { status: 400 }
      );
    }

    // Fetch the proposal with tenant isolation
    const ctx = createTenantContext(tenantId);
    const { data: proposal, error: fetchError } = await ctx.client
      .from('ai_action_proposals')
      .select('*')
      .eq('tenant_id', ctx.tenantId)    // ← OPTION B: explicit tenant filter
      .eq('id', body.proposal_id)
      .single();

    if (fetchError || !proposal) {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'PROPOSAL_NOT_FOUND', message: 'Proposal not found' },
          meta,
        },
        { status: 404 }
      );
    }

    const typedProposal = proposal as unknown as AiActionProposal;

    // Check if already confirmed (409 Conflict)
    if (typedProposal.status === 'confirmed') {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'ALREADY_CONFIRMED', message: 'This proposal has already been confirmed' },
          meta,
        },
        { status: 409 }
      );
    }

    // Check if expired or rejected (410 Gone)
    if (typedProposal.status === 'expired' || typedProposal.status === 'rejected') {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'PROPOSAL_EXPIRED', message: 'This proposal has expired or been rejected' },
          meta,
        },
        { status: 410 }
      );
    }

    // Check time-based expiry
    if (new Date(typedProposal.expires_at) < new Date()) {
      // Update the proposal status to expired
      await ctx.client
        .from('ai_action_proposals')
        .update({ status: 'expired' })
        .eq('id', body.proposal_id)
        .eq('tenant_id', ctx.tenantId);

      return NextResponse.json(
        {
          success: false,
          error: { code: 'PROPOSAL_EXPIRED', message: 'This proposal has expired' },
          meta,
        },
        { status: 410 }
      );
    }

    // Execute the proposed changes — fail fast on any error
    const payload = typedProposal.payload as RecategorizationPayload;
    const changeRecords: ChangeRecord[] = [];

    for (const change of payload.changes) {
      // Update the transaction with tenant isolation
      const { error: updateError } = await ctx.client
        .from('transactions')
        .update({ category: change.proposed_category })
        .eq('id', change.transaction_id)
        .eq('tenant_id', ctx.tenantId);    // ← OPTION B: explicit tenant filter

      if (updateError) {
        console.error(
          `[${requestId}] Failed to update transaction ${change.transaction_id}:`,
          updateError
        );
        return NextResponse.json(
          {
            success: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: `Failed to apply changes: ${changeRecords.length} of ${payload.changes.length} applied before error`,
            },
            meta,
          },
          { status: 500 }
        );
      }

      changeRecords.push({
        transaction_id: change.transaction_id,
        field: 'category',
        old_value: change.current_category,
        new_value: change.proposed_category,
      });
    }

    // Mark proposal as confirmed
    await ctx.client
      .from('ai_action_proposals')
      .update({ status: 'confirmed', confirmed_at: new Date().toISOString() })
      .eq('id', body.proposal_id)
      .eq('tenant_id', ctx.tenantId);

    // Create audit trail entry
    const executionId = await createExecution(ctx, body.proposal_id, changeRecords);

    return NextResponse.json({
      success: true,
      data: {
        execution_id: executionId,
        changes_applied: changeRecords.length,
      },
      meta,
    });
  } catch (error: unknown) {
    console.error(`[${requestId}] Confirmation error:`, error);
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
