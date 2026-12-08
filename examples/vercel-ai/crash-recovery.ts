// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Example: kill the agent mid-run, restart it, and watch it resume.
 *
 * Run it twice, on either path. Clear the state file first so run 1 starts clean.
 *
 * Local Dapr:
 *   rm -f "${TMPDIR:-/tmp}/diagrid-vercel-ai-crash-state.json"
 *   dapr run --app-id vercel-crash --resources-path ./resources -- pnpm crash-recovery
 *   dapr run --app-id vercel-crash --resources-path ./resources -- pnpm crash-recovery
 *
 * Diagrid Catalyst:
 *   rm -f "${TMPDIR:-/tmp}/diagrid-vercel-ai-crash-state.json"
 *   diagrid dev run --app-id vercel-crash -- pnpm crash-recovery
 *   diagrid dev run --app-id vercel-crash -- pnpm crash-recovery
 *
 * Run 1 completes model call 1 and the tool call, then the process exits inside
 * model call 2. Run 2 attaches to the same workflow instance and finishes it.
 * The run shows in the Catalyst workflow view under
 * `dapr.vercelai.CrashDemoAgent.workflow`.
 *
 * ## What the counters prove
 *
 * The crash is triggered from our own counter in a wrapper around the adapter's
 * model invoker, not from the model, so it does not depend on model behaviour.
 * By then the first model call and the tool call are checkpointed Dapr
 * activities. If recovery replays them from history, `toolRuns` stays at 1
 * across both runs. If it grows, a completed step was recomputed.
 * `modelCalls` growing by one on run 2 is expected: that is the interrupted
 * call completing for real.
 *
 * ## The workflow id matters
 *
 * `invoke()` is given a stable `workflowId`, and run 2 calls `waitFor()` rather
 * than scheduling again. Dapr rejects a second schedule of an active id, and a
 * fresh id would start a new turn that recomputes everything.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DaprWorkflowAgentRunner,
  type InvokeModelInput,
} from '@diagrid/agent-vercel-ai';
import { tool } from 'ai';
import { z } from 'zod';

import { describeExampleModel, resolveExampleModel } from './model';
import { describeSidecar, requireSidecar } from './sidecar';
import { resolveStateStore, resolveStoreName } from './store';

const STATE_FILE = join(tmpdir(), 'diagrid-vercel-ai-crash-state.json');
const THREAD_ID = 'crash-recovery-demo';
/** Crash during this model call. 2 = after the first model call and the tool. */
const CRASH_ON_MODEL_CALL = 2;

interface CrashState {
  runCount: number;
  /** Model calls that actually reached the provider, across all runs. */
  modelCalls: number;
  /** Tool bodies that actually ran, across all runs. */
  toolRuns: number;
  crashed: boolean;
}

function loadState(): CrashState {
  if (!existsSync(STATE_FILE)) {
    return { runCount: 0, modelCalls: 0, toolRuns: 0, crashed: false };
  }
  return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as CrashState;
}

function saveState(state: CrashState): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const startState = loadState();
startState.runCount += 1;
saveState(startState);

const lookupOrder = tool({
  description: 'Look up the status of an order by its id.',
  inputSchema: z.object({ orderId: z.string().describe('The order id') }),
  execute: ({ orderId }) => {
    const state = loadState();
    state.toolRuns += 1;
    saveState(state);
    console.log(`Tool ran (total across runs: ${state.toolRuns})`);
    return Promise.resolve({ orderId, status: 'shipped' });
  },
});

async function main(): Promise<void> {
  const sidecar = requireSidecar('vercel-crash', 'crash-recovery');
  const model = resolveExampleModel();

  console.log('='.repeat(60));
  console.log(`RUN #${startState.runCount}`);
  console.log(`Connected via:   ${describeSidecar(sidecar)}`);
  console.log(`Model:           ${describeExampleModel(model)}`);
  console.log(`State store:     ${resolveStoreName()}`);
  console.log(`State file:      ${STATE_FILE}`);
  console.log(`Model calls:     ${startState.modelCalls} so far`);
  console.log(`Tool runs:       ${startState.toolRuns} so far`);
  console.log(`Already crashed: ${startState.crashed}`);
  console.log('='.repeat(60));

  const runner = new DaprWorkflowAgentRunner({
    name: 'crash-demo-agent',
    agent: {
      model,
      instructions:
        'You look up order statuses. Always use the lookupOrder tool, then ' +
        'report the status in one short sentence.',
      tools: { lookupOrder },
    },
    maxIterations: 10,
    stateStore: resolveStateStore(),
  });

  try {
    await runner.start();

    // Wrap the adapter's own invoker with a counter and the crash. The runner
    // reads it through an accessor, so replacing it after `start()` works.
    const realInvoker = runner.modelInvoker;
    runner.setModelInvoker((input: InvokeModelInput) => {
      const state = loadState();

      if (state.modelCalls + 1 === CRASH_ON_MODEL_CALL && !state.crashed) {
        state.crashed = true;
        saveState(state);
        console.log(
          `\n>>> Killing the process during model call ${CRASH_ON_MODEL_CALL}, ` +
            'before it returns.\n>>> Run the script again: Dapr resumes the workflow.'
        );
        // Un-catchable, like a real crash: the activity never completes.
        process.exit(1);
      }

      state.modelCalls += 1;
      saveState(state);
      console.log(`Model call ${state.modelCalls} (total across runs)`);
      return realInvoker(input);
    });

    const workflowId = `crash-demo-${THREAD_ID}`;

    // Run 2 must not schedule again: the interrupted instance is still active,
    // and the engine redelivers its pending work once this worker reconnects.
    const result = startState.crashed
      ? await runner.waitFor(workflowId)
      : await runner.invoke(
          {
            prompt: 'What is the status of order A-1234?',
            threadId: THREAD_ID,
          },
          { workflowId }
        );

    const finalState = loadState();
    console.log('\n' + '='.repeat(60));
    console.log(`Workflow:    ${runner.workflowName}`);
    console.log(`Status:      ${result.status}`);
    console.log(`Iterations:  ${result.iterations}`);
    console.log(`Answer:      ${result.text}`);
    console.log(`Model calls: ${finalState.modelCalls} (across all runs)`);
    console.log(`Tool runs:   ${finalState.toolRuns} (across all runs)`);

    if (finalState.runCount > 1) {
      console.log(
        finalState.toolRuns > 1
          ? '\nFAIL: the tool ran more than once, so completed work was recomputed.'
          : '\nOK: the tool ran exactly once across both runs.\n' +
              '    Its result was replayed from workflow history, not recomputed.'
      );
    }
    console.log('='.repeat(60));
  } finally {
    await runner.shutdown();
  }
}

await main();
