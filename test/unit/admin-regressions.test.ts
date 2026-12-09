import type { SupabaseClient } from "@supabase/supabase-js";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { AdminController } from "../../backend/src/controllers/admin.controller.ts";
import SupabaseService from "../../backend/src/services/supabase.service.ts";
import { actorId, targetId, user, auditStore, invoke } from "../helpers/admin-harness.ts";

describe("admin mutation preflight and audit (SCH-11, SCH-12, SCH-15)", () => {
  const controller = new AdminController();
  let store: ReturnType<typeof auditStore>;
  let admin: {
    updateUserById: ReturnType<typeof vi.fn>;
    getUserById: ReturnType<typeof vi.fn>;
    deleteUser: ReturnType<typeof vi.fn>;
    listUsers: ReturnType<typeof vi.fn>;
  };
  beforeEach(() => {
    store = auditStore();
    admin = {
      updateUserById: vi.fn().mockResolvedValue({ data: { user }, error: null }),
      getUserById: vi.fn().mockResolvedValue({ data: { user }, error: null }),
      deleteUser: vi.fn().mockResolvedValue({ error: null }),
      listUsers: vi.fn(),
    };
    vi.spyOn(SupabaseService, "getAdminClient").mockReturnValue({
      ...store.client,
      auth: { admin },
    } as unknown as SupabaseClient);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  it.each([
    { role: "admin", banned: true, banExpiresAt: "2000-01-01T00:00:00Z" },
    { role: "user", isAdmin: true },
    { banned: false, banReason: "reason" },
    { banExpiresAt: "2099-01-01T00:00:00Z" },
    {},
  ])("rejects the entire invalid update before any mutation: %j", async (body) => {
    expect((await invoke(controller.updateUser.bind(controller), { body })).status).toBe(400);
    expect(admin.updateUserById).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });
  it.each([{ isAdmin: false }, { role: "user" }, { banned: true }])(
    "prevents self-protection violations before mutation: %j",
    async (body) => {
      expect(
        (await invoke(controller.updateUser.bind(controller), { params: { id: actorId }, body }))
          .status,
      ).toBe(400);
      expect(admin.updateUserById).not.toHaveBeenCalled();
    },
  );
  it("sets role, flag, and moderation together in one Supabase update", async () => {
    const result = await invoke(controller.updateUser.bind(controller), {
      body: { role: "admin", banned: true, banExpiresAt: "2099-01-01T00:00:00Z" },
    });
    expect(result.status).toBe(200);
    expect(admin.updateUserById).toHaveBeenCalledExactlyOnceWith(targetId, {
      app_metadata: expect.objectContaining({ role: "admin", is_admin: true, banned: true }),
    });
    expect([...store.rows.values()].map((row) => row.action)).toEqual([
      "USER_UPDATE.attempt",
      "USER_UPDATE",
    ]);
  });
  it("keeps both authorization metadata fields consistent when only isAdmin changes", async () => {
    admin.getUserById.mockResolvedValue({
      data: { user: { ...user, app_metadata: { role: "admin", is_admin: true } } },
      error: null,
    });
    await invoke(controller.updateUser.bind(controller), { body: { isAdmin: false } });
    expect(admin.updateUserById).toHaveBeenCalledWith(targetId, {
      app_metadata: expect.objectContaining({ role: "user", is_admin: false }),
    });
  });

  it("invalidates filtered directory results after a mutation and uses the effective server role", async () => {
    let current = { ...user, app_metadata: { role: "user", is_admin: true, banned: false } };
    admin.listUsers.mockImplementation(async () => ({
      data: { users: [current], total: 1, lastPage: 1, nextPage: null },
      error: null,
    }));
    admin.getUserById.mockImplementation(async () => ({ data: { user: current }, error: null }));
    admin.updateUserById.mockImplementation(async (_id, payload) => {
      current = { ...current, app_metadata: { ...current.app_metadata, ...payload.app_metadata } };
      return { data: { user: current }, error: null };
    });
    const listed = await invoke<{ total: number }>(controller.listUsers.bind(controller), {
      query: { filterRole: "admin", filterBanned: "false" },
    });
    expect(listed.body.data.total).toBe(1);
    const changed = await invoke(controller.updateUser.bind(controller), {
      body: { isAdmin: false, banned: false, banReason: null, banExpiresAt: null },
    });
    expect(changed.status).toBe(200);
    const refreshed = await invoke<{ total: number }>(controller.listUsers.bind(controller), {
      query: { filterRole: "admin", filterBanned: "false" },
    });
    expect(refreshed.body.data.total).toBe(0);
    expect(admin.listUsers).toHaveBeenCalledTimes(2);
  });
  it("records a partial creation if configuration fails after signup succeeds", async () => {
    const signUp = vi.fn().mockResolvedValue({ data: { user }, error: null });
    vi.spyOn(SupabaseService, "getClient").mockReturnValue({
      auth: { signUp },
    } as unknown as SupabaseClient);
    admin.updateUserById.mockResolvedValue({
      data: { user: null },
      error: new Error("provider offline"),
    });
    const result = await invoke(controller.createUser.bind(controller), {
      body: { email: user.email, password: "correct horse battery staple", role: "admin" },
    });
    expect(result.status).toBe(503);
    expect(signUp).toHaveBeenCalledTimes(1);
    expect([...store.rows.values()]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "USER_CREATE_SIGNUP",
          status: "success",
          target_user_id: targetId,
        }),
        expect.objectContaining({
          action: "USER_CREATE",
          status: "failed",
          metadata: expect.objectContaining({ completedStage: "signup" }),
        }),
      ]),
    );
  });
  it("records an ambiguous provider readback without undoing or retrying a possible applied update", async () => {
    admin.updateUserById.mockResolvedValue({ data: { user: null }, error: null });
    const result = await invoke(controller.updateUser.bind(controller), {
      body: { role: "admin" },
    });
    expect(result.status).toBe(503);
    expect(admin.updateUserById).toHaveBeenCalledTimes(1);
    expect([...store.rows.values()].at(-1)).toMatchObject({
      status: "failed",
      metadata: { outcome: "failed_or_unknown" },
    });
  });
  it("does not acknowledge or replay a change whose audit outcome cannot be persisted", async () => {
    admin.updateUserById.mockImplementation(async () => {
      store.insert.mockResolvedValue({ error: new Error("offline") });
      return { data: { user }, error: null };
    });
    expect(
      (await invoke(controller.updateUser.bind(controller), { body: { role: "admin" } })).status,
    ).toBe(503);
    expect(admin.updateUserById).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(1);
  });
  it.each([
    ["banUser", { expiresAt: "2000-01-01T00:00:00Z" }],
    ["bulkAction", { userIds: [targetId], action: "ban", expiresAt: "2000-01-01T00:00:00Z" }],
    ["bulkAction", { userIds: [targetId, actorId], action: "delete" }],
  ] as const)("preflights all %s inputs before side effects", async (name, body) => {
    expect((await invoke(controller[name].bind(controller), { body })).status).toBe(400);
    expect(admin.updateUserById).not.toHaveBeenCalled();
    expect(admin.deleteUser).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });
  it.each([
    ["listUsers", { query: { page: "invalid" } }],
    ["listAuditLogs", { query: { limit: "invalid" } }],
    ["listAuditLogs", { query: { actorId: "invalid" } }],
    ["listAuditLogs", { query: { targetUserId: "invalid" } }],
    ["createUser", { body: { email: "invalid", password: "fake-secret" } }],
    ["updateUser", { body: { role: "invalid" } }],
    ["banUser", { body: { expiresAt: "invalid" } }],
    ["bulkAction", { body: { userIds: [], action: "ban" } }],
    ["bulkAction", { body: { userIds: ["invalid"], action: "delete" } }],
    ["deleteUser", { params: { id: "invalid" } }],
  ] as const)("returns a safe HTTP 400 for invalid %s input", async (name, input) => {
    const result = await invoke(controller[name].bind(controller), input);
    expect(result).toMatchObject({ status: 400, body: { success: false, error: "INVALID_INPUT" } });
    expect(JSON.stringify(result)).not.toContain("fake-secret");
    expect(admin.updateUserById).not.toHaveBeenCalled();
  });
});

