import type { ApiBreakerState, Delivery, DeliveryAttempt, DeliveryStatus } from '../api/types';
import { formatTime, relative } from '../format';
import { Badge, type Tone } from './ui';

const DELIVERY_TONES: Record<DeliveryStatus, Tone> = {
  pending: 'gray',
  in_flight: 'blue',
  retrying: 'amber',
  delivered: 'green',
  dead: 'red',
  parked: 'purple',
};

export function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  return <Badge tone={DELIVERY_TONES[status]}>{status.replace('_', ' ')}</Badge>;
}

const BREAKER_TONES: Record<ApiBreakerState, Tone> = {
  closed: 'green',
  open: 'red',
  half_open: 'amber',
  unknown: 'gray',
};

const BREAKER_LABELS: Record<ApiBreakerState, string> = {
  closed: 'breaker closed',
  open: 'breaker open',
  half_open: 'breaker half-open',
  unknown: 'breaker unknown',
};

export function BreakerBadge({ state }: { state: ApiBreakerState }) {
  return <Badge tone={BREAKER_TONES[state]}>{BREAKER_LABELS[state]}</Badge>;
}

export function EndpointStatusBadge({ status }: { status: 'active' | 'paused' }) {
  return <Badge tone={status === 'active' ? 'green' : 'purple'}>{status}</Badge>;
}

const OUTCOME_TONES: Record<DeliveryAttempt['outcome'], Tone> = {
  in_flight: 'blue',
  success: 'green',
  http_error: 'red',
  timeout: 'red',
  network_error: 'red',
  ssrf_blocked: 'red',
  lease_expired: 'amber',
};

export function OutcomeBadge({ outcome }: { outcome: DeliveryAttempt['outcome'] }) {
  return <Badge tone={OUTCOME_TONES[outcome]}>{outcome.replace('_', ' ')}</Badge>;
}

/**
 * "Why delayed?" (BUILD_SPEC 8.2 screen 5). A `retrying` delivery either backs off after a failed
 * attempt, or was DEFERRED by the worker without using an attempt (`defer_reason`): breaker open, no
 * rate-limit token, or no usable signing secret.
 */
export function whyDelayed(
  delivery: Pick<Delivery, 'status' | 'defer_reason' | 'next_attempt_at'>,
): { label: string; detail: string } | null {
  const until = delivery.next_attempt_at;
  const when = until
    ? `next try ${relative(until)} (${formatTime(until)})`
    : 'waiting to be rescheduled';
  if (delivery.status === 'parked') {
    return { label: 'Endpoint paused', detail: 'Released when the endpoint is resumed.' };
  }
  if (delivery.status !== 'retrying') return null;
  if (delivery.defer_reason === 'breaker_open') {
    return {
      label: 'Breaker open',
      detail: `The endpoint's circuit breaker is open, so no request was sent (no attempt used); ${when}.`,
    };
  }
  if (delivery.defer_reason === 'secret_unavailable') {
    return {
      label: 'Signing secret unavailable',
      detail: `The endpoint has no usable signing secret (none active, or the worker's SECRET_ENC_KEY cannot decrypt it). Nothing was sent and no attempt was used; checked again ${until ? relative(until) : 'later'}.`,
    };
  }
  if (delivery.defer_reason === 'rate_limited') {
    return {
      label: 'Rate limited',
      detail: `The endpoint's rate limit had no token left (no attempt used); ${when}.`,
    };
  }
  return {
    label: 'Backoff',
    detail: `The last attempt failed; exponential backoff with jitter: ${when}.`,
  };
}

export function WhyDelayedChip({
  delivery,
}: {
  delivery: Pick<Delivery, 'status' | 'defer_reason' | 'next_attempt_at'>;
}) {
  const why = whyDelayed(delivery);
  if (!why) return null;
  const until = delivery.status === 'retrying' && delivery.next_attempt_at;
  return (
    <span
      title={why.detail}
      className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700"
    >
      <span aria-hidden="true">⏱</span>
      {why.label}
      {until ? ` · ${relative(until)}` : ''}
    </span>
  );
}
