// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Example: run a Vercel AI SDK agent as a durable Dapr workflow.
 *
 * Local Dapr:
 *   dapr run --app-id vercel-simple --resources-path ./resources -- pnpm simple
 *
 * Diagrid Catalyst:
 *   diagrid dev run --app-id vercel-simple -- pnpm simple
 *
 * With no model configured it uses a scripted one, so it runs without a key.
 * Set `OPENAI_API_KEY` for a real model.
 */

import { DaprWorkflowAgentRunner } from '@diagrid/agent-vercel-ai';
import { tool } from 'ai';
import { z } from 'zod';

import { describeExampleModel, resolveExampleModel } from './model';
import { describeSidecar, requireSidecar } from './sidecar';
import { resolveStateStore } from './store';

const lookupOrder = tool({
  description: 'Look up the status of an order by its id.',
  inputSchema: z.object({ orderId: z.string().describe('The order id') }),
  execute: ({ orderId }) => Promise.resolve({ orderId, status: 'shipped' }),
});

async function main(): Promise<void> {
  const sidecar = requireSidecar('vercel-simple', 'simple');
  const model = resolveExampleModel();

  console.log(`Connected via: ${describeSidecar(sidecar)}`);
  console.log(`Model:         ${describeExampleModel(model)}`);

  const runner = new DaprWorkflowAgentRunner({
    name: 'order-agent',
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

    const result = await runner.invoke({
      prompt: 'What is the status of order A-1234?',
      threadId: 'simple-demo',
    });

    console.log(`Workflow:      ${runner.workflowName}`);
    console.log(`Status:        ${result.status}`);
    console.log(`Iterations:    ${result.iterations}`);
    console.log(`Answer:        ${result.text}`);
  } finally {
    await runner.shutdown();
  }
}

await main();