describe("combined account filters before pagination (SCH-14)", () => {
  const controller = new AdminController();
  const users = Array.from({ length: 240 }, (_, index) => ({
    ...user,
    id: String(index),
    email: `user-${String(index).padStart(3, "0")}@example.com`,
    created_at: "2026-01-01T00:00:00Z",
    app_metadata: {
      role: index % 3 === 0 ? "admin" : "user",
      is_admin: index % 3 === 0,
      banned: index % 2 === 0,
    },
  }));
  let time = Date.now();
  beforeEach(() => {
    time += 100_000;
    vi.spyOn(Date, "now").mockReturnValue(time);
    const listUsers = vi.fn(async ({ page, perPage }: { page: number; perPage: number }) => ({
      data: {
        users: users.slice((page - 1) * perPage, page * perPage),
        total: users.length,
        lastPage: Math.ceil(users.length / perPage),
        nextPage: page < Math.ceil(users.length / perPage) ? page + 1 : null,
      },
      error: null,
    }));
    vi.spyOn(SupabaseService, "getAdminClient").mockReturnValue({
      auth: { admin: { listUsers } },
    } as unknown as SupabaseClient);
  });
  it.each([
    [{ filterRole: "admin" }, 80],
    [{ filterBanned: "true" }, 120],
    [{ filterRole: "admin", filterBanned: "true" }, 40],
    [{ filterRole: "admin", filterBanned: "false" }, 40],
    [{ filterRole: "admin", filterBanned: "true", search: "absent" }, 0],
  ] as const)(
    "satisfies every active filter and retains exact totals: %j",
    async (filters, total) => {
      const result = await invoke<{
        items: Array<{ role: string; banned: boolean }>;
        total: number;
        totalPages: number;
      }>(controller.listUsers.bind(controller), {
        query: { ...filters, limit: "7", page: "2", sortBy: "email", sortDirection: "asc" },
      });
      expect(result.status).toBe(200);
      expect(result.body.data.total).toBe(total);
      expect(result.body.data.totalPages).toBe(Math.max(1, Math.ceil(total / 7)));
      expect(result.body.data.items).toHaveLength(total ? 7 : 0);
      for (const item of result.body.data.items) {
        if ("filterRole" in filters) {
          expect(item.role).toBe(filters.filterRole);
        }
        if ("filterBanned" in filters) {
          expect(item.banned).toBe(filters.filterBanned === "true");
        }
      }
    },
  );
});
