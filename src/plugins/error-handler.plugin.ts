import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import {
  DatabaseError as SequelizeDatabaseError,
  ForeignKeyConstraintError,
  UniqueConstraintError,
  ValidationError as SequelizeValidationError,
} from "sequelize";
import { HttpError } from "../shared/errors/http.error";
import { env } from "../config/env.config";

interface BaseErrorResponse {
  success: false;
  statusCode: number;
  message: string;
  timestamp: string;
  path: string;
  requestId: string;
  stack?: string;
}

interface ValidationIssue {
  field: string;
  message: string;
  rule: string;
}

interface ConflictIssue {
  field: string;
  message: string;
  value: unknown;
}

interface DatabaseValidationIssue {
  field: string;
  message: string;
  value: unknown;
  validatorKey: string | null | undefined;
}

interface ForeignKeyIssue {
  table: string | undefined;
  fields: Record<string, unknown> | undefined;
}

type ErrorIssue =
  | ValidationIssue
  | ConflictIssue
  | DatabaseValidationIssue
  | ForeignKeyIssue;

interface ErrorResponse extends BaseErrorResponse {
  errors?: ErrorIssue[];
}

interface FastifyValidationErrorItem {
  instancePath?: string;
  keyword?: string;
  message?: string;
  params?: {
    missingProperty?: string;
  };
  parentSchema?: {
    errorMessage?: string;
  };
}

interface FastifyLikeError {
  statusCode?: number;
  message?: string;
  validation?: FastifyValidationErrorItem[];
}

const REDACTED_VALUE = "[REDACTED]";

// Checks for Fastify-style errors.
const isFastifyLikeError = (error: unknown): error is FastifyLikeError => {
  return typeof error === "object" && error !== null;
};

// Strips query params from the request path.
const getSafeRequestPath = (request: FastifyRequest): string => {
  return request.url.split("?")[0] || request.url;
};

// Hides raw values in production.
const sanitizeIssueValue = (value: unknown, isProd: boolean): unknown => {
  return isProd ? REDACTED_VALUE : value;
};

