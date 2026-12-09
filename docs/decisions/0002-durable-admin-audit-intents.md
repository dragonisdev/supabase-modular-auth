# Durable administrative audit intents

Status: accepted for SCH-11/SCH-12.

Privileged account mutations now require the existing `admin_audit_logs` table. Before calling Supabase, Express awaits an append-only `<ACTION>.attempt` record. Its `success` status means the intent was persisted, not that the account changed. The outcome uses the base action and shares `metadata.attemptId`; that UUID is also its deterministic primary key. Successful operations return only after the outcome is persisted. An insert retries at most once with the same ID, verifying a possibly committed row by ID when an acknowledgement is lost. No provider mutation is automatically replayed.

If the intent cannot be persisted, the provider is not called. If the provider throws, returns an error or lacks its expected user readback, the outcome is recorded as `failed_or_unknown` and the API returns 503. If outcome persistence fails, the durable intent remains unresolved across restarts. This is a reconciliation protocol across two services, not an atomic transaction with Supabase Auth. It replaces the volatile fallback without adding a queue, credentials in a spool, or a new database schema.

Admin profile updates validate expiry and self-protection before any write, then send all changes in one Supabase update. Role and `is_admin` remain consistent. Account creation retains Supabase's verification email flow and audits signup and configuration separately; a configuration failure can leave a newly registered account. Bulk actions validate expiry and self-protection for the complete request first, then audit each account independently. Partial results use HTTP 207 with generic failure feedback. Successful earlier changes are never silently rolled back.

Audit listings return 503 during outages, never a successful in-memory subset. Persistence outage/recovery and retention failures emit fixed diagnostic messages without provider errors or submitted values. Retention remains 180 days. Investigate unresolved attempts before that period expires. Writes and reads have bounded database request timeouts; graceful HTTP shutdown drains active audited operations. Abrupt termination leaves any already committed intent available for reconciliation.

## Recovery

1. Restore database connectivity and verify the audit listing works. Search the request ID and `metadata.attemptId`, including `.attempt` events; filtering by the base action alone omits intents.
2. Inspect the managed account in Supabase and all related steps before any retry. A timeout or `failed_or_unknown` outcome does not prove that the account stayed unchanged. For creation, search the target email and the successful signup event as well as configuration events. Never repeat password changes, deletes or signup blindly.
3. If an intent has no outcome and its final state can be verified, use a temporary copy of [reconcile_audit_attempt.sql](../../supabase/queries/admin/reconcile_audit_attempt.sql). Replace the null sentinels with the attempt UUID and verified applied/not-applied decision. Run it through the reviewed operator SQL workflow. It appends the deterministic outcome once; replay cannot duplicate or overwrite it. An already recorded ambiguous outcome remains immutable; any corrective account change goes through the audited admin API and produces a new record.
4. If the result cannot be established, leave the intent unresolved and investigate. Do not invent a successful outcome. If a desired account state needs repair, submit a deliberate audited update after inspection.

No live migration is needed beyond the existing audit-table migration. Roll back application code only if necessary; retain audit rows and append-only grants. Process-local account lockout and OAuth PKCE state still prevent a general claim of safe horizontal scaling.
