#!/usr/bin/env bash
# ============================================================
# test-demo.sh — End-to-end integration test for the fintech demo
# ============================================================
# Exercises every API endpoint and verifies tenant isolation,
# idempotency, and the full propose-then-confirm flow.
#
# Prerequisites: curl, jq
# Usage: BASE_URL=http://localhost:3000 WEBHOOK_SECRET=your_secret bash scripts/test-demo.sh
# ============================================================

set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-test_secret}"
TENANT_A="a0000000-0000-0000-0000-000000000001"
TENANT_B="b0000000-0000-0000-0000-000000000002"
TXN_A_001="d0000000-0000-0000-0000-000000000001"
TXN_A_005="d0000000-0000-0000-0000-000000000005"
TXN_B_001="e0000000-0000-0000-0000-000000000001"

PASS=0
FAIL=0
TOTAL=0

# ============================================================
# Helpers
# ============================================================

assert_status() {
  local desc="$1" expected="$2" actual="$3"
  ((TOTAL++)) || true
  if [ "$expected" = "$actual" ]; then
    echo "  ✓ PASS: $desc (HTTP $actual)"
    ((PASS++)) || true
  else
    echo "  ✗ FAIL: $desc (expected HTTP $expected, got $actual)"
    ((FAIL++)) || true
  fi
}

assert_json_field() {
  local desc="$1" json="$2" field="$3" expected="$4"
  ((TOTAL++)) || true
  local actual
  actual=$(echo "$json" | jq -r "$field" 2>/dev/null || echo "PARSE_ERROR")
  if [ "$expected" = "$actual" ]; then
    echo "  ✓ PASS: $desc ($field = $actual)"
    ((PASS++)) || true
  else
    echo "  ✗ FAIL: $desc ($field expected '$expected', got '$actual')"
    ((FAIL++)) || true
  fi
}

section() {
  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "  $1"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
}

# ============================================================
# Test 1: Health Check
# ============================================================
section "1. Health Check"

RESPONSE=$(curl -s -w "\n%{http_code}" "$BASE_URL/api/health")
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "GET /api/health returns 200" "200" "$HTTP_CODE"
assert_json_field "Health check success" "$BODY" ".success" "true"

# ============================================================
# Test 2: Webhook — First call (should process)
# ============================================================
section "2. Webhook — First Call"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/webhook/plaid" \
  -H "Content-Type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{
    "webhook_type": "TRANSACTIONS",
    "webhook_code": "SYNC_UPDATES_AVAILABLE",
    "item_id": "plaid_item_acme_001",
    "idempotency_key": "test_key_001"
  }')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Webhook first call returns 200" "200" "$HTTP_CODE"
assert_json_field "Webhook processed" "$BODY" ".success" "true"
assert_json_field "Status is processed" "$BODY" ".data.status" "processed"

WEBHOOK_EVENT_ID=$(echo "$BODY" | jq -r '.data.event_id')
echo "  → Event ID: $WEBHOOK_EVENT_ID"

# ============================================================
# Test 3: Webhook — Duplicate (idempotency test)
# ============================================================
section "3. Webhook — Duplicate (Idempotency)"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/webhook/plaid" \
  -H "Content-Type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{
    "webhook_type": "TRANSACTIONS",
    "webhook_code": "SYNC_UPDATES_AVAILABLE",
    "item_id": "plaid_item_acme_001",
    "idempotency_key": "test_key_001"
  }')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Duplicate webhook returns 200" "200" "$HTTP_CODE"
assert_json_field "Duplicate detected" "$BODY" ".data.status" "duplicate"

# ============================================================
# Test 4: Webhook — Unknown item_id (404)
# ============================================================
section "4. Webhook — Unknown Item ID"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/webhook/plaid" \
  -H "Content-Type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{
    "webhook_type": "TRANSACTIONS",
    "webhook_code": "SYNC_UPDATES_AVAILABLE",
    "item_id": "plaid_item_nonexistent"
  }')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Unknown item_id returns 404" "404" "$HTTP_CODE"
assert_json_field "Error code is ITEM_NOT_FOUND" "$BODY" ".error.code" "ITEM_NOT_FOUND"

# ============================================================
# Test 5: Webhook — Missing fields (400)
# ============================================================
section "5. Webhook — Missing Fields"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/webhook/plaid" \
  -H "Content-Type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{"webhook_type": "TRANSACTIONS"}')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Missing fields returns 400" "400" "$HTTP_CODE"
assert_json_field "Error code is MISSING_FIELDS" "$BODY" ".error.code" "MISSING_FIELDS"

# ============================================================
# Test 6: Recategorize — Valid request (Tenant A)
# ============================================================
section "6. AI Recategorize — Valid Request"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/recategorize" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: $TENANT_A" \
  -d "{
    \"transaction_ids\": [\"$TXN_A_001\", \"$TXN_A_005\"]
  }")
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Recategorize returns 200" "200" "$HTTP_CODE"
assert_json_field "Recategorize success" "$BODY" ".success" "true"

