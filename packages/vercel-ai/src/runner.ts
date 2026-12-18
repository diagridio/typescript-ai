// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Public entrypoint: run a Vercel AI SDK agent as a Dapr Workflow.
 *
 * ```ts
 * import { openai } from '@ai-sdk/openai';
 * import { tool } from 'ai';
 * import { z } from 'zod';
 * import { DaprWorkflowAgentRunner } from '@diagrid/agent-vercel-ai';
 *
 * const runner = new DaprWorkflowAgentRunner({
 *   name: 'support-agent',
 *   agent: {
 *     model: openai('gpt-4o-mini'),
 *     instructions: 'You help customers with billing questions.',
 *     tools: {
 *       lookupOrder: tool({
 *         description: 'Look up an order by id.',
 *         inputSchema: z.object({ orderId: z.string() }),
 *         execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
 *       }),
 *     },
 *   },
 * });
 * await runner.start();
 *
 * const result = await runner.invoke({
 *   prompt: 'Where is order A-1234?',
 *   threadId: 'thread-123',
 * });
 *
 * await runner.shutdown();
 * ```
 *
 * Each model call and each tool execution becomes a checkpointed Dapr activity,
 * so a process killed mid-turn resumes from the last completed activity. See
 * `./bridge.ts` for how the AI SDK is driven one step at a time.
 */

import {
  agentWorkflow,
  agentWorkflowOutputSchema,
  activityNamesFor,
  BaseWorkflowRunner,
  invokeModelActivity,
  invokeToolActivity,
  SupportedFrameworks,
  WorkflowRuntimeStatus,
  workflowStatusName,
  type AgentMapper,
  type AgentMetadataRecord,
  type AgentWorkflowInput,
  type AgentWorkflowOutput,
  type BaseWorkflowRunnerOptions,
  type ModelInvoker,
  type ToolInvoker,
  type WorkflowActivityContext,
  type WorkflowRuntime,
  type WorkflowState,
} from '@diagrid/agent-core';

import { createModelInvoker, createToolInvokers } from './bridge';
import { VercelAiAgentMapper } from './mapper';
import { resolveSettings, type VercelAgentLike } from './settings';

export interface DaprWorkflowAgentRunnerOptions extends BaseWorkflowRunnerOptions {
  /** The agent: AI SDK settings (`{ model, instructions, tools }`) or a `ToolLoopAgent`. */
  readonly agent: VercelAgentLike;
  /** Seconds to wait for a workflow to complete in {@link invoke}. */
  readonly invokeTimeoutSeconds?: number;
}

/** How long {@link DaprWorkflowAgentRunner.invoke} waits before giving up. */
const DEFAULT_INVOKE_TIMEOUT_SECONDS = 300;

/**
 * Thrown when a turn does not finish in time.
 *
 * Carries `workflowId` because the workflow is still running, and still making
 * billed model calls, when this fires. `invoke()` creates the id internally, so
 * without it the caller has no handle to reattach with
 * {@link DaprWorkflowAgentRunner.waitFor}, terminate, or purge.
 */
export class WorkflowTimeoutError extends Error {
  override readonly name = 'WorkflowTimeoutError';

  constructor(
    readonly workflowId: string,
    readonly timeoutSeconds: number,
    options?: ErrorOptions
  ) {
    super(
      `Workflow "${workflowId}" did not complete within ${timeoutSeconds}s. ` +
        'It is still running — reattach with runner.waitFor(workflowId), or ' +
        'terminate it.',
      options
    );
  }
}

/**
 * Is this the SDK's own timeout, as opposed to any other gRPC failure?
 *
 * The Dapr SDK throws a `TimeoutError` it never gives a `name`, and re-throws
 * every real transport error through the same path, so the message is the only
 * discriminator. `@dapr/dapr` is pinned to an exact version.
 */
function isSdkTimeout(cause: unknown): boolean {
  return cause instanceof Error && cause.message === 'TimeoutError';
}

/**
 * Did this workflow complete successfully?
 *
 * Takes a plain `number` because core declares `WorkflowRuntimeStatus` itself
 * rather than re-exporting the SDK's: the two are distinct enum types over the
 * same protobuf values, which an inline comparison would flag as mixing enums.
 * `tests/core/workflow/status.test.ts` fails if the values stop agreeing.
 */
function isCompleted(status: number): boolean {
  return status === WorkflowRuntimeStatus.COMPLETED;
}

export class DaprWorkflowAgentRunner extends BaseWorkflowRunner {
  readonly agent: VercelAgentLike;

  readonly #mapper = new VercelAiAgentMapper();
  readonly #invokeTimeoutSeconds: number;

  /** This runner's own invokers: instance state, so two runners stay isolated. */
  #modelInvoker: ModelInvoker | undefined;
  #toolInvokers = new Map<string, ToolInvoker>();

  constructor(options: DaprWorkflowAgentRunnerOptions) {
    super(SupportedFrameworks.VERCEL_AI, options);
    // Fails here, before anything is registered, if the agent has no model.
    resolveSettings(options.agent);
    this.agent = options.agent;
    this.#invokeTimeoutSeconds =
      options.invokeTimeoutSeconds ?? DEFAULT_INVOKE_TIMEOUT_SECONDS;
  }

  override get mapper(): AgentMapper {
    return this.#mapper;
  }

  /** This agent's registry metadata record. */
  getMetadata(): Promise<AgentMetadataRecord> {
    return this.#mapper.mapAgentMetadata(this.agent, { name: this.name });
  }

