import { randomBytes, randomUUID } from 'node:crypto';
import {
  createKafka,
  createLogger,
  createPool,
  createProducer,
  generateApiKey,
  query,
  TOPICS,
  type DeliveryMessage,
  type Pool,
} from '@hookrelay/core';
import { freePort, runScript, startApp, waitFor, type AppProcess } from './processes';

/**
 * One end-to-end "stack": the real api and mock-receiver processes (and workers, started by the test)
 * on a FRESH database `hookrelay_e2e`, created and migrated for every test file. It uses the Postgres,
 * Kafka and Redis of the running compose stack (dev or test), but never the dev or test databases, so
 * the e2e worker cannot pick up (and send!) deliveries that other tests left behind.
 */

const E2E_DATABASE = 'hookrelay_e2e';

export interface Stack {
  db: Pool;
  apiUrl: string;
  receiverUrl: string;
  /** Unique per test file: a fresh consumer group reads deliveries.v1 from the beginning. */
  consumerGroup: string;
  api: AppProcess;
  receiver: AppProcess;
  workers: AppProcess[];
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

export async function startStack(label: string): Promise<Stack> {
  const baseUrl = new URL(required('DATABASE_URL'));
  const databaseUrl = new URL(baseUrl.href);
  databaseUrl.pathname = `/${E2E_DATABASE}`;
  const serverUrl = new URL(baseUrl.href);
  serverUrl.pathname = '/postgres';

  // Fresh database for every test file.
  const admin = createPool(serverUrl.href, {
    applicationName: 'hookrelay-e2e',
    max: 1,
    onError: () => {},
  });
  try {
    await query(admin, `DROP DATABASE IF EXISTS ${E2E_DATABASE} WITH (FORCE)`);
    await query(admin, `CREATE DATABASE ${E2E_DATABASE}`);
  } finally {
    await admin.end();
  }
  await runScript(['scripts/migrate.mjs', 'up'], { DATABASE_URL: databaseUrl.href });

  const [apiPort, receiverPort] = [await freePort(), await freePort()];
  const appEnv = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: databaseUrl.href,
    REDIS_URL: required('REDIS_URL'),
    KAFKA_BROKERS: required('KAFKA_BROKERS'),
    SECRET_ENC_KEY: randomBytes(32).toString('base64'), // a throwaway key per run
    SSRF_DEV_ALLOW_HOSTS: '127.0.0.1',
  };

  const api = startApp('api', 'apps/api/src/index.ts', {
    ...appEnv,
    API_HOST: '127.0.0.1',
    API_PORT: String(apiPort),
  });
  const receiver = startApp('receiver', 'apps/mock-receiver/src/index.ts', {
    LOG_LEVEL: 'warn',
    RECEIVER_HOST: '127.0.0.1',
    RECEIVER_PORT: String(receiverPort),
  });

  const stack: Stack = {
    db: createPool(databaseUrl.href, { applicationName: 'hookrelay-e2e', onError: () => {} }),
    apiUrl: `http://127.0.0.1:${apiPort}`,
    receiverUrl: `http://127.0.0.1:${receiverPort}`,
    consumerGroup: `hookrelay-e2e-${label}-${Date.now()}`,
    api,
    receiver,
    workers: [],
    appEnv,
    logs: () => [api, receiver, ...stack.workers].map((p) => p.tail(25)).join('\n'),
  };

  const healthy = (url: string) => async () => (await fetch(`${url}/healthz`)).ok;
  await waitFor('api /healthz', healthy(stack.apiUrl), { timeoutMs: 60_000, context: stack.logs });
  await waitFor('receiver /healthz', healthy(stack.receiverUrl), {
    timeoutMs: 60_000,
    context: stack.logs,
  });
  return stack;
}

/** Starts a worker in the stack's consumer group and waits until it is running. */
export async function startWorker(
  stack: Stack,
  workerId: string,
  env: Record<string, string> = {},
): Promise<AppProcess> {
  const worker = startApp(workerId, 'apps/worker/src/index.ts', {
    ...stack.appEnv,
    WORKER_ID: workerId,
    KAFKA_CONSUMER_GROUP: stack.consumerGroup,
    KAFKA_SESSION_TIMEOUT_MS: '10000',
    OUTBOX_POLL_MS: '100',
    ...env,
  });
  stack.workers.push(worker);
  await worker.waitForLine(/worker started/, 60_000);
  return worker;
}

export async function stopStack(stack: Stack | undefined): Promise<void> {
  if (!stack) return;
  await Promise.allSettled([...stack.workers, stack.api, stack.receiver].map((p) => p.stop()));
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
): Promise<{ id: string; signing_secret: string }> {
  return api(stack, tenant.key, 'POST', '/v1/endpoints', {
    url: `${stack.receiverUrl}/hook/${hook}`,
    event_types: ['*'],
  });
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
