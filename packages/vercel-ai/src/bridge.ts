// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The bridge between the Vercel AI SDK and the durable workflow.
 *
 * The workflow owns the agent loop: one model call per iteration, every tool
 * call its own activity. So the AI SDK is asked for *one step at a time* and
 * must not run tools itself.
 *
 * ## Why the tools are handed over without `execute`
 *
 * A tool with no `execute` is the SDK's own "client-side tool": `generateText`
 * returns the model's tool call unexecuted, and the step ends. That is what a
 * durable loop needs. The tempting alternative — pass the real tools and set
 * `stopWhen: stepCountIs(1)` — does the opposite: the SDK runs the tool body
 * inside `generateText`, where it is not a checkpointed activity, and the
 * orchestrator then schedules `invokeTool` for the same call, so the tool runs
 * twice. A crash between the two loses the un-checkpointed run while the
 * workflow believes the step succeeded.
 *
 * `stopWhen: stepCountIs(1)` is set anyway, as a second lock: even if a tool
 * somehow kept its `execute`, the SDK could not start a second step.
 *
 * Both rows are pinned by `tests/vercel-ai/bridge.test.ts`.
 */

import {
  asSchema,
  generateText,
  stepCountIs,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import type {
  InvokeModelInput,
  InvokeModelOutput,
  InvokeToolInput,
  InvokeToolOutput,
  Message,
} from '@diagrid/agent-core';

import {
  FORWARDED_CALL_OPTIONS,
  resolveSettings,
  type VercelAgentLike,
  type VercelAgentSettings,
} from './settings';

/** What one tool invoker is: the function the `invokeTool` activity calls. */
export type VercelToolInvoker = (
  input: InvokeToolInput
) => Promise<InvokeToolOutput>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    isRecord(value) &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === 'function'
  );
}

/**
 * Copy the tools with their `execute` bodies removed.
 *
 * The schemas and descriptions are what the model needs; the bodies are what
 * the workflow must own.
 */
export function definitionOnlyTools(tools: ToolSet | undefined): ToolSet {
  return Object.fromEntries(
    Object.entries(tools ?? {}).map(([name, tool]) => {
      const { execute: _execute, ...definition } = tool;
      return [name, definition];
    })
  );
}

/**
 * Parse JSON, falling back to the raw string when it is not JSON.
 *
 * `__proto__` and `constructor` keys are dropped during parsing. These strings
 * come from the model, and a model's output is untrusted input the moment a
 * retrieved document or a tool result can influence it. A tool whose schema
 * has no validator receives this object directly, and a body doing
 * `Object.assign(defaults, args)` turns an own `__proto__` into prototype
 * pollution.
 */
function safeParse(value: string): unknown {
  try {
    return JSON.parse(value, (key: string, parsed: unknown) =>
      key === '__proto__' || key === 'constructor' ? undefined : parsed
    ) as unknown;
  } catch {
    return value;
  }
}

/**
 * Convert the durable transcript into AI SDK `ModelMessage`s.
 *
 * The transcript shape is flat and JSON-friendly so it survives the state
 * store; the model wants structured content parts. A `tool` message needs the
 * tool *name*, which the flat shape does not carry, so it is recovered from the
 * tool call in the assistant message that requested it. System messages are
 * dropped: instructions come from the agent settings on every call.
 */
export function toModelMessages(messages: readonly Message[]): ModelMessage[] {
  const toolNameById = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      toolNameById.set(call.id, call.name);
    }
  }

  const converted: ModelMessage[] = [];

  for (const message of messages) {
    switch (message.role) {
      case 'system':
        break;

      case 'user':
        converted.push({ role: 'user', content: message.content });
        break;

      case 'assistant': {
        const calls = message.toolCalls ?? [];
        if (calls.length === 0) {
          converted.push({ role: 'assistant', content: message.content });
          break;
        }
        converted.push({
          role: 'assistant',
          content: [
            ...(message.content
              ? [{ type: 'text' as const, text: message.content }]
              : []),
            ...calls.map((call) => ({
              type: 'tool-call' as const,
              toolCallId: call.id,
              toolName: call.name,
              input: safeParse(call.args),
            })),
          ],
        });
        break;
      }

      case 'tool':
        converted.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: message.toolCallId ?? '',
              toolName: toolNameById.get(message.toolCallId ?? '') ?? 'unknown',
              output: { type: 'text', value: message.content },
            },
          ],
        });
        break;
    }
  }

  return converted;
}

/** The call options to forward, taken from the settings and nothing else. */
function forwardedOptions(
  settings: VercelAgentSettings
): Record<string, unknown> {
  const source = settings as unknown as Record<string, unknown>;
  return Object.fromEntries(
    FORWARDED_CALL_OPTIONS.flatMap((key) =>
      source[key] === undefined ? [] : [[key, source[key]]]
    )
  );
}

