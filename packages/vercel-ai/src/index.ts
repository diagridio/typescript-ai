// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * `@diagrid/agent-vercel-ai` — durable execution of
 * [Vercel AI SDK](https://ai-sdk.dev) agents on Dapr Workflows.
 *
 * The agent's control loop is modelled as a Dapr Workflow and each model call
 * and tool execution as a durable activity, so an agent survives process
 * crashes, sidecar restarts and provider outages without re-running work it
 * already paid for.
 *
 * This is a wrapper adapter: it drives `generateText` one step at a time. It is
 * not a plug-in to an AI SDK extension point — the SDK does not have a single
 * one for durable execution providers.
 */

export { VERSION } from './version';

export {
  DaprWorkflowAgentRunner,
  WorkflowTimeoutError,
  type DaprWorkflowAgentRunnerOptions,
} from './runner';

export {
  createModelInvoker,
  createToolInvokers,
  definitionOnlyTools,
  toModelMessages,
  type VercelToolInvoker,
} from './bridge';

export { VercelAiAgentMapper } from './mapper';

export {
  FORWARDED_CALL_OPTIONS,
  resolveSettings,
  type SettingsCarrier,
  type VercelAgentLike,
  type VercelAgentSettings,
} from './settings';

// Re-exported from `@diagrid/agent-core`, where the durable agent loop and its
// I/O schemas live, so importing the adapter is enough to work with a turn.
export {
  ACTIVITY_INVOKE_MODEL,
  ACTIVITY_INVOKE_TOOL,
  ACTIVITY_MAX_ATTEMPTS,
  ACTIVITY_RETRY_BASE_DELAY_MS,
  MAX_TOOL_RESULT_CHARS,
  activityNamesFor,
  agentWorkflow,
  agentWorkflowInputSchema,
  agentWorkflowOutputSchema,
  invokeModelActivity,
  invokeModelInputSchema,
  invokeModelOutputSchema,
  invokeToolActivity,
  invokeToolInputSchema,
  invokeToolOutputSchema,
  messageRoleSchema,
  messageSchema,
  WorkflowStatus,
  workflowStatusName,
  workflowStatusSchema,
  WorkflowRuntimeStatus,
  DaprStateStore,
  type AgentMetadataRecord,
  type AgentWorkflowInput,
  type AgentWorkflowOutput,
  type InvokeModelInput,
  type InvokeModelOutput,
  type InvokeToolInput,
  type InvokeToolOutput,
  type Message,
  type MessageRole,
  type ModelInvoker,
  type ObservabilityConfig,
  type RunnerStatus,
  type ScheduledWorkflowInput,
  type ToolInvoker,
  type ToolInvokers,
  type WorkflowStatusValue,
} from '@diagrid/agent-core';
