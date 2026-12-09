-- MANUAL OPERATOR TOOL. Never run as a migration or seed.
-- Inspect the account/provider and the full request/attempt history FIRST.
-- Replace both null sentinels in a temporary copy only. Never replay a provider call blindly.
-- The deterministic outcome ID makes re-execution append-only and idempotent.
with decision as (
  select null::uuid as attempt_id, null::boolean as verified_applied
), attempt as (
  select log.*, decision.verified_applied
  from public.admin_audit_logs log
  join decision on log.metadata->>'attemptId' = decision.attempt_id::text
  where log.action like '%.attempt' and decision.verified_applied is not null
)
insert into public.admin_audit_logs (
  id, actor_user_id, actor_email, action, target_user_id, target_email,
  request_id, status, metadata
)
select (metadata->>'attemptId')::uuid, actor_user_id, actor_email,
  regexp_replace(action, '\.attempt$', ''), target_user_id, target_email,
  request_id, case when verified_applied then 'success' else 'failed' end,
  metadata || jsonb_build_object('outcome', 'reconciled', 'verifiedApplied', verified_applied)
from attempt
on conflict (id) do nothing
returning id, action, status, metadata;
