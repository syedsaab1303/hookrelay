import { randomBytes, randomUUID } from 'node:crypto';
import {
  createKafka,
  createLogger,
  createPool,
  createProducer,
  createRedis,
  encryptSecret,
  endpointSecretContext,
  generateApiKey,
  generateSigningSecret,
  query,
  TOPICS,
  type DeliveryMessage,
  type Pool,
  type Redis,
} from '@hookrelay/core';
import { freePort, runScript, startApp, waitFor, type AppProcess } from './processes';

/**
 * One end-to-end "stack": the real api and mock-receiver processes (and workers, started by the test)
 * on a FRESH database `hookrelay_e2e` (`hookrelay_chaos` for the chaos scripts, `hookrelay_load` for
 * the load test), created and migrated for every test file or run. It uses the Postgres, Kafka and Redis of the running compose stack
 * (dev or test), but never the dev or test databases, so its workers cannot pick up (and send!)
 * deliveries that other tests left behind.
 */

export interface StackOptions {
  /** e2e tests, chaos scripts or the load test: each kind has its own database and groups. */
  kind?: 'e2e' | 'chaos' | 'load';
  /** Run the compiled apps (`dist/`, needs `pnpm build`) instead of the TypeScript source. */
  built?: boolean;
  /** LOG_LEVEL of api and workers (default info). */
  logLevel?: string;
}

export interface Stack {
  db: Pool;
  apiUrl: string;
  receiverUrl: string;
  /**
   * One stable group per test file. Its committed offsets survive between runs, so a run only reads
   * the messages produced since the last one (older ones belong to dropped databases and are skipped).
   */
  consumerGroup: string;
  /** Redis client under this stack's private key prefix (the apps use the same prefix). */
  redis: Redis;
  api: AppProcess;
  receiver: AppProcess;
  workers: AppProcess[];
  /** The apps run from `dist/`. */
  built: boolean;
  /** Environment shared by api and workers. */
  appEnv: Record<string, string>;
  /** Last log lines of every process, for timeout messages. */
  logs: () => string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set for e2e tests (see .env.example)`);
  return value;
}

export async function startStack(label: string, options: StackOptions = {}): Promise<Stack> {
  const kind = options.kind ?? 'e2e';
  const database = `hookrelay_${kind}`;
  const baseUrl = new URL(required('DATABASE_URL'));
  const databaseUrl = new URL(baseUrl.href);
  databaseUrl.pathname = `/${database}`;
  const serverUrl = new URL(baseUrl.href);
  serverUrl.pathname = '/postgres';

  // Fresh database for every test file (or chaos run).
  const admin = createPool(serverUrl.href, {
    applicationName: `hookrelay-${kind}`,
    max: 1,
    onError: () => {},
  });
  try {
    await query(admin, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await query(admin, `CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  await runScript(['scripts/migrate.mjs', 'up'], { DATABASE_URL: databaseUrl.href });

  const [apiPort, receiverPort] = [await freePort(), await freePort()];
  const appEnv = {
    NODE_ENV: 'test',
    LOG_LEVEL: options.logLevel ?? 'info',
    DATABASE_URL: databaseUrl.href,
    REDIS_URL: required('REDIS_URL'),
    KAFKA_BROKERS: required('KAFKA_BROKERS'),
    SECRET_ENC_KEY: randomBytes(32).toString('base64'), // a throwaway key per run
    SSRF_DEV_ALLOW_HOSTS: '127.0.0.1',
    // Every run has its own Redis namespace: retry schedule, buckets and breakers never mix.
    REDIS_KEY_PREFIX: `${kind}-${label}-${Date.now()}:`,
  };

  const built = options.built ?? false;
  const api = startApp(
    'api',
    'apps/api/src/index.ts',
    {
      ...appEnv,
      API_HOST: '127.0.0.1',
      API_PORT: String(apiPort),
      API_METRICS_PORT: '0', // any free port: never clashes with a `pnpm dev` api
    },
    { built },
  );
  const receiver = startApp(
    'receiver',
    'apps/mock-receiver/src/index.ts',
    { LOG_LEVEL: 'warn', RECEIVER_HOST: '127.0.0.1', RECEIVER_PORT: String(receiverPort) },
    { built },
  );

