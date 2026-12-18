// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The runner: what it registers with Dapr, what it schedules, and how it reads
 * a finished turn back.
 *
 * None of this needs a sidecar. `registerWorkflowComponents` takes the runtime
 * as a parameter, and the workflow client is protected state a subclass can
 * stand in for.
 */

import { describe, expect, it } from 'vitest';

import {
  WorkflowRuntimeStatus,
  type WorkflowActivityContext,
  type WorkflowRuntime,
  type WorkflowState,
} from '@diagrid/agent-core';
import {
  ACTIVITY_INVOKE_MODEL,
  ACTIVITY_INVOKE_TOOL,
  DaprWorkflowAgentRunner,
  WorkflowStatus,
  WorkflowTimeoutError,
  type AgentWorkflowOutput,
  type InvokeModelOutput,
} from '@diagrid/agent-vercel-ai';

import { orderAgent, scriptedModel } from '../fixtures/vercel-ai';

type Activity = (ctx: WorkflowActivityContext, input: unknown) => unknown;

function fakeRuntime() {
  const workflows = new Map<string, unknown>();
  const activities = new Map<string, Activity>();
  const runtime = {
    registerWorkflowWithName: (name: string, fn: unknown) => {
      workflows.set(name, fn);
    },
    registerActivityWithName: (name: string, fn: Activity) => {
      activities.set(name, fn);
    },
  } as unknown as WorkflowRuntime;
  return { runtime, workflows, activities };
}

interface FakeClient {
  scheduleNewWorkflow(
    name: string,
    input?: unknown,
    id?: string
  ): Promise<string>;
  waitForWorkflowCompletion(
    id: string,
    fetchPayloads?: boolean,
    timeoutInSeconds?: number
  ): Promise<WorkflowState | undefined>;
}

class TestableRunner extends DaprWorkflowAgentRunner {
  register(runtime: WorkflowRuntime): void {
    this.registerWorkflowComponents(runtime);
  }
  useClient(client: FakeClient): void {
    this.workflowClient = client as never;
  }
}

const newRunner = (name = 'order-agent', maxIterations?: number) =>
  new TestableRunner({
    name,
    agent: orderAgent(scriptedModel([]), { runs: 0 }),
    ...(maxIterations === undefined ? {} : { maxIterations }),
  });

describe('construction', () => {
  it('fails before registering anything when the agent has no model', () => {
    expect(
      () => new DaprWorkflowAgentRunner({ name: 'x', agent: {} as never })
    ).toThrow(/model/);
  });

  it('names the workflow after the framework and the agent', () => {
    expect(newRunner().workflowName).toBe('dapr.vercelai.OrderAgent.workflow');
  });
});

describe('registerWorkflowComponents', () => {
  it('registers the workflow under its canonical name', () => {
    const { runtime, workflows } = fakeRuntime();
    const runner = newRunner();

    runner.register(runtime);

    expect([...workflows.keys()]).toEqual([runner.workflowName]);
  });

  it('scopes the activity names to the framework and the agent', () => {
    const { runtime, activities } = fakeRuntime();

    newRunner().register(runtime);

    expect([...activities.keys()].sort()).toEqual([
      'diagrid.vercelai.invokeModel.order-agent',
      'diagrid.vercelai.invokeTool.order-agent',
    ]);
    expect(activities.has(ACTIVITY_INVOKE_MODEL)).toBe(false);
    expect(activities.has(ACTIVITY_INVOKE_TOOL)).toBe(false);
  });

  it('gives two runners disjoint activity names', () => {
    const a = fakeRuntime();
    const b = fakeRuntime();

    newRunner('billing-agent').register(a.runtime);
    newRunner('order-agent').register(b.runtime);

    expect([...a.activities.keys()].filter((n) => b.activities.has(n))).toEqual(
      []
    );
  });

  it('reads the model invoker on every call, so a later override takes effect', async () => {
    const { runtime, activities } = fakeRuntime();
    const runner = newRunner();
    runner.register(runtime);
    const replacement: InvokeModelOutput = {
      message: { role: 'assistant', content: 'from the replacement' },
      requiresToolCalls: false,
    };
    runner.setModelInvoker(() => Promise.resolve(replacement));

    const out = await activities.get(
      'diagrid.vercelai.invokeModel.order-agent'
    )?.({} as WorkflowActivityContext, {
      messages: [{ role: 'user', content: 'hi' }],
      iteration: 0,
      threadId: 't',
    });

    expect(out).toMatchObject({ message: { content: 'from the replacement' } });
  });

  it('reports an unknown tool as a tool error, not an activity failure', async () => {
    const { runtime, activities } = fakeRuntime();
    newRunner().register(runtime);

    const out = await activities.get(
      'diagrid.vercelai.invokeTool.order-agent'
    )?.({} as WorkflowActivityContext, {
      toolCallId: 'c1',
      toolName: 'gone',
      args: '{}',
      threadId: 't',
    });

    expect(out).toMatchObject({
      toolCallId: 'c1',
      error: 'Unknown tool "gone"',
    });
  });
});

