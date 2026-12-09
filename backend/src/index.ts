import App from "./app.js";
import adminAuditService from "./services/admin-audit.service.js";
import { rateLimitStoreService } from "./services/rate-limit.service.js";
import * as SecurityLogger from "./utils/logger.js";

let server: ReturnType<App["listen"]> | undefined;

const normalizeError = (error: unknown): Error =>
  error instanceof Error ? error : new Error("Unknown lifecycle error");

const bootstrap = async (): Promise<void> => {
  await rateLimitStoreService.connect();
  const app = new App();
  server = app.listen();
};

const shutdown = (signal: string): void => {
  console.log(`${signal} signal received: closing HTTP server`);
  if (!server) {
    process.exit(0);
    return;
  }

  server.close((error) => {
    if (error) {
      SecurityLogger.logError(normalizeError(error), undefined, {
        operation: "http_server_shutdown",
        signal,
      });
      process.exit(1);
      return;
    }

    void adminAuditService.drain().then(() => process.exit(0));
  });
};

// Graceful shutdown
process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  shutdown("SIGINT");
});

process.on("unhandledRejection", (reason: Error) => {
  SecurityLogger.logError(normalizeError(reason), undefined, { operation: "unhandled_rejection" });
  process.exit(1);
});

process.on("uncaughtException", (error: Error) => {
  SecurityLogger.logError(normalizeError(error), undefined, { operation: "uncaught_exception" });
  process.exit(1);
});

void bootstrap().catch((error: unknown) => {
  console.error("Backend startup failed");
  SecurityLogger.logError(normalizeError(error), undefined, {
    operation: "backend_startup",
  });
  process.exit(1);
});