  const stack: Stack = {
    db: createPool(databaseUrl.href, { applicationName: `hookrelay-${kind}`, onError: () => {} }),
    apiUrl: `http://127.0.0.1:${apiPort}`,
    receiverUrl: `http://127.0.0.1:${receiverPort}`,
    consumerGroup: `hookrelay-${kind}-${label}`,
    redis: createRedis(appEnv.REDIS_URL, { onError: () => {}, keyPrefix: appEnv.REDIS_KEY_PREFIX }),
    api,
    receiver,
    workers: [],
    built,
    appEnv,
    logs: () => [api, receiver, ...stack.workers].map((p) => p.tail(25)).join('\n'),
  };

  await waitForEmptyGroup(stack);
  const healthy = (url: string) => async () => (await fetch(`${url}/healthz`)).ok;
  await waitFor('api /healthz', healthy(stack.apiUrl), { timeoutMs: 60_000, context: stack.logs });
  await waitFor('receiver /healthz', healthy(stack.receiverUrl), {
    timeoutMs: 60_000,
    context: stack.logs,
  });
  return stack;
}

/**
 * Waits until the stack's consumer group has no members. On Windows a test run cannot stop a worker
 * gracefully (SIGTERM ends the process at once), so the previous run's workers stay "members" until
 * their session times out. Starting new workers before that would cause a rebalance in mid-test.
 */
