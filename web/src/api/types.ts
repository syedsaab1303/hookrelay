/**
 * Wire types shared with the API. Type-only re-exports from `@hookrelay/core/schemas` (the same zod
 * schemas the API validates its responses with), so the UI cannot drift from the server. ESLint
 * forbids value imports from there: no backend code ends up in the browser bundle.
 */
export type {
  AgentAction,
  AgentConfig,
  AgentRunDetail,
  AgentRunSummary,
  AgentStep,
  ApiBreakerState,
  ApiKey,
  AuditLogEntry,
  CreatedApiKey,
  CreatedEndpoint,
  Delivery,
  DeliveryAttempt,
  DeliveryDetail,
  DeliveryStatus,
  EndpointHealth,
  EndpointWithBreaker,
  ErrorBody,
  EventDetail,
  EventSummary,
  MeResponse,
  Stats,
} from '@hookrelay/core/schemas';

import type { MeResponse } from '@hookrelay/core/schemas';

export type Role = MeResponse['role'];
export type Capability = MeResponse['capabilities'][number];

/** Every list endpoint answers with this shape (cursor pagination, newest first). */
export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}
