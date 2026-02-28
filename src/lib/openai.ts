// ============================================================
// Claude AI integration — Tool use with 3-layer guardrails
// ============================================================
//
// HALLUCINATION PREVENTION ARCHITECTURE:
//
// The core requirement is that the AI must NEVER invent financial
// data — every number, every transaction ID, every category must
// be traceable to real database records. We achieve this with
// three independent layers that each block a different failure mode:
//
// Layer 1 — System Prompt (behavioral constraint):
//   Explicitly instructs the model to only reference transactions
//   provided in the input. Constrains allowed categories to a
//   fixed enum. Requires confidence scores and reasoning for
//   each proposed change. This is the "soft" guardrail — it
//   works well but is not cryptographically guaranteed.
//
// Layer 2 — Forced Tool Use (structural constraint):
//   tool_choice: { type: 'tool', name: 'propose_recategorization' }
//   forces the model to respond ONLY via the structured tool call.
//   It cannot return freeform text. The tool's JSON schema enforces
//   the exact shape of the response, including enum validation on
//   categories. This prevents prompt injection attacks where a
//   malicious transaction description tries to hijack the AI's output.
//
// Layer 3 — Post-Response Validation (deterministic constraint):
//   After the AI responds, we validate EVERY field in TypeScript:
//   - transaction_id must exist in the input set (no hallucinated IDs)
//   - proposed_category must be in ALLOWED_CATEGORIES (no invented categories)
//   - confidence must be a number between 0 and 1
//   Any invalid entries are silently filtered out before creating
//   the proposal. This is the "hard" guardrail — even if layers
//   1 and 2 fail, layer 3 catches it deterministically.
//
// WHY ALL THREE LAYERS MATTER:
//   Layer 1 alone: model could still hallucinate under adversarial input
//   Layer 2 alone: structured output doesn't validate against DB records
//   Layer 3 alone: would catch everything, but wastes API calls on bad output
//   Together: the AI almost always returns valid output (layers 1+2), and
//   we have a deterministic safety net for the rare cases it doesn't (layer 3)
//
// PROVIDER AGNOSTIC:
//   This demo uses Claude (Anthropic), but the architecture is identical
//   with OpenAI's function calling. The tool definition, system prompt,
//   and post-validation logic are the same — only the SDK calls differ.
//   Swapping providers requires changing ~10 lines in this file.
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { Transaction, RecategorizationChange, ALLOWED_CATEGORIES } from '@/types';

// SYSTEM PROMPT: Layer 1 of the guardrail architecture.
// Note the explicit instructions:
//   - "Never fabricate transaction IDs" → prevents hallucinated references
//   - "Only propose categories from this exact list" → prevents invented categories
//   - "Base your categorization on the merchant name, description, and amount"
//     → forces citation of real data fields
const SYSTEM_PROMPT = `You are a financial transaction categorization assistant for a multi-tenant fintech platform.

Your role:
- Analyze transaction data and propose category changes
- Use ONLY the provided tool to respond
- Never fabricate transaction IDs or amounts — only reference transactions provided in the input
- Only propose categories from this exact list: ${ALLOWED_CATEGORIES.join(', ')}
- Provide a confidence score between 0.0 and 1.0 for each change
- Include a brief reasoning explaining why the category change is appropriate
- Base your categorization on the merchant name, description, and amount

Rules:
- If a transaction is already correctly categorized, still include it with the same category and confidence 1.0
- For ambiguous transactions, use your best judgment but lower the confidence score
- Never propose 'uncategorized' as a new category — always try to find the best match`;

// TOOL DEFINITION: Layer 2 of the guardrail architecture.
// The JSON schema acts as a structural contract — the AI must return
// data in exactly this shape. The enum on proposed_category means the
// model can only output values from our allowed list.
const RECATEGORIZE_TOOL: Anthropic.Tool = {
  name: 'propose_recategorization',
  description: 'Propose category changes for one or more financial transactions based on merchant and description analysis',
  input_schema: {
    type: 'object' as const,
    properties: {
      changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            transaction_id: { type: 'string', description: 'The UUID of the transaction' },
            proposed_category: {
              type: 'string',
              enum: [...ALLOWED_CATEGORIES],
              description: 'The proposed new category',
            },
            confidence: {
              type: 'number',
              description: 'Confidence score between 0.0 and 1.0',
            },
            reasoning: {
              type: 'string',
              description: 'Brief explanation for the proposed category',
            },
          },
          required: ['transaction_id', 'proposed_category', 'confidence', 'reasoning'],
        },
      },
    },
    required: ['changes'],
  },
};

