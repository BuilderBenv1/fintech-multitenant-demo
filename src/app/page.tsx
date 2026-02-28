export default function Home() {
  return (
    <div style={{ fontFamily: 'system-ui, -apple-system, sans-serif', maxWidth: 720, margin: '0 auto', padding: '48px 24px', color: '#1a1a1a' }}>
      <h1 style={{ fontSize: 28, marginBottom: 8 }}>Fintech Multi-Tenant API</h1>
      <p style={{ color: '#666', marginBottom: 32 }}>
        Multi-tenant backend demo with Supabase, Claude AI, and Next.js 14
      </p>

      <h2 style={{ fontSize: 18, marginBottom: 12 }}>Endpoints</h2>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
        <thead>
          <tr style={{ borderBottom: '2px solid #e5e5e5', textAlign: 'left' }}>
            <th style={{ padding: '8px 12px' }}>Method</th>
            <th style={{ padding: '8px 12px' }}>Path</th>
            <th style={{ padding: '8px 12px' }}>Description</th>
          </tr>
        </thead>
        <tbody>
          {[
            ['GET', '/api/health', 'System health check'],
            ['POST', '/api/webhook/plaid', 'Idempotent Plaid webhook handler'],
            ['POST', '/api/ai/recategorize', 'AI transaction recategorization proposal'],
            ['POST', '/api/ai/confirm', 'Confirm and execute a proposal'],
          ].map(([method, path, desc]) => (
            <tr key={path} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '8px 12px' }}>
                <code style={{ background: '#f0f0f0', padding: '2px 6px', borderRadius: 4, fontSize: 12 }}>{method}</code>
              </td>
              <td style={{ padding: '8px 12px' }}>
                <a href={path} style={{ color: '#0066cc', textDecoration: 'none' }}>{path}</a>
              </td>
              <td style={{ padding: '8px 12px', color: '#555' }}>{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 style={{ fontSize: 18, marginTop: 32, marginBottom: 12 }}>Architecture</h2>
      <ul style={{ lineHeight: 1.8, color: '#444', fontSize: 14 }}>
        <li>Tenant isolation via explicit filtering (RLS policies defined for production)</li>
        <li>Atomic webhook idempotency via Postgres RPC</li>
        <li>AI recategorization with 3-layer guardrails (Claude Sonnet 4.6)</li>
        <li>Propose-then-confirm pattern with 15-minute TTL</li>
        <li>Immutable audit trail for all AI-driven mutations</li>
      </ul>

      <p style={{ marginTop: 32, fontSize: 12, color: '#999' }}>
        Built with Next.js 14 &middot; Supabase &middot; Anthropic Claude
      </p>
    </div>
  );
}
