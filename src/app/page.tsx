'use client';

import { useState, useCallback } from 'react';

interface StepResult {
  status: number;
  body: Record<string, unknown>;
  duration: number;
}

const TENANT_A = 'a0000000-0000-0000-0000-000000000001';
const TENANT_B = 'b0000000-0000-0000-0000-000000000002';
const TXN_A_001 = 'd0000000-0000-0000-0000-000000000001';
const TXN_A_005 = 'd0000000-0000-0000-0000-000000000005';
const TXN_B_001 = 'e0000000-0000-0000-0000-000000000001';

async function callApi(
  method: string,
  path: string,
  headers?: Record<string, string>,
  body?: Record<string, unknown>
): Promise<StepResult> {
  const start = performance.now();
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, body: json, duration: Math.round(performance.now() - start) };
}

interface Step {
  id: string;
  label: string;
  description: string;
  badge: string;
  run: (proposalId?: string) => Promise<StepResult>;
  expect: string;
}

const STEPS: Step[] = [
  {
    id: 'health',
    label: '1. Health Check',
    description: 'Verify API and Supabase connection',
    badge: 'GET',
    run: () => callApi('GET', '/api/health'),
    expect: '200 — supabase: true',
  },
  {
    id: 'webhook',
    label: '2. Plaid Webhook',
    description: 'Process a transaction sync webhook',
    badge: 'POST',
    run: () =>
      callApi('POST', '/api/webhook/plaid', { 'x-webhook-secret': 'whsec_demo_12345' }, {
        webhook_type: 'TRANSACTIONS',
        webhook_code: 'SYNC_UPDATES_AVAILABLE',
        item_id: 'plaid_item_acme_001',
        idempotency_key: `demo_${Date.now()}`,
      }),
    expect: '200 — status: processed',
  },
  {
    id: 'webhook-dup',
    label: '3. Duplicate Webhook',
    description: 'Same idempotency key — should return duplicate',
    badge: 'POST',
    run: () =>
      callApi('POST', '/api/webhook/plaid', { 'x-webhook-secret': 'whsec_demo_12345' }, {
        webhook_type: 'TRANSACTIONS',
        webhook_code: 'SYNC_UPDATES_AVAILABLE',
        item_id: 'plaid_item_acme_001',
        idempotency_key: 'demo_idempotent_test',
      }),
    expect: '200 — status: duplicate (2nd call)',
  },
  {
    id: 'recategorize',
    label: '4. AI Recategorize',
    description: 'Ask Claude to propose category changes for Tenant A',
    badge: 'AI',
    run: () =>
      callApi('POST', '/api/ai/recategorize', { 'x-tenant-id': TENANT_A }, {
        transaction_ids: [TXN_A_001, TXN_A_005],
      }),
    expect: '200 — proposal with changes + confidence scores',
  },
  {
    id: 'confirm',
    label: '5. Confirm Proposal',
    description: 'Execute the AI proposal — applies changes + creates audit trail',
    badge: 'POST',
    run: (proposalId?: string) =>
      callApi('POST', '/api/ai/confirm', { 'x-tenant-id': TENANT_A }, {
        proposal_id: proposalId ?? '',
      }),
    expect: '200 — changes_applied count + execution_id',
  },
  {
    id: 'confirm-again',
    label: '6. Re-Confirm (409)',
    description: 'Confirming again should fail — already confirmed',
    badge: '409',
    run: (proposalId?: string) =>
      callApi('POST', '/api/ai/confirm', { 'x-tenant-id': TENANT_A }, {
        proposal_id: proposalId ?? '',
      }),
    expect: '409 — ALREADY_CONFIRMED',
  },
  {
    id: 'cross-tenant',
    label: '7. Cross-Tenant Block',
    description: 'Tenant A tries to access Tenant B transaction — should fail',
    badge: '403',
    run: () =>
      callApi('POST', '/api/ai/recategorize', { 'x-tenant-id': TENANT_A }, {
        transaction_ids: [TXN_B_001],
      }),
    expect: '403 — CROSS_TENANT_ACCESS',
  },
  {
    id: 'tenant-b',
    label: '8. Tenant B Isolation',
    description: 'Tenant B accesses own data — should succeed',
    badge: 'AI',
    run: () =>
      callApi('POST', '/api/ai/recategorize', { 'x-tenant-id': TENANT_B }, {
        transaction_ids: [TXN_B_001],
      }),
    expect: '200 — proposal for Tenant B only',
  },
];

