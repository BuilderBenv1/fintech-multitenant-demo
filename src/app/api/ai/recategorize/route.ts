// ============================================================
// POST /api/ai/recategorize — AI-powered transaction recategorization
// ============================================================
// Creates a PROPOSAL for recategorizing transactions — does NOT
// mutate any data. The proposal must be explicitly confirmed via
// /api/ai/confirm before changes are applied.
//
// This "propose-then-confirm" pattern ensures:
// 1. Human-in-the-loop oversight for AI-driven mutations
// 2. Full auditability of what was proposed vs. what was executed
// 3. A 15-minute expiry window to prevent stale proposals
//
// GUARDRAIL LAYERS:
// 1. System prompt constrains allowed categories and behavior
// 2. Forced tool_choice prevents freeform text responses
// 3. Post-response validation filters out hallucinated IDs/categories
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
