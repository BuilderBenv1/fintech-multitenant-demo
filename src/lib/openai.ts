// ============================================================
// Claude AI integration — Tool use with 3-layer guardrails
// ============================================================
// GUARDRAIL ARCHITECTURE:
//
// Layer 1 — System Prompt:
//   Constrains the model to only use allowed categories and the
//   provided tool. Prevents hallucinated categories and fabricated IDs.
//
// Layer 2 — Forced Tool Use (tool_choice):
//   Forces the model to call the specific tool (no freeform text).
//   Prevents prompt injection via user-controlled transaction descriptions.
//
// Layer 3 — Post-Response Validation:
//   After parsing the tool input, we validate that every
//   transaction_id in the response exists in the input set and every
//   proposed_category is in the allowed enum. Any invalid entries
//   are filtered out before creating the proposal.
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { Transaction, RecategorizationChange, ALLOWED_CATEGORIES } from '@/types';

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
 * Uses tool use with forced tool_choice for deterministic output.
 * temperature: 0 ensures reproducible results across identical inputs.
 *
 * @throws Error with message 'AI_TIMEOUT' if the request exceeds 30 seconds
 * @throws Error with message 'AI_PROVIDER_ERROR' for other Claude failures
 */
export async function proposeRecategorization(
  transactions: Transaction[]
): Promise<ProposeResult> {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // 30-second timeout via AbortController
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  try {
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
        temperature: 0,
        system: SYSTEM_PROMPT,
        tools: [RECATEGORIZE_TOOL],
        tool_choice: { type: 'tool', name: 'propose_recategorization' },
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
    // Ensures the AI didn't hallucinate transaction IDs or categories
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
