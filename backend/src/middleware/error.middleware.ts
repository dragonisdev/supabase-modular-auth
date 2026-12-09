import type { ErrorRequestHandler, RequestHandler } from "express";

import { ZodError } from "zod";

import { AppError, ErrorCode } from "../utils/errors.js";
import * as SecurityLogger from "../utils/logger.js";

export interface ErrorResponse {
  success: false;
  error: ErrorCode;
  message: string;
}

const parserErrors: Record<string, { status: number; message: string }> = {
  "entity.parse.failed": { status: 400, message: "Malformed request body." },
  "entity.too.large": { status: 413, message: "Request body is too large." },
  "parameters.too.many": { status: 413, message: "Too many request parameters." },
  "request.aborted": { status: 400, message: "Request body was interrupted." },
  "request.size.invalid": { status: 400, message: "Invalid request size." },
  "charset.unsupported": { status: 415, message: "Unsupported request charset." },
  "encoding.unsupported": { status: 415, message: "Unsupported content encoding." },
};

export const errorHandler: ErrorRequestHandler = (err: Error | AppError, req, res, _next): void => {
  SecurityLogger.logError(err, req, {
    middleware: "errorHandler",
    isAppError: err instanceof AppError,
  });
  // Never expose raw Zod issues, parser messages, causes or submitted values, even in development.
  if (err instanceof ZodError) {
    res
      .status(400)
      .json({ success: false, error: ErrorCode.INVALID_INPUT, message: "Invalid request input." });
    return;
  }
  const parserType = (err as Error & { type?: string }).type;
  const parser = parserType ? parserErrors[parserType] : undefined;
  if (parser) {
    res
      .status(parser.status)
      .json({ success: false, error: ErrorCode.INVALID_INPUT, message: parser.message });
    return;
  }
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ success: false, error: err.code, message: err.message });
    return;
  }
  res.status(500).json({
    success: false,
    error: ErrorCode.INTERNAL_ERROR,
    message: "An unexpected error occurred",
  });
};

export const notFoundHandler: RequestHandler = (_req, res): void => {
  res
    .status(404)
    .json({ success: false, error: ErrorCode.INVALID_INPUT, message: "Route not found" });
};
