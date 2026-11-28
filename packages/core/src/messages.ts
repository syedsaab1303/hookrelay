import { z } from 'zod';

/**
 * The Kafka message on `deliveries.v1`. It is only a pointer to a row in PostgreSQL, never the event
 * payload: the worker loads the delivery, endpoint and event from the database. So a lost or duplicated
 * message can never corrupt data; at worst work is repeated (and the worker skips duplicates, M2).
 */
export const DELIVERY_REASONS = [
  'initial', // first attempt, written at ingest
  'retry', // due retry from the Redis schedule (M3)
  'reconcile', // re-enqueued by the reconciler (M3)
  'release', // endpoint resumed, parked deliveries released (M3)
  'replay', // dead delivery replayed by a human or the agent (M3)
] as const;

export const deliveryMessageSchema = z.object({
  delivery_id: z.uuid(),
  tenant_id: z.uuid(),
  endpoint_id: z.uuid(),
  /** Increments on replay. A message from an older round is stale and skipped. */
  round: z.number().int().min(1),
  reason: z.enum(DELIVERY_REASONS),
});

export type DeliveryMessage = z.infer<typeof deliveryMessageSchema>;

export type ParsedDeliveryMessage =
  { ok: true; message: DeliveryMessage } | { ok: false; error: string };

/**
 * Parses a raw Kafka message value. Never throws: an invalid message is reported, so the worker can
 * move it to the dead-letter topic instead of crashing or retrying it forever (BUILD_SPEC 5.2 step 1).
 */
export function parseDeliveryMessage(raw: Buffer | null | undefined): ParsedDeliveryMessage {
  if (raw === null || raw === undefined || raw.length === 0) {
    return { ok: false, error: 'empty_message' };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  const result = deliveryMessageSchema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.join('.') || '(root)';
    return {
      ok: false,
      error: `invalid_schema: ${where}: ${issue?.message ?? 'invalid'}`.slice(0, 200),
    };
  }
  return { ok: true, message: result.data };
}