// Converts AJV paths to dot notation.
const normalizeFieldPath = (
  instancePath?: string,
  missingProperty?: string,
): string => {
  // Missing fields come separately.
  if (missingProperty) {
    return missingProperty;
  }

  if (!instancePath || instancePath === "/") {
    return "unknown";
  }

  return instancePath.replace(/^\//, "").replace(/\//g, ".");
};

// Builds the base error response.
const createBaseResponse = (
  request: FastifyRequest,
  statusCode: number,
  message: string,
): BaseErrorResponse => ({
  success: false,
  statusCode,
  message,
  timestamp: new Date().toISOString(),
  path: getSafeRequestPath(request),
  requestId: request.id,
});

// Sends the final error response.
const sendErrorResponse = (
  reply: FastifyReply,
  payload: ErrorResponse,
): FastifyReply => {
  return reply.code(payload.statusCode).send(payload);
};

const createLogContext = (request: FastifyRequest) => ({
  method: request.method,
  url: getSafeRequestPath(request),
  requestId: request.id,
  ip: request.ip,
});

export default fp(async (app) => {
  // Global error handler.
  app.setErrorHandler(
    (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
      const isProd = env.isProd;
      const fastifyError = isFastifyLikeError(error) ? error : undefined;
      const logContext = createLogContext(request);

      // Handles app-level errors.
      if (error instanceof HttpError) {
        const level = error.statusCode >= 500 ? "error" : "warn";
        request.log[level](
          {
            ...logContext,
            statusCode: error.statusCode,
            message: error.message,
            ...(level === "error" ? { err: error } : {}),
          },
          "Request failed",
        );

        return sendErrorResponse(
          reply,
          createBaseResponse(request, error.statusCode, error.message),
        );
      }

      if (fastifyError?.validation) {
        // Formats Fastify validation errors.
        const validationErrors: ValidationIssue[] = fastifyError.validation.map(
          (validationError) => {
            const customMessage = validationError.parentSchema?.errorMessage;
            const message =
              // Uses custom pattern message if present.
              (validationError.keyword === "pattern"
                ? customMessage ?? validationError.message
                : validationError.message) ?? "Validation failed";

            return {
              field: normalizeFieldPath(
                validationError.instancePath,
                validationError.params?.missingProperty,
              ),
              message,
              rule: validationError.keyword ?? "unknown",
            };
          },
        );

        request.log.warn(
          {
            ...logContext,
            statusCode: 400,
            errors: validationErrors,
          },
          "Request validation failed",
        );

        return sendErrorResponse(reply, {
          ...createBaseResponse(request, 400, "Request validation failed"),
          errors: validationErrors,
        });
      }

      // Handles duplicate values.
      if (error instanceof UniqueConstraintError) {
        const conflictErrors: ConflictIssue[] =
          error.errors?.map((constraintError) => ({
            field: constraintError.path || "unknown",
            value: sanitizeIssueValue(constraintError.value, isProd),
            message: constraintError.message || "Value must be unique",
          })) ?? [];

        request.log.warn(
          {
            ...logContext,
            statusCode: 409,
            errors: conflictErrors.map(({ field, message }) => ({
              field,
              message,
            })),
          },
          "Duplicate entry detected",
        );

        return sendErrorResponse(reply, {
          ...createBaseResponse(request, 409, "Duplicate entry detected"),
          errors: conflictErrors,
        });
      }

      // Handles Sequelize validation errors.
      if (error instanceof SequelizeValidationError) {
        const validationErrors: DatabaseValidationIssue[] = error.errors.map(
          (validationError) => ({
            field: validationError.path || "unknown",
            value: sanitizeIssueValue(validationError.value, isProd),
            message: validationError.message,
            validatorKey: validationError.validatorKey,
          }),
        );

        request.log.warn(
          {
            ...logContext,
            statusCode: 400,
            errors: validationErrors.map(({ field, message, validatorKey }) => ({
              field,
              message,
              validatorKey,
            })),
          },
          "Data validation failed",
        );

        return sendErrorResponse(reply, {
          ...createBaseResponse(request, 400, "Data validation failed"),
          errors: validationErrors,
        });
      }

      // Handles invalid foreign keys.
      if (error instanceof ForeignKeyConstraintError) {
        request.log.warn(
          {
            ...logContext,
            statusCode: 400,
            message: isProd
              ? "Invalid reference to related data"
              : error.message || "Foreign key constraint violation",
          },
          "Foreign key constraint failed",
        );

        return sendErrorResponse(reply, {
          ...createBaseResponse(
            request,
            400,
            isProd
              ? "Invalid reference to related data"
              : error.message || "Foreign key constraint violation",
          ),
          errors: isProd
            ? undefined
            : [
                {
                  // Shows DB details only outside prod.
                  table: error.table,
                  fields:
                    error.fields && typeof error.fields === "object"
                      ? error.fields
                      : undefined,
                },
          ],
        });
      }

      // Handles other database errors.
      if (error instanceof SequelizeDatabaseError) {
        request.log.error(
          {
            ...logContext,
            err: error,
          },
          "Database error",
        );

        return sendErrorResponse(
          reply,
          createBaseResponse(
            request,
            500,
            isProd ? "A database error occurred" : error.message,
          ),
        );
      }

      // Handles Fastify 4xx errors.
      if (
        typeof fastifyError?.statusCode === "number" &&
        fastifyError.statusCode < 500
      ) {
        request.log.warn(
          {
            ...logContext,
            statusCode: fastifyError.statusCode,
            message: fastifyError.message || "Request error",
          },
          "Request failed",
        );

        return sendErrorResponse(
          reply,
          createBaseResponse(
            request,
            fastifyError.statusCode,
            fastifyError.message || "Request error",
          ),
        );
      }

      // Normalizes unknown thrown values.
      const unexpectedError =
        error instanceof Error ? error : new Error("Internal Server Error");

      request.log.error(
        {
          ...logContext,
          err: unexpectedError,
        },
        "Unexpected request failure",
      );

      // Final fallback.
      const payload: ErrorResponse = createBaseResponse(
        request,
        500,
        isProd
          ? "An unexpected error occurred"
          : unexpectedError.message || "Internal Server Error",
      );

      // Adds stack only outside prod.
      if (!isProd && unexpectedError.stack) {
        payload.stack = unexpectedError.stack;
      }

      return sendErrorResponse(reply, payload);
    },
  );
});
