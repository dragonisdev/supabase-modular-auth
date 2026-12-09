import type { AdminBulkActionResult, AdminUser } from "@supabase-modular-auth/types";
import type { Request, Response, NextFunction } from "express";

import { z } from "zod";

import type { AuthenticatedRequest } from "../middleware/auth.middleware.js";

import config from "../config/env.js";
import adminAuditService, { type AdminAuditInput } from "../services/admin-audit.service.js";
import SupabaseService from "../services/supabase.service.js";
import { AuthError, ErrorCode, ServiceUnavailableError, ValidationError } from "../utils/errors.js";
import { successResponse } from "../utils/response.js";
import {
  auditQuerySchema,
  banUserBodySchema,
  bulkActionBodySchema,
  createUserBodySchema,
  listUsersQuerySchema,
  updateUserBodySchema,
} from "../validators/admin.validator.js";

const USER_LIST_PAGE_SIZE = 100;
const USER_CACHE_TTL_MS = 60_000;

type UserAppMetadata = {
  role?: string;
  is_admin?: boolean;
  banned?: boolean;
  ban_reason?: string | null;
  ban_expires_at?: string | null;
  [key: string]: unknown;
};

type UserRecord = {
  id: string;
  email?: string;
  created_at?: string;
  last_sign_in_at?: string;
  email_confirmed_at?: string;
  user_metadata?: { username?: string; [key: string]: unknown };
  app_metadata?: UserAppMetadata;
};

type UserListResponseData = {
  users: UserRecord[];
  nextPage: number | null;
  lastPage: number;
  total: number;
};

class UserDirectoryCache {
  private usersById = new Map<string, UserRecord>();
  private nextPage = 1;
  private total = 0;
  private scanComplete = false;
  private lastRefreshAt = 0;
  private fetchInFlight: Promise<void> | null = null;
  private generation = 0;

  invalidate(): void {
    this.generation++;
    this.usersById.clear();
    this.nextPage = 1;
    this.total = 0;
    this.scanComplete = false;
    this.lastRefreshAt = 0;
  }

  private invalidateIfExpired(): void {
    if (this.fetchInFlight) {
      return;
    }
    if (Date.now() - this.lastRefreshAt <= USER_CACHE_TTL_MS) {
      return;
    }

    this.invalidate();
  }

  private async fetchNextPage(): Promise<void> {
    if (this.scanComplete) {
      return;
    }

    if (this.fetchInFlight) {
      await this.fetchInFlight;
      return;
    }

    const generation = this.generation;
    this.fetchInFlight = (async () => {
      const adminClient = SupabaseService.getAdminClient();
      const { data, error } = await adminClient.auth.admin.listUsers({
        page: this.nextPage,
        perPage: USER_LIST_PAGE_SIZE,
      });

      if (error) {
        throw new AuthError("Unable to list users", ErrorCode.SERVICE_UNAVAILABLE);
      }

      if (generation !== this.generation) {
        return;
      }

      const pageData = data as UserListResponseData;
      this.total = pageData.total;

      for (const user of pageData.users) {
        this.usersById.set(user.id, user);
      }

      if (pageData.nextPage === null || this.nextPage >= pageData.lastPage) {
        this.scanComplete = true;
      } else {
        this.nextPage = pageData.nextPage;
      }

      this.lastRefreshAt = Date.now();
    })();

    try {
      await this.fetchInFlight;
    } finally {
      this.fetchInFlight = null;
    }
  }

  async getAllUsersCached(): Promise<{ users: UserRecord[]; total: number }> {
    this.invalidateIfExpired();

    if (!this.scanComplete) {
      await this.fetchNextPage();
      return this.getAllUsersCached();
    }

    return {
      users: Array.from(this.usersById.values()),
      total: this.total,
    };
  }
}

const userDirectoryCache = new UserDirectoryCache();

const normalizeBanState = (
  metadata: UserAppMetadata | undefined,
): { banned: boolean; banExpiresAt: string | null } => {
  if (!metadata || metadata.banned !== true) {
    return { banned: false, banExpiresAt: null };
  }

  const expiresAt = typeof metadata.ban_expires_at === "string" ? metadata.ban_expires_at : null;
  if (!expiresAt) {
    return { banned: true, banExpiresAt: null };
  }

  const expiryMs = Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) {
    return { banned: true, banExpiresAt: expiresAt };
  }

  return {
    banned: Date.now() < expiryMs,
    banExpiresAt: expiresAt,
  };
};

