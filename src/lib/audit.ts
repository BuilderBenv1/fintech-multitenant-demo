// ============================================================
// Audit trail helpers
// ============================================================
//
// COMPLIANCE & AUDIT ARCHITECTURE:
//
// Every AI-driven mutation creates an immutable execution record
// that captures the complete chain of custody:
//
//   ai_action_proposals  →  ai_action_executions  →  transaction changes
//   (what AI suggested)     (what was applied)       (before/after snapshot)
//
// This design satisfies several requirements from the job spec:
//
// 1. TRACEABILITY: Given any changed transaction, you can trace
//    back to: which AI proposal suggested it, what model was used,
//    what the confidence score was, who confirmed it, and when.
//
// 2. ROLLBACK: The changes JSONB stores old_value for every field.
//    To roll back, read the old_values and apply them. The original
//    data is never lost.
//
// 3. COMPLIANCE: For financial applications, regulators may ask
//    "who changed this data and why?" The audit trail answers:
//      - WHO: executed_by field (user ID or 'system')
//      - WHAT: changes JSONB with before/after values
//      - WHEN: created_at timestamp
//      - WHY: linked proposal contains AI reasoning + confidence
//
// 4. IMMUTABILITY: The ai_action_executions table is append-only.
//    Rows are never updated or deleted. This ensures the audit
//    trail itself cannot be tampered with.
//
// EXAMPLE AUDIT TRAIL QUERY:
//   SELECT p.payload, e.changes, e.created_at, e.executed_by
//   FROM ai_action_proposals p
//   JOIN ai_action_executions e ON e.proposal_id = p.id
//   WHERE p.tenant_id = 'tenant-uuid'
//   ORDER BY e.created_at DESC;
// ============================================================

import { TenantSupabaseContext } from './supabase';
import { ChangeRecord, AiActionExecution } from '@/types';

/**
 * Creates an execution record in the audit trail.
 *
 * Called AFTER a confirmed proposal's changes have been applied to
 * the transactions table. The changes array contains a before/after
 * snapshot for every field that was modified:
 *
 *   [{ transaction_id: "...",
 *      field: "category",
 *      old_value: "uncategorized",
 *      new_value: "dining" }]
 *
 * This record is the proof that the change happened, what it changed,
 * and what the data looked like before. It's the last step in the
 * propose → confirm → execute → audit pipeline.
 *
 * @returns The execution ID (can be returned to the client for reference)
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
 *
 * Useful for:
 *   - Showing the user what changes were applied after confirmation
 *   - Debugging: "what happened when this proposal was confirmed?"
 *   - Compliance: generating audit reports for a specific action
 *
 * Results are ordered by created_at to show the timeline of changes.
 * Includes tenant_id filter for multi-tenant isolation.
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
