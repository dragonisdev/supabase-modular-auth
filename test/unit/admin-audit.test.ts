import type { SupabaseClient } from "@supabase/supabase-js";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { AdminAuditService } from "../../backend/src/services/admin-audit.service.ts";
import SupabaseService from "../../backend/src/services/supabase.service.ts";
import { actorId, targetId, auditStore } from "../helpers/admin-harness.ts";

describe("durable privileged audit acknowledgement (SCH-12)", () => {
  let store: ReturnType<typeof auditStore>;
  const input = { actorUserId: actorId, targetUserId: targetId, action: "USER_UPDATE" };
  beforeEach(() => {
    store = auditStore();
    vi.spyOn(SupabaseService, "getAdminClient").mockReturnValue(
      store.client as unknown as SupabaseClient,
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  it("fails closed before mutation, signals outage, and recovers without memory fallback", async () => {
    store.insert.mockResolvedValue({ error: new Error("offline") });
    const audit = new AdminAuditService();
    const operation = vi.fn();
    await expect(audit.run(input, operation)).rejects.toMatchObject({ statusCode: 503 });
    expect(operation).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("persistence unavailable"));
    store.insert.mockImplementation(async (row) => {
      store.rows.set(row.id, row);
      return { error: null };
    });
    await audit.run(input, operation);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("persistence recovered"));
  });
  it("verifies a committed insert whose acknowledgement was lost, without replaying the provider", async () => {
    store.insert.mockImplementationOnce(async (row) => {
      store.rows.set(row.id, row);
      throw new Error("lost ack");
    });
    const operation = vi.fn().mockResolvedValue("done");
    expect(await new AdminAuditService().run(input, operation)).toBe("done");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(2);
  });
  it("retries the same event ID after an outage without duplicating a committed event", async () => {
    store.insert.mockImplementationOnce(async (row) => {
      store.rows.set(row.id, row);
      return { error: new Error("lost ack") };
    });
    store.read.mockResolvedValueOnce({ data: null, error: new Error("offline"), count: 0 });
    const operation = vi.fn().mockResolvedValue("done");
    await new AdminAuditService().run(input, operation);
    expect(store.insert.mock.calls[0][0].id).toBe(store.insert.mock.calls[1][0].id);
    expect(store.rows.size).toBe(2);
    expect(operation).toHaveBeenCalledTimes(1);
  });
  it("preserves an unresolved intent across service restart when outcome persistence fails", async () => {
    const operation = vi.fn(async () => {
      expect(store.rows.size).toBe(1);
      store.insert.mockResolvedValue({ error: new Error("offline") });
      return "applied";
    });
    await expect(new AdminAuditService().run(input, operation)).rejects.toMatchObject({
      statusCode: 503,
    });
    const history = await new AdminAuditService().listLogs(1, 20);
    expect(history.items).toHaveLength(1);
    expect(history.items[0].action).toBe("USER_UPDATE.attempt");
    expect(operation).toHaveBeenCalledTimes(1);
  });
  it("links failed or uncertain provider outcomes without logging provider messages", async () => {
    await expect(
      new AdminAuditService().run(input, async () => {
        throw new Error("password=fake-secret");
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
    const [attempt, outcome] = [...store.rows.values()];
    expect(outcome).toMatchObject({
      status: "failed",
      metadata: { attemptId: attempt.metadata.attemptId, outcome: "failed_or_unknown" },
    });
    expect(JSON.stringify([...store.rows.values()])).not.toContain("fake-secret");
  });
  it("returns 503 instead of a successful incomplete audit listing", async () => {
    store.read.mockResolvedValue({ data: null, error: new Error("offline"), count: 0 });
    await expect(new AdminAuditService().listLogs(1, 20)).rejects.toMatchObject({
      statusCode: 503,
    });
  });
  it("drains a pending mutation and its outcome before graceful shutdown", async () => {
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const audit = new AdminAuditService();
    const running = audit.run(input, async () => {
      started();
      await gate;
    });
    await ready;
    let drained = false;
    const draining = audit.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(store.rows.size).toBe(1);
    finish();
    await Promise.all([running, draining]);
    expect(store.rows.size).toBe(2);
  });
});
