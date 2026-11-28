import { z } from 'zod';
import { CAPABILITIES, ROLES, type Capability } from './rbac';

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
export const capabilitySchema = z.enum(Object.keys(CAPABILITIES) as [Capability, ...Capability[]]);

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
  /** What this key's role may do. The dashboard hides other buttons; the server still checks. */
  capabilities: z.array(capabilitySchema),
});
export type MeResponse = z.output<typeof meResponseSchema>;

// Request bodies are strict: an unknown field (for example a `tenant_id` someone tries to sneak in)
// is a 400, not silently ignored.

// API keys
export const createApiKeyBodySchema = z.strictObject({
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

// Endpoints

/** `*` matches every event type; otherwise names like `order.created`. */
export const eventTypeSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^(\*|[A-Za-z0-9_.:-]+)$/, 'must be * or letters, digits and _ . : -');

export const endpointStatusSchema = z.enum(['active', 'paused']);

/** Field rules shared by create and update. Limits match the CHECK constraints in the schema. */
const endpointFields = {
  url: z.string().trim().min(1).max(2048),
  description: z.string().trim().max(500).nullable(),
  event_types: z.array(eventTypeSchema).min(1).max(50),
  rate_limit_per_sec: z.number().int().min(1).max(1000),
  rate_limit_burst: z.number().int().min(1).max(5000),
  timeout_ms: z.number().int().min(1000).max(30_000),
};

export const createEndpointBodySchema = z.strictObject({
  url: endpointFields.url,
  description: endpointFields.description.optional(),
  event_types: endpointFields.event_types.default(['*']),
  rate_limit_per_sec: endpointFields.rate_limit_per_sec.default(10),
  rate_limit_burst: endpointFields.rate_limit_burst.default(20),
  timeout_ms: endpointFields.timeout_ms.default(10_000),
});
export type CreateEndpointInput = z.output<typeof createEndpointBodySchema>;

export const updateEndpointBodySchema = z
  .strictObject(endpointFields)
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'at least one field is required');
export type UpdateEndpointInput = z.output<typeof updateEndpointBodySchema>;

export const endpointSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  description: z.string().nullable(),
  event_types: z.array(z.string()),
  status: endpointStatusSchema,
  rate_limit_per_sec: z.number().int(),
  rate_limit_burst: z.number().int(),
  timeout_ms: z.number().int(),
  pause_reason: z.string().nullable(),
  paused_at: nullableIsoDate,
  created_at: isoDate,
  updated_at: isoDate,
});
export type Endpoint = z.output<typeof endpointSchema>;

/** The only response that ever contains the signing secret. */
export const createdEndpointSchema = endpointSchema.extend({ signing_secret: z.string() });

export const endpointListQuerySchema = paginationQuerySchema.extend({
  status: endpointStatusSchema.optional(),
});

export const endpointListSchema = z.object({
  data: z.array(endpointSchema),
  next_cursor: z.string().nullable(),
});

// Events

/** A concrete event type such as `order.created` (no `*`: that only exists in endpoint filters). */
export const eventTypeNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'must be letters, digits and _ . : -');

/** The event payload is any JSON object. HookRelay stores and forwards it, never interprets it. */
export const eventPayloadSchema = z.record(z.string(), z.unknown());

export const ingestEventBodySchema = z.strictObject({
  type: eventTypeNameSchema,
  payload: eventPayloadSchema,
});
export type IngestEventInput = z.output<typeof ingestEventBodySchema>;

/** Loose: every other header passes through untouched. Header names arrive lower-cased. */
export const ingestEventHeadersSchema = z.looseObject({
  'idempotency-key': z
    .string()
    .min(1)
    .max(255)
    .regex(/^[\x21-\x7E]+$/, 'must be printable ASCII without spaces')
    .optional(),
});

export const ingestEventResponseSchema = z.object({
  event_id: z.uuid(),
  /** How many endpoints this event will be delivered to (including parked ones). */
  deliveries: z.number().int().min(0),
});

export const deliveryStatusSchema = z.enum([
  'pending',
  'in_flight',
  'retrying',
  'delivered',
  'dead',
  'parked',
]);