  /** Run one agent turn to completion. Prefer {@link schedule} for long turns. */
  async invoke(
    input: AgentWorkflowInput,
    options: { workflowId?: string } = {}
  ): Promise<AgentWorkflowOutput> {
    const workflowId = await this.schedule(input, options);
    return this.waitFor(workflowId);
  }

  /**
   * Wait for an already-scheduled turn and return its output.
   *
   * This is how crash recovery is driven. An interrupted workflow instance stays
   * **active**: the engine redelivers its pending work as soon as a worker
   * reconnects. A restarted process must therefore attach to that instance, not
   * schedule anything — scheduling the same id again is rejected with *"an
   * active workflow with ID … already exists"*. So a process that may be
   * recovering should `start()` the runtime, then call this with the known id.
   */
  async waitFor(workflowId: string): Promise<AgentWorkflowOutput> {
    const client = this.requireClient();

    let state: WorkflowState | undefined;
    try {
      state = await client.waitForWorkflowCompletion(
        workflowId,
        true,
        this.#invokeTimeoutSeconds
      );
    } catch (cause) {
      // Only an actual timeout may be reported as one: a sidecar that is down
      // or a bad API token must not read as "still running, try later".
      if (!isSdkTimeout(cause)) {
        throw cause;
      }
      throw new WorkflowTimeoutError(workflowId, this.#invokeTimeoutSeconds, {
        cause,
      });
    }

    if (!state) {
      throw new Error(`No workflow instance "${workflowId}" exists`);
    }

    if (!isCompleted(state.runtimeStatus)) {
      throw new Error(
        `Workflow "${workflowId}" ended with status ` +
          workflowStatusName(state.runtimeStatus) +
          (state.workflowFailureDetails
            ? `: ${state.workflowFailureDetails.getErrorType()}: ` +
              `${state.workflowFailureDetails.getErrorMessage()}`
            : '')
      );
    }

    if (state.serializedOutput === undefined) {
      throw new Error(
        `Workflow "${workflowId}" completed without producing output`
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(state.serializedOutput);
    } catch (cause) {
      throw new Error(
        `Workflow "${workflowId}" produced output that is not valid JSON`,
        { cause }
      );
    }

    return agentWorkflowOutputSchema.parse(parsed);
  }

  /**
   * Schedule an agent turn and return its workflow instance id.
   *
   * Pass `workflowId` to pin the Dapr instance id, which is what lets a
   * restarted process find the turn again (see {@link waitFor}). Omitted, Dapr
   * assigns a fresh id and every call is a new turn. There is no safe default:
   * deriving the id from `threadId` would make the second turn of a
   * conversation collide with the first.
   */
  async schedule(
    input: AgentWorkflowInput,
    options: { workflowId?: string } = {}
  ): Promise<string> {
    const client = this.requireClient();
    return client.scheduleNewWorkflow(
      this.workflowName,
      {
        ...input,
        // `??`, not spread order: a spread cannot tell "key absent" from "key
        // present, undefined", and would overwrite the runner's default.
        maxIterations: input.maxIterations ?? this.maxIterations,
        // The orchestrator calls whatever names this runner registered.
        activityNames: activityNamesFor(
          SupportedFrameworks.VERCEL_AI,
          this.name
        ),
      },
      options.workflowId
    );
  }

  /** Replace the model invoker; wrapping the real one is how tests and demos observe or interrupt model calls. */
  setModelInvoker(invoker: ModelInvoker): void {
    this.#modelInvoker = invoker;
  }

  /** The invoker in force, defaulting to the real bridge into the AI SDK. */
  get modelInvoker(): ModelInvoker {
    this.#modelInvoker ??= createModelInvoker(this.agent);
    return this.#modelInvoker;
  }

  /** Register the workflow and its activities. Called once from `start()`. */
  protected override registerWorkflowComponents(
    runtime: WorkflowRuntime
  ): void {
    runtime.registerWorkflowWithName(this.workflowName, agentWorkflow);

    // Closures over this runner's own state, registered under names scoped to
    // this agent (see `activityNamesFor`): a second runner on the same sidecar
    // must not be handed this one's work items. Read through the accessors so a
    // later `setModelInvoker()` takes effect.
    const model = (ctx: WorkflowActivityContext, input: unknown) =>
      invokeModelActivity(ctx, input, this.modelInvoker);
    const tool = (ctx: WorkflowActivityContext, input: unknown) =>
      invokeToolActivity(ctx, input, this.#toolInvokers);

    const activities = activityNamesFor(
      SupportedFrameworks.VERCEL_AI,
      this.name
    );
    runtime.registerActivityWithName(activities.model, model);
    runtime.registerActivityWithName(activities.tool, tool);
  }

  /**
   * Build the tool invokers, then start the runtime.
   *
   * The order matters. The Dapr worker does not await its own run loop, so the
   * sidecar can deliver a *pending* work item from a crashed run the moment the
   * stream opens — before `start()` resolves. Were the invokers still empty, the
   * tool activity would checkpoint `Unknown tool` as a *successful* result:
   * not retried, not recoverable. Building them first closes that window.
   */
  override async start(): Promise<void> {
    this.#toolInvokers = createToolInvokers(this.agent);
    await super.start();
  }

  /** Drop this runner's invokers alongside the base runner's resources. */
  override async shutdown(): Promise<void> {
    if (!this.isRunning) {
      return;
    }
    try {
      await super.shutdown();
    } finally {
      // In a `finally`: `super.shutdown()` throws an AggregateError when any of
      // its steps fails, and the invokers must not outlive a stopped runner.
      this.#toolInvokers = new Map();
      this.#modelInvoker = undefined;
    }
  }
}
