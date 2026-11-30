import { describe, expect, it } from '@jest/globals';
import {
  ingestStatsOf,
  markdownTable,
  parseArgs,
  powerSourceOf,
  type StepResult,
} from '../src/report';

/** A trimmed k6 handleSummary() object, in the shape k6 2.4 writes it. */
const summary = {
  state: { testRunDurationMs: 35_012.5 },
  metrics: {
    http_reqs: { type: 'counter', values: { count: 1750, rate: 49.98 } },
    http_req_failed: { type: 'rate', values: { rate: 0.004, passes: 7, fails: 1743 } },
    http_req_duration: {
      type: 'trend',
      values: {
        avg: 9.1,
        min: 3.2,
        med: 7.5,
        'p(90)': 14.2,
        'p(95)': 18.9,
        'p(99)': 41.3,
        max: 120.7,
      },
    },
    dropped_iterations: { type: 'counter', values: { count: 3, rate: 0.08 } },
    status_202: { type: 'counter', values: { count: 1743, rate: 49.8 } },
    status_500: { type: 'counter', values: { count: 5, rate: 0.1 } },
    status_none: { type: 'counter', values: { count: 2, rate: 0.05 } },
  },
};

describe('ingestStatsOf', () => {
  it('reads requests, rate, failures and latency percentiles from a k6 summary', () => {
    expect(ingestStatsOf(summary)).toEqual({
      requests: 1750,
      ratePerS: 49.98,
      failed: 7,
      dropped: 3,
      p50Ms: 7.5,
      p90Ms: 14.2,
      p95Ms: 18.9,
      p99Ms: 41.3,
      maxMs: 120.7,
      durationS: 35.0125,
      statuses: { '202': 1743, '500': 5, none: 2 },
    });
  });

  it('no dropped_iterations metric means none were dropped', () => {
    const { dropped_iterations: _dropped, ...metrics } = summary.metrics;
    expect(ingestStatsOf({ ...summary, metrics }).dropped).toBe(0);
  });

  it('a summary without request metrics is an error, not a row of zeros', () => {
    expect(() => ingestStatsOf({ state: {}, metrics: {} })).toThrow(/http_reqs/);
  });
});

describe('parseArgs', () => {
  it('defaults: a stepped ramp of 25, 50, 100, 200, 400 events/s, 30 s each, 24 endpoints, 2 workers', () => {
    expect(parseArgs([])).toEqual({
      steps: [25, 50, 100, 200, 400],
      durationS: 30,
      endpoints: 24,
      workers: 2,
    });
  });

  it('every option can be set', () => {
    expect(parseArgs(['--steps=10,20', '--duration=5', '--endpoints=6', '--workers=1'])).toEqual({
      steps: [10, 20],
      durationS: 5,
      endpoints: 6,
      workers: 1,
    });
  });

  it('rejects nonsense instead of running a different test', () => {
    expect(() => parseArgs(['--steps=10,abc'])).toThrow(/--steps/);
    expect(() => parseArgs(['--duration=0'])).toThrow(/--duration/);
    expect(() => parseArgs(['--rate=5'])).toThrow(/unknown option/);
  });
});

describe('markdownTable', () => {
  it('one row per step, the numbers PERF.md shows', () => {
    const rows: StepResult[] = [
      {
        targetRate: 50,
        ingest: { ...ingestStatsOf(summary) },
        delivery: {
          events: 1750,
          deliveries: 1750,
          delivered: 1750,
          p50S: 0.123,
          p95S: 0.456,
          p99S: 1.234,
          maxS: 2.5,
          deliveredPerS: 49.6,
          drainS: 0.4,
        },
      },
    ];
    expect(markdownTable(rows)).toBe(
      [
        '| Target events/s | Sent/s | Ingest p50 / p95 / p99 (ms) | Failed | Delivered | E2E p50 / p95 / p99 (s) | Delivered/s | Drain (s) |',
        '| --: | --: | --: | --: | --: | --: | --: | --: |',
        '| 50 | 50.0 | 7.5 / 18.9 / 41.3 | 7 | 1750 / 1750 | 0.12 / 0.46 / 1.23 | 49.6 | 0.4 |',
      ].join('\n'),
    );
  });

  it('a step that did not finish shows what is missing instead of percentiles of nothing', () => {
    const row: StepResult = {
      targetRate: 400,
      ingest: ingestStatsOf(summary),
      delivery: {
        events: 10,
        deliveries: 10,
        delivered: 0,
        p50S: null,
        p95S: null,
        p99S: null,
        maxS: null,
        deliveredPerS: null,
        drainS: null,
      },
    };
    expect(markdownTable([row]).split('\n')[2]).toBe(
      '| 400 | 50.0 | 7.5 / 18.9 / 41.3 | 7 | 0 / 10 | - | - | - |',
    );
  });
});

describe('powerSourceOf', () => {
  // Win32_Battery.BatteryStatus: on battery = 1 (discharging), 4 (low), 5 (critical); 2, 3 and 6-9 =
  // on AC (charging or full). A laptop on battery runs slower: the first two runs here did.
  it('reads Windows battery status codes', () => {
    expect(['1', '4', '5'].map(powerSourceOf)).toEqual(['battery', 'battery', 'battery']);
    expect(['2', '3', '6', '9'].map(powerSourceOf)).toEqual(['ac', 'ac', 'ac', 'ac']);
  });

  it('no battery (a desktop) is mains power; anything else is unknown', () => {
    expect(powerSourceOf('')).toBe('ac');
    expect(powerSourceOf('banana')).toBe('unknown');
    expect(powerSourceOf(null)).toBe('unknown');
  });
});
