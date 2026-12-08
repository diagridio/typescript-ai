// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The resume path: a process dies mid-turn, a new one picks the turn up, and
 * nothing already completed runs again.
 *
 * Dapr's side of this is replay: the orchestrator is re-run from the top, and
 * each activity the history already holds is answered from history instead of
 * being executed. `replayDriver` does exactly that, in-process, against the
 * activity functions the runner really registers and the real AI SDK
 * `generateText`. What it cannot show is Dapr itself redelivering the pending
 * work item; `examples/vercel-ai/crash-recovery.ts` is the check for that, on a
 * live sidecar.
 *
 * Each test has a negative control. "The tool ran once" proves nothing about
 * recovery unless the same run, with the history thrown away, runs it twice.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BaseWorkflowRunner,
  SupportedFrameworks,
  type WorkflowActivityContext,
  type WorkflowContext,
  type WorkflowRuntime,
} from '@diagrid/agent-core';
import {
  activityNamesFor,
  agentWorkflow,
  DaprWorkflowAgentRunner,
  WorkflowStatus,
  type AgentWorkflowOutput,
  type InvokeModelInput,
} from '@diagrid/agent-vercel-ai';

import {
  orderAgent,
  scriptedModel,
  type ScriptedStep,
} from '../fixtures/vercel-ai';

/** Stands in for the process being killed: nothing after it gets recorded. */
class ProcessKilled extends Error {}

type Activity = (ctx: WorkflowActivityContext, input: unknown) => unknown;

/** What Dapr keeps: one entry per completed activity, in order. */
type History = ({ ok: unknown } | { failed: Error })[];

class TestableRunner extends DaprWorkflowAgentRunner {
  register(runtime: WorkflowRuntime): void {
    this.registerWorkflowComponents(runtime);
  }
}

const NAME = 'order-agent';
const THREAD = 'resume-thread';
const LOOKUP = {
  toolCalls: [{ id: 'call-1', name: 'lookupOrder', args: { orderId: 'A-1' } }],
};

/** A started runner whose registered activities are returned for the driver. */
async function startedRunner(
  steps: readonly ScriptedStep[],
  counter: { runs: number },
  toolOverrides: Parameters<typeof orderAgent>[2] = {}
) {
  const model = scriptedModel(steps);
  const runner = new TestableRunner({
    name: NAME,
    agent: orderAgent(model, counter, toolOverrides),
  });
  // `start()` builds the tool invokers and then asks the base class to open a
  // gRPC channel. Only the second half needs a sidecar.
  vi.spyOn(BaseWorkflowRunner.prototype, 'start').mockResolvedValue();
  await runner.start();

  const activities = new Map<string, Activity>();
  runner.register({
    registerWorkflowWithName: () => {},
    registerActivityWithName: (name: string, fn: Activity) => {
      activities.set(name, fn);
    },
  } as unknown as WorkflowRuntime);

  return { runner, model, activities };
}

/**
 * One "process": run the orchestrator, answering from `history` where it has an
 * entry and executing (and recording) the activity where it does not.
 */
async function replayDriver(
  activities: Map<string, Activity>,
  history: History
): Promise<AgentWorkflowOutput> {
  let pending: { name: string; input: unknown } | undefined;
  const ctx = {
    callActivity: (name: string, input: unknown) => {
      pending = { name, input };
      return pending;
    },
    createTimer: () => ({}),
    getCurrentUtcDateTime: () => new Date(0),
  } as unknown as WorkflowContext;

  const generator = agentWorkflow(ctx, {
    prompt: 'What is the status of order A-1?',
    threadId: THREAD,
    maxIterations: 5,
    activityNames: activityNamesFor(SupportedFrameworks.VERCEL_AI, NAME),
  });

  let position = 0;
  let step = await generator.next();

  while (!step.done) {
    const call = pending;
    if (!call) {
      // A durable timer between retries: Dapr resolves it, nothing runs.
      step = await generator.next(undefined);
      continue;
    }
    pending = undefined;

    let entry = history[position];
    if (!entry) {
      const activity = activities.get(call.name);
      try {
        entry = {
          ok: await activity?.({} as WorkflowActivityContext, call.input),
        };
      } catch (error) {
        if (error instanceof ProcessKilled) {
          throw error;
        }
        entry = {
          failed: error instanceof Error ? error : new Error(String(error)),
        };
      }
      history.push(entry);
    }
    position += 1;

    step =
      'failed' in entry
        ? await generator.throw(entry.failed)
        : await generator.next(entry.ok);
  }

  return step.value;
}

