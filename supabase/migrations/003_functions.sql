-- ============================================================
-- 003_functions.sql — Idempotent webhook processing
-- ============================================================
-- This function provides atomic idempotency for webhook events.
-- Two concurrent requests with the same idempotency_key will never
-- both succeed — the first wins via INSERT ... ON CONFLICT DO NOTHING,
-- and the second gets a 'duplicate' response.
--
-- Design rationale: We use a database-level function rather than
-- application-level locking because:
-- 1. It's atomic within a single transaction (no race conditions)
-- 2. It works across multiple application instances (horizontal scaling)
-- 3. The unique constraint is the single source of truth
-- ============================================================

CREATE OR REPLACE FUNCTION public.process_webhook_event(
  p_idempotency_key  text,
  p_tenant_id        uuid,
  p_webhook_type     text,
  p_webhook_code     text,
  p_item_id          text,
  p_payload          jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_existing_id uuid;
  v_new_id      uuid;
BEGIN
  -- Fast path: check if this webhook was already processed
  SELECT id INTO v_existing_id
    FROM public.webhook_events
   WHERE idempotency_key = p_idempotency_key;

  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status',   'duplicate',
      'event_id', v_existing_id::text
    );
  END IF;

  -- Atomic insert with conflict guard for race conditions.
  -- If two requests pass the SELECT above simultaneously, only one
  -- INSERT will succeed — the other hits ON CONFLICT DO NOTHING.
  INSERT INTO public.webhook_events
    (idempotency_key, tenant_id, webhook_type, webhook_code, item_id, payload, status)
  VALUES
    (p_idempotency_key, p_tenant_id, p_webhook_type, p_webhook_code, p_item_id, p_payload, 'processing')
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_new_id;

  -- If v_new_id is NULL, another concurrent request won the race
  IF v_new_id IS NULL THEN
    SELECT id INTO v_existing_id
      FROM public.webhook_events
     WHERE idempotency_key = p_idempotency_key;

    RETURN jsonb_build_object(
      'status',   'duplicate',
      'event_id', v_existing_id::text
    );
  END IF;

  RETURN jsonb_build_object(
    'status',   'created',
    'event_id', v_new_id::text
  );
END;
$$;

-- ============================================================
-- Helper: mark webhook as completed or failed
-- ============================================================
CREATE OR REPLACE FUNCTION public.complete_webhook_event(
  p_event_id      uuid,
  p_status        text,
  p_error_message text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.webhook_events
     SET status        = p_status,
         error_message = p_error_message,
         processed_at  = now()
   WHERE id = p_event_id;
END;
$$;
