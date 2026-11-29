import type { AgentAction, AgentRunSummary } from '../api/types';
import { Badge, type Tone } from './ui';

const RUN_TONES: Record<AgentRunSummary['status'], Tone> = {
  running: 'blue',
  awaiting_approval: 'amber',
  completed: 'green',
  failed: 'red',
  step_limit: 'red',
  cancelled: 'gray',
};

export function AgentStatusBadge({ status }: { status: AgentRunSummary['status'] }) {
  return <Badge tone={RUN_TONES[status]}>{status.replace('_', ' ')}</Badge>;
}

const ACTION_TONES: Record<AgentAction['status'], Tone> = {
  pending_approval: 'amber',
  approved: 'blue',
  executed: 'green',
  rejected: 'gray',
  failed: 'red',
  expired: 'gray',
};

export function ActionStatusBadge({ status }: { status: AgentAction['status'] }) {
  return <Badge tone={ACTION_TONES[status]}>{status.replace('_', ' ')}</Badge>;
}

/** "propose_pause_endpoint" -> "Pause endpoint". */
export function actionLabel(tool: string): string {
  const words = tool.replace(/^propose_/, '').replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
