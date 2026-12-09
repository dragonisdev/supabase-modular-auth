import type { Request } from "express";

export interface SecurityLogEvent {
  event: string;
  email?: string;
  ip?: string;
  timestamp: string;
  requestId?: string;
  details?: Record<string, unknown>;
  userAgent?: string;
}

/**
 * Security event logger
 * Logs important security events for auditing
 */
export function log(event: SecurityLogEvent): void {
  console.log(
    JSON.stringify({
      level: "security",
      ...event,
      userAgent: undefined,
      details: event.details ? sanitizeContext(event.details) : undefined,
    }),
  );
}

export function logFailedLogin(email: string, req: Request, reason?: string): void {
  log({
    event: "LOGIN_FAILED",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
    details: { reason },
  });
}

export function logSuccessfulLogin(email: string, req: Request): void {
  log({
    event: "LOGIN_SUCCESS",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
  });
}

export function logPasswordReset(email: string, req: Request): void {
  log({
    event: "PASSWORD_RESET_REQUESTED",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
  });
}

export function logRegistration(email: string, req: Request): void {
  log({
    event: "USER_REGISTERED",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
  });
}

export function logAccountLockout(email: string, req: Request): void {
  log({
    event: "ACCOUNT_LOCKED",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
  });
}

/**
 * Log detailed error information for debugging
 * Production-safe: removes sensitive data and limits stack traces
 */
export function logError(error: Error, req?: Request, context?: Record<string, unknown>): void {
  const errorInfo: Record<string, unknown> = {
    level: "error",
    timestamp: new Date().toISOString(),
    name: safeErrorName(error.name),
    message: "Request failed",
  };

  // Add request context if available (but filter sensitive data)
  if (req) {
    errorInfo.requestId = req.id;
    errorInfo.ip = req.ip;
    errorInfo.method = req.method;
    // Route templates retain useful context without query values or dynamic path segments.
    errorInfo.route = typeof req.route?.path === "string" ? req.route.path : "unmatched";
  }

  // Add additional context (but sanitize sensitive data)
  if (context) {
    const sanitizedContext = sanitizeContext(context);
    errorInfo.context = sanitizedContext;
  }

  // Handle Supabase/fetch errors
  if (error.name === "AuthRetryableFetchError" || error.message === "fetch failed") {
    errorInfo.errorType = "SUPABASE_CONNECTION_ERROR";
    errorInfo.isRetryable = true;

    if ("status" in error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number" && Number.isFinite(status)) {
        errorInfo.httpStatus = status;
      }
    }
  }

  // Handle timeout errors specifically
  if (error.message?.includes("timeout") || error.message?.includes("CONNECT_TIMEOUT")) {
    errorInfo.errorType = "CONNECTION_TIMEOUT";
    errorInfo.troubleshooting = {
      suggestions: [
        "Check network connectivity",
        "Verify Supabase URL and credentials",
        "Consider increasing timeout settings",
        "Check if Supabase service is operational",
      ],
    };
  }

  console.error(JSON.stringify(errorInfo, null, process.env.NODE_ENV === "development" ? 2 : 0));
}

/**
 * Sanitize context to remove sensitive information
 */
function safeErrorName(name: string): string {
  return [
    "Error",
    "AppError",
    "SyntaxError",
    "TypeError",
    "ZodError",
    "AbortError",
    "AuthApiError",
    "AuthRetryableFetchError",
  ].includes(name)
    ? name
    : "Error";
}

/** Only explicitly recognized diagnostic values may cross the log boundary. */
function sanitizeContext(context: Record<string, unknown>): Record<string, unknown> {
  const allowedStrings: Record<string, readonly string[]> = {
    operation: [
      "login",
      "logout",
      "registration",
      "forgot-password",
      "reset-password",
      "google-callback",
      "backend_startup",
      "http_server_shutdown",
      "unhandled_rejection",
      "uncaught_exception",
    ],
    middleware: ["authenticate", "errorHandler"],
    signal: ["SIGTERM", "SIGINT"],
    transport: ["tcp", "rest"],
    remoteRevocation: ["not_attempted", "succeeded", "failed"],
    reason: [
      "Invalid credentials",
      "No session returned",
      "UNKNOWN",
      "CONNECTION_CLOSED",
      "CONNECTION_REFUSED",
      "CONNECTION_RESET",
      "DNS_ERROR",
      "TIMEOUT",
      "AUTHENTICATION_FAILED",
      "COMMAND_FAILED",
      "UNKNOWN_REDIS_ERROR",
    ],
  };
  const numericKeys = new Set(["attemptCount", "totalLockouts", "httpStatus"]);
  const booleanKeys = new Set(["isAppError", "isRetryable", "hasCookie", "hasHeader"]);
  return Object.fromEntries(
    Object.entries(context).flatMap<[string, unknown]>(([key, value]) => {
      if (typeof value === "string" && allowedStrings[key]?.includes(value)) {
        return [[key, value]];
      }
      if (typeof value === "number" && Number.isFinite(value) && numericKeys.has(key)) {
        return [[key, value]];
      }
      if (typeof value === "boolean" && booleanKeys.has(key)) {
        return [[key, value]];
      }
      return [];
    }),
  );
}

/**
 * Log security-related suspicious activity
 */
export function logSecurityEvent(
  event: string,
  req: Request,
  details?: Record<string, unknown>,
): void {
  log({
    event: `SECURITY_${event}`,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
    userAgent: req.get("User-Agent"),
    details: details ? sanitizeContext(details) : undefined,
  });
}

export function warn(message: string, context?: Record<string, unknown>): void {
  console.warn(
    JSON.stringify({
      level: "warn",
      timestamp: new Date().toISOString(),
      message,
      context: context ? sanitizeContext(context) : undefined,
    }),
  );
}

/**
 * Log failed registration attempts with full error context
 */
export function logRegistrationError(email: string, error: Error, req: Request): void {
  log({
    event: "REGISTRATION_FAILED",
    email,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    requestId: req.id,
    details: {
      errorName: safeErrorName(error.name),
      isRetryable: error.name === "AuthRetryableFetchError" || error.message === "fetch failed",
    },
  });

  // Also log the full error details using secure method
  logError(error, req, { operation: "registration", email });
}
