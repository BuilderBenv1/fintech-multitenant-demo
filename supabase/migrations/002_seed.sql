-- ============================================================
-- 002_seed.sql — Two demo tenants with sample transactions
-- ============================================================
-- Deterministic UUIDs are used so that test scripts can reference
-- specific records by ID. In production, all IDs would be generated
-- by gen_random_uuid().
-- ============================================================

-- ============================================================
-- Tenant A: Acme Corp (Pro plan)
-- ============================================================
INSERT INTO public.tenants (id, name, settings) VALUES
  ('a0000000-0000-0000-0000-000000000001', 'Acme Corp', '{"plan": "pro", "features": ["ai_categorization", "multi_account"]}');

-- ============================================================
-- Tenant B: Widget Inc (Starter plan)
-- ============================================================
INSERT INTO public.tenants (id, name, settings) VALUES
  ('b0000000-0000-0000-0000-000000000002', 'Widget Inc', '{"plan": "starter", "features": ["ai_categorization"]}');

-- ============================================================
-- Plaid items — one bank connection per tenant
-- ============================================================
INSERT INTO public.plaid_items (id, tenant_id, item_id, access_token, institution_name) VALUES
  ('c0000000-0000-0000-0000-000000000001',
   'a0000000-0000-0000-0000-000000000001',
   'plaid_item_acme_001', 'access-sandbox-acme-001', 'Chase');

INSERT INTO public.plaid_items (id, tenant_id, item_id, access_token, institution_name) VALUES
  ('c0000000-0000-0000-0000-000000000002',
   'b0000000-0000-0000-0000-000000000002',
   'plaid_item_widget_001', 'access-sandbox-widget-001', 'Bank of America');

-- ============================================================
-- Transactions for Acme Corp (Tenant A)
-- Mix of categorized and uncategorized to demonstrate AI recategorization
-- ============================================================
INSERT INTO public.transactions (id, tenant_id, plaid_item_id, plaid_transaction_id, amount, category, merchant_name, description, date) VALUES
  ('d0000000-0000-0000-0000-000000000001',
   'a0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001',
   'txn_acme_001', 42.50,  'food_and_drink', 'Starbucks', 'STARBUCKS STORE #1234', '2025-01-15'),

  ('d0000000-0000-0000-0000-000000000002',
   'a0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001',
   'txn_acme_002', 120.00, 'shopping', 'Amazon', 'AMZN MKTP US*AB1CD2EF3', '2025-01-16'),

  ('d0000000-0000-0000-0000-000000000003',
   'a0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001',
   'txn_acme_003', 85.99,  'uncategorized', 'MISC PAYMENT', 'MISC PAYMENT REF#98765', '2025-01-17'),

  ('d0000000-0000-0000-0000-000000000004',
   'a0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001',
   'txn_acme_004', 2500.00, 'transfer', 'Wire Transfer', 'WIRE TFR TO SAVINGS', '2025-01-18'),

  ('d0000000-0000-0000-0000-000000000005',
   'a0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000001',
   'txn_acme_005', 15.00,  'entertainment', 'Netflix', 'NETFLIX.COM', '2025-01-19');

-- ============================================================
-- Transactions for Widget Inc (Tenant B)
-- Smaller set to demonstrate tenant data isolation
-- ============================================================
INSERT INTO public.transactions (id, tenant_id, plaid_item_id, plaid_transaction_id, amount, category, merchant_name, description, date) VALUES
  ('e0000000-0000-0000-0000-000000000001',
   'b0000000-0000-0000-0000-000000000002',
   'c0000000-0000-0000-0000-000000000002',
   'txn_widget_001', 200.00, 'office_supplies', 'Staples', 'STAPLES STORE #5678', '2025-01-15'),

  ('e0000000-0000-0000-0000-000000000002',
   'b0000000-0000-0000-0000-000000000002',
   'c0000000-0000-0000-0000-000000000002',
   'txn_widget_002', 55.00,  'uncategorized', 'PAYMENT RECEIVED', 'ACH CREDIT PAYMENT', '2025-01-16'),

  ('e0000000-0000-0000-0000-000000000003',
   'b0000000-0000-0000-0000-000000000002',
   'c0000000-0000-0000-0000-000000000002',
   'txn_widget_003', 1000.00, 'payroll', 'ADP Payroll', 'ADP PAYROLL DIRECT DEP', '2025-01-17');
