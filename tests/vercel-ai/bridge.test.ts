// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The bridge into the AI SDK, run against the real `generateText`.
 *
 * The central claim is that a tool body runs in a checkpointed `invokeTool`
 * activity and nowhere else. The positive control calls `generateText` with the
 * real tool and shows the SDK *does* run it; without it, "the body ran zero
 * times" could not tell a working mitigation from a mock that never executes
 * anything.
 */

import { generateText, jsonSchema, stepCountIs, tool, ToolLoopAgent } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  createModelInvoker,
  createToolInvokers,
  definitionOnlyTools,
  FORWARDED_CALL_OPTIONS,
  toModelMessages,
  type Message,
} from '@diagrid/agent-vercel-ai';

import { countingTool, orderAgent, scriptedModel } from '../fixtures/vercel-ai';

const CALL = { id: 'call-1', name: 'lookupOrder', args: { orderId: 'A-1' } };
const INPUT = {
  messages: [{ role: 'user' as const, content: 'status of A-1?' }],
  iteration: 0,
  threadId: 't1',
};

describe('createModelInvoker', () => {
  it('positive control: the SDK runs a tool body that still has one', async () => {
    const counter = { runs: 0 };
    await generateText({
      model: scriptedModel([{ toolCalls: [CALL] }, { text: 'done' }]),
      prompt: 'status of A-1?',
      tools: { lookupOrder: countingTool(counter) },
      stopWhen: stepCountIs(2),
    });

    expect(counter.runs).toBe(1);
  });

  it('returns the tool call unexecuted', async () => {
    const counter = { runs: 0 };
    const model = scriptedModel([{ toolCalls: [CALL] }]);
    const invoke = createModelInvoker(orderAgent(model, counter));

    const output = await invoke(INPUT);

    expect(counter.runs).toBe(0);
    expect(output.requiresToolCalls).toBe(true);
    expect(output.message.toolCalls).toEqual([
      { id: 'call-1', name: 'lookupOrder', args: '{"orderId":"A-1"}' },
    ]);
  });

  it('makes exactly one model call per invocation', async () => {
    const model = scriptedModel([{ toolCalls: [CALL] }, { text: 'never' }]);
    await createModelInvoker(orderAgent(model, { runs: 0 }))(INPUT);

    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it('maps a plain answer and its token usage', async () => {
    const model = scriptedModel([{ text: 'It shipped.' }]);
    const output = await createModelInvoker(orderAgent(model, { runs: 0 }))(
      INPUT
    );

    expect(output.requiresToolCalls).toBe(false);
    expect(output.message).toEqual({
      role: 'assistant',
      content: 'It shipped.',
    });
    expect(output.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
  });

  it('offers the model the tool definitions, without bodies', async () => {
    const model = scriptedModel([{ text: 'ok' }]);
    await createModelInvoker(orderAgent(model, { runs: 0 }))(INPUT);

    const offered = model.doGenerateCalls[0]?.tools ?? [];
    expect(offered.map((t) => t.name)).toEqual(['lookupOrder']);
  });

  it('sends the instructions and the transcript on every call', async () => {
    const model = scriptedModel([{ text: 'ok' }]);
    await createModelInvoker(orderAgent(model, { runs: 0 }))(INPUT);

    const prompt = model.doGenerateCalls[0]?.prompt ?? [];
    expect(prompt[0]).toMatchObject({
      role: 'system',
      content: 'You look up orders.',
    });
    expect(prompt[1]).toMatchObject({ role: 'user' });
  });

  it('never forwards a loop control, which would bring the SDK loop back', () => {
    for (const control of [
      'stopWhen',
      'prepareStep',
      'onStepFinish',
      'toolApproval',
    ]) {
      expect(FORWARDED_CALL_OPTIONS).not.toContain(control);
    }
  });

  it('forwards the call options', async () => {
    const model = scriptedModel([{ text: 'ok' }]);
    const settings = {
      ...orderAgent(model, { runs: 0 }),
      temperature: 0.2,
      maxOutputTokens: 77,
    };
    await createModelInvoker(settings)(INPUT);

    expect(model.doGenerateCalls[0]).toMatchObject({
      temperature: 0.2,
      maxOutputTokens: 77,
    });
  });

  it('reads the settings back out of a ToolLoopAgent-shaped object', async () => {
    const model = scriptedModel([{ text: 'ok' }]);
    const settings = orderAgent(model, { runs: 0 });
    const output = await createModelInvoker({ settings })(INPUT);

    expect(output.message.content).toBe('ok');
  });

  it('reads the settings back out of a real ToolLoopAgent', async () => {
    const model = scriptedModel([{ toolCalls: [CALL] }]);
    const agent = new ToolLoopAgent({
      model,
      instructions: 'You look up orders.',
      tools: { lookupOrder: countingTool({ runs: 0 }) },
    });
    const output = await createModelInvoker(agent)(INPUT);

    expect(output.message.toolCalls?.[0]?.name).toBe('lookupOrder');
  });

  it('fails when the agent has no model', () => {
    expect(() => createModelInvoker({} as never)).toThrow(/model/);
  });

  it('lets a provider failure reject, so the orchestrator can retry it', async () => {
    const model = scriptedModel([]);
    const invoke = createModelInvoker(
      orderAgent(model, { runs: 0 }, { maxRetries: 0 })
    );

    await expect(invoke(INPUT)).rejects.toThrow(/ran out of steps/);
  });
});

describe('definitionOnlyTools', () => {
  it('drops execute and keeps the definition', () => {
    const real = countingTool({ runs: 0 });
    const stripped = definitionOnlyTools({ lookupOrder: real });

    expect(stripped['lookupOrder']?.execute).toBeUndefined();
    expect(stripped['lookupOrder']?.description).toBe(real.description);
    expect(stripped['lookupOrder']?.inputSchema).toBe(real.inputSchema);
  });

  it('does not mutate the caller tools', () => {
    const real = countingTool({ runs: 0 });
    definitionOnlyTools({ lookupOrder: real });

    expect(typeof real.execute).toBe('function');
  });

  it('accepts no tools', () => {
    expect(definitionOnlyTools(undefined)).toEqual({});
  });
});

describe('toModelMessages', () => {
  const transcript: Message[] = [
    { role: 'system', content: 'ignored' },
    { role: 'user', content: 'status of A-1?' },
    {
      role: 'assistant',
      content: 'Checking.',
      toolCalls: [{ id: 'c1', name: 'lookupOrder', args: '{"orderId":"A-1"}' }],
    },
    { role: 'tool', content: '{"status":"shipped"}', toolCallId: 'c1' },
    { role: 'assistant', content: 'It shipped.' },
  ];

  it('drops system messages: instructions come from the settings', () => {
    expect(toModelMessages(transcript).map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  it('turns a tool call into a structured part with parsed input', () => {
    const assistant = toModelMessages(transcript)[1];

    expect(assistant).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking.' },
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'lookupOrder',
          input: { orderId: 'A-1' },
        },
      ],
    });
  });

  it('recovers the tool name for a tool result from the call that asked', () => {
    expect(toModelMessages(transcript)[2]).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'lookupOrder',
          output: { type: 'text', value: '{"status":"shipped"}' },
        },
      ],
    });
  });

  it('strips prototype-pollution keys from model-produced arguments', () => {
    const [assistant] = toModelMessages([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'c1',
            name: 't',
            args: '{"__proto__":{"admin":true},"constructor":1,"ok":2}',
          },
        ],
      },
    ]);
    const part = (
      assistant?.content as { input: Record<string, unknown> }[]
    )[0];

    expect(part?.input).toEqual({ ok: 2 });
    expect(({} as Record<string, unknown>)['admin']).toBeUndefined();
  });
});