const mapAdminUser = (user: UserRecord): AdminUser => {
  const appMetadata = user.app_metadata;
  const isAdmin = appMetadata?.role === "admin" || appMetadata?.is_admin === true;
  const role = isAdmin ? "admin" : "user";
  const banState = normalizeBanState(appMetadata);

  return {
    id: user.id,
    email: user.email || "",
    username: typeof user.user_metadata?.username === "string" ? user.user_metadata.username : null,
    role,
    is_admin: isAdmin,
    banned: banState.banned,
    ban_reason: typeof appMetadata?.ban_reason === "string" ? appMetadata.ban_reason : null,
    ban_expires_at: banState.banExpiresAt,
    email_verified: !!user.email_confirmed_at,
    created_at: user.created_at || null,
    last_sign_in_at: user.last_sign_in_at || null,
  };
};

const sortUsers = (
  users: AdminUser[],
  sortBy: string,
  sortDirection: "asc" | "desc",
): AdminUser[] => {
  const direction = sortDirection === "asc" ? 1 : -1;
  const sorted = [...users];

  sorted.sort((left, right) => {
    const leftValue = left[sortBy as keyof AdminUser];
    const rightValue = right[sortBy as keyof AdminUser];

    if (leftValue === rightValue) {
      return 0;
    }

    if (leftValue === null || leftValue === undefined) {
      return 1;
    }

    if (rightValue === null || rightValue === undefined) {
      return -1;
    }

    if (typeof leftValue === "string" && typeof rightValue === "string") {
      return leftValue.localeCompare(rightValue) * direction;
    }

    return leftValue > rightValue ? direction : -direction;
  });

  return sorted;
};

const filterUsers = (
  users: AdminUser[],
  params: { search?: string; filterRole?: string; filterBanned?: boolean },
): AdminUser[] => {
  let result = [...users];

  if (params.search) {
    const term = params.search.toLowerCase();
    result = result.filter(
      (user) =>
        user.email.toLowerCase().includes(term) ||
        (typeof user.username === "string" ? user.username.toLowerCase().includes(term) : false),
    );
  }

  if (params.filterRole) {
    result = result.filter((user) => user.role === params.filterRole);
  }

  if (typeof params.filterBanned === "boolean") {
    result = result.filter((user) => user.banned === params.filterBanned);
  }

  return result;
};

export class AdminController {
  private audited<T>(
    input: AdminAuditInput,
    operation: () => Promise<T>,
    outcome?: (value: T) => Partial<Pick<AdminAuditInput, "targetUserId" | "targetEmail">>,
  ): Promise<T> {
    return adminAuditService.run(
      input,
      async () => {
        try {
          return await operation();
        } finally {
          userDirectoryCache.invalidate();
        }
      },
      outcome,
    );
  }
  private getUserIdParam(req: Request): string {
    const rawId = req.params.id;
    const id = Array.isArray(rawId) ? rawId[0] : rawId;

    if (!z.uuid().safeParse(id).success) {
      throw new ValidationError("A valid user id is required");
    }

    return id;
  }

  private ensureActor(req: AuthenticatedRequest): { actorId: string; actorEmail: string | null } {
    if (!req.user?.id) {
      throw new AuthError("Authentication required");
    }

    return {
      actorId: req.user.id,
      actorEmail: req.user.email || null,
    };
  }

  private async updateBanState(
    userId: string,
    payload: { banned: boolean; reason?: string | null; expiresAt?: string | null },
  ): Promise<UserRecord> {
    const adminClient = SupabaseService.getAdminClient();

    const { data: existingData, error: existingError } =
      await adminClient.auth.admin.getUserById(userId);
    if (existingError || !existingData.user) {
      throw new AuthError("User not found", ErrorCode.USER_NOT_FOUND);
    }

    const existingAppMetadata = (existingData.user.app_metadata || {}) as UserAppMetadata;
    const { data, error } = await adminClient.auth.admin.updateUserById(userId, {
      app_metadata: {
        ...existingAppMetadata,
        banned: payload.banned,
        ban_reason: payload.banned ? payload.reason || "No reason provided" : null,
        ban_expires_at: payload.banned ? payload.expiresAt || null : null,
      },
    });

    if (error || !data.user) {
      throw new AuthError("Failed to update moderation status", ErrorCode.SERVICE_UNAVAILABLE);
    }

    return data.user as UserRecord;
  }

