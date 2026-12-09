import type { AdminAuditLog } from "@supabase-modular-auth/types";
import type { Request } from "express";

import { randomUUID } from "node:crypto";

import { ServiceUnavailableError } from "../utils/errors.js";
import * as SecurityLogger from "../utils/logger.js";
import SupabaseService from "./supabase.service.js";

export interface AdminAuditInput {
  actorUserId: string;
  actorEmail?: string | null;
  action: string;
  targetUserId?: string | null;
  targetEmail?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
  req?: Request;
}
const AUDIT_TABLE = "admin_audit_logs";
const RETENTION_DAYS = 180;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const unavailable = () =>
  new ServiceUnavailableError(
    "The administrative outcome is uncertain. Inspect the audit trail and account before retrying.",
  );

/** All privileged work is bracketed by awaited, append-only database records. */
export class AdminAuditService {
  private lastCleanupAt = 0;
  private outage = false;
  private pending = new Set<Promise<unknown>>();

  private buildLog(input: AdminAuditInput, status: "success" | "failed"): AdminAuditLog {
    return {
      id: randomUUID(),
      actor_user_id: input.actorUserId,
      actor_email: input.actorEmail ?? null,
      action: input.action,
      target_user_id: input.targetUserId ?? null,
      target_email: input.targetEmail ?? null,
      reason: input.reason ?? null,
      request_id: input.req?.id ?? null,
      ip: input.req?.ip ?? null,
      // Arbitrary request headers must never be copied into an audit event.
      user_agent: null,
      status,
      metadata: input.metadata ?? {},
      created_at: new Date().toISOString(),
    };
  }

  private failed(): void {
    if (!this.outage) {
      SecurityLogger.warn("Admin audit persistence unavailable");
    }
    this.outage = true;
  }
  private recovered(): void {
    if (this.outage) {
      SecurityLogger.warn("Admin audit persistence recovered");
    }
    this.outage = false;
  }

  /** Stable IDs allow a lost acknowledgement to be verified without UPDATE privileges. */
  private async persist(log: AdminAuditLog): Promise<void> {
    const client = SupabaseService.getAdminClient();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Verify each attempt before retrying the same event.
        const { error } = await client
          .from(AUDIT_TABLE)
          .insert(log)
          .abortSignal(AbortSignal.timeout(5000));
        if (!error) {
          this.recovered();
          return;
        }
      } catch {
        /* The insert may have committed; check the same ID before retrying. */
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- Check a lost acknowledgement before the next insert.
        const { data, error } = await client
          .from(AUDIT_TABLE)
          .select("id")
          .eq("id", log.id)
          .abortSignal(AbortSignal.timeout(5000))
          .maybeSingle();
        if (!error && data?.id === log.id) {
          this.recovered();
          return;
        }
      } catch {
        /* Never replay the provider mutation to repair a database acknowledgement. */
      }
      this.failed();
    }
    throw unavailable();
  }

  run<T>(
    input: AdminAuditInput,
    operation: () => Promise<T>,
    outcome?: (value: T) => Partial<Pick<AdminAuditInput, "targetUserId" | "targetEmail">>,
  ): Promise<T> {
    const promise = this.runOperation(input, operation, outcome);
    this.pending.add(promise);
    void promise.then(
      () => this.pending.delete(promise),
      () => this.pending.delete(promise),
    );
    return promise;
  }

  /** Graceful shutdown waits for active operations; abrupt termination leaves durable intents. */
  async drain(): Promise<void> {
    await Promise.allSettled(this.pending);
  }

  private async runOperation<T>(
    input: AdminAuditInput,
    operation: () => Promise<T>,
    outcome?: (value: T) => Partial<Pick<AdminAuditInput, "targetUserId" | "targetEmail">>,
  ): Promise<T> {
    const attemptId = randomUUID();
    const metadata = { ...input.metadata, attemptId };
    await this.persist(
      this.buildLog({ ...input, action: input.action + ".attempt", metadata }, "success"),
    );
    let value: T;
    let target: Partial<Pick<AdminAuditInput, "targetUserId" | "targetEmail">>;
    try {
      value = await operation();
      target = outcome?.(value) ?? {};
    } catch {
      await this.persist({
        ...this.buildLog(
          { ...input, metadata: { ...metadata, outcome: "failed_or_unknown" } },
          "failed",
        ),
        id: attemptId,
      });
      throw unavailable();
    }
    await this.persist({
      ...this.buildLog(
        { ...input, ...target, metadata: { ...metadata, outcome: "succeeded" } },
        "success",
      ),
      id: attemptId,
    });
    return value;
  }

  async listLogs(
    page: number,
    limit: number,
    filters?: { action?: string; actorId?: string; targetUserId?: string },
  ) {
    try {
      const client = SupabaseService.getAdminClient();
      let query = client
        .from(AUDIT_TABLE)
        .select("*", { count: "exact" })
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });
      if (filters?.action) {
        query = query.eq("action", filters.action);
      }
      if (filters?.actorId) {
        query = query.eq("actor_user_id", filters.actorId);
      }
      if (filters?.targetUserId) {
        query = query.eq("target_user_id", filters.targetUserId);
      }
      const start = (page - 1) * limit;
      const { data, error, count } = await query
        .range(start, start + limit - 1)
        .abortSignal(AbortSignal.timeout(5000));
      if (error || !data || count === null) {
        throw unavailable();
      }
      this.recovered();
      // Retention is awaited and best-effort; it never substitutes for persisted history.
      if (Date.now() - this.lastCleanupAt >= CLEANUP_INTERVAL_MS) {
        this.lastCleanupAt = Date.now();
        try {
          const result = await client
            .rpc("admin_purge_audit_logs", { p_retention_days: RETENTION_DAYS })
            .abortSignal(AbortSignal.timeout(5000));
          if (result.error) {
            SecurityLogger.warn("Admin audit retention cleanup failed");
          }
        } catch {
          SecurityLogger.warn("Admin audit retention cleanup failed");
        }
      }
      return {
        items: data as AdminAuditLog[],
        page,
        limit,
        total: count,
        totalPages: Math.max(1, Math.ceil(count / limit)),
      };
    } catch {
      this.failed();
      throw new ServiceUnavailableError("Audit history is temporarily unavailable.");
    }
  }
}
export default new AdminAuditService();
