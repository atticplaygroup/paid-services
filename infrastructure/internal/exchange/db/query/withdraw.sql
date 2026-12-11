-- name: StartWithdrawal :one
INSERT INTO withdrawals (
  account_id,
  withdraw_address,
  amount,
  priority_fee,
  coin_type,
  coin_environment
)
SELECT account_id, @withdraw_address, @amount, @priority_fee, coin_type, coin_environment
FROM accounts
WHERE principal = @principal AND coin_type = COALESCE(NULLIF(@coin_type::int, 0), 1) AND coin_environment = COALESCE(NULLIF(@coin_environment::int, 0), 4)
RETURNING *
;

-- name: CancelWithdrawalByPrincipal :one
DELETE FROM withdrawals
WHERE withdrawal_id = @withdrawal_id
AND account_id IN (SELECT account_id FROM accounts WHERE principal = @principal)
AND processing_withdrawal_id IS NULL
RETURNING withdrawal_id, account_id, amount, priority_fee, coin_type, coin_environment
;

-- name: SelectCandidateWithdrawals :many
SELECT
  *
FROM withdrawals 
WHERE processing_withdrawal_id IS NULL AND coin_environment = COALESCE(NULLIF(@coin_environment::int, 0), 4)
ORDER BY priority_fee DESC, create_time
LIMIT @retrieve_count
FOR UPDATE SKIP LOCKED
;

-- name: ProcessWithdrawals :many
UPDATE withdrawals
  SET
    processing_withdrawal_id = @processing_withdrawal_id
  WHERE withdrawal_id = ANY(@withdrawal_ids::bigint[])
  RETURNING *
;

-- name: SetWithdrawalBatch :one
INSERT INTO processing_withdrawals (
  transaction_digest,
  transaction_bcs_type_name,
  transaction_bcs_bytes,
  total_priority_fee,
  withdrawal_status,
  coin_environment
) VALUES (
  @transaction_digest, @transaction_bcs_type_name, @transaction_bcs_bytes, @total_priority_fee, 'processing', COALESCE(NULLIF(@coin_environment::int, 0), 4)
)
RETURNING *
;

-- name: SetWithdrawalSuccess :one
UPDATE processing_withdrawals
  SET
    withdrawal_status = 'succeeded'
  WHERE withdrawal_status = 'processing'
  AND transaction_digest = @transaction_digest
  RETURNING *
;

-- name: ListWithdrawals :many
SELECT
  *
FROM withdrawals
WHERE account_id = $1
ORDER BY create_time
LIMIT $2
OFFSET $3
;

-- name: CleanOldWithdrawals :many
DELETE FROM processing_withdrawals
WHERE create_time < @clean_time
-- 'processing' withdrawals must wait being marked to avoid losing money
AND withdrawal_status = 'succeeded'
RETURNING *
;

-- name: ListProcessingWithdrawals :many
SELECT
  *
FROM processing_withdrawals
WHERE withdrawal_status = 'processing'
ORDER BY total_priority_fee DESC, create_time
LIMIT $1
OFFSET $2
;

-- name: RedeemExchangeToken :execrows
INSERT INTO used_exchange_tokens (
  token_id,
  expires_at
) VALUES (
  @token_id, @expires_at
)
ON CONFLICT (token_id) DO NOTHING
;

-- name: DeleteUsedExchangeToken :execrows
DELETE FROM used_exchange_tokens
WHERE token_id = @token_id
;