describe('schedule', () => {
  it('sends the routing, the runner default cap and the pinned id', async () => {
    const calls: { name: string; input: unknown; id: string | undefined }[] =
      [];
    const runner = newRunner('order-agent', 7);
    runner.useClient({
      scheduleNewWorkflow: (name, input, id) => {
        calls.push({ name, input, id });
        return Promise.resolve(id ?? 'generated');
      },
      waitForWorkflowCompletion: () => Promise.resolve(undefined),
    });

    const id = await runner.schedule(
      { prompt: 'hi', threadId: 't1' },
      { workflowId: 'wf-fixed' }
    );

    expect(id).toBe('wf-fixed');
    expect(calls).toEqual([
      {
        name: 'dapr.vercelai.OrderAgent.workflow',
        id: 'wf-fixed',
        input: {
          prompt: 'hi',
          threadId: 't1',
          maxIterations: 7,
          activityNames: {
            model: 'diagrid.vercelai.invokeModel.order-agent',
            tool: 'diagrid.vercelai.invokeTool.order-agent',
          },
        },
      },
    ]);
  });

  it('lets an explicit maxIterations win, including over undefined spreads', async () => {
    const inputs: unknown[] = [];
    const runner = newRunner('order-agent', 7);
    runner.useClient({
      scheduleNewWorkflow: (_name, input) => {
        inputs.push(input);
        return Promise.resolve('wf');
      },
      waitForWorkflowCompletion: () => Promise.resolve(undefined),
    });

    await runner.schedule({ prompt: 'a', threadId: 't', maxIterations: 3 });
    await runner.schedule({
      prompt: 'b',
      threadId: 't',
      maxIterations: undefined,
    });

    expect(inputs).toMatchObject([{ maxIterations: 3 }, { maxIterations: 7 }]);
  });

  it('refuses to schedule before start()', async () => {
    await expect(
      newRunner().schedule({ prompt: 'hi', threadId: 't' })
    ).rejects.toThrow();
  });
});

const COMPLETED: AgentWorkflowOutput = {
  text: 'It shipped.',
  messages: [
    { role: 'user', content: 'status?' },
    { role: 'assistant', content: 'It shipped.' },
  ],
  iterations: 1,
  status: WorkflowStatus.COMPLETED,
};

function state(overrides: {
  runtimeStatus?: WorkflowRuntimeStatus;
  serializedOutput?: string | undefined;
  failure?: { type: string; message: string };
}): WorkflowState {
  return {
    runtimeStatus: overrides.runtimeStatus ?? WorkflowRuntimeStatus.COMPLETED,
    serializedOutput: overrides.serializedOutput,
    workflowFailureDetails: overrides.failure
      ? {
          getErrorType: () => overrides.failure!.type,
          getErrorMessage: () => overrides.failure!.message,
        }
      : undefined,
  } as unknown as WorkflowState;
}

function runnerWaiting(
  result: () => Promise<WorkflowState | undefined>
): TestableRunner {
  const runner = newRunner();
  runner.useClient({
    scheduleNewWorkflow: () => Promise.resolve('wf-1'),
    waitForWorkflowCompletion: result,
  });
  return runner;
}

describe('waitFor', () => {
  it('parses the serialised output of a completed workflow', async () => {
    const runner = runnerWaiting(() =>
      Promise.resolve(state({ serializedOutput: JSON.stringify(COMPLETED) }))
    );

    await expect(runner.waitFor('wf-1')).resolves.toEqual(COMPLETED);
  });

  it('invoke() schedules, then waits on the id it was given', async () => {
    const runner = runnerWaiting(() =>
      Promise.resolve(state({ serializedOutput: JSON.stringify(COMPLETED) }))
    );

    await expect(
      runner.invoke({ prompt: 'status?', threadId: 't' })
    ).resolves.toEqual(COMPLETED);
  });

  it('reports a failed workflow with its status and details', async () => {
    const runner = runnerWaiting(() =>
      Promise.resolve(
        state({
          runtimeStatus: WorkflowRuntimeStatus.FAILED,
          failure: { type: 'Error', message: 'invokeModel exploded' },
        })
      )
    );

    await expect(runner.waitFor('wf-1')).rejects.toThrow(
      /ended with status FAILED: Error: invokeModel exploded/
    );
  });

  it('reports a terminated workflow', async () => {
    const runner = runnerWaiting(() =>
      Promise.resolve(
        state({ runtimeStatus: WorkflowRuntimeStatus.TERMINATED })
      )
    );

    await expect(runner.waitFor('wf-1')).rejects.toThrow(/TERMINATED/);
  });

  it('reports a completed workflow with no output', async () => {
    const runner = runnerWaiting(() =>
      Promise.resolve(state({ serializedOutput: undefined }))
    );

    await expect(runner.waitFor('wf-1')).rejects.toThrow(
      /completed without producing output/
    );
  });

  it('reports non-JSON output, and output that fails the schema', async () => {
    const notJson = runnerWaiting(() =>
      Promise.resolve(state({ serializedOutput: '{nope' }))
    );
    const wrongShape = runnerWaiting(() =>
      Promise.resolve(state({ serializedOutput: '{"text":42}' }))
    );

    await expect(notJson.waitFor('wf-1')).rejects.toThrow(/not valid JSON/);
    await expect(wrongShape.waitFor('wf-1')).rejects.toThrow();
  });

  it('reports a missing instance', async () => {
    const runner = runnerWaiting(() => Promise.resolve(undefined));

    await expect(runner.waitFor('wf-1')).rejects.toThrow(
      /No workflow instance "wf-1" exists/
    );
  });

  it('turns the SDK timeout into a WorkflowTimeoutError carrying the id', async () => {
    const runner = runnerWaiting(() =>
      Promise.reject(new Error('TimeoutError'))
    );

    const error = await runner.waitFor('wf-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkflowTimeoutError);
    expect((error as WorkflowTimeoutError).workflowId).toBe('wf-1');
  });

  it('lets a transport failure through instead of calling it a timeout', async () => {
    const failure = new Error('14 UNAVAILABLE: No connection established');
    const runner = runnerWaiting(() => Promise.reject(failure));

    await expect(runner.waitFor('wf-1')).rejects.toBe(failure);
  });
});
