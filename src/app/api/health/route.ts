// ============================================================
// GET /api/health — System health check
// ============================================================
// Returns the health status of the API and its dependencies.
// No authentication or tenant context required.
// Used by monitoring, load balancers, and deployment verification.
// ============================================================

import { NextResponse } from 'next/server';
import { createAnonClient } from '@/lib/supabase';
import { ApiResponse } from '@/types';

interface HealthData {
  status: 'ok' | 'degraded';
  supabase: boolean;
  timestamp: string;
  version: string;
}

export async function GET(): Promise<NextResponse<ApiResponse<HealthData>>> {
  const requestId = crypto.randomUUID();
  const timestamp = new Date().toISOString();

  let supabaseConnected = false;

  try {
    const client = createAnonClient();
    const { error } = await client.from('tenants').select('id').limit(1);
    supabaseConnected = !error;
  } catch {
    supabaseConnected = false;
  }

  const data: HealthData = {
    status: supabaseConnected ? 'ok' : 'degraded',
    supabase: supabaseConnected,
    timestamp,
    version: '1.0.0',
  };

  return NextResponse.json({
    success: true,
    data,
    meta: { requestId, timestamp },
  });
}
