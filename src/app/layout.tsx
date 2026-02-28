export const metadata = {
  title: 'Fintech Multi-Tenant API',
  description: 'Multi-tenant fintech backend demo with Supabase, Claude AI, and Next.js 14',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: '#fafafa' }}>{children}</body>
    </html>
  );
}
