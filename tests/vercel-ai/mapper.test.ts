// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

import { jsonSchema, tool } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  DaprWorkflowAgentRunner,
  VercelAiAgentMapper,
} from '@diagrid/agent-vercel-ai';

import { orderAgent, scriptedModel } from '../fixtures/vercel-ai';

const mapper = new VercelAiAgentMapper();

describe('VercelAiAgentMapper', () => {
  it('uses the framework label that shapes the workflow name', async () => {
    const record = await mapper.mapAgentMetadata(
      orderAgent(scriptedModel([]), { runs: 0 }),
      { name: 'order-agent' }
    );

    expect(record.agent.framework).toBe('VercelAI');
    expect(record.workflowName).toBe('dapr.vercelai.OrderAgent.workflow');
  });

  it('maps instructions, model and provider from a provider model', async () => {
    const record = await mapper.mapAgentMetadata(
      orderAgent(scriptedModel([]), { runs: 0 })
    );

    expect(record.agent.systemPrompt).toBe('You look up orders.');
    expect(record.llm).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
  });

  it('reads a gateway model id', async () => {
    const record = await mapper.mapAgentMetadata({
      model: 'anthropic/claude-sonnet-4.5',
    });

    expect(record.llm).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-4.5',
    });
  });

  it('reports an unrecognisable model as unknown instead of failing', async () => {
    const record = await mapper.mapAgentMetadata({ model: 'plain' });

    expect(record.llm).toMatchObject({ provider: 'unknown', model: 'plain' });
  });

  it('lists tools with description and serialised argument schema', async () => {
    const record = await mapper.mapAgentMetadata(
      orderAgent(scriptedModel([]), { runs: 0 })
    );

    expect(record.tools).toHaveLength(1);
    expect(record.tools[0]).toMatchObject({
      name: 'lookupOrder',
      description: 'Look up the status of an order.',
    });
    expect(JSON.parse(record.tools[0]?.args ?? '')).toMatchObject({
      type: 'object',
      properties: { orderId: { type: 'string' } },
    });
  });

  it('serialises a raw JSON schema too', async () => {
    const record = await mapper.mapAgentMetadata({
      model: scriptedModel([]),
      tools: {
        t: tool({ inputSchema: jsonSchema({ type: 'object' }) }),
      },
    });

    expect(JSON.parse(record.tools[0]?.args ?? '')).toMatchObject({
      type: 'object',
    });
  });

  it('takes the name from the runner, then the id, then a default', async () => {
    const named = await mapper.mapAgentMetadata(
      { model: scriptedModel([]), id: 'from-id' },
      { name: 'from-runner' }
    );
    const byId = await mapper.mapAgentMetadata({
      model: scriptedModel([]),
      id: 'from-id',
    });
    const bare = await mapper.mapAgentMetadata({ model: scriptedModel([]) });

    expect([named.name, byId.name, bare.name]).toEqual([
      'from-runner',
      'from-id',
      'vercel-ai-agent',
    ]);
  });

  it('accepts a ToolLoopAgent-shaped object', async () => {
    const record = await mapper.mapAgentMetadata({
      settings: orderAgent(scriptedModel([]), { runs: 0 }),
    });

    expect(record.tools).toHaveLength(1);
  });

  it('reads instructions given as a system message or a list', async () => {
    const message = await mapper.mapAgentMetadata({
      model: scriptedModel([]),
      instructions: { role: 'system', content: 'Be brief.' },
    });
    const list = await mapper.mapAgentMetadata({
      model: scriptedModel([]),
      instructions: [
        { role: 'system', content: 'One.' },
        { role: 'system', content: 'Two.' },
      ],
    });

    expect(message.agent.instructions).toEqual(['Be brief.']);
    expect(list.agent.instructions).toEqual(['One.', 'Two.']);
  });

  it('rejects something that is not agent settings', async () => {
    await expect(mapper.mapAgentMetadata('nope')).rejects.toThrow(/model/);
    await expect(mapper.mapAgentMetadata(undefined)).rejects.toThrow(/model/);
  });
});

describe('runner.getMetadata', () => {
  it('publishes the record under the runner name', async () => {
    const runner = new DaprWorkflowAgentRunner({
      name: 'order-agent',
      agent: orderAgent(scriptedModel([]), { runs: 0 }),
    });

    const record = await runner.getMetadata();

    expect(record.name).toBe('order-agent');
    expect(record.workflowName).toBe(runner.workflowName);
  });
});
