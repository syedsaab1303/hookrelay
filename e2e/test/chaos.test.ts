import { describe, expect, it } from '@jest/globals';
import { composeFileFor, problemsOf, type SettledReport } from '../src/chaos';

/**
 * The verdict of a chaos run (BUILD_SPEC 10.3): after the fault, every delivery must end delivered or
 * dead, with no duplicates in delivery_attempts. These tests pin down what counts as a broken promise.
 */
const clean: SettledReport = {
  events: 10,
  deliveries: 20,
  byStatus: { delivered: 19, dead: 1 },
  attemptsByOutcome: { success: 19, http_error: 9, lease_expired: 2 },
  unfinished: [],
  doubleSuccess: [],
  badNumbering: [],
  openAttempts: [],
  receiver: { received: 26, processed: 19 },
};
const expected = { events: 10, deliveries: 20 };

describe('chaos verdict', () => {
  it('a run where everything finished exactly once has no problems', () => {
    expect(problemsOf(clean, expected)).toEqual([]);
  });

  it('receiver duplicates are not a problem: delivery is at-least-once, the receiver dedupes', () => {
    // 26 requests for 19 webhook-ids: retries and re-sends after a crash. Expected, not a bug.
    expect(problemsOf({ ...clean, receiver: { received: 60, processed: 19 } }, expected)).toEqual(
      [],
    );
  });

  it('names every broken promise, with the ids to look at', () => {
    const broken: SettledReport = {
      ...clean,
      events: 9,
      deliveries: 18,
      byStatus: { delivered: 15, dead: 1, retrying: 2 },
      unfinished: ['d-1', 'd-2'],
      doubleSuccess: ['d-3'],
      badNumbering: ['d-4'],
      openAttempts: ['d-5'],
      receiver: { received: 26, processed: 14 },
    };
    expect(problemsOf(broken, expected)).toEqual([
      'the API accepted 10 events but the database has 9 (an event was lost)',
      'expected 20 deliveries, found 18 (fan-out lost a delivery)',
      '2 deliveries never reached delivered or dead (retrying 2): d-1, d-2',
      '1 delivery has two successful attempts in one round (sent twice by our own record): d-3',
      '1 delivery has attempt rows that do not number 1..attempt_count: d-4',
      '1 finished delivery still has an attempt marked in_flight: d-5',
      'the receiver processed 14 webhook-ids but HookRelay recorded 15 deliveries as delivered',
    ]);
  });

  it('long id lists are cut after five', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const [problem] = problemsOf({ ...clean, doubleSuccess: many }, expected);
    expect(problem).toBe(
      '7 deliveries have two successful attempts in one round (sent twice by our own record): a, b, c, d, e (+2 more)',
    );
  });

  it('without receiver numbers (the receiver was not asked) only the database is judged', () => {
    expect(problemsOf({ ...clean, receiver: null }, expected)).toEqual([]);
  });
});

describe('composeFileFor', () => {
  it('the dev stack by default', () => {
    expect(composeFileFor('127.0.0.1:9094')).toBe('docker-compose.yml');
  });

  it('the test stack when the brokers point at its port', () => {
    expect(composeFileFor('127.0.0.1:59094')).toBe('docker-compose.test.yml');
  });

  it('CHAOS_COMPOSE_FILE wins', () => {
    expect(composeFileFor('127.0.0.1:9094', 'my-compose.yml')).toBe('my-compose.yml');
  });
});