  async listUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = listUsersQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError("Invalid list users query", parsed.error.issues);
      }

      const { page, limit, search, sortBy, sortDirection, filterRole, filterBanned } = parsed.data;

      const needsFullDataset =
        !!search ||
        !!filterRole ||
        typeof filterBanned === "boolean" ||
        sortBy !== "created_at" ||
        sortDirection !== "desc";

      if (!needsFullDataset) {
        const adminClient = SupabaseService.getAdminClient();
        const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage: limit });
        if (error || !data) {
          throw new AuthError("Unable to list users", ErrorCode.SERVICE_UNAVAILABLE);
        }

        const pageData = data as UserListResponseData;
        const total = pageData.total;
        const totalPages = Math.max(1, pageData.lastPage);

        successResponse(res, "Users listed", {
          items: pageData.users.map(mapAdminUser),
          page,
          limit,
          total,
          totalPages,
        });
        return;
      }

      const { users: allUsers } = await userDirectoryCache.getAllUsersCached();
      const mappedUsers = allUsers.map(mapAdminUser);
      const filteredUsers = filterUsers(mappedUsers, { search, filterRole, filterBanned });
      const sortedUsers = sortUsers(filteredUsers, sortBy, sortDirection);

      const total = sortedUsers.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const offset = (page - 1) * limit;

      successResponse(res, "Users listed", {
        items: sortedUsers.slice(offset, offset + limit),
        page,
        limit,
        total,
        totalPages,
      });
    } catch (error) {
      next(error);
    }
  }

  async getUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = this.getUserIdParam(req);

      const adminClient = SupabaseService.getAdminClient();
      const { data, error } = await adminClient.auth.admin.getUserById(id);
      if (error || !data.user) {
        throw new AuthError("User not found", ErrorCode.USER_NOT_FOUND);
      }

      successResponse(res, "User retrieved", {
        user: mapAdminUser(data.user as UserRecord),
      });
    } catch (error) {
      next(error);
    }
  }

  async createUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);
      const parsed = createUserBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError("Invalid create user payload", parsed.error.issues);
      }

      const { email, password, username, role, emailConfirmed } = parsed.data;
      const anonClient = SupabaseService.getClient();
      const adminClient = SupabaseService.getAdminClient();

      const audit = {
        actorUserId: actor.actorId,
        actorEmail: actor.actorEmail,
        targetEmail: email,
        req,
      };
      // Preserve Supabase's verification email flow; record each stage separately.
      const created = await this.audited(
        { ...audit, action: "USER_CREATE_SIGNUP" },
        async () => {
          const { data, error } = await anonClient.auth.signUp({
            email,
            password,
            options: {
              emailRedirectTo: `${config.FRONTEND_URL}/auth/verify`,
              data: username ? { username } : undefined,
            },
          });
          if (error || !data.user) {
            throw new ServiceUnavailableError();
          }
          return data.user;
        },
        (user) => ({ targetUserId: user.id }),
      );
      const user = await this.audited(
        {
          ...audit,
          action: "USER_CREATE",
          targetUserId: created.id,
          metadata: {
            stage: "configure",
            completedStage: "signup",
            role,
            verificationEmailSent: !emailConfirmed,
          },
        },
        async () => {
          const { data, error } = await adminClient.auth.admin.updateUserById(created.id, {
            email_confirm: emailConfirmed,
            app_metadata: {
              role,
              is_admin: role === "admin",
              banned: false,
              ban_reason: null,
              ban_expires_at: null,
            },
          });
          if (error || !data.user) {
            throw new ServiceUnavailableError();
          }
          return data.user;
        },
      );

      successResponse(
        res,
        emailConfirmed
          ? "User created"
          : "User created. A verification email has been sent to the user.",
        {
          user: mapAdminUser(user as UserRecord),
        },
        201,
      );
    } catch (error) {
      next(error);
    }
  }

  async updateUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);
      const id = this.getUserIdParam(req);

      const parsed = updateUserBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError("Invalid update user payload", parsed.error.issues);
      }

      if (id === actor.actorId && parsed.data.isAdmin === false) {
        throw new ValidationError("You cannot remove your own admin privileges");
      }

      if (id === actor.actorId && parsed.data.role === "user") {
        throw new ValidationError("You cannot remove your own admin role");
      }

      if (id === actor.actorId && parsed.data.banned === true) {
        throw new ValidationError("You cannot ban your own account");
      }

      if (
        parsed.data.role !== undefined &&
        parsed.data.isAdmin !== undefined &&
        (parsed.data.role === "admin") !== parsed.data.isAdmin
      ) {
        throw new ValidationError("Role and isAdmin values must be consistent");
      }

      if (parsed.data.banned === false && parsed.data.banReason) {
        throw new ValidationError("Ban reason can only be set when banned is true");
      }

      if (parsed.data.banned === false && parsed.data.banExpiresAt) {
        throw new ValidationError("Ban expiry can only be set when banned is true");
      }

      if (parsed.data.banExpiresAt && Date.parse(parsed.data.banExpiresAt) <= Date.now()) {
        throw new ValidationError("Ban expiry must be in the future");
      }

      const updatePayload: {
        email?: string;
        password?: string;
        user_metadata?: Record<string, unknown>;
        app_metadata?: Record<string, unknown>;
      } = {};

      let existingUser: UserRecord | null = null;
      const getExistingUser = async (): Promise<UserRecord> => {
        if (existingUser) {
          return existingUser;
        }

        const adminClient = SupabaseService.getAdminClient();
        const { data: existingData, error: existingError } =
          await adminClient.auth.admin.getUserById(id);

        if (existingError || !existingData.user) {
          throw new AuthError("User not found", ErrorCode.USER_NOT_FOUND);
        }

        existingUser = existingData.user as UserRecord;
        return existingUser;
      };

      if (parsed.data.email) {
        updatePayload.email = parsed.data.email;
      }

      if (parsed.data.password) {
        updatePayload.password = parsed.data.password;
      }

      if (parsed.data.username !== undefined) {
        const currentUser = await getExistingUser();
        const existingUserMetadata = (currentUser.user_metadata || {}) as Record<string, unknown>;
        updatePayload.user_metadata = {
          ...existingUserMetadata,
          username: parsed.data.username,
        };
      }

      if (
        parsed.data.role ||
        parsed.data.isAdmin !== undefined ||
        parsed.data.banned !== undefined ||
        parsed.data.banReason !== undefined ||
        parsed.data.banExpiresAt !== undefined
      ) {
        const currentUser = await getExistingUser();
        const existingAppMetadata = currentUser.app_metadata || {};
        const derivedIsAdmin =
          parsed.data.isAdmin !== undefined
            ? parsed.data.isAdmin
            : parsed.data.role === "admin"
              ? true
              : parsed.data.role === "user"
                ? false
                : undefined;

        const nextBanned =
          parsed.data.banned !== undefined
            ? parsed.data.banned
            : existingAppMetadata.banned === true;

        if (!nextBanned && (parsed.data.banReason || parsed.data.banExpiresAt)) {
          throw new ValidationError("Ban details require a banned account");
        }

        updatePayload.app_metadata = {
          ...existingAppMetadata,
          ...(parsed.data.role
            ? { role: parsed.data.role }
            : parsed.data.isAdmin !== undefined
              ? { role: parsed.data.isAdmin ? "admin" : "user" }
              : {}),
          ...(derivedIsAdmin !== undefined ? { is_admin: derivedIsAdmin } : {}),
          ...(parsed.data.banned !== undefined ? { banned: parsed.data.banned } : {}),
          ...(nextBanned
            ? {
                ban_reason:
                  parsed.data.banReason !== undefined
                    ? parsed.data.banReason || null
                    : (existingAppMetadata.ban_reason ?? null),
                ban_expires_at:
                  parsed.data.banExpiresAt !== undefined
                    ? parsed.data.banExpiresAt
                    : (existingAppMetadata.ban_expires_at ?? null),
              }
            : {
                ban_reason: null,
                ban_expires_at: null,
              }),
        };
      }

      if (Object.keys(updatePayload).length === 0) {
        throw new ValidationError("No updatable fields provided");
      }

      const adminClient = SupabaseService.getAdminClient();
      const user = await this.audited(
        {
          actorUserId: actor.actorId,
          actorEmail: actor.actorEmail,
          action: "USER_UPDATE",
          targetUserId: id,
          metadata: { updatedFields: Object.keys(updatePayload) },
          req,
        },
        async () => {
          const { data, error } = await adminClient.auth.admin.updateUserById(id, updatePayload);
          if (error || !data.user) {
            throw new ServiceUnavailableError();
          }
          return data.user;
        },
      );

      successResponse(res, "User updated", {
        user: mapAdminUser(user as UserRecord),
      });
    } catch (error) {
      next(error);
    }
  }

  async deleteUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);
      const id = this.getUserIdParam(req);

      if (id === actor.actorId) {
        throw new ValidationError("You cannot delete your own account from admin panel");
      }

      const adminClient = SupabaseService.getAdminClient();
      await this.audited(
        {
          actorUserId: actor.actorId,
          actorEmail: actor.actorEmail,
          action: "USER_DELETE",
          targetUserId: id,
          req,
        },
        async () => {
          const { error } = await adminClient.auth.admin.deleteUser(id, false);
          if (error) {
            throw new ServiceUnavailableError();
          }
        },
      );

      successResponse(res, "User deleted");
    } catch (error) {
      next(error);
    }
  }

  async banUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);
      const id = this.getUserIdParam(req);

      if (id === actor.actorId) {
        throw new ValidationError("You cannot ban your own account");
      }

      const parsed = banUserBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError("Invalid ban payload", parsed.error.issues);
      }

      if (parsed.data.expiresAt && Date.parse(parsed.data.expiresAt) <= Date.now()) {
        throw new ValidationError("Ban expiry must be in the future");
      }
      const updatedUser = await this.audited(
        {
          actorUserId: actor.actorId,
          actorEmail: actor.actorEmail,
          action: "USER_BAN",
          targetUserId: id,
          reason: parsed.data.reason,
          metadata: { expiresAt: parsed.data.expiresAt ?? null },
          req,
        },
        () =>
          this.updateBanState(id, {
            banned: true,
            reason: parsed.data.reason,
            expiresAt: parsed.data.expiresAt ?? null,
          }),
      );

      successResponse(res, "User banned", {
        user: mapAdminUser(updatedUser),
      });
    } catch (error) {
      next(error);
    }
  }

  async unbanUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);
      const id = this.getUserIdParam(req);

      const updatedUser = await this.audited(
        {
          actorUserId: actor.actorId,
          actorEmail: actor.actorEmail,
          action: "USER_UNBAN",
          targetUserId: id,
          req,
        },
        () => this.updateBanState(id, { banned: false }),
      );

      successResponse(res, "User unbanned", {
        user: mapAdminUser(updatedUser),
      });
    } catch (error) {
      next(error);
    }
  }

  async bulkAction(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = this.ensureActor(req as AuthenticatedRequest);

      const parsed = bulkActionBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError("Invalid bulk action payload", parsed.error.issues);
      }

      const { userIds, action, reason, expiresAt } = parsed.data;

      if (action === "ban" && expiresAt && Date.parse(expiresAt) <= Date.now()) {
        throw new ValidationError("Ban expiry must be in the future");
      }
      if (action !== "unban" && userIds.includes(actor.actorId)) {
        throw new ValidationError("You cannot ban or delete your own account");
      }
      const adminClient = SupabaseService.getAdminClient();
      const failures: AdminBulkActionResult["failures"] = [];
      let successCount = 0;
      // Sequential, independently audited calls bound concurrency and expose partial outcomes.
      for (const userId of userIds) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Bound provider concurrency and acknowledge each account separately.
          await this.audited(
            {
              actorUserId: actor.actorId,
              actorEmail: actor.actorEmail,
              action: "USER_BULK_" + action.toUpperCase(),
              targetUserId: userId,
              reason,
              req,
            },
            async () => {
              if (action === "delete") {
                const { error } = await adminClient.auth.admin.deleteUser(userId, false);
                if (error) {
                  throw new ServiceUnavailableError();
                }
              } else {
                await this.updateBanState(userId, {
                  banned: action === "ban",
                  reason,
                  expiresAt: expiresAt ?? null,
                });
              }
            },
          );
          successCount++;
        } catch {
          failures.push({
            userId,
            message: "Action failed or outcome uncertain. Inspect the audit trail before retrying.",
          });
        }
      }
      const result: AdminBulkActionResult = {
        action,
        successCount,
        failureCount: failures.length,
        failures,
      };

      if (failures.length > 0) {
        successResponse(res, "Bulk action completed with partial failures", result, 207);
        return;
      }

      successResponse(res, "Bulk action completed", result);
    } catch (error) {
      next(error);
    }
  }

  async listAuditLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = auditQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError("Invalid audit query", parsed.error.issues);
      }

      const { page, limit, action, actorId, targetUserId } = parsed.data;

      const data = await adminAuditService.listLogs(page, limit, {
        action,
        actorId,
        targetUserId,
      });

      successResponse(res, "Audit logs listed", data);
    } catch (error) {
      next(error);
    }
  }
}