async function waitForEmptyGroup(stack: Stack): Promise<void> {
  const admin = createKafka({
    brokers: stack.appEnv['KAFKA_BROKERS']?.split(',') ?? [],
    clientId: 'hookrelay-e2e-admin',
    logger: createLogger({ service: 'e2e', level: 'silent' }),
  }).admin();
  await admin.connect();
  try {
    await waitFor(
      `consumer group ${stack.consumerGroup} to be empty`,
      async () => {
        const { groups } = (await admin.describeGroups([stack.consumerGroup])) as {
          groups: { members?: unknown[] }[];
        };
        return (groups[0]?.members ?? []).length === 0;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );
  } finally {
    await admin.disconnect();
  }
}

/**
 * Waits until the stack's group has `members` members, is stable (no rebalance in progress) and has
 * read everything on deliveries.v1 (lag 0). Returns how many messages it was behind at first: old
 * messages that an aborted earlier run left unread. They point at a dropped database, so the
 * workers skip them, but thousands of them delay a run that starts before they are gone.
 */
export async function waitForGroupReady(
  stack: Stack,
  members: number,
  timeoutMs = 300_000,
): Promise<number> {
  const admin = createKafka({
    brokers: stack.appEnv['KAFKA_BROKERS']?.split(',') ?? [],
    clientId: 'hookrelay-e2e-admin',
    logger: createLogger({ service: 'e2e', level: 'silent' }),
  }).admin();
  await admin.connect();
  const STABLE = 3; // ConsumerGroupStates.STABLE in the Confluent client
  try {
    const lag = async () => {
      const [committed] = await admin.fetchOffsets({
        groupId: stack.consumerGroup,
        topics: [TOPICS.deliveries],
      });
      let behind = 0;
      for (const p of await admin.fetchTopicOffsets(TOPICS.deliveries)) {
        const offset = Number(
          committed?.partitions.find((c) => c.partition === p.partition)?.offset,
        );
        // No committed offset yet: a new group starts at the oldest message (fromBeginning).
        behind += Math.max(0, Number(p.high) - (offset >= 0 ? offset : Number(p.low)));
      }
      return behind;
    };
    const initial = await lag();
    await waitFor(
      `consumer group ${stack.consumerGroup}: ${members} members, stable, lag 0`,
      async () => {
        const { groups } = (await admin.describeGroups([stack.consumerGroup])) as {
          groups: { members?: unknown[]; state?: number }[];
        };
        const group = groups[0];
        return (
          group?.state === STABLE && (group.members ?? []).length === members && (await lag()) === 0
        );
      },
      { timeoutMs, intervalMs: 1_000, context: stack.logs },
    );
    return initial;
  } finally {
    await admin.disconnect();
  }
}

/**
 * Starts a worker in the stack's consumer group and waits until it is running. Above LOG_LEVEL info
 * (the load test) the "worker started" line is never printed: then the caller waits for the group
 * instead (waitForGroupReady), which proves more anyway.
 */
export async function startWorker(
  stack: Stack,
  workerId: string,
  env: Record<string, string> = {},
): Promise<AppProcess> {
  const worker = startApp(
    workerId,
    'apps/worker/src/index.ts',
    {
      ...stack.appEnv,
      WORKER_ID: workerId,
      WORKER_METRICS_PORT: '0', // several workers run at once
      KAFKA_CONSUMER_GROUP: stack.consumerGroup,
      KAFKA_SESSION_TIMEOUT_MS: '10000',
      OUTBOX_POLL_MS: '100',
      ...env,
    },
    { built: stack.built },
  );
  stack.workers.push(worker);
  const level = env['LOG_LEVEL'] ?? stack.appEnv['LOG_LEVEL'] ?? 'info';
  if (['trace', 'debug', 'info'].includes(level)) {
    await worker.waitForLine(/worker started/, 60_000);
  }
  return worker;
}

export async function stopStack(stack: Stack | undefined): Promise<void> {
  if (!stack) return;
  await Promise.allSettled([...stack.workers, stack.api, stack.receiver].map((p) => p.stop()));
  await flushRedis(stack).catch(() => {});
  await stack.redis.quit().catch(() => {});
  await stack.db.end();
}

// ---------- API, receiver and database helpers ----------

export interface Tenant {
  id: string;
  /** An admin key: may create endpoints and send events. */
  key: string;
}

/** A tenant per test, so each test's events fan out only to its own endpoints. */
export async function createTenant(stack: Stack, name: string): Promise<Tenant> {
  const [tenant] = await query<{ id: string }>(
    stack.db,
    `INSERT INTO tenants (name) VALUES ($1) RETURNING id`,
    [`e2e ${name}`],
  );
  if (!tenant) throw new Error('tenant insert failed');
  const key = generateApiKey();
  await query(
    stack.db,
    `INSERT INTO api_keys (tenant_id, name, role, key_prefix, key_hash) VALUES ($1, $2, 'admin', $3, $4)`,
    [tenant.id, `e2e-${name}`, key.prefix, key.hash],
  );
  return { id: tenant.id, key: key.key };
}

async function api<T>(
  stack: Stack,
  key: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${stack.apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Registers an endpoint pointing at the mock receiver's /hook/<hook>. */
export function createEndpoint(
  stack: Stack,
  tenant: Tenant,
  hook: string,
  fields: Record<string, unknown> = {},
): Promise<{ id: string; signing_secret: string }> {
  return api(stack, tenant.key, 'POST', '/v1/endpoints', {
    url: `${stack.receiverUrl}/hook/${hook}`,
    event_types: ['*'],
    ...fields,
  });
}

/** Raw API call that returns status and JSON instead of throwing (for 4xx assertions). */
export async function apiRaw(
  stack: Stack,
  tenant: Tenant,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${stack.apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tenant.key}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as unknown) : null };
}

/** POST /v1/deliveries/:id/replay */
export function replayDelivery(stack: Stack, tenant: Tenant, deliveryId: string) {
  return api<{ status: string; round: number }>(
    stack,
    tenant.key,
    'POST',
    `/v1/deliveries/${deliveryId}/replay`,
  );
}

export interface DeliveryDetail {
  id: string;
  status: string;
  round: number;
  attempt_count: number;
  attempts: { attempt_no: number; round: number; outcome: string; status_code: number | null }[];
}

export function deliveryDetail(
  stack: Stack,
  tenant: Tenant,
  deliveryId: string,
): Promise<DeliveryDetail> {
  return api(stack, tenant.key, 'GET', `/v1/deliveries/${deliveryId}`);
}

/**
 * An endpoint row written straight into the database, skipping the API's SSRF check at registration:
 * the situation the delivery-time check exists for (an old row, or DNS that changed later).
 */
export async function insertEndpointUnchecked(
  stack: Stack,
  tenant: Tenant,
  url: string,
): Promise<string> {
  const [endpoint] = await query<{ id: string }>(
    stack.db,
    `INSERT INTO endpoints (tenant_id, url) VALUES ($1, $2) RETURNING id`,
    [tenant.id, url],
  );
  if (!endpoint) throw new Error('endpoint insert failed');
  const key = Buffer.from(stack.appEnv['SECRET_ENC_KEY'] ?? '', 'base64');
  await query(stack.db, `INSERT INTO endpoint_secrets (endpoint_id, secret_enc) VALUES ($1, $2)`, [
    endpoint.id,
    encryptSecret(generateSigningSecret(), key, endpointSecretContext(endpoint.id)),
  ]);
  return endpoint.id;
}

/** Deletes every Redis key of this stack (a "Redis flush" that cannot touch anyone else's data). */
export async function flushRedis(stack: Stack): Promise<number> {
  const prefix = stack.appEnv['REDIS_KEY_PREFIX'] ?? '';
  const keys = await stack.redis.keys('*'); // full names, prefix included
  if (keys.length === 0) return 0;
  return stack.redis.del(...keys.map((k) => k.slice(prefix.length)));
}

export async function sendEvent(
  stack: Stack,
  tenant: Tenant,
  type: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const res = await api<{ event_id: string }>(stack, tenant.key, 'POST', '/v1/events', {
    type,
    payload,
  });
  return res.event_id;
}

export interface EventDelivery {
  id: string;
  endpoint_id: string;
  status: string;
  attempt_count: number;
  last_status_code: number | null;
}

/** Waits until the event's (only) delivery reaches `status`, read through the public API. */
export function waitForDelivery(
  stack: Stack,
  tenant: Tenant,
  eventId: string,
  status: string,
  timeoutMs = 60_000,
): Promise<EventDelivery> {
  return waitFor(
    `event ${eventId} delivery to be ${status}`,
    async () => {
      const event = await api<{ deliveries: EventDelivery[] }>(
        stack,
        tenant.key,
        'GET',
        `/v1/events/${eventId}`,
      );
      const delivery = event.deliveries[0];
      return delivery?.status === status ? delivery : undefined;
    },
    { timeoutMs, context: stack.logs },
  );
}

export async function configureHook(stack: Stack, hook: string, body: unknown): Promise<void> {
  const res = await fetch(`${stack.receiverUrl}/control/hooks/${hook}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`configure hook ${hook} -> ${res.status}: ${await res.text()}`);
}

export interface ReceivedRequest {
  seq: number;
  received_at: string;
  webhook_id: string | null;
  attempt: string | null;
  delivery_id: string | null;
  event_type: string | null;
  verification: string;
  seen_before: boolean;
  deduplicated: boolean;
  response_status: number | null;
  sender_gone: boolean;
}

/** Requests the receiver got for a hook, OLDEST first. */
export async function receivedRequests(stack: Stack, hook: string): Promise<ReceivedRequest[]> {
  const res = await fetch(`${stack.receiverUrl}/control/requests?name=${hook}`);
  const body = (await res.json()) as { requests: ReceivedRequest[] };
  return body.requests.reverse();
}

export interface AttemptRow {
  attempt_no: number;
  outcome: string;
  status_code: number | null;
}

export function attemptsOf(stack: Stack, deliveryId: string): Promise<AttemptRow[]> {
  return query<AttemptRow>(
    stack.db,
    `SELECT attempt_no, outcome, status_code FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_no`,
    [deliveryId],
  );
}

/** Publishes a pointer message straight to deliveries.v1, as a duplicate from the outbox would be. */
export async function publishPointer(stack: Stack, message: DeliveryMessage): Promise<void> {
  const kafka = createKafka({
    brokers: stack.appEnv['KAFKA_BROKERS']?.split(',') ?? [],
    clientId: `hookrelay-e2e-${randomUUID()}`,
    logger: createLogger({ service: 'e2e', level: 'silent' }),
  });
  const producer = createProducer(kafka);
  await producer.connect();
  try {
    await producer.send({
      topic: TOPICS.deliveries,
      messages: [{ key: message.endpoint_id, value: JSON.stringify(message) }],
    });
  } finally {
    await producer.disconnect();
  }
}
