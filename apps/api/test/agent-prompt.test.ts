import { describe, expect, it } from '@jest/globals';
import { AGENT_SYSTEM_PROMPT, goalMessage } from '../src/agent/prompt';

/**
 * The system prompt is product behaviour, so the rules the evals depend on are pinned here. The live
 * eval of 2026-11-30 (docs/EVALS.md) showed what happens without the last two: after a not_found the
 * model asked the operator a question in plain text, and the run ended without a diagnosis.
 */
describe('agent system prompt', () => {
  it('is frozen: no dates or ids, so every run and every eval sees the same cached prefix', () => {
    expect(AGENT_SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(AGENT_SYSTEM_PROMPT).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('says the run must end with submit_diagnosis, never with a question (nobody can answer mid-run)', () => {
    expect(AGENT_SYSTEM_PROMPT).toContain('Nobody can answer you during a run');
    expect(AGENT_SYSTEM_PROMPT).toContain('never end with a question');
  });

  it('says what to do when nothing that was asked about exists in this account', () => {
    expect(AGENT_SYSTEM_PROMPT).toContain(
      'If nothing you were asked about exists, there is nothing to investigate',
    );
    expect(AGENT_SYSTEM_PROMPT).toMatch(/no_issue_found: .*nothing you were asked about exists/);
  });

  it('puts per-run information in the first user message, not in the system prompt', () => {
    expect(goalMessage('Why?', 'ep-1')).toBe('Why?\n\nEndpoint under investigation: ep-1');
    expect(goalMessage('Why?', null)).toContain('No endpoint was given.');
  });
});