interface ProposeResult {
  changes: RecategorizationChange[];
  model: string;
  promptTokens: number;
  completionTokens: number;
}

/**
 * Calls Claude to propose recategorization of transactions.
 *
 * IMPORTANT: This function is READ-ONLY. It reads transaction data,
 * sends it to the AI, validates the response, and returns a proposal.
 * It NEVER writes to the database. The actual data mutation only
 * happens in /api/ai/confirm after explicit user confirmation.
 *
 * temperature: 0 ensures deterministic, reproducible output.
 * Given the same input transactions, the AI returns the same proposals.
 * This is critical for financial applications where users expect
 * consistent behavior.
 *
 * @throws Error with message 'AI_TIMEOUT' if the request exceeds 30 seconds
 * @throws Error with message 'AI_PROVIDER_ERROR' for other Claude failures
 */
export async function proposeRecategorization(
  transactions: Transaction[]
): Promise<ProposeResult> {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // 30-second timeout via AbortController — prevents hanging requests
  // from blocking the API. Financial APIs should fail fast and let
  // the client retry rather than holding connections open.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  try {
    // Only send the fields the AI needs for categorization.
    // We deliberately exclude sensitive fields like access_token,
    // tenant_id, and full metadata to minimize the data sent to
    // the AI provider (principle of least privilege for data).
    const userContent = JSON.stringify(
      transactions.map((t) => ({
        transaction_id: t.id,
        amount: t.amount,
        current_category: t.category,
        merchant_name: t.merchant_name,
        description: t.description,
        date: t.date,
      }))
    );

    const response = await anthropic.messages.create(
      {
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        temperature: 0,                // Deterministic output
        system: SYSTEM_PROMPT,         // Layer 1: behavioral constraint
        tools: [RECATEGORIZE_TOOL],    // Layer 2: structural constraint
        tool_choice: { type: 'tool', name: 'propose_recategorization' }, // Force tool use
        messages: [
          { role: 'user', content: userContent },
        ],
      },
      { signal: controller.signal }
    );

    clearTimeout(timeout);

    // Extract tool use block from response
    const toolUseBlock = response.content.find(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use'
    );

    if (!toolUseBlock || toolUseBlock.name !== 'propose_recategorization') {
      throw new Error('AI_PROVIDER_ERROR');
    }

    const parsed = toolUseBlock.input as {
      changes: Array<{
        transaction_id: string;
        proposed_category: string;
        confidence: number;
        reasoning: string;
      }>;
    };

    // ============================================================
    // GUARDRAIL LAYER 3: Post-response validation
    //
    // This is the deterministic safety net. Even if the AI somehow
    // bypasses layers 1 and 2, this code ensures:
    //   - Every transaction_id in the response was in our input
    //   - Every proposed_category is in the allowed enum
    //   - Confidence scores are valid numbers in [0, 1]
    //
    // Invalid entries are filtered out, not rejected entirely.
    // This means a partially valid response still produces a
    // useful proposal — we just drop the hallucinated parts.
    // ============================================================
    const validTransactionIds = new Set(transactions.map((t) => t.id));
    const validCategories = new Set<string>(ALLOWED_CATEGORIES);
    const transactionMap = new Map(transactions.map((t) => [t.id, t]));

    const validatedChanges: RecategorizationChange[] = parsed.changes
      .filter((change) => {
        return (
          validTransactionIds.has(change.transaction_id) &&
          validCategories.has(change.proposed_category) &&
          typeof change.confidence === 'number' &&
          change.confidence >= 0 &&
          change.confidence <= 1
        );
      })
      .map((change) => ({
        transaction_id: change.transaction_id,
        current_category: transactionMap.get(change.transaction_id)?.category ?? 'uncategorized',
        proposed_category: change.proposed_category,
        confidence: change.confidence,
        reasoning: change.reasoning,
      }));

    return {
      changes: validatedChanges,
      model: response.model,
      promptTokens: response.usage.input_tokens,
      completionTokens: response.usage.output_tokens,
    };
  } catch (error: unknown) {
    clearTimeout(timeout);

    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('AI_TIMEOUT');
    }

    if (error instanceof Error && error.message === 'AI_PROVIDER_ERROR') {
      throw error;
    }

    throw new Error('AI_PROVIDER_ERROR');
  }
}