describe('createToolInvokers', () => {
  const call = (args: string) => ({
    toolCallId: 'c1',
    toolName: 'lookupOrder',
    args,
    threadId: 't1',
  });

  it('runs the tool body and serialises its result', async () => {
    const counter = { runs: 0 };
    const invokers = createToolInvokers(orderAgent(scriptedModel([]), counter));

    const out = await invokers.get('lookupOrder')?.(call('{"orderId":"A-1"}'));

    expect(counter.runs).toBe(1);
    expect(out).toEqual({
      toolCallId: 'c1',
      result: '{"orderId":"A-1","status":"shipped"}',
    });
  });

  it('reports invalid arguments as a tool error, not a failure', async () => {
    const counter = { runs: 0 };
    const invokers = createToolInvokers(orderAgent(scriptedModel([]), counter));

    const out = await invokers.get('lookupOrder')?.(call('{"orderId":42}'));

    expect(counter.runs).toBe(0);
    expect(out?.result).toBe('');
    expect(out?.error).toMatch(/^invalid arguments:/);
  });

  it('lets a throwing tool reject, so the orchestrator can retry it', async () => {
    const flaky = tool({
      inputSchema: z.object({}),
      execute: (): Promise<unknown> =>
        Promise.reject(new Error('rate limited')),
    });
    const invokers = createToolInvokers({
      model: scriptedModel([]),
      tools: { lookupOrder: flaky },
    });

    await expect(invokers.get('lookupOrder')?.(call('{}'))).rejects.toThrow(
      'rate limited'
    );
  });

  it('settles a streaming tool to its last value', async () => {
    const streaming = tool({
      inputSchema: z.object({}),
      // eslint-disable-next-line @typescript-eslint/require-await
      execute: async function* () {
        yield { progress: 1 };
        yield { progress: 2 };
      },
    });
    const invokers = createToolInvokers({
      model: scriptedModel([]),
      tools: { lookupOrder: streaming },
    });

    const out = await invokers.get('lookupOrder')?.(call('{}'));

    expect(out?.result).toBe('{"progress":2}');
  });

  it('serialises an undefined result as null', async () => {
    const quiet = tool({ inputSchema: z.object({}), execute: () => undefined });
    const invokers = createToolInvokers({
      model: scriptedModel([]),
      tools: { lookupOrder: quiet },
    });

    expect((await invokers.get('lookupOrder')?.(call('{}')))?.result).toBe(
      'null'
    );
  });

  it('skips tools with no execute: the model may call them, nothing can run them', () => {
    const invokers = createToolInvokers({
      model: scriptedModel([]),
      tools: { lookupOrder: tool({ inputSchema: z.object({}) }) },
    });

    expect(invokers.size).toBe(0);
  });

  it('warns when a schema cannot validate, and still passes the arguments through', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const loose = tool({
      inputSchema: jsonSchema({ type: 'object' }),
      execute: (args) => Promise.resolve(args),
    });
    const invokers = createToolInvokers({
      model: scriptedModel([]),
      tools: { lookupOrder: loose },
    });

    const out = await invokers.get('lookupOrder')?.(call('{"x":1}'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('lookupOrder'),
      expect.objectContaining({ code: 'DIAGRID_TOOL_NO_SCHEMA' })
    );
    warn.mockRestore();
    expect(out?.result).toBe('{"x":1}');
  });
});
