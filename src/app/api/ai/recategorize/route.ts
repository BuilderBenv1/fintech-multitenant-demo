// ============================================================
// POST /api/ai/recategorize — AI-powered transaction recategorization
// ============================================================
//
// CRITICAL ARCHITECTURAL PRINCIPLE:
// This endpoint is READ-ONLY. The AI can read deterministic data
// (transactions) and propose changes, but it NEVER directly
// modifies the database. All writes go through /api/ai/confirm
// where the user explicitly approves the changes.
//
// This separation is non-negotiable for a financial application:
//   - Deterministic data (transactions, balances) = source of truth
//   - AI layer = reads data, proposes actions, cites real records
//   - User confirmation = required before any write operation
//
// REQUEST FLOW:
//   1. Validate tenant (x-tenant-id header)
//   2. Fetch requested transactions WITH tenant isolation filter
//   3. Cross-tenant check: if any IDs don't belong to this tenant → 403
//   4. Send transaction data to Claude for analysis (read-only)
//   5. Validate AI response against real data (guardrail layer 3)
//   6. Store proposal in ai_action_proposals (status: 'pending')
//   7. Return proposal to client — NO data has been mutated
//
// The response includes:
//   - proposal_id: UUID to pass to /api/ai/confirm
//   - changes: array of {transaction_id, current_category, proposed_category,
//     confidence, reasoning} — every change CITES the real transaction
//   - expires_at: 15-minute TTL to prevent stale proposals
//   - model_used: which AI model generated this (for traceability)
//
// GUARDRAIL LAYERS (see lib/openai.ts for details):
//   Layer 1: System prompt constrains allowed categories and behavior
//   Layer 2: Forced tool_choice prevents freeform text responses
//   Layer 3: Post-response validation filters hallucinated IDs/categories
// ============================================================

import { NextResponse } from 'next/server';
import { createTenantContext } from '@/lib/supabase';
import { resolveTenantFromHeader, validateTenant } from '@/lib/tenant';
import { proposeRecategorization } from '@/lib/openai';
import { ApiResponse, RecategorizationRequest, AiActionProposal, Transaction } from '@/types';

interface RecategorizeResult {
  proposal_id: string;
  changes: AiActionProposal['payload']['changes'];
  expires_at: string;
  model_used: string;
}

export async function POST(
  request: Request
): Promise<NextResponse<ApiResponse<RecategorizeResult>>> {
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
    let body: RecategorizationRequest;
    try {
      body = (await request.json()) as RecategorizationRequest;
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

    if (
      !body.transaction_ids ||
      !Array.isArray(body.transaction_ids) ||
      body.transaction_ids.length === 0 ||
      !body.transaction_ids.every((id) => typeof id === 'string' && UUID_REGEX.test(id))
    ) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'INVALID_BODY',
            message: 'transaction_ids must be a non-empty array of valid UUIDs',
          },
          meta,
        },
        { status: 400 }
      );
    }

    // Fetch transactions with explicit tenant isolation
    const ctx = createTenantContext(tenantId);
    const { data: transactions, error: fetchError } = await ctx.client
      .from('transactions')
      .select('*')
      .eq('tenant_id', ctx.tenantId)    // ← OPTION B: explicit tenant filter
      .in('id', body.transaction_ids);

    if (fetchError) {
      throw fetchError;
    }

    // Cross-tenant isolation check: if we got fewer transactions than
    // requested, some IDs either don't exist or belong to another tenant
    const fetchedTransactions = (transactions ?? []) as unknown as Transaction[];
    if (fetchedTransactions.length !== body.transaction_ids.length) {
      const foundIds = new Set(fetchedTransactions.map((t) => t.id));
      const missingCount = body.transaction_ids.filter((id) => !foundIds.has(id)).length;
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'CROSS_TENANT_ACCESS',
            message: `${missingCount} transaction(s) not found or not accessible for this tenant`,
          },
          meta,
        },
        { status: 403 }
      );
    }

    // Call OpenAI for recategorization proposals
    const aiResult = await proposeRecategorization(fetchedTransactions);

    // Create the proposal record (no data mutation — just a stored proposal)
    const { data: proposal, error: insertError } = await ctx.client
      .from('ai_action_proposals')
      .insert({
        tenant_id: ctx.tenantId,
        proposal_type: 'recategorize',
        status: 'pending',
        payload: { changes: aiResult.changes },
        model_used: aiResult.model,
        prompt_tokens: aiResult.promptTokens,
        completion_tokens: aiResult.completionTokens,
      })
      .select('id, expires_at')
      .single();

    if (insertError || !proposal) {
      throw insertError ?? new Error('Failed to create proposal');
    }

    return NextResponse.json({
      success: true,
      data: {
        proposal_id: proposal.id,
        changes: aiResult.changes,
        expires_at: proposal.expires_at,
        model_used: aiResult.model,
      },
      meta,
    });
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error('Unknown error');

    if (err.message === 'AI_TIMEOUT') {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'AI_TIMEOUT',
            message: 'AI service timed out after 30 seconds',
          },
          meta,
        },
        { status: 504 }
      );
    }

    if (err.message === 'AI_PROVIDER_ERROR') {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'AI_PROVIDER_ERROR',
            message: 'AI service returned an error',
          },
          meta,
        },
        { status: 502 }
      );
    }

    console.error(`[${requestId}] Recategorization error:`, error);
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
