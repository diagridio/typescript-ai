// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * What the adapter accepts as "an agent".
 *
 * The AI SDK has no agent object you must use: `generateText` takes a model, an
 * instruction string and a tool set. `ToolLoopAgent` is a convenience wrapper
 * over exactly those, and exposes what it was built with as `.settings`. So the
 * adapter takes the settings themselves, and accepts a `ToolLoopAgent` by
 * reading them back — either way the durable loop owns the control flow, never
 * the agent's own loop.
 */

import type { Instructions, LanguageModel, ToolSet } from 'ai';

/**
 * The per-call model options the adapter forwards to every model call.
 *
 * A fixed list, not "everything on the settings object": loop controls
 * (`stopWhen`, `prepareStep`, step callbacks) belong to the AI SDK's own loop,
 * which the workflow replaces, and forwarding them would quietly bring that
 * loop back.
 */
export const FORWARDED_CALL_OPTIONS = [
  'temperature',
  'topP',
  'topK',
  'maxOutputTokens',
  'presencePenalty',
  'frequencyPenalty',
  'stopSequences',
  'seed',
  'maxRetries',
  'providerOptions',
  'toolChoice',
] as const;

export type ForwardedCallOption = (typeof FORWARDED_CALL_OPTIONS)[number];

export interface VercelAgentSettings {
  /** Registry display name. Falls back to `id`, then `"vercel-ai-agent"`. */
  readonly id?: string;
  /** The model: an AI SDK provider model, or a gateway id such as `openai/gpt-4o`. */
  readonly model: LanguageModel;
  /** System instructions. */
  readonly instructions?: Instructions;
  /** Tools, as built with the AI SDK's `tool()` helper. */
  readonly tools?: ToolSet;
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly presencePenalty?: number;
  readonly frequencyPenalty?: number;
  readonly stopSequences?: readonly string[];
  readonly seed?: number;
  readonly maxRetries?: number;
  readonly providerOptions?: Record<string, Record<string, unknown>>;
  readonly toolChoice?: unknown;
}

/** An object that carries its settings, as `ToolLoopAgent` does. */
export interface SettingsCarrier {
  readonly settings: VercelAgentSettings;
}

/** Anything the runner and mapper accept. */
export type VercelAgentLike = VercelAgentSettings | SettingsCarrier;

function isSettingsCarrier(agent: unknown): agent is SettingsCarrier {
  return (
    typeof agent === 'object' &&
    agent !== null &&
    'settings' in agent &&
    typeof agent.settings === 'object' &&
    agent.settings !== null
  );
}

/**
 * Read the settings out of whichever shape was passed.
 *
 * Throws on anything without a model rather than guessing: a durable agent with
 * no model would register, accept a turn, and only fail on the first model call
 * — inside an activity, after a workflow instance already exists.
 */
export function resolveSettings(agent: unknown): VercelAgentSettings {
  const settings: unknown = isSettingsCarrier(agent) ? agent.settings : agent;

  if (
    typeof settings !== 'object' ||
    settings === null ||
    !('model' in settings) ||
    settings.model === undefined
  ) {
    throw new TypeError(
      'DaprWorkflowAgentRunner expected AI SDK agent settings with a `model` ' +
        '({ model, instructions, tools }) or a ToolLoopAgent.'
    );
  }

  return settings as VercelAgentSettings;
}