function StatusDot({ status }: { status: number }) {
  const color = status >= 200 && status < 300 ? '#22c55e' : status >= 400 && status < 500 ? '#f59e0b' : '#ef4444';
  return <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: color, marginRight: 8 }} />;
}

function BadgeColor(badge: string): string {
  switch (badge) {
    case 'GET': return '#3b82f6';
    case 'POST': return '#22c55e';
    case 'AI': return '#8b5cf6';
    case '409': return '#f59e0b';
    case '403': return '#ef4444';
    default: return '#6b7280';
  }
}

export default function Home() {
  const [results, setResults] = useState<Record<string, StepResult>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [proposalId, setProposalId] = useState<string>('');
  const [runningAll, setRunningAll] = useState(false);

  const runStep = useCallback(async (step: Step) => {
    setLoading((prev) => ({ ...prev, [step.id]: true }));
    try {
      const result = await step.run(proposalId);
      setResults((prev) => ({ ...prev, [step.id]: result }));
      setExpanded((prev) => ({ ...prev, [step.id]: true }));

      // Auto-capture proposal_id from recategorize step
      if (step.id === 'recategorize' && result.body && typeof result.body === 'object') {
        const data = (result.body as Record<string, unknown>).data as Record<string, unknown> | undefined;
        if (data?.proposal_id) {
          setProposalId(data.proposal_id as string);
        }
      }

      return result;
    } finally {
      setLoading((prev) => ({ ...prev, [step.id]: false }));
    }
  }, [proposalId]);

  const runAll = useCallback(async () => {
    setRunningAll(true);
    setResults({});
    setExpanded({});
    let currentProposalId = '';

    for (const step of STEPS) {
      setLoading((prev) => ({ ...prev, [step.id]: true }));

      // For duplicate webhook, run the same key first
      if (step.id === 'webhook-dup') {
        await callApi('POST', '/api/webhook/plaid', { 'x-webhook-secret': 'whsec_demo_12345' }, {
          webhook_type: 'TRANSACTIONS',
          webhook_code: 'SYNC_UPDATES_AVAILABLE',
          item_id: 'plaid_item_acme_001',
          idempotency_key: 'demo_idempotent_test',
        });
      }

      const stepRunner = step.run;
      const result = await stepRunner(currentProposalId);
      setResults((prev) => ({ ...prev, [step.id]: result }));
      setExpanded((prev) => ({ ...prev, [step.id]: true }));
      setLoading((prev) => ({ ...prev, [step.id]: false }));

      if (step.id === 'recategorize') {
        const data = (result.body as Record<string, unknown>).data as Record<string, unknown> | undefined;
        if (data?.proposal_id) {
          currentProposalId = data.proposal_id as string;
          setProposalId(currentProposalId);
        }
      }

      // Small pause between steps for visual effect
      await new Promise((r) => setTimeout(r, 300));
    }

    setRunningAll(false);
  }, []);

  const passCount = Object.values(results).filter((r) => r.body && 'success' in r.body).length;

  return (
    <div style={{ fontFamily: 'system-ui, -apple-system, sans-serif', maxWidth: 800, margin: '0 auto', padding: '40px 24px', color: '#1a1a1a' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 32 }}>
        <div>
          <h1 style={{ fontSize: 28, marginBottom: 4, marginTop: 0 }}>Fintech Multi-Tenant API</h1>
          <p style={{ color: '#666', margin: 0, fontSize: 14 }}>
            Interactive demo — Supabase + Claude AI + Next.js 14
          </p>
        </div>
        <button
          onClick={runAll}
          disabled={runningAll}
          style={{
            padding: '10px 20px',
            background: runningAll ? '#9ca3af' : '#1a1a1a',
            color: '#fff',
            border: 'none',
            borderRadius: 8,
            fontSize: 14,
            fontWeight: 600,
            cursor: runningAll ? 'not-allowed' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {runningAll ? 'Running...' : 'Run All Steps'}
        </button>
      </div>

      {passCount > 0 && (
        <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 8, padding: '12px 16px', marginBottom: 24, fontSize: 14 }}>
          {passCount} of {STEPS.length} steps completed
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {STEPS.map((step) => {
          const result = results[step.id];
          const isLoading = loading[step.id];
          const isExpanded = expanded[step.id];

          return (
            <div
              key={step.id}
              style={{
                border: '1px solid #e5e7eb',
                borderRadius: 10,
                overflow: 'hidden',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  padding: '14px 16px',
                  gap: 12,
                  cursor: 'pointer',
                }}
                onClick={() => setExpanded((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
              >
                {result && <StatusDot status={result.status} />}

                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: '#fff',
                    background: BadgeColor(step.badge),
                    padding: '2px 8px',
                    borderRadius: 4,
                    letterSpacing: 0.5,
                  }}
                >
                  {step.badge}
                </span>

                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{step.label}</div>
                  <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>{step.description}</div>
                </div>

                {result && (
                  <span style={{ fontSize: 12, color: '#999', marginRight: 8 }}>
                    {result.duration}ms
                  </span>
                )}

                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    runStep(step);
                  }}
                  disabled={isLoading || runningAll}
                  style={{
                    padding: '6px 14px',
                    background: isLoading ? '#e5e7eb' : '#f3f4f6',
                    border: '1px solid #d1d5db',
                    borderRadius: 6,
                    fontSize: 12,
                    cursor: isLoading ? 'not-allowed' : 'pointer',
                    fontWeight: 500,
                  }}
                >
                  {isLoading ? 'Running...' : 'Run'}
                </button>
              </div>

              {isExpanded && result && (
                <div style={{ borderTop: '1px solid #f0f0f0', padding: 16, background: '#fafafa' }}>
                  <div style={{ display: 'flex', gap: 16, marginBottom: 8, fontSize: 12 }}>
                    <span>
                      Status: <strong style={{ color: result.status < 400 ? '#16a34a' : '#dc2626' }}>{result.status}</strong>
                    </span>
                    <span style={{ color: '#999' }}>Expected: {step.expect}</span>
                  </div>
                  <pre
                    style={{
                      background: '#1e1e1e',
                      color: '#d4d4d4',
                      padding: 16,
                      borderRadius: 8,
                      fontSize: 12,
                      overflow: 'auto',
                      maxHeight: 300,
                      margin: 0,
                      lineHeight: 1.5,
                    }}
                  >
                    {JSON.stringify(result.body, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div style={{ marginTop: 40, padding: '20px 0', borderTop: '1px solid #e5e7eb' }}>
        <h2 style={{ fontSize: 16, marginBottom: 12 }}>Architecture Highlights</h2>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, fontSize: 13, color: '#555' }}>
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, padding: 14 }}>
            <strong style={{ color: '#1a1a1a' }}>Tenant Isolation</strong>
            <p style={{ margin: '6px 0 0' }}>Explicit .eq() filtering with service client. RLS policies defined for production JWT flow.</p>
          </div>
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, padding: 14 }}>
            <strong style={{ color: '#1a1a1a' }}>Webhook Idempotency</strong>
            <p style={{ margin: '6px 0 0' }}>Atomic Postgres RPC with ON CONFLICT DO NOTHING. Race-condition safe.</p>
          </div>
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, padding: 14 }}>
            <strong style={{ color: '#1a1a1a' }}>AI Guardrails (3-Layer)</strong>
            <p style={{ margin: '6px 0 0' }}>System prompt + forced tool_choice + post-response validation. Claude Sonnet 4.6.</p>
          </div>
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, padding: 14 }}>
            <strong style={{ color: '#1a1a1a' }}>Propose-Then-Confirm</strong>
            <p style={{ margin: '6px 0 0' }}>AI suggests, human confirms. 15-min TTL. Immutable audit trail.</p>
          </div>
        </div>
      </div>

      <p style={{ marginTop: 24, fontSize: 12, color: '#999', textAlign: 'center' }}>
        Next.js 14 &middot; Supabase &middot; Anthropic Claude &middot; Vercel
      </p>
    </div>
  );
}
