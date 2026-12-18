// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Model selection shared by the examples.
 *
 * - `OPENAI_API_KEY` set: OpenAI, through `@ai-sdk/openai`.
 * - `OLLAMA_ENDPOINT` set: a local model over Ollama's OpenAI-compatible API.
 * - Neither: a scripted model that needs no key and no network. It asks for the
 *   `lookupOrder` tool, then answers from the result. The crash-recovery demo
 *   depends on this: a real model does not reliably call a tool when told to, and
 *   a demo of recovery should not depend on that.
 */

import { createOpenAI, openai } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_OLLAMA_MODEL = 'qwen3:0.6b';

const USAGE = {
  inputTokens: {
    total: 12,
    noCache: 12,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 8, text: 8, reasoning: undefined },
};

/** Answers a tool result with text, and anything else with a tool call. */
function scriptedModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'scripted.chat',
    modelId: 'scripted-order-agent',
    doGenerate: ({ prompt }) => {
      const last = prompt.at(-1);
      const sawToolResult = last?.role === 'tool';
      return Promise.resolve({
        content: sawToolResult
          ? [{ type: 'text' as const, text: 'Order A-1234 has shipped.' }]
          : [
              {
                type: 'tool-call' as const,
                toolCallId: 'call-order-1',
                toolName: 'lookupOrder',
                input: JSON.stringify({ orderId: 'A-1234' }),
              },
            ],
        finishReason: {
          unified: sawToolResult ? ('stop' as const) : ('tool-calls' as const),
          raw: undefined,
        },
        usage: USAGE,
        warnings: [],
      });
    },
  });
}

/** Resolve the model from the environment. */
export function resolveExampleModel(): LanguageModel {
  const ollamaEndpoint = process.env['OLLAMA_ENDPOINT'];
  if (ollamaEndpoint) {
    const ollama = createOpenAI({ baseURL: ollamaEndpoint, apiKey: 'ollama' });
    return ollama.chat(process.env['OLLAMA_MODEL'] ?? DEFAULT_OLLAMA_MODEL);
  }
  if (process.env['OPENAI_API_KEY']) {
    return openai(process.env['DIAGRID_EXAMPLE_MODEL'] ?? DEFAULT_OPENAI_MODEL);
  }
  return scriptedModel();
}

/** One-line description of the resolved model, for the scripts' output. */
export function describeExampleModel(model: LanguageModel): string {
  return typeof model === 'string'
    ? model
    : `${model.provider} / ${model.modelId}`;
}
