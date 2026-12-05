# Withdrawal rejection: crash-safe refund

Rejecting a production withdrawal returns the debited amount to the customer's
Live balance immediately. This note records why the refund is a single database
transaction, what happens if the process dies, and how to deploy and audit it.

Related: `supabase/migrations/067_withdrawal_reject_refund.sql`,
`services/WithdrawalEmailService.js`, `tests/withdrawal_refund_recovery.test.js`.

## What was wrong

Rejecting used to take four separate round-trips from Node:

1. `UPDATE withdrawals SET status = 'rejected'`
2. `UPDATE wallets SET live_balance = ...` (a read-modify-write)
3. `INSERT INTO transactions` (`'Withdraw Rejected'`)
4. `UPDATE withdrawals SET status = 'pending'` - only when the refund failed

Each is its own transaction, and the refund writes also resolved on
`{ error }` instead of throwing. Consequences:

| crash / failure point | state before the fix |
| --- | --- |
| after (1) | customer debited, withdrawal terminal `rejected`, route refuses a retry ("Already rejected"), money stuck until a human repairs the DB |
| between (2) and (3) | balance refunded, no audit row: the ledger and the balance disagree |
| after (3) | refund committed but the email may never be sent |
| (2) or (3) failed | silent, because the write result was not inspected |
| concurrent rejects | read-modify-write lost updates; two admins could both refund |

## The design

One `SECURITY DEFINER` function, `public.reject_withdrawal_safe(p_withdrawal_id)`,
does everything in a single transaction:

1. `SELECT ... FOR UPDATE` on the withdrawal (serialises concurrent rejects).
2. Replay check: `status = 'rejected' AND refunded_at IS NOT NULL`
   -> `{ success: true, duplicate: true }`, no writes.
   `status = 'rejected' AND refunded_at IS NULL` -> `refund-state-unknown`
   (written by the pre-067 code; refunding again could pay twice) -> HTTP 409.
3. `status <> 'pending'` -> `not-pending` -> HTTP 400 (the historical behaviour).
4. Atomic credit `live_balance = COALESCE(live_balance, 0) + amount`,
   no wallet row -> `wallet-missing` -> HTTP 500, nothing written.
5. `INSERT INTO transactions ('Withdraw Rejected', +amount)`.
6. **Last:** `status = 'rejected', refunded_at = NOW(), refund_transaction_id = <ledger id>`,
   guarded on `status = 'pending' AND refunded_at IS NULL`.
7. Queue the rejection email in the SAME transaction (`withdrawal_email_log`,
   status `failed`, due immediately) - skipped when migration 066 is absent, and
   wrapped in its own exception block so a mail problem can never block the money.

The route (`PUT /api/admin/withdrawals/:id/reject`) now only calls the function
and maps its result. It performs no wallet, ledger or status write of its own,
and it dispatches the email only after `success: true`.

### Why this is recoverable

* A crash anywhere inside the function rolls the whole transaction back: the
  withdrawal is still `pending`, the wallet is unchanged, no ledger row and no
  email claim exist. The administrator can simply reject again - the retry is
  safe because nothing was applied, and it is the call that performs the refund.
* A crash after the commit but before the email leaves a queued claim row (step
  7). `WithdrawalEmailService.startRetryLoop()` already sweeps every 60 s in the
  web process (first pass 3 s after boot) and delivers it; the route also takes
  the queued claim immediately when it survives.
* Nothing depends on an administrator repeating a rejection that already
  happened: the replay path answers `duplicate: true`.

### Idempotency

* `withdrawals.refunded_at` is the durable refund marker, written in the same
  transaction as the credit. One withdrawal can be refunded at most once.
* `FOR UPDATE` + the `status = 'pending' AND refunded_at IS NULL` guard on the
  terminal write mean two concurrent rejects serialise: one refunds, the other
  returns `duplicate`.
* The email uses `withdrawal:<id>:rejected` as its claim key (UNIQUE) and as the
  Resend idempotency key, so a retried handler, a sweeper pass and a second
  process cannot produce a second message.

### Message accuracy

The rejection email is queued inside the refund transaction, so a claim row can
only exist for a refund that committed. Its copy says the request was not
completed, no funds were sent and the amount was returned - which is true at
that point. A rejection refused by any of the guards above sends nothing.

## What is NOT changed

Withdrawal eligibility, the $500/$700 minimum setting, the fee, the request
flow, the approval flow, the status vocabulary (`pending | approved |
rejected`), the admin UI filters and every existing API shape. The refund is a
positive `'Withdraw Rejected'` ledger row, exactly as before.

## Deployment order

1. **Apply `066_withdrawal_email_log.sql`** if it is not applied yet: it is the
   claim/queue table. Without it the refund still works (the enqueue is skipped)
   but there is no durable email retry, so the message depends on the process
   surviving to send it.
2. **Apply `067_withdrawal_reject_refund.sql`.** It is additive
   (`ADD COLUMN IF NOT EXISTS`), idempotent, and self-checking.
3. **Then deploy the code.** Order matters: the new route calls
   `reject_withdrawal_safe`, and if the function is missing it fails CLOSED -
   rejections answer `503 REFUND_ENGINE_UNAVAILABLE` and nothing is changed. That
   is deliberate (no silent fall-back to the non-atomic path), but it means
   admins cannot reject withdrawals until 067 is in place.
4. Verify (read-only):
   ```sql
   SELECT to_regprocedure('public.reject_withdrawal_safe(bigint)') IS NOT NULL AS fn;
   SELECT column_name FROM information_schema.columns
    WHERE table_name = 'withdrawals' AND column_name IN ('refunded_at','refund_transaction_id');
   ```
5. Nothing needs to be started: the email sweeper is the existing in-process
   loop (`startRetryLoop`, 60 s interval, 3 s after boot). No cron, no worker, no
   environment variable.

### Rollback

Deploy the previous code first (it does not know the function), then:

```sql
DROP FUNCTION IF EXISTS public.reject_withdrawal_safe(BIGINT);
ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS refund_transaction_id;
ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS refunded_at;
```

Rolling the schema back while the new code runs is safe too: rejections fail
closed with `REFUND_ENGINE_UNAVAILABLE` and change nothing.

## Auditing rejections made before 067

Rows rejected by the old code have no refund marker. They are **not** refunded
automatically (whether the money went back is unknowable without the ledger):

```sql
SELECT id, user_id, amount, created_at
  FROM public.withdrawals
 WHERE status = 'rejected' AND refunded_at IS NULL
 ORDER BY created_at DESC;

-- Per row, does the reversal exist?
SELECT * FROM public.transactions
 WHERE user_id = :user_id AND type = 'Withdraw Rejected'
   AND amount = :amount AND created_at >= :withdrawal_created_at;
```

A rejected row without a reversal is an unrecoverable debit that needs a manual
credit; a rejected row with one is consistent. Rejecting such a row again is
refused with `REFUND_STATE_UNKNOWN` and moves no money.

## Tests

`tests/withdrawal_refund_recovery.test.js` runs the real route against a
Supabase double that models PostgreSQL rollback: it kills the transaction after
the wallet credit, after the ledger row, after the terminal status and after the
email was queued, asserts that nothing survived, then retries and asserts
exactly one credit, one reversal row and one email. It also covers concurrent
rejects, a repeated reject, a crash-after-commit whose email is delivered by the
sweeper, a provider failure after a successful refund, the legacy-row refusal, a
missing wallet, and two service instances competing for the same queued claim.
`tests/withdrawal_completion_email.test.js` covers the full lifecycle end to end,
including the pending email followed by the completion email.
