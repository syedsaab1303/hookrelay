import { DEFAULT_MODE, type Mode } from './modes';

/**
 * In-memory state of the mock receiver. It is a test tool: restarting it forgets everything.
 */

export const MAX_RECORDED_REQUESTS = 200;
/** Processed webhook-ids remembered per hook for dedupe (oldest forgotten first). */
export const MAX_REMEMBERED_IDS = 10_000;

export type Verification =
  | 'ok'
  | 'no_secret' // no secret configured for this hook: not checked
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'timestamp_too_old'
  | 'timestamp_too_new'
  | 'invalid_signature';

export interface RequestRecord {
  seq: number;
  received_at: string;
  name: string;
  webhook_id: string | null;
  webhook_timestamp: string | null;
  attempt: string | null;
  delivery_id: string | null;
  event_type: string | null;
  verification: Verification;
  /** The webhook-id appeared in an earlier request to this hook. */
  seen_before: boolean;
  /** The webhook-id was already processed (answered 2xx), so this copy was acknowledged and ignored. */
  deduplicated: boolean;
  mode: Mode['type'];
  /** The status we chose. Null while waiting, or when we never answered (timeout mode). */
  response_status: number | null;
  /** The sender had disconnected (its timeout fired, or it crashed) before we answered. */
  sender_gone: boolean;
  body_bytes: number;
  /** First 300 characters, for the control page. The receiver plays the customer, who owns the data. */
  body_preview: string;
}

export interface HookState {
  name: string;
  mode: Mode;
  secret: string | null;
  /** Requests answered since the mode was set (fail_first_n counts these). */
  served: number;
  seen: Set<string>;
  processed: Set<string>;
  received: number;
}

export class ReceiverStore {
  private readonly hooks = new Map<string, HookState>();
  private records: RequestRecord[] = [];
  private seq = 0;

  hook(name: string): HookState {
    let hook = this.hooks.get(name);
    if (!hook) {
      hook = {
        name,
        mode: DEFAULT_MODE,
        secret: null,
        served: 0,
        seen: new Set(),
        processed: new Set(),
        received: 0,
      };
      this.hooks.set(name, hook);
    }
    return hook;
  }

  configure(
    name: string,
    change: { mode?: Mode | undefined; secret?: string | null | undefined },
  ): HookState {
    const hook = this.hook(name);
    if (change.mode !== undefined) {
      hook.mode = change.mode;
      hook.served = 0;
    }
    if (change.secret !== undefined) hook.secret = change.secret;
    return hook;
  }

  listHooks(): HookState[] {
    return [...this.hooks.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  record(entry: Omit<RequestRecord, 'seq'>): RequestRecord {
    this.seq += 1;
    const record = { seq: this.seq, ...entry };
    this.records.push(record);
    if (this.records.length > MAX_RECORDED_REQUESTS) this.records.shift();
    return record;
  }

  /** Newest first. */
  requests(
    options: { name?: string | undefined; limit?: number | undefined } = {},
  ): RequestRecord[] {
    const matching = this.records.filter(
      (r) => options.name === undefined || r.name === options.name,
    );
    return matching.reverse().slice(0, options.limit ?? MAX_RECORDED_REQUESTS);
  }

  reset(): void {
    this.hooks.clear();
    this.records = [];
  }
}

/** Adds to a bounded set: when full, the oldest entry is forgotten (Sets keep insertion order). */
export function rememberId(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_REMEMBERED_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}
