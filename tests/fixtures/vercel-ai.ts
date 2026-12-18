// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Shared fixtures for the Vercel AI SDK adapter tests.
 *
 * The model is the AI SDK's own `MockLanguageModelV4`, so the tests drive the
 * real `generateText` — the one place the adapter's assumptions about the SDK
 * (tool calls come back unexecuted, one step per call) can actually be wrong.
 */

import { tool, type ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

import type { VercelAgentSettings } from '@diagrid/agent-vercel-ai';

const USAGE = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** One scripted model response. */
export type ScriptedStep =
  | { readonly text: string }
  | {
      readonly toolCalls: readonly {
        readonly id: string;
        readonly name: string;
        readonly args: unknown;
      }[];
    };

/** A model that answers with each step in turn, and records every call. */
export function scriptedModel(steps: readonly ScriptedStep[]) {
  let index = 0;
  return new MockLanguageModelV4({
    provider: 'openai.chat',
    modelId: 'gpt-4o-mini',
    doGenerate: () => {
      const step = steps[index];
      index += 1;
      if (!step) {
        return Promise.reject(new Error('scripted model ran out of steps'));
      }
      return Promise.resolve({
        content:
          'text' in step
            ? [{ type: 'text' as const, text: step.text }]
            : step.toolCalls.map((call) => ({
                type: 'tool-call' as const,
                toolCallId: call.id,
                toolName: call.name,
                input: JSON.stringify(call.args),
              })),
        finishReason: {
          unified:
            'toolCalls' in step ? ('tool-calls' as const) : ('stop' as const),
          raw: undefined,
        },
        usage: USAGE,
        warnings: [],
      });
    },
  });
}

/** A tool with a Zod schema whose body counts how often it really ran. */
export function countingTool(counter: { runs: number }): ToolSet[string] {
  return tool({
    description: 'Look up the status of an order.',
    inputSchema: z.object({ orderId: z.string() }),
    execute: ({ orderId }) => {
      counter.runs += 1;
      return Promise.resolve({ orderId, status: 'shipped' });
    },
  });
}

/** Settings for a one-tool agent over the given model. */
export function orderAgent(
  model: ReturnType<typeof scriptedModel>,
  counter: { runs: number },
  overrides: Partial<VercelAgentSettings> = {}
): VercelAgentSettings {
  return {
    model,
    instructions: 'You look up orders.',
    tools: { lookupOrder: countingTool(counter) },
    ...overrides,
  };
}