/**
 * Build the function the `invokeModel` activity delegates to.
 *
 * One model call, tools offered but never executed here. The activity boundary
 * is what makes the call durable: once its result is checkpointed, replay reads
 * the checkpoint instead of calling the model again.
 *
 * Not exactly-once. The engine guarantees each activity runs **at least** once,
 * and there is a window between this function returning and Dapr durably
 * recording that completion. A crash inside that window re-runs the activity,
 * so the model is called, and billed, twice.
 */
export function createModelInvoker(agent: VercelAgentLike) {
  const settings = resolveSettings(agent);
  const tools = definitionOnlyTools(settings.tools);
  const hasTools = Object.keys(tools).length > 0;

  return async (input: InvokeModelInput): Promise<InvokeModelOutput> => {
    // The options object is assembled loosely and cast once: `generateText` is
    // generic over its tool set and output, and no useful static type survives
    // building the call from a runtime list of option names.
    const options = {
      model: settings.model,
      ...(settings.instructions === undefined
        ? {}
        : { instructions: settings.instructions }),
      messages: toModelMessages(input.messages),
      ...(hasTools ? { tools } : {}),
      stopWhen: stepCountIs(1),
      ...forwardedOptions(settings),
    } as unknown as Parameters<typeof generateText>[0];

    const result = await generateText(options);

    const toolCalls = result.toolCalls.map((call) => ({
      id: call.toolCallId,
      name: call.toolName,
      args: JSON.stringify(call.input ?? {}),
    }));

    const usage = {
      ...(result.usage.inputTokens === undefined
        ? {}
        : { promptTokens: result.usage.inputTokens }),
      ...(result.usage.outputTokens === undefined
        ? {}
        : { completionTokens: result.usage.outputTokens }),
    };

    return {
      message: {
        role: 'assistant',
        content: result.text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      },
      requiresToolCalls: toolCalls.length > 0,
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
    };
  };
}

/** Take the last value of a streaming tool, or the value itself. */
async function settle(output: unknown): Promise<unknown> {
  if (!isAsyncIterable(output)) {
    return output;
  }
  let last: unknown;
  for await (const chunk of output) {
    last = chunk;
  }
  return last;
}

/**
 * Build one invoker per executable tool, for the `invokeTool` activity.
 *
 * Arguments arrive as a JSON string produced by the model, i.e. from outside
 * the process. They are parsed with dangerous keys stripped and validated
 * against the tool's schema **when its schema can validate**. A schema built
 * with `jsonSchema()` and no `validate` cannot, and the arguments reach the
 * tool body as parsed; a `DIAGRID_TOOL_NO_SCHEMA` warning is emitted at
 * registration when that is the case.
 *
 * A tool that rejects its arguments reports a tool error, so the model gets a
 * chance to correct the call. A tool that *throws* fails the activity instead,
 * which lets the orchestrator retry it without involving the model: a rate
 * limit or a dropped connection is not something the model can fix.
 */
export function createToolInvokers(
  agent: VercelAgentLike
): Map<string, VercelToolInvoker> {
  const settings = resolveSettings(agent);
  const invokers = new Map<string, VercelToolInvoker>();

  for (const [name, tool] of Object.entries(settings.tools ?? {})) {
    const execute = tool.execute as
      ((input: unknown, options: unknown) => unknown) | undefined;
    if (typeof execute !== 'function') {
      continue;
    }

    const schema =
      tool.inputSchema === undefined ? undefined : asSchema(tool.inputSchema);

    if (typeof schema?.validate !== 'function') {
      process.emitWarning(
        `AI SDK tool "${name}" has no input schema that can validate, so its ` +
          'arguments reach the tool body unvalidated. Use a Zod inputSchema ' +
          'if the model can be influenced by untrusted content.',
        { type: 'DiagridUnvalidatedToolArgs', code: 'DIAGRID_TOOL_NO_SCHEMA' }
      );
    }

    invokers.set(name, async (input) => {
      const raw = safeParse(input.args);
      let args: unknown = raw;

      if (typeof schema?.validate === 'function') {
        const validation = await schema.validate(raw);
        if (!validation.success) {
          return {
            toolCallId: input.toolCallId,
            result: '',
            error: `invalid arguments: ${validation.error.message}`,
          };
        }
        args = validation.value;
      }

      // Rethrown on failure, deliberately: see the function comment.
      const output = await settle(
        await execute.call(tool, args, {
          toolCallId: input.toolCallId,
          // The activity has no access to the turn's transcript, and the
          // tool-call parts it would need are not what tools usually read.
          messages: [],
          context: undefined,
        })
      );

      return {
        toolCallId: input.toolCallId,
        result: JSON.stringify(output ?? null),
      };
    });
  }

  return invokers;
}
