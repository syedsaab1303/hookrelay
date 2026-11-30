// The load test of BUILD_SPEC 10.4. `pnpm loadtest` (loadtest/run.ts) runs this script in the
// grafana/k6 Docker image, once per step of a stepped ramp (25, 50, 100 ... events per second):
//   TARGET=events   RATE events per second for DURATION_S seconds
//   TARGET=healthz  the same against GET /healthz: the cost of the Docker -> host hop alone
//
// Arrival-rate executor (an open model): k6 starts RATE requests every second whether or not the
// earlier ones have finished. A closed-loop tool waits for each answer before sending the next, so a
// slow server quietly lowers the load it is measured under ("coordinated omission").
import http from 'k6/http';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';

const RATE = Number(__ENV.RATE);
const DURATION_S = Number(__ENV.DURATION_S);
const ENDPOINTS = Number(__ENV.ENDPOINTS || 1);
const TARGET = __ENV.TARGET || 'events';

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    step: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: `${DURATION_S}s`,
      preAllocatedVUs: 20,
      maxVUs: 400,
    },
  },
};

// Answers by status, so a failure can be explained afterwards (k6's own summary only has a rate).
// k6 metrics must be created at start-up, so the expected statuses are listed here.
const STATUSES = [202, 400, 401, 403, 413, 422, 429, 500, 502, 503, 504];
const byStatus = Object.fromEntries(STATUSES.map((s) => [s, new Counter(`status_${s}`)]));
const otherStatus = new Counter('status_other');
const noAnswer = new Counter('status_none');

const headers = {
  authorization: `Bearer ${__ENV.API_KEY}`,
  'content-type': 'application/json',
};

export default function () {
  if (TARGET === 'healthz') {
    http.get(`${__ENV.API_URL}/healthz`, { timeout: '10s' });
    return;
  }
  const n = exec.scenario.iterationInTest;
  // One event = one delivery: endpoint i subscribes to `load.i` only, so the work spreads over all
  // endpoints (and so over all Kafka partitions) instead of fanning out.
  const body = JSON.stringify({ type: `load.${n % ENDPOINTS}`, payload: { step: __ENV.STEP, n } });
  const res = http.post(`${__ENV.API_URL}/v1/events`, body, { headers, timeout: '10s' });
  if (res.status === 0) noAnswer.add(1);
  else (byStatus[res.status] ?? otherStatus).add(1);
}

// The summary goes to a file that run.ts reads; run.ts prints its own table.
export function handleSummary(data) {
  return { [`/results/${__ENV.STEP}.json`]: JSON.stringify(data) };
}