/** Kill the process inside the nth model call, before it reaches the model. */
function killOnModelCall(
  runner: DaprWorkflowAgentRunner,
  nth: number
): { crashed: () => boolean } {
  const real = runner.modelInvoker;
  let calls = 0;
  let crashed = false;
  runner.setModelInvoker((input: InvokeModelInput) => {
    calls += 1;
    if (calls === nth && !crashed) {
      crashed = true;
      throw new ProcessKilled('killed during model call');
    }
    return real(input);
  });
  return { crashed: () => crashed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resuming after a crash between steps', () => {
  it('does not run a completed tool again', async () => {
    const counter = { runs: 0 };
    const history: History = [];

    // Process 1: model call 1 and the tool complete, the process dies in model call 2.
    const first = await startedRunner([LOOKUP, { text: 'unused' }], counter);
    killOnModelCall(first.runner, 2);
    await expect(
      replayDriver(first.activities, history)
    ).rejects.toBeInstanceOf(ProcessKilled);

    expect(counter.runs).toBe(1);
    expect(history).toHaveLength(2);

    // Process 2: a fresh runner, same history. Only the interrupted call is new.
    const second = await startedRunner(
      [{ text: 'Order A-1 has shipped.' }],
      counter
    );
    const output = await replayDriver(second.activities, history);

    expect(output.status).toBe(WorkflowStatus.COMPLETED);
    expect(output.text).toBe('Order A-1 has shipped.');
    expect(output.iterations).toBe(2);
    expect(counter.runs).toBe(1);
    expect(second.model.doGenerateCalls).toHaveLength(1);
    expect(history).toHaveLength(3);
  });

  it('negative control: without the history, the same restart runs the tool twice', async () => {
    const counter = { runs: 0 };

    const first = await startedRunner([LOOKUP, { text: 'unused' }], counter);
    killOnModelCall(first.runner, 2);
    await expect(replayDriver(first.activities, [])).rejects.toBeInstanceOf(
      ProcessKilled
    );

    const second = await startedRunner(
      [LOOKUP, { text: 'Order A-1 has shipped.' }],
      counter
    );
    await replayDriver(second.activities, []);

    expect(counter.runs).toBe(2);
  });

  it('keeps the transcript the first process built', async () => {
    const counter = { runs: 0 };
    const history: History = [];
    const first = await startedRunner([LOOKUP, { text: 'unused' }], counter);
    killOnModelCall(first.runner, 2);
    await replayDriver(first.activities, history).catch(() => undefined);

    const second = await startedRunner([{ text: 'Shipped.' }], counter);
    const output = await replayDriver(second.activities, history);

    expect(output.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
    // The resumed model call saw the tool result from before the crash.
    const prompt = second.model.doGenerateCalls[0]?.prompt ?? [];
    expect(JSON.stringify(prompt)).toContain('shipped');
  });
});

describe('resuming after a crash inside a tool', () => {
  it('re-runs only that tool; the finished model call is not repeated', async () => {
    const counter = { runs: 0 };
    const history: History = [];

    // Process 1: model call 1 completes, the process dies inside the tool.
    const first = await startedRunner([LOOKUP, { text: 'unused' }], counter);
    const toolName = 'diagrid.vercelai.invokeTool.order-agent';
    const realTool = first.activities.get(toolName);
    first.activities.set(toolName, () => {
      throw new ProcessKilled('killed during tool');
    });
    await expect(
      replayDriver(first.activities, history)
    ).rejects.toBeInstanceOf(ProcessKilled);
    expect(realTool).toBeDefined();
    expect(history).toHaveLength(1);
    expect(first.model.doGenerateCalls).toHaveLength(1);

    // Process 2: the tool never finished, so it runs now; model call 1 does not.
    const second = await startedRunner([{ text: 'Shipped.' }], counter);
    const output = await replayDriver(second.activities, history);

    expect(output.status).toBe(WorkflowStatus.COMPLETED);
    expect(counter.runs).toBe(1);
    expect(second.model.doGenerateCalls).toHaveLength(1);
  });
});