export const eventSummarySchema = z.object({
  id: z.uuid(),
  type: z.string(),
  idempotency_key: z.string().nullable(),
  created_at: isoDate,
});

export const eventDeliverySchema = z.object({
  id: z.uuid(),
  endpoint_id: z.uuid(),
  status: deliveryStatusSchema,
  attempt_count: z.number().int(),
  last_status_code: z.number().int().nullable(),
  updated_at: isoDate,
});

export const eventDetailSchema = eventSummarySchema.extend({
  payload: eventPayloadSchema,
  deliveries: z.array(eventDeliverySchema),
});

export const eventListQuerySchema = paginationQuerySchema.extend({
  type: eventTypeNameSchema.optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

export const eventListSchema = z.object({
  data: z.array(eventSummarySchema),
  next_cursor: z.string().nullable(),
});

// Endpoint actions and health (M3/M4)

/** `unknown` when Redis could not be asked (the API still answers). */
export const breakerStateSchema = z.enum(['closed', 'open', 'half_open', 'unknown']);

export const endpointWithBreakerSchema = endpointSchema.extend({
  breaker_state: breakerStateSchema,
});

export const endpointWithBreakerListSchema = z.object({
  data: z.array(endpointWithBreakerSchema),
  next_cursor: z.string().nullable(),
});

export const pauseEndpointBodySchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).optional(),
});

export const resumedEndpointSchema = endpointSchema.extend({
  /** Parked deliveries released right away (more follow through the reconciler). */
  released: z.number().int().min(0),
});

export const rotateSecretBodySchema = z.strictObject({
  /** How long the old secret keeps being used next to the new one (default 24 h, max 7 days). */
  overlap_seconds: z
    .number()
    .int()
    .min(0)
    .max(7 * 24 * 3600)
    .default(24 * 3600),
});

/** The only response that ever contains the NEW signing secret. */
export const rotatedSecretSchema = z.object({
  signing_secret: z.string(),
  previous_secret_expires_at: nullableIsoDate,
});

export const endpointHealthSchema = z.object({
  endpoint_id: z.uuid(),
  status: endpointStatusSchema,
  breaker: z.object({
    state: breakerStateSchema,
    consecutive_failures: z.number().int(),
    open_until: nullableIsoDate,
  }),
  rate_limit: z.object({ per_sec: z.number().int(), burst: z.number().int() }),
  last_hour: z.object({
    attempts: z.number().int(),
    succeeded: z.number().int(),
    failed: z.number().int(),
    /** null when there were no attempts. */
    success_rate: z.number().nullable(),
  }),
  deliveries: z.record(deliveryStatusSchema, z.number().int()),
});

// Deliveries

export const attemptOutcomeSchema = z.enum([
  'in_flight',
  'success',
  'http_error',
  'timeout',
  'network_error',
  'ssrf_blocked',
  'lease_expired',
]);

/** Why a `retrying` delivery waits WITHOUT a failed attempt (BUILD_SPEC 5.4 deferral). */
export const deferReasonSchema = z.enum(['breaker_open', 'rate_limited', 'secret_unavailable']);

export const deliverySchema = z.object({
  id: z.uuid(),
  event_id: z.uuid(),
  endpoint_id: z.uuid(),
  status: deliveryStatusSchema,
  attempt_count: z.number().int(),
  round: z.number().int(),
  round_attempts: z.number().int(),
  next_attempt_at: nullableIsoDate,
  /** null = an ordinary backoff after a failed attempt (or not waiting at all). */
  defer_reason: deferReasonSchema.nullable(),
  last_status_code: z.number().int().nullable(),
  last_error: z.string().nullable(),
  delivered_at: nullableIsoDate,
  dead_at: nullableIsoDate,
  created_at: isoDate,
  updated_at: isoDate,
});
export type Delivery = z.output<typeof deliverySchema>;

export const deliveryListQuerySchema = paginationQuerySchema.extend({
  status: deliveryStatusSchema.optional(),
  endpoint_id: z.uuid().optional(),
  event_id: z.uuid().optional(),
});

export const deliveryListSchema = z.object({
  data: z.array(deliverySchema),
  next_cursor: z.string().nullable(),
});

