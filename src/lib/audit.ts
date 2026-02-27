// ============================================================
// Audit trail helpers
// ============================================================
// Every AI-driven mutation is recorded in ai_action_executions,
// creating an immutable audit trail. This enables:
// 1. Full traceability of who/what changed each transaction
// 2. Before/after snapshots for compliance and debugging
// 3. Potential rollback by replaying changes in reverse
// ============================================================

import { TenantSupabaseContext } from './supabase';
import { ChangeRecord, AiActionExecution } from '@/types';

/**
 * Creates an execution record in the audit trail.
 * Called after a confirmed proposal's changes have been applied.
 *
 * @returns The execution ID
 */
export async function createExecution(
  ctx: TenantSupabaseContext,
  proposalId: string,
  changes: ChangeRecord[],
  executedBy: string = 'system'
): Promise<string> {
  const { data, error } = await ctx.client
    .from('ai_action_executions')
    .insert({
      proposal_id: proposalId,
      tenant_id: ctx.tenantId,
      executed_by: executedBy,
      changes: JSON.stringify(changes),
    })
    .select('id')
    .single();

  if (error) {
    throw new Error(`Failed to create audit execution: ${error.message}`);
  }

  return data.id;
}

/**
 * Retrieves all execution records for a given proposal.
 * Useful for audit trail inspection and verification.
 */
export async function getExecutionsForProposal(
  ctx: TenantSupabaseContext,
  proposalId: string
): Promise<AiActionExecution[]> {
  const { data, error } = await ctx.client
    .from('ai_action_executions')
    .select('*')
    .eq('tenant_id', ctx.tenantId)
    .eq('proposal_id', proposalId)
    .order('created_at', { ascending: true });

  if (error) {
    throw new Error(`Failed to fetch executions: ${error.message}`);
  }

  return (data ?? []) as unknown as AiActionExecution[];
}