PROPOSAL_ID=$(echo "$BODY" | jq -r '.data.proposal_id')
echo "  → Proposal ID: $PROPOSAL_ID"
echo "  → Changes: $(echo "$BODY" | jq -c '.data.changes')"

# ============================================================
# Test 7: Recategorize — Missing tenant header (401)
# ============================================================
section "7. Recategorize — Missing Tenant Header"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/recategorize" \
  -H "Content-Type: application/json" \
  -d '{"transaction_ids": ["'"$TXN_A_001"'"]}')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Missing tenant returns 401" "401" "$HTTP_CODE"
assert_json_field "Error code is MISSING_TENANT" "$BODY" ".error.code" "MISSING_TENANT"

# ============================================================
# Test 8: Recategorize — Cross-tenant access (403)
# ============================================================
section "8. Cross-Tenant Isolation Test"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/recategorize" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: $TENANT_A" \
  -d "{
    \"transaction_ids\": [\"$TXN_B_001\"]
  }")
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Cross-tenant access returns 403" "403" "$HTTP_CODE"
assert_json_field "Error code is CROSS_TENANT_ACCESS" "$BODY" ".error.code" "CROSS_TENANT_ACCESS"

# ============================================================
# Test 9: Recategorize — Non-existent tenant (403)
# ============================================================
section "9. Recategorize — Non-Existent Tenant"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/recategorize" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: 00000000-0000-0000-0000-000000000099" \
  -d '{"transaction_ids": ["'"$TXN_A_001"'"]}')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Non-existent tenant returns 403" "403" "$HTTP_CODE"
assert_json_field "Error code is TENANT_NOT_FOUND" "$BODY" ".error.code" "TENANT_NOT_FOUND"

# ============================================================
# Test 10: Confirm — Valid proposal
# ============================================================
section "10. Confirm Proposal"

if [ "$PROPOSAL_ID" != "null" ] && [ -n "$PROPOSAL_ID" ]; then
  RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/confirm" \
    -H "Content-Type: application/json" \
    -H "x-tenant-id: $TENANT_A" \
    -d "{\"proposal_id\": \"$PROPOSAL_ID\"}")
  HTTP_CODE=$(echo "$RESPONSE" | tail -1)
  BODY=$(echo "$RESPONSE" | sed '$d')

  assert_status "Confirm returns 200" "200" "$HTTP_CODE"
  assert_json_field "Confirm success" "$BODY" ".success" "true"

  EXECUTION_ID=$(echo "$BODY" | jq -r '.data.execution_id')
  echo "  → Execution ID: $EXECUTION_ID"
  echo "  → Changes applied: $(echo "$BODY" | jq -r '.data.changes_applied')"
else
  echo "  ⚠ SKIP: No proposal ID from step 6"
  ((FAIL++)) || true
  ((TOTAL++)) || true
fi

# ============================================================
# Test 11: Confirm — Already confirmed (409)
# ============================================================
section "11. Confirm — Already Confirmed (409)"

if [ "$PROPOSAL_ID" != "null" ] && [ -n "$PROPOSAL_ID" ]; then
  RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/confirm" \
    -H "Content-Type: application/json" \
    -H "x-tenant-id: $TENANT_A" \
    -d "{\"proposal_id\": \"$PROPOSAL_ID\"}")
  HTTP_CODE=$(echo "$RESPONSE" | tail -1)
  BODY=$(echo "$RESPONSE" | sed '$d')

  assert_status "Already confirmed returns 409" "409" "$HTTP_CODE"
  assert_json_field "Error code is ALREADY_CONFIRMED" "$BODY" ".error.code" "ALREADY_CONFIRMED"
else
  echo "  ⚠ SKIP: No proposal ID"
  ((FAIL++)) || true
  ((TOTAL++)) || true
fi

# ============================================================
# Test 12: Confirm — Non-existent proposal (404)
# ============================================================
section "12. Confirm — Non-Existent Proposal"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/confirm" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: $TENANT_A" \
  -d '{"proposal_id": "00000000-0000-0000-0000-000000000099"}')
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Non-existent proposal returns 404" "404" "$HTTP_CODE"
assert_json_field "Error code is PROPOSAL_NOT_FOUND" "$BODY" ".error.code" "PROPOSAL_NOT_FOUND"

# ============================================================
# Test 13: Tenant B — Can access own data
# ============================================================
section "13. Tenant B — Access Own Data"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/ai/recategorize" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: $TENANT_B" \
  -d "{
    \"transaction_ids\": [\"$TXN_B_001\"]
  }")
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

assert_status "Tenant B recategorize returns 200" "200" "$HTTP_CODE"
assert_json_field "Tenant B success" "$BODY" ".success" "true"

# ============================================================
# Summary
# ============================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  RESULTS: $PASS passed, $FAIL failed (out of $TOTAL)"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