export const deliveryAttemptSchema = z.object({
  attempt_no: z.number().int(),
  round: z.number().int(),
  outcome: attemptOutcomeSchema,
  status_code: z.number().int().nullable(),
  latency_ms: z.number().int().nullable(),
  error_class: z.string().nullable(),
  /** At most 2 KB, control characters removed. Text from the receiver: treat as untrusted. */
  response_snippet: z.string().nullable(),
  started_at: isoDate,
  finished_at: nullableIsoDate,
});

export const deliveryDetailSchema = deliverySchema.extend({
  attempts: z.array(deliveryAttemptSchema),
});

export const bulkReplayBodySchema = z.strictObject({
  max: z.number().int().min(1).max(1000).default(100),
});

export const bulkReplayResponseSchema = z.object({
  replayed: z.number().int().min(0),
  delivery_ids: z.array(z.uuid()),
});

export type DeliveryDetail = z.output<typeof deliveryDetailSchema>;
export type DeliveryAttempt = z.output<typeof deliveryAttemptSchema>;
export type EventSummary = z.output<typeof eventSummarySchema>;
export type EventDetail = z.output<typeof eventDetailSchema>;
export type EndpointWithBreaker = z.output<typeof endpointWithBreakerSchema>;
export type EndpointHealth = z.output<typeof endpointHealthSchema>;
export type CreatedEndpoint = z.output<typeof createdEndpointSchema>;
export type CreatedApiKey = z.output<typeof createdApiKeySchema>;
export type DeliveryStatus = z.output<typeof deliveryStatusSchema>;
/** Breaker state as the API reports it (`unknown` when Redis could not be asked). */
export type ApiBreakerState = z.output<typeof breakerStateSchema>;

// Stats (Overview screen, M5)

const countsByStatus = z.record(deliveryStatusSchema, z.number().int());

export const statsSchema = z.object({
  /** Events received in the last 24 h. */
  events_24h: z.number().int(),
  /** Current deliveries by status (all time): `dead` is the size of the dead-letter list. */
  deliveries: countsByStatus,
  /** Finished attempts in the last 24 h (in-flight ones are not counted). */
  attempts_24h: z.object({
    finished: z.number().int(),
    succeeded: z.number().int(),
    failed: z.number().int(),
    /** null when there were no finished attempts. */
    success_rate: z.number().nullable(),
  }),
  /** Attempt latency (attempts that got a response or timed out), last 24 h, whole ms. */
  latency_ms_24h: z.object({
    p50: z.number().nullable(),
    p95: z.number().nullable(),
    p99: z.number().nullable(),
  }),
  /** Endpoints by circuit-breaker state. `unknown` when Redis could not be asked. */
  breakers: z.record(breakerStateSchema, z.number().int()),
  /** Finished attempts per minute for the last 60 minutes, oldest first (60 buckets). */
  per_minute: z.array(
    z.object({ minute: isoDate, succeeded: z.number().int(), failed: z.number().int() }),
  ),
  /** The 10 newest failed attempts of the last 24 h. */
  latest_failures: z.array(
    z.object({
      delivery_id: z.uuid(),
      endpoint_id: z.uuid(),
      attempt_no: z.number().int(),
      outcome: attemptOutcomeSchema,
      status_code: z.number().int().nullable(),
      error_class: z.string().nullable(),
      started_at: isoDate,
    }),
  ),
});
export type Stats = z.output<typeof statsSchema>;

// Audit log (Settings screen, M5)

export const auditLogEntrySchema = z.object({
  /** bigserial, sent as a string (JavaScript numbers cannot hold every int8). */
  id: z.string(),
  /** null = the system itself (seed script, background jobs). */
  actor_key_id: z.uuid().nullable(),
  actor_role: z.string().nullable(),
  action: z.string(),
  target_type: z.string().nullable(),
  target_id: z.string().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
  created_at: isoDate,
});
export type AuditLogEntry = z.output<typeof auditLogEntrySchema>;

export const auditLogListSchema = z.object({
  data: z.array(auditLogEntrySchema),
  next_cursor: z.string().nullable(),
});
