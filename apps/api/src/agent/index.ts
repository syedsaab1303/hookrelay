/** What the eval harness (evals/) uses from the agent. The API itself imports the files directly. */
export { AnthropicLlmClient, type AnthropicLlmOptions, type Effort } from './anthropic-client';
export {
  runAgentLoop,
  type AgentLimits,
  type LoopOutcome,
  type PartialDiagnosis,
  type RunRecorder,
  type StepRecord,
} from './loop';
export { AGENT_SYSTEM_PROMPT, goalMessage } from './prompt';
export { AGENT_TOOLS, type AgentTool, type Diagnosis, type ToolContext } from './tools';
