import { z } from 'zod';
import { ROLES } from './rbac';

/**
 * Request and response schemas for the public API, shared by the API (validation and serialisation)
 * and later the dashboard (types only). Response schemas are also a security control: the API parses
 * every response through them, and zod drops fields a schema does not declare, so a column such as
 * `key_hash` cannot leak even if a query selects it.
 */

/** Timestamps: handlers return Date objects, the wire carries ISO-8601 strings. */
export const isoDate = z.date().transform((date) => date.toISOString());
export const nullableIsoDate = z
  .date()
  .nullable()
  .transform((date) => date?.toISOString() ?? null);

export const roleSchema = z.enum(ROLES);

export const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), request_id: z.string() }),
});
export type ErrorBody = z.output<typeof errorBodySchema>;

export const idParamsSchema = z.object({ id: z.uuid() });

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
});

// GET /v1/me
export const meResponseSchema = z.object({
  tenant: z.object({ id: z.uuid(), name: z.string() }),
  role: roleSchema,
  key: z.object({ id: z.uuid(), name: z.string(), prefix: z.string() }),
});
export type MeResponse = z.output<typeof meResponseSchema>;

// API keys
export const createApiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: roleSchema,
});

export const apiKeySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role: roleSchema,
  prefix: z.string(),
  created_at: isoDate,
  last_used_at: nullableIsoDate,
  revoked_at: nullableIsoDate,
});
export type ApiKey = z.output<typeof apiKeySchema>;

/** The only response that ever contains the full key. */
export const createdApiKeySchema = apiKeySchema.extend({ key: z.string() });

export const apiKeyListSchema = z.object({
  data: z.array(apiKeySchema),
  next_cursor: z.string().nullable(),
});
